// Migrace 063 poběží při startu nad živou databází. Hlídá se tu, že jen
// přidělí podpráva hromadného mazání faktur: jednateli (aktivní správce
// s aktivním úvazkem Jednatel nebo pozicí CEO či jednatel), bez přepisu
// uloženého práva a ne správci s vypnutým seznamem.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-063.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

const OBSAH = readFileSync(new URL('../migrations/063_hromadne_mazani_faktur.sql', import.meta.url), 'utf8');
const PRAVA = ['ucetnictvi.vydane-faktury-mazani', 'ucetnictvi.prijate-faktury-mazani'];

/** Příkazy bez komentářů, každý na jednom řádku. */
function prikazy() {
  return OBSAH
    .split('\n').map((radek) => radek.replace(/--.*$/, '')).join('\n')
    .split(';').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

test('lock_timeout a jediný INSERT do user_access bez přepisu', () => {
  const vse = prikazy();
  assert.equal(vse.length, 2, vse.join(' | '));
  assert.match(vse[0], /^SET LOCAL lock_timeout = '2s'$/);
  assert.match(vse[1], /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\) /);
  assert.match(vse[1], /ON CONFLICT \(user_id, access_key\) DO NOTHING$/);
  assert.doesNotMatch(vse[1], /\b(UPDATE|DELETE|TRUNCATE|DROP|ALTER)\b|DO UPDATE/i);
});

const DATABASE_URL = process.env.DATABASE_URL || '';
const volby = { skip: !DATABASE_URL && 'bez DATABASE_URL' };
const ZRUSIT = new Error('rollback');

async function vTransakci(telo) {
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(DATABASE_URL).hostname), 'jen lokální databáze');
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await sql.begin(async (tx) => { await telo(tx); throw ZRUSIT; });
  } catch (e) {
    if (e !== ZRUSIT) throw e;
  } finally {
    await sql.end();
  }
}

const r = `m63${Date.now().toString(36)}`;

test('práva dostane jen aktivní správce-jednatel; uložené právo ani vypnutý seznam se nepřepíší', volby, () => vTransakci(async (tx) => {
  let n = 0;
  const uzivatel = async ({ admin = true, aktivni = true, uvazek = null, pozice = '', skoncil = null, uvazekAktivni = true } = {}) => {
    const [{ id }] = await tx`
      INSERT INTO users (email, password_hash, is_active, is_admin)
      VALUES (${`${r}${++n}@example.invalid`}, 'x', ${aktivni}, ${admin}) RETURNING id`;
    if (uvazek) {
      await tx`
        INSERT INTO hr_employments (id, user_id, kind, position, ended_on, active)
        VALUES (${`${r}e${n}`}, ${id}, ${uvazek}, ${pozice}, ${skoncil}, ${uvazekAktivni})`;
    }
    return id;
  };
  const jednatel = await uzivatel({ uvazek: 'jednatel' });
  const ceo = await uzivatel({ uvazek: 'hpp', pozice: 'CEO' });
  const programator = await uzivatel({ uvazek: 'hpp', pozice: 'Vedoucí procesů' });
  const spravceBezUvazku = await uzivatel();
  const clenJednatel = await uzivatel({ admin: false, uvazek: 'jednatel' });
  const neaktivni = await uzivatel({ aktivni: false, uvazek: 'jednatel' });
  const bivaly = await uzivatel({ uvazek: 'jednatel', skoncil: '2020-01-01' });
  const vypnutyUvazek = await uzivatel({ uvazek: 'jednatel', uvazekAktivni: false });
  const odebrany = await uzivatel({ uvazek: 'jednatel' });
  await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${odebrany}, 'ucetnictvi.vydane-faktury-mazani', FALSE)`;
  const bezPrijatych = await uzivatel({ uvazek: 'jednatel' });
  await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${bezPrijatych}, 'ucetnictvi.prijate-faktury', FALSE)`;

  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);

  const radky = await tx`
    SELECT user_id, access_key, allowed FROM user_access
     WHERE access_key IN ${tx(PRAVA)}
       AND user_id IN ${tx([jednatel, ceo, programator, spravceBezUvazku, clenJednatel, neaktivni, bivaly, vypnutyUvazek, odebrany, bezPrijatych])}`;
  const ma = (id, klic) => radky.find((x) => x.user_id === id && x.access_key === klic)?.allowed ?? null;
  for (const klic of PRAVA) {
    assert.equal(ma(jednatel, klic), true, `jednatel: ${klic}`);
    assert.equal(ma(ceo, klic), true, `CEO: ${klic}`);
    for (const [nazev, id] of Object.entries({ programator, spravceBezUvazku, clenJednatel, neaktivni, bivaly, vypnutyUvazek })) {
      assert.equal(ma(id, klic), null, `${nazev}: ${klic}`);
    }
  }
  assert.equal(ma(odebrany, 'ucetnictvi.vydane-faktury-mazani'), false, 'uložené odebrání zůstane');
  assert.equal(ma(odebrany, 'ucetnictvi.prijate-faktury-mazani'), true);
  assert.equal(ma(bezPrijatych, 'ucetnictvi.prijate-faktury-mazani'), null, 'bez seznamu přijatých');
  assert.equal(ma(bezPrijatych, 'ucetnictvi.vydane-faktury-mazani'), true);
}));
