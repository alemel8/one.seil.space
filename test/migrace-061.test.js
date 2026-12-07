// Migrace 061 poběží při startu nad živou databází, na které visí Toneráček.
// Hlídá se tu, co z ní dělá bezpečnou změnu, aby to pozdější úprava souboru
// nerozbila potichu:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu;
//  - shops ani shop_orders nemění;
//  - jediné DROP je výměna CHECK druhů historie poptávky a hned za ním
//    stojí ADD se všemi dosavadními druhy a novým „vyrizuje“;
//  - data zapisuje jen seed práva Všechny systémy pro aktivní správce
//    s Poptávkami, ON CONFLICT DO NOTHING: uložené právo nepřepíše.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-061.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

const OBSAH = readFileSync(new URL('../migrations/061_poptavky_systemy.sql', import.meta.url), 'utf8');
const DRUHY = ['prijata', 'stav', 'nabidka', 'objednavka', 'kontakt', 'upozorneni', 'vyrizuje'];

/** Příkazy bez komentářů, každý na jednom řádku. */
function prikazy() {
  return OBSAH
    .split('\n').map((radek) => radek.replace(/--.*$/, '')).join('\n')
    .split(';').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

test('lock_timeout nejvýš 2 s od prvního příkazu', () => {
  const [prvni] = prikazy();
  const shoda = prvni.match(/^SET LOCAL lock_timeout = '(\d+)\s*(ms|s)?'$/i);
  assert.ok(shoda, `první příkaz nastavuje lock_timeout, ne: ${prvni.slice(0, 80)}`);
  const ms = Number(shoda[1]) * ((shoda[2] || 'ms').toLowerCase() === 's' ? 1000 : 1);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
});

test('jen známé druhy příkazů, shops ani shop_orders se nemění', () => {
  const povolene = [
    /^SET LOCAL lock_timeout /i,
    /^ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS vyrizuje INTEGER REFERENCES users\(id\) ON DELETE SET NULL$/i,
    /^COMMENT ON COLUMN shop_poptavky\.vyrizuje IS /i,
    /^CREATE INDEX IF NOT EXISTS poptavky_vyrizuje_idx ON poptavky \(vyrizuje\) WHERE vyrizuje IS NOT NULL$/i,
    /^ALTER TABLE poptavky_udalosti DROP CONSTRAINT IF EXISTS poptavky_udalosti_druh_check$/i,
    /^ALTER TABLE poptavky_udalosti ADD CONSTRAINT poptavky_udalosti_druh_check CHECK \(/i,
    /^INSERT INTO user_access \(/i,
  ];
  for (const p of prikazy()) {
    assert.ok(povolene.some((vzor) => vzor.test(p)), `nečekaný příkaz: ${p.slice(0, 100)}`);
    assert.doesNotMatch(p, /\b(shops|shop_orders)\b/i, 'shops a shop_orders čte každý požadavek Toneráčku');
    const bezCizichKlicu = p.replace(/ON DELETE SET NULL/gi, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(TRUNCATE|UPDATE|DELETE|RENAME)\b|ALTER COLUMN|SET DEFAULT|DO UPDATE/i,
      `nic nemaže ani nepřepisuje: ${p.slice(0, 100)}`);
  }
});

test('jediné DROP je CHECK druhů historie a hned za ním ADD se všemi druhy', () => {
  const vse = prikazy();
  const dropy = vse.map((p, i) => [p, i]).filter(([p]) => /\bDROP\b/i.test(p));
  assert.equal(dropy.length, 1, `DROP: ${dropy.map(([p]) => p).join(' | ')}`);
  const [[, i]] = dropy;
  const add = vse[i + 1];
  assert.match(add, /^ALTER TABLE poptavky_udalosti ADD CONSTRAINT poptavky_udalosti_druh_check CHECK \(druh IN \(/i);
  for (const druh of DRUHY) assert.match(add, new RegExp(`'${druh}'`), druh);
});

test('data zapisuje jen seed Všech systémů pro aktivní správce s Poptávkami, bez přepisu', () => {
  const zapisy = prikazy().filter((p) => /^INSERT\b/i.test(p));
  assert.equal(zapisy.length, 1);
  assert.match(zapisy[0], /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\) SELECT u\.id, 'ucetnictvi\.poptavky-vse', TRUE, NOW\(\) FROM users u WHERE u\.is_admin AND u\.is_active AND NOT EXISTS \(SELECT 1 FROM user_access a WHERE a\.user_id = u\.id AND a\.access_key = 'ucetnictvi\.poptavky' AND NOT a\.allowed\) ON CONFLICT \(user_id, access_key\) DO NOTHING$/);
});

const DATABASE_URL = process.env.DATABASE_URL || '';
const volby = { skip: !DATABASE_URL && 'bez DATABASE_URL' };
const ZRUSIT = new Error('rollback');

async function vTransakci(telo) {
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(DATABASE_URL).hostname), 'jen lokální databáze');
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await sql.begin(async (tx) => {
      // Migrace 066 přidala druh „pletarky“ (rozeslání a odpovědi pletařek).
      // Starý CHECK z 061 by takové řádky odmítl; rollback na konci je vrátí.
      await tx`DELETE FROM poptavky_udalosti WHERE druh = 'pletarky'`;
      await telo(tx);
      throw ZRUSIT;
    });
  } catch (e) {
    if (e !== ZRUSIT) throw e;
  } finally {
    await sql.end();
  }
}

const r = `m61${Date.now().toString(36)}`;

test('jde spustit dvakrát a historie přijme nový druh i všechny dosavadní', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const kontroly = await tx`
    SELECT pg_get_constraintdef(c.oid) AS definice FROM pg_constraint c
     WHERE c.conrelid = 'poptavky_udalosti'::regclass AND c.contype = 'c'`;
  assert.equal(kontroly.length, 1, 'jediný CHECK, starý nezůstal vedle nového');
  for (const druh of DRUHY) assert.match(kontroly[0].definice, new RegExp(`'${druh}'`), druh);

  const id = `${r}a`;
  await tx`INSERT INTO poptavky (id, cislo) VALUES (${id}, ${`T${id}`})`;
  for (const druh of DRUHY) await tx`INSERT INTO poptavky_udalosti (poptavka_id, druh) VALUES (${id}, ${druh})`;
  await assert.rejects(
    tx.savepoint((sp) => sp`INSERT INTO poptavky_udalosti (poptavka_id, druh) VALUES (${id}, 'neznamy')`),
    (e) => e.code === '23514',
  );
}));

test('člověk systému: smazání uživatele ho jen vynuluje', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const [u] = await tx`INSERT INTO users (email, password_hash) VALUES (${`${r}u@example.invalid`}, 'x') RETURNING id`;
  const [s] = await tx`INSERT INTO shops (slug, name, url, active) VALUES (${`${r}-s`}, ${`Shop ${r}`}, '', FALSE) RETURNING id`;
  await tx`INSERT INTO shop_poptavky (shop_id, vyrizuje) VALUES (${s.id}, ${u.id})`;
  await tx`DELETE FROM users WHERE id = ${u.id}`;
  const [radek] = await tx`SELECT vyrizuje FROM shop_poptavky WHERE shop_id = ${s.id}`;
  assert.equal(radek.vyrizuje, null, 'nastavení systému zůstane, jen bez člověka');
}));

test('Všechny systémy dostanou aktivní správci s Poptávkami; uložené právo se nepřepíše', volby, () => vTransakci(async (tx) => {
  const uzivatel = async (pripona, { admin, aktivni = true }) => (await tx`
    INSERT INTO users (email, password_hash, is_active, is_admin)
    VALUES (${`${r}${pripona}@example.invalid`}, 'x', ${aktivni}, ${admin}) RETURNING id`)[0].id;
  const spravce = await uzivatel('s', { admin: true });
  const odebrany = await uzivatel('o', { admin: true });
  await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${odebrany}, 'ucetnictvi.poptavky-vse', FALSE)`;
  const neaktivni = await uzivatel('n', { admin: true, aktivni: false });
  const clen = await uzivatel('c', { admin: false });
  const bezPoptavek = await uzivatel('b', { admin: true });
  await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${bezPoptavek}, 'ucetnictvi.poptavky', FALSE)`;
  const sPoptavkami = await uzivatel('p', { admin: true });
  await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${sPoptavkami}, 'ucetnictvi.poptavky', TRUE)`;

  await tx.unsafe(OBSAH);

  const radky = await tx`
    SELECT user_id, allowed FROM user_access
     WHERE access_key = 'ucetnictvi.poptavky-vse' AND user_id IN ${tx([spravce, odebrany, neaktivni, clen, bezPoptavek, sPoptavkami])}`;
  const podle = Object.fromEntries(radky.map((x) => [x.user_id, x.allowed]));
  assert.equal(podle[spravce], true, 'aktivní správce');
  assert.equal(podle[odebrany], false, 'komu ho někdo vzal, tomu zůstane vzaté');
  assert.equal(neaktivni in podle, false, 'neaktivní správce ne');
  assert.equal(clen in podle, false, 'člen týmu bez role správce ne');
  assert.equal(bezPoptavek in podle, false, 'správce s vypnutými Poptávkami ne');
  assert.equal(podle[sPoptavkami], true, 'správce s uloženými Poptávkami ano');
}));
