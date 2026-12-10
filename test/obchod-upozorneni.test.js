// Outbox upozornění obchodu (src/obchod-upozorneni.js): push jen po commitu,
// jen lidem s výslovným právem a zařízením, každý problém nejvýš jednou
// i při dvou souběžných odesílačích, visící push nic nezdrží. Push se tu
// neposílá doopravdy: odesílač dostane atrapu sendPushToUser.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/obchod-upozorneni.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT } from './pomocnici/server.js';
import { odesliUpozorneni, pravoProblemu, DAVKA_UPOZORNENI } from '../src/obchod-upozorneni.js';
import { zapisProblem, transakceSkladu } from '../src/sklad.js';

test('právo podle druhu problému', () => {
  assert.equal(pravoProblemu('nekryta-rezervace'), 'obchod.sklad');
  assert.equal(pravoProblemu('zaporny-stav'), 'obchod.sklad');
  assert.equal(pravoProblemu('objednavka-mimo-pokladnu'), 'obchod.katalog');
  assert.equal(pravoProblemu('soucet-nesouhlasi'), 'obchod.katalog');
});

describe('upozornění obchodu proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const znacka = `[${r}]`;
  const u = {};
  const uzivatele = [];
  let sql;
  let n = 0;

  async function uzivatel(klic, { prava = {}, zarizeni = true, aktivni = true, admin = false } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`up-${klic}-${r}@example.invalid`}, 'x', 'Up', ${`${klic} ${r}`}, ${admin}, ${aktivni}) RETURNING id`;
    uzivatele.push(x.id);
    for (const [k, v] of Object.entries(prava)) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, ${v})`;
    if (zarizeni) {
      await sql`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (${x.id}, ${`https://push.example.invalid/${r}/${klic}`}, 'p', 'a')`;
    }
    return x.id;
  }

  const problem = (druh, { push = true } = {}) => transakceSkladu(sql, (tx) => zapisProblem(tx, {
    druh, predmet: `test:${r}:${++n}`, text: `Objednávka #${n} ${znacka}`, push,
  }));

  /** Atrapa push: zapíše volání; vrací, co by vrátil push.js. */
  function atrapa({ cekat = 0, nikdy = false } = {}) {
    const volani = [];
    const fn = async (uid, payload) => {
      volani.push({ uid, ...payload });
      if (nikdy) return new Promise(() => {});
      if (cekat) await new Promise((res) => setTimeout(res, cekat));
      return { odeslano: 1, selhalo: 0 };
    };
    // Jen moje problémy a moji lidé: souběžné testové soubory zapisují vlastní.
    fn.moje = () => volani.filter((v) => v.body.includes(znacka) && uzivatele.includes(v.uid));
    return fn;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    u.sklad = await uzivatel('sklad', { prava: { 'obchod.sklad': true } });
    u.admin = await uzivatel('admin', { admin: true });
    u.bezZarizeni = await uzivatel('bez-zarizeni', { prava: { 'obchod.sklad': true }, zarizeni: false });
    u.katalog = await uzivatel('katalog', { prava: { 'obchod.katalog': true } });
    u.zakazano = await uzivatel('zakazano', { prava: { 'obchod.sklad': false }, admin: true });
    u.neaktivni = await uzivatel('neaktivni', { prava: { 'obchod.sklad': true }, aktivni: false });
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM obchod_problemy WHERE predmet LIKE ${`test:${r}:%`}`;
    await sql`DELETE FROM push_subscriptions WHERE user_id = ANY(${uzivatele})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uzivatele})`;
    await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    await sql.end();
  });

  test('po commitu jen lidem s výslovným právem a zařízením, každý problém jednou', async () => {
    const p1 = await problem('nekryta-rezervace');
    const p2 = await problem('soucet-nesouhlasi');
    const p3 = await problem('vracena-z-vyrizene', { push: false });
    assert.equal(await transakceSkladu(sql, (tx) => zapisProblem(tx, {
      druh: 'nekryta-rezervace', predmet: `test:${r}:1`, text: `znovu ${znacka}`, push: true,
    })), null, 'stejný otevřený problém podruhé nevznikne');

    const push = atrapa();
    await odesliUpozorneni(sql, null, { sendPushToUser: push });
    const moje = push.moje();
    assert.deepEqual(moje.map((v) => [v.uid, v.title, v.url]), [
      [u.sklad, 'Sklad: objednávka bez zboží', '/obchod/sklad?tab=problemy'],
      [u.katalog, 'Katalog: nesouhlasí součet objednávky', '/obchod/katalog?tab=problemy'],
    ], 'správce bez práva, zakázané právo, neaktivní a bez zařízení nic');
    assert.match(moje[0].body, /^Objednávka #\d+ \[/);

    const stav = await sql`SELECT id, push_odeslan_at FROM obchod_problemy WHERE id = ANY(${[p1, p2, p3]}) ORDER BY id`;
    assert.deepEqual(stav.map((x) => x.push_odeslan_at !== null), [true, true, false]);

    const znovu = atrapa();
    await odesliUpozorneni(sql, null, { sendPushToUser: znovu });
    assert.equal(znovu.moje().length, 0, 'podruhé se nic neposílá');
  });

  test('ROLLBACK nezanechá problém ani push', async () => {
    const predmet = `test:${r}:rollback`;
    await assert.rejects(sql.begin(async (tx) => {
      await zapisProblem(tx, { druh: 'nekryta-rezervace', predmet, text: `rollback ${znacka}`, push: true });
      throw new Error('pokladna vrátila 409');
    }));
    assert.equal((await sql`SELECT 1 FROM obchod_problemy WHERE predmet = ${predmet}`).length, 0);
    const push = atrapa();
    await odesliUpozorneni(sql, null, { sendPushToUser: push });
    assert.equal(push.moje().filter((v) => v.body.startsWith('rollback')).length, 0);
  });

  test('dva souběžní odesílači pošlou každý problém jednou (víc než jedna dávka)', async () => {
    const ids = [];
    for (let i = 0; i < DAVKA_UPOZORNENI + 5; i++) ids.push(await problem('zaporny-stav'));
    const push = atrapa({ cekat: 3 });
    await Promise.all([
      odesliUpozorneni(sql, null, { sendPushToUser: push }),
      odesliUpozorneni(sql, null, { sendPushToUser: push }),
    ]);
    const tela = push.moje().map((v) => v.body);
    assert.equal(tela.length, ids.length);
    assert.equal(new Set(tela).size, ids.length, 'žádné dvakrát');
    assert.ok(push.moje().every((v) => v.uid === u.sklad));
  });

  test('push, který se nevyřeší, odesílání nezastaví', async () => {
    await problem('storno-po-vydeji');
    const push = atrapa({ nikdy: true });
    const start = Date.now();
    const v = await odesliUpozorneni(sql, null, { sendPushToUser: push, limitMs: 30 });
    assert.ok(Date.now() - start < 5000, 'doběhlo i s visícím pushem');
    assert.ok(v.selhalo >= 1);
    assert.equal(push.moje().length, 1);
  });
});
