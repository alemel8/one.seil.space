// Migrace 068 (nákupní doklady) poběží při startu nad živou databází, na
// které visí Toneráček. Hlídá se tu, co z ní dělá bezpečnou změnu:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu, hned za ním zámek příloh;
//  - jediné DROP je výměna CHECK attachments_jeden_vlastnik a nový CHECK
//    zná přesně vlastníky z ATTACHMENT_OWNERS (src/attachments.js);
//  - data zapisuje jen převzetí práv z Přijatých faktur, bez přepisu;
//  - jedna nabídka na poptávku, poptávku s nabídkou smazat nejde, stav
//    podle druhu, čísla VP a PN, druhý běh beze změny.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-068.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { ATTACHMENT_OWNERS } from '../src/attachments.js';

const OBSAH = readFileSync(new URL('../migrations/068_nakupni_doklady.sql', import.meta.url), 'utf8');
const VLASTNICI = Object.values(ATTACHMENT_OWNERS);

/** Příkazy bez komentářů, každý na jednom řádku. */
function prikazy() {
  const bezKomentaru = OBSAH.split('\n').map((radek) => radek.replace(/--.*$/, '')).join('\n');
  return bezKomentaru.split(';').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

test('lock_timeout nejvýš 2 s jako první příkaz, zámek příloh hned za ním', () => {
  const [prvni, druhy] = prikazy();
  const shoda = prvni.match(/^SET LOCAL lock_timeout = '(\d+)\s*(ms|s)?'$/i);
  assert.ok(shoda, `první příkaz nastavuje lock_timeout, ne: ${prvni.slice(0, 80)}`);
  const ms = Number(shoda[1]) * ((shoda[2] || 'ms').toLowerCase() === 's' ? 1000 : 1);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  assert.equal(druhy, 'LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE');
});

test('jen známé druhy příkazů, jediné DROP je výměna CHECK příloh', () => {
  const povolene = [
    /^SET LOCAL lock_timeout /i,
    /^LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE$/i,
    /^CREATE TABLE IF NOT EXISTS nakupni_doklady(_polozky|_udalosti)? \(/i,
    /^COMMENT ON COLUMN nakupni_doklady\.\w+ IS /i,
    /^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (nakupni_doklady(_polozky|_udalosti)?|attachments) \(/i,
    /^ALTER TABLE attachments ADD COLUMN IF NOT EXISTS nakupni_doklad_id TEXT REFERENCES nakupni_doklady\(id\) ON DELETE CASCADE$/i,
    /^ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_jeden_vlastnik$/i,
    /^ALTER TABLE attachments ADD CONSTRAINT attachments_jeden_vlastnik CHECK \(/i,
    /^INSERT INTO user_access \(/i,
  ];
  for (const p of prikazy()) {
    assert.ok(povolene.some((vzor) => vzor.test(p)), `nečekaný příkaz: ${p.slice(0, 120)}`);
    assert.doesNotMatch(p, /\bALTER TABLE (shops|shop_orders|crm_companies|crm_contacts|users|poptavky|nabidky)\b/i, `cizí tabulky se nemění: ${p.slice(0, 100)}`);
    if (/DROP CONSTRAINT IF EXISTS attachments_jeden_vlastnik/i.test(p)) continue;
    const bezCizichKlicu = p.replace(/ON DELETE (SET NULL|CASCADE|RESTRICT)/gi, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(DROP|TRUNCATE|UPDATE|DELETE|RENAME)\b|ALTER COLUMN|SET DEFAULT|DO UPDATE/i,
      `nic nemaže ani nepřepisuje: ${p.slice(0, 100)}`);
  }
});

test('nový CHECK příloh zná přesně vlastníky z ATTACHMENT_OWNERS; sloupec vzniká před výměnou', () => {
  const vse = prikazy();
  const i = vse.findIndex((p) => /ADD CONSTRAINT attachments_jeden_vlastnik/i.test(p));
  assert.match(vse[i - 1], /^ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_jeden_vlastnik$/i, 'DROP hned před ADD');
  const vCheck = [...vse[i].matchAll(/\((\w+) IS NOT NULL\)::int/g)].map((m) => m[1]);
  assert.deepEqual([...vCheck].sort(), [...VLASTNICI].sort());
  assert.match(vse[i], /= 1 \)$/, 'právě jeden vlastník');
  const sloupec = vse.findIndex((p) => /ADD COLUMN IF NOT EXISTS nakupni_doklad_id/i.test(p));
  assert.ok(sloupec >= 0 && sloupec < i, 'attachments.nakupni_doklad_id vzniká před výměnou CHECK');
});

test('data zapisuje jen převzetí práv Přijatých faktur, bez přepisu', () => {
  const zapisy = prikazy().filter((p) => /^INSERT\b/i.test(p));
  assert.equal(zapisy.length, 2);
  for (const [i, klic] of ['vydane-poptavky', 'prijate-nabidky'].entries()) {
    assert.match(zapisy[i], new RegExp(`^INSERT INTO user_access \\(user_id, access_key, allowed, updated_at\\) SELECT user_id, 'ucetnictvi\\.${klic}', allowed, NOW\\(\\) FROM user_access WHERE access_key = 'ucetnictvi\\.prijate-faktury' ON CONFLICT \\(user_id, access_key\\) DO NOTHING$`));
  }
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

const r = `m68${Date.now().toString(36)}`;

/** Vloží řádek v savepointu; vrátí 'projde', nebo kód chyby Postgresu. */
async function pokus(tx, dotaz) {
  try {
    await tx.savepoint((sp) => dotaz(sp));
    return 'projde';
  } catch (e) {
    if (!e.code) throw e;
    return e.code;
  }
}

const doklad = (tx, pripona, sloupce = {}) => tx`
  INSERT INTO nakupni_doklady ${tx({ id: `${r}${pripona}`, druh: 'vydana_poptavka', cislo: `T${r}${pripona}`, stav: 'rozpracovana', ...sloupce })}`;

test('jde spustit dvakrát a CHECK příloh v databázi zná všech osm vlastníků', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const kontroly = await tx`
    SELECT pg_get_constraintdef(c.oid) AS definice FROM pg_constraint c
     WHERE c.conname = 'attachments_jeden_vlastnik' AND c.conrelid = 'attachments'::regclass`;
  assert.equal(kontroly.length, 1);
  assert.equal(VLASTNICI.length, 8);
  for (const sloupec of VLASTNICI) assert.match(kontroly[0].definice, new RegExp(`\\b${sloupec}\\b`), sloupec);
}));

test('příloha patří právě jednomu vlastníkovi, i nákupnímu dokladu; smazání dokladu vezme řádky příloh', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await doklad(tx, 'a');
  const priloha = (radek) => pokus(tx, (sp) => sp`INSERT INTO attachments ${sp({ path: `${r}-${Math.random()}.pdf`, ...radek })}`);
  assert.equal(await priloha({ nakupni_doklad_id: `${r}a` }), 'projde');
  assert.equal(await priloha({}), '23514', 'bez vlastníka');
  assert.equal(await priloha({ nakupni_doklad_id: `${r}a`, poptavka_id: `${r}-cizi` }), '23514', 'dva vlastníci');
  await tx`DELETE FROM nakupni_doklady WHERE id = ${`${r}a`}`;
  assert.equal((await tx`SELECT COUNT(*)::int AS n FROM attachments WHERE nakupni_doklad_id = ${`${r}a`}`)[0].n, 0);
}));

test('stav podle druhu, navázání jen u nabídky, jedna nabídka na poptávku, poptávku s nabídkou smazat nejde', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await doklad(tx, 'p');
  const zkus = (pripona, sloupce) => pokus(tx, (sp) => doklad(sp, pripona, sloupce));
  assert.equal(await zkus('x1', { stav: 'nova' }), '23514', 'poptávka nemá stav Nová');
  assert.equal(await zkus('x2', { druh: 'prijata_nabidka', stav: 'odeslana' }), '23514', 'nabídka nemá stav Odeslaná');
  assert.equal(await zkus('x3', { druh: 'jiny' }), '23514', 'neznámý druh');
  assert.equal(await zkus('x4', { mena: 'eur' }), '23514', 'měna tři velká písmena');
  assert.equal(await zkus('x5', { predchozi_id: `${r}p` }), '23514', 'poptávka nenavazuje');
  assert.equal(await zkus('n1', { druh: 'prijata_nabidka', stav: 'nova', predchozi_id: `${r}p` }), 'projde');
  assert.equal(await zkus('n2', { druh: 'prijata_nabidka', stav: 'nova', predchozi_id: `${r}p` }), '23505', 'druhá nabídka k téže poptávce');
  assert.equal(await zkus('n3', { druh: 'prijata_nabidka', stav: 'nova' }), 'projde', 'nabídka bez poptávky');
  assert.equal(await zkus('n4', { druh: 'prijata_nabidka', stav: 'nova', cislo: `T${r}n3` }), '23505', 'číslo je jedinečné');

  assert.equal(await pokus(tx, (sp) => sp`DELETE FROM nakupni_doklady WHERE id = ${`${r}p`}`), '23503', 'poptávku drží nabídka (ON DELETE RESTRICT)');
  await tx`INSERT INTO nakupni_doklady_polozky (doklad_id, nazev, pocet) VALUES (${`${r}n1`}, 'Merino', 2.5)`;
  assert.equal(await pokus(tx, (sp) => sp`INSERT INTO nakupni_doklady_polozky (doklad_id, nazev, pocet) VALUES (${`${r}n1`}, 'Nic', 0)`), '23514');
  for (const druh of ['zalozen', 'uprava', 'stav', 'navazani', 'priloha']) {
    await tx`INSERT INTO nakupni_doklady_udalosti (doklad_id, druh) VALUES (${`${r}n1`}, ${druh})`;
  }
  assert.equal(await pokus(tx, (sp) => sp`INSERT INTO nakupni_doklady_udalosti (doklad_id, druh) VALUES (${`${r}n1`}, 'jine')`), '23514');
  await tx`DELETE FROM nakupni_doklady WHERE id = ${`${r}n1`}`;
  const [{ radky, udalosti }] = await tx`
    SELECT (SELECT COUNT(*)::int FROM nakupni_doklady_polozky WHERE doklad_id = ${`${r}n1`}) AS radky,
           (SELECT COUNT(*)::int FROM nakupni_doklady_udalosti WHERE doklad_id = ${`${r}n1`}) AS udalosti`;
  assert.deepEqual({ radky, udalosti }, { radky: 0, udalosti: 0 });
  assert.equal(await pokus(tx, (sp) => sp`DELETE FROM nakupni_doklady WHERE id = ${`${r}p`}`), 'projde', 'bez nabídky poptávka jde smazat');
}));

test('čísla vydaných poptávek a přijatých nabídek z ročních řad VP a PN', volby, () => vTransakci(async (tx) => {
  await tx`DELETE FROM interni_rady WHERE druh IN ('VP', 'PN') AND rok = 41`;
  const [a] = await tx`SELECT dalsi_interni_cislo('VP', DATE '2041-03-01') AS c`;
  const [b] = await tx`SELECT dalsi_interni_cislo('VP', DATE '2041-12-31') AS c`;
  const [c] = await tx`SELECT dalsi_interni_cislo('PN', DATE '2041-05-01') AS c`;
  assert.deepEqual([a.c, b.c, c.c], ['VP41-0001', 'VP41-0002', 'PN41-0001']);
}));

test('práva Vydané poptávky a Přijaté nabídky převezmou uložené hodnoty Přijatých faktur; uložené se nepřepíše', volby, () => vTransakci(async (tx) => {
  const uzivatel = async (pripona) => (await tx`
    INSERT INTO users (email, password_hash) VALUES (${`${r}${pripona}@example.invalid`}, 'x') RETURNING id`)[0].id;
  const ano = await uzivatel('a');
  const ne = await uzivatel('n');
  const bez = await uzivatel('b');
  const ulozeny = await uzivatel('u');
  await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ano}, 'ucetnictvi.prijate-faktury', TRUE),
           (${ne}, 'ucetnictvi.prijate-faktury', FALSE), (${ulozeny}, 'ucetnictvi.prijate-faktury', TRUE),
           (${ulozeny}, 'ucetnictvi.prijate-nabidky', FALSE)`;
  await tx`DELETE FROM user_access WHERE user_id IN ${tx([ano, ne, bez])} AND access_key IN ('ucetnictvi.vydane-poptavky', 'ucetnictvi.prijate-nabidky')`;

  await tx.unsafe(OBSAH);

  const radky = await tx`
    SELECT user_id, access_key, allowed FROM user_access
     WHERE access_key IN ('ucetnictvi.vydane-poptavky', 'ucetnictvi.prijate-nabidky') AND user_id IN ${tx([ano, ne, bez, ulozeny])}`;
  const podle = Object.fromEntries(radky.map((x) => [`${x.user_id}|${x.access_key}`, x.allowed]));
  for (const klic of ['ucetnictvi.vydane-poptavky', 'ucetnictvi.prijate-nabidky']) {
    assert.equal(podle[`${ano}|${klic}`], true, `${klic}: s Přijatými fakturami`);
    assert.equal(podle[`${ne}|${klic}`], false, `${klic}: komu je správce vzal, ten nákup taky nevidí`);
    assert.equal(`${bez}|${klic}` in podle, false, `${klic}: bez uloženého řádku zůstane výchozí hodnota katalogu`);
  }
  assert.equal(podle[`${ulozeny}|ucetnictvi.prijate-nabidky`], false, 'uložený řádek se nepřepíše');
  assert.equal(podle[`${ulozeny}|ucetnictvi.vydane-poptavky`], true);
}));
