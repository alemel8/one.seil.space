// Tik dorovnání obchodu (src/obchod-dorovnani.js) proti lokální databázi:
// bez sledovaného e-shopu nic, nesledovaná objednávka se začne sledovat až
// po 2 minutách, změna stavu, smazání, lhůta převodu a obnova po zaplacení,
// selhání jedné objednávky (problém po třetím pokusu, puls s chybou,
// vyřešení po úspěchu), kontrola katalogu (mimo pokladnu, nesouhlasí
// součet a jeho automatické vyřešení), denní kontrola ve 3:30 s invarianty
// a souhrn v 9:00. Tik se volá přímo s `jenEshopy` a bez odeslání outboxu:
// testovací server ho má vypnutý (OBCHOD_DOROVNANI=0) a ostatní testy běží
// souběžně.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/obchod-dorovnani.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT } from './pomocnici/server.js';
import * as S from '../src/sklad.js';
import { tikObchodu, denniKontrola, souhrnNezaplacenych, invarianty } from '../src/obchod-dorovnani.js';

const tichy = { info() {}, warn() {}, error() {} };

describe('dorovnání obchodu proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const R = r.toUpperCase();
  const uklid = { shops: [], karty: [], users: [] };
  const f = {};
  let sql;
  let n = 0;
  let beh0;

  // Pražský čas před 3:30: denní kontrola ani souhrn v tiku nepoběží (testují se zvlášť).
  const NOC = new Date('2031-03-10T02:00:00+01:00');
  const tik = (volby = {}) => tikObchodu(sql, tichy, { jenEshopy: [f.E, f.K], odeslat: false, uklid: null, ted: NOC, ...volby });
  const rez = (id) => sql`SELECT stav, uvolneno_duvod, mnozstvi FROM sklad_rezervace WHERE order_id = ${id} ORDER BY kolo`;
  const so = async (id) => (await sql`SELECT * FROM sklad_objednavky WHERE order_id = ${id}`)[0];
  const problem = async (druh, predmet) => (await sql`
    SELECT * FROM obchod_problemy WHERE druh = ${druh} AND predmet = ${predmet} ORDER BY id DESC LIMIT 1`)[0];

  async function objednavka(shopId, polozky, { status = 'Přijata', platba = S.PLATBA_PREVODEM, paidAt = null, predMin = 5, celkem = 1000 } = {}) {
    const id = `TEST-DOR-${r}-${++n}`;
    const [o] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price, paid_at, created_at)
      VALUES (${id}, ${shopId}, ${`${R}${n}`}, ${status}, ${platba}, ${`dor-${r}@example.invalid`}, ${celkem}, ${paidAt},
              now() - make_interval(mins => ${predMin}))
      RETURNING id, shop_id, created_at, order_number`;
    for (const [sku, quantity] of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, ${sku}, 'Sada', ${quantity}, 1000)`;
    }
    return o;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    [beh0] = await sql`SELECT * FROM obchod_dorovnani_beh WHERE id = 1`;
    const shop = async (nazev) => {
      const [s] = await sql`INSERT INTO shops (slug, name) VALUES (${`dor-${nazev}-${r}`}, ${`Dorovnání ${nazev} ${r}`}) RETURNING id`;
      uklid.shops.push(s.id);
      return s.id;
    };
    f.E = await shop('sklad');
    f.K = await shop('katalog');
    f.V = await shop('vypnuto');
    await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od) VALUES (${f.E}, 'ostry', now() - interval '30 days')`;
    await sql`INSERT INTO shop_sklad (shop_id) VALUES (${f.V})`;
    await sql`INSERT INTO shop_katalog (shop_id, aktivni, aktivni_od) VALUES (${f.K}, TRUE, now() - interval '1 day')`;
    const [k] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`DOR${R}`}, ${`Sada Aka ${r}`}) RETURNING id`;
    uklid.karty.push(k.id);
    f.karta = k.id;
    f.sku = `DOR-${R}`;
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${f.E}, ${f.sku}, ${k.id})`;
    await S.transakceSkladu(sql, (tx) => S.prijem(tx, { radky: [{ kartaId: k.id, pocet: 10, cena: null }] }));
  });

  after(async () => {
    if (!sql) return;
    const prefix = `TEST-DOR-${r}-%`;
    await sql`DROP TRIGGER IF EXISTS ${sql(`test_dor_${r}`)} ON sklad_rezervace`.catch(() => {});
    await sql`DROP FUNCTION IF EXISTS ${sql(`test_dor_${r}`)}()`.catch(() => {});
    await sql`DELETE FROM obchod_problemy WHERE order_id LIKE ${prefix} OR shop_id = ANY(${uklid.shops}) OR sklad_polozka_id = ANY(${uklid.karty})`;
    if (f.denniDatum) await sql`DELETE FROM obchod_problemy WHERE druh = 'invarianty' AND predmet = ${`den:${f.denniDatum}`}`;
    await sql`DELETE FROM pokladna_objednavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_objednavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_orders WHERE id LIKE ${prefix}`;
    const doklady = (await sql`SELECT DISTINCT doklad_id FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty}) AND doklad_id IS NOT NULL`).map((x) => x.doklad_id);
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${doklady})`;
    await sql`DELETE FROM shop_katalog WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${uklid.karty})`;
    await sql`DELETE FROM push_subscriptions WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    if (beh0) {
      await sql`
        UPDATE obchod_dorovnani_beh SET posledni_at = ${beh0.posledni_at}, posledni_ok_at = ${beh0.posledni_ok_at},
               posledni_chyba = ${beh0.posledni_chyba}, denni_kontrola_den = ${beh0.denni_kontrola_den}, souhrn_den = ${beh0.souhrn_den}
         WHERE id = 1`;
    }
    await sql.end();
  });

  test('bez sledovaného e-shopu tik nic nedělá a nezapíše puls', async () => {
    await sql`UPDATE obchod_dorovnani_beh SET posledni_at = NULL WHERE id = 1`;
    assert.deepEqual(await tikObchodu(sql, tichy, { jenEshopy: [f.V], odeslat: false }), { eshopu: 0, rozpadu: 0 });
    assert.equal((await sql`SELECT posledni_at FROM obchod_dorovnani_beh WHERE id = 1`)[0].posledni_at, null);
  });

  test('nesledovaná objednávka: po 2 minutách ji tik začne sledovat a rezervuje, puls je v pořádku', async () => {
    const stara = await objednavka(f.E, [[f.sku, 2]], { predMin: 5 });
    const cerstva = await objednavka(f.E, [[f.sku, 1]], { predMin: 0 });
    const v = await tik();
    assert.equal(v.eshopu, 2);
    assert.ok(v.sledovano >= 1);
    assert.deepEqual([...(await rez(stara.id))].map((x) => [x.stav, x.mnozstvi]), [['aktivni', 2]]);
    assert.equal((await so(stara.id)).zdroj, 'dorovnani');
    assert.equal(await so(cerstva.id), undefined, 'mladší než 2 minuty počká');
    const [b] = await sql`SELECT posledni_at, posledni_ok_at, posledni_chyba FROM obchod_dorovnani_beh WHERE id = 1`;
    assert.ok(b.posledni_at && b.posledni_ok_at);
    assert.equal(b.posledni_chyba, '');
    f.stara = stara;
    await sql`UPDATE shop_orders SET created_at = now() - interval '5 minutes' WHERE id = ${cerstva.id}`;
    f.cerstva = cerstva;
  });

  test('změna stavu a smazání: tik srovná a kandidát se sám vyřadí', async () => {
    await sql`UPDATE shop_orders SET status = ${S.STAV_STORNOVANA} WHERE id = ${f.stara.id}`;
    await tik();
    assert.deepEqual([...(await rez(f.stara.id))].map((x) => [x.stav, x.uvolneno_duvod]), [['uvolnena', 'storno']]);
    assert.equal((await so(f.stara.id)).videny_stav, S.STAV_STORNOVANA);

    // Čerstvá má teď vznik před 5 minutami: tik ji začne sledovat. Pak se smaže.
    await tik();
    assert.ok(await so(f.cerstva.id), 'starší objednávka je sledovaná');
    await sql`DELETE FROM shop_orders WHERE id = ${f.cerstva.id}`;
    await tik();
    assert.equal((await so(f.cerstva.id)).videny_stav, S.STAV_SMAZANA);
    const v = await tik();
    assert.equal(v.srovnano, 0, 'nic dalšího ke srovnání');
  });

  test('lhůta převodu uvolní kus, zaplacení ho vrátí', async () => {
    const o = await objednavka(f.E, [[f.sku, 1]], { predMin: 8 * 24 * 60 });
    await tik();
    assert.ok([...(await rez(o.id))].every((x) => x.stav === 'uvolnena'), 'po lhůtě nic nedrží');
    assert.equal((await so(o.id)).uvolneno_lhutou, true);
    assert.equal((await tik()).srovnano, 0, 'nezaplacená po lhůtě se každou minutu neopakuje');
    await sql`UPDATE shop_orders SET paid_at = now() WHERE id = ${o.id}`;
    await tik();
    assert.deepEqual([...(await rez(o.id))].map((x) => x.stav), ['aktivni']);
    assert.equal((await so(o.id)).uvolneno_lhutou, false);
  });

  test('selhání objednávky: tik pokračuje, po třetím pokusu problém, po úspěchu vyřešen', async () => {
    const o = await objednavka(f.E, [[f.sku, 1]], { predMin: 5 });
    const dobra = await objednavka(f.E, [[f.sku, 1]], { predMin: 5 });
    const jmeno = `test_dor_${r}`;
    await sql.unsafe(`CREATE FUNCTION ${jmeno}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'testovací chyba'; END $$`);
    await sql.unsafe(`CREATE TRIGGER ${jmeno} BEFORE INSERT OR UPDATE ON sklad_rezervace
      FOR EACH ROW WHEN (NEW.order_id = '${o.id}') EXECUTE FUNCTION ${jmeno}()`);
    try {
      for (let i = 1; i <= 3; i++) {
        const v = await tik();
        assert.ok(v.selhalo.includes(o.id), `pokus ${i}`);
        if (i === 1) assert.ok(await so(dobra.id), 'ostatní objednávka se srovnala');
        const p = await problem('dorovnani-selhalo', `obj:${o.id}`);
        assert.equal(Boolean(p && !p.vyresen_at), i === 3, `problém až po třetím pokusu (${i})`);
        const [b] = await sql`SELECT posledni_chyba FROM obchod_dorovnani_beh WHERE id = 1`;
        assert.match(b.posledni_chyba, /nepodařilo srovnat/);
      }
      const p = await problem('dorovnani-selhalo', `obj:${o.id}`);
      assert.equal(p.push, true, 'ostrý režim posílá push');
      assert.doesNotMatch(p.text, /@example/, 'text bez e-mailu zákazníka');
    } finally {
      await sql.unsafe(`DROP TRIGGER ${jmeno} ON sklad_rezervace`);
      await sql.unsafe(`DROP FUNCTION ${jmeno}()`);
    }
    await tik();
    assert.deepEqual([...(await rez(o.id))].map((x) => x.stav), ['aktivni']);
    assert.ok((await problem('dorovnani-selhalo', `obj:${o.id}`)).vyresen_at, 'po úspěchu vyřešen');
    assert.equal((await sql`SELECT posledni_chyba FROM obchod_dorovnani_beh WHERE id = 1`)[0].posledni_chyba, '');
  });

  test('katalog: objednávka mimo pokladnu a nesouhlasný součet, který se po opravě vyřeší sám', async () => {
    const mimo = await objednavka(f.K, [['SADA', 1]], { predMin: 5 });
    const cerstva = await objednavka(f.K, [['SADA', 1]], { predMin: 0 });
    const zPokladny = await objednavka(f.K, [['SADA', 1]], { predMin: 5, celkem: 1100 });
    await sql`
      INSERT INTO pokladna_objednavky (shop_id, klic, otisk, order_id, celkem)
      VALUES (${f.K}, ${`dor-${r}-1`}, ${'a'.repeat(64)}, ${zPokladny.id}, 1000)`;
    await tik();
    const p = await problem('objednavka-mimo-pokladnu', `obj:${mimo.id}`);
    assert.ok(p && p.push, 'mimo pokladnu s pushem');
    assert.equal(await problem('objednavka-mimo-pokladnu', `obj:${cerstva.id}`), undefined, 'mladší než 2 minuty počká');
    assert.equal(await problem('objednavka-mimo-pokladnu', `obj:${zPokladny.id}`), undefined);
    const s = await problem('soucet-nesouhlasi', `obj:${zPokladny.id}`);
    assert.ok(s && !s.vyresen_at && s.push);
    assert.match(s.text, /1100 Kč.*1000 Kč/);

    await sql`UPDATE obchod_problemy SET vyresen_at = now(), jak_vyreseno = 'rucne' WHERE id = ${p.id}`;
    await tik();
    assert.equal((await sql`SELECT count(*)::int AS n FROM obchod_problemy WHERE druh = 'objednavka-mimo-pokladnu' AND predmet = ${`obj:${mimo.id}`}`)[0].n,
      1, 'vyřešený problém mimo pokladnu znovu nevznikne');

    await sql`UPDATE shop_orders SET total_price = 1000 WHERE id = ${zPokladny.id}`;
    await tik();
    const s2 = await problem('soucet-nesouhlasi', `obj:${zPokladny.id}`);
    assert.ok(s2.vyresen_at);
    assert.equal(s2.jak_vyreseno, 'automaticky');
  });

  test('denní kontrola: až od 3:30, jednou za den, opraví stav a nahlásí porušené invarianty', async () => {
    await sql`UPDATE obchod_dorovnani_beh SET denni_kontrola_den = NULL WHERE id = 1`;
    const den = '2031-03-11';
    f.denniDatum = den;
    const volby = { jenEshopy: [f.E], uklid: async () => { f.uklizeno = true; return 0; } };
    assert.equal(await denniKontrola(sql, tichy, { ...volby, ted: new Date(`${den}T03:29:00+01:00`) }), null, 'před 3:30 ne');

    // Uzavřená objednávka s otevřenou rezervací: srovnání ji zavře.
    await sql`UPDATE sklad_rezervace SET stav = 'aktivni', uvolneno_duvod = NULL WHERE order_id = ${f.stara.id}`;
    // Vratka bez pohybu: to srovnání neopraví, nahlásí se.
    const o = await objednavka(f.E, [[f.sku, 1]], { predMin: 5 });
    await tik();
    await sql`UPDATE shop_orders SET status = ${S.STAV_VYRIZENA} WHERE id = ${o.id}`;
    await tik();
    assert.deepEqual([...(await rez(o.id))].map((x) => x.stav), ['vydana']);
    await sql`UPDATE sklad_rezervace SET vraceno = 1 WHERE order_id = ${o.id}`;

    const v = await denniKontrola(sql, tichy, { ...volby, ted: new Date(`${den}T03:31:00+01:00`) });
    assert.equal(v.datum, den);
    assert.ok(v.srovnano >= 2);
    assert.deepEqual([...(await rez(f.stara.id))].map((x) => x.stav), ['uvolnena'], 'uzavřenou objednávku srovnání opravilo');
    assert.equal(v.poruseni.otevreneUUzavrenych, 0);
    assert.equal(v.poruseni.vratkyNesedi, 1);
    assert.equal(f.uklizeno, true, 'úklid fotek proběhl');
    const p = await problem('invarianty', `den:${den}`);
    assert.ok(p && p.push);
    assert.match(p.text, /vratky nesedí/);
    assert.equal(await denniKontrola(sql, tichy, { ...volby, ted: new Date(`${den}T04:00:00+01:00`) }), null, 'podruhé týž den ne');

    await sql`UPDATE sklad_rezervace SET vraceno = 0 WHERE order_id = ${o.id}`;
    assert.deepEqual(Object.values(await invarianty(sql, { jenEshopy: [f.E] })).filter((x) => x > 0), [], 'po opravě vše v pořádku');
  });

  test('souhrn v 9:00: převod přes 3 dny jednou za den lidem se skladem', async () => {
    await sql`UPDATE obchod_dorovnani_beh SET souhrn_den = NULL WHERE id = 1`;
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_active)
      VALUES (${`dor-${r}@example.invalid`}, 'x', 'Dor', ${r}, TRUE) RETURNING id`;
    uklid.users.push(u.id);
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, 'obchod.sklad', TRUE)`;
    await sql`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (${u.id}, ${`https://push.example.invalid/dor/${r}`}, 'p', 'a')`;
    const o = await objednavka(f.E, [[f.sku, 1]], { predMin: 4 * 24 * 60 });
    await tik();
    assert.deepEqual([...(await rez(o.id))].map((x) => x.stav), ['aktivni']);

    const poslane = [];
    const push = async (uid, payload) => { if (uid === u.id) poslane.push(payload); return { odeslano: true }; };
    const den = '2031-03-12';
    assert.equal(await souhrnNezaplacenych(sql, tichy, { jenEshopy: [f.E], sendPushToUser: push, ted: new Date(`${den}T08:59:00+01:00`) }), null);
    const v = await souhrnNezaplacenych(sql, tichy, { jenEshopy: [f.E], sendPushToUser: push, ted: new Date(`${den}T09:01:00+01:00`) });
    assert.equal(v.prevody, 1);
    assert.equal(poslane.length, 1);
    assert.match(poslane[0].body, /převodem nezaplaceno přes 3 dny: 1/);
    assert.doesNotMatch(poslane[0].body, /@/, 'bez údajů zákazníka');
    assert.equal(await souhrnNezaplacenych(sql, tichy, { jenEshopy: [f.E], sendPushToUser: push, ted: new Date(`${den}T10:00:00+01:00`) }), null,
      'podruhé týž den ne');
    assert.equal(poslane.length, 1);
  });
});
