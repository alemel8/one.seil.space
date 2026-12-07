// Migrace 058 poběží při startu nad živou databází, na které visí Toneráček.
// Hlídá se tu, co z ní dělá bezpečnou změnu, aby to pozdější úprava souboru
// nerozbila potichu:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a zámky příloh a předvoleb
//    push dřív, než cizí klíče zamknou tabulky Toneráčku;
//  - shops ani shop_orders nemění, jen na ně odkazuje cizími klíči;
//  - jediné DROP je výměna CHECK attachments_jeden_vlastnik a hned za ním
//    stojí ADD se všemi dosavadními vlastníky a poptávkou;
//  - data zapisuje jen výchozí nastavení Dílny a práva, obojí
//    ON CONFLICT DO NOTHING: nic nepřepisuje ani nemaže.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-058.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

const OBSAH = readFileSync(new URL('../migrations/058_poptavky.sql', import.meta.url), 'utf8');
const VLASTNICI = ['work_report_id', 'payroll_run_id', 'payroll_item_id', 'document_id', 'task_id', 'poptavka_id'];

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

test('zámky, na které se dá čekat, dřív než cizí klíče na tabulky Toneráčku', () => {
  // CREATE TABLE poptavky drží zámky shops, shop_orders, users a CRM až do
  // konce migrace: čekání na přílohy nebo předvolby push až po něm by po
  // celou dobu zdržovalo zápisy Toneráčku.
  const vse = prikazy();
  const prvniTabulka = vse.findIndex((p) => /^CREATE TABLE/i.test(p));
  assert.ok(prvniTabulka > 0);
  assert.equal(vse[1], 'LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE', 'zámek příloh hned za lock_timeout');
  const predvolby = vse.findIndex((p) => /^ALTER TABLE user_notification_prefs\b/i.test(p));
  assert.ok(predvolby > 0 && predvolby < prvniTabulka, 'předvolby push dřív než první CREATE TABLE');
  for (const p of vse.slice(prvniTabulka)) {
    assert.doesNotMatch(p, /^(LOCK TABLE|ALTER TABLE user_notification_prefs)\b/i, `po CREATE TABLE už žádné další čekání: ${p.slice(0, 80)}`);
  }
});

test('jen známé druhy příkazů, shops ani shop_orders se nemění', () => {
  const povolene = [
    /^SET LOCAL lock_timeout /i,
    /^LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE$/i,
    /^CREATE TABLE IF NOT EXISTS (poptavky|poptavky_polozky|poptavky_udalosti|shop_poptavky) \(/i,
    /^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (poptavky|poptavky_polozky|poptavky_udalosti|attachments) /i,
    /^COMMENT ON COLUMN (poptavky|shop_poptavky)\.\w+ IS /i,
    /^ALTER TABLE (attachments|user_notification_prefs) ADD COLUMN IF NOT EXISTS \w+ /i,
    /^ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_jeden_vlastnik$/i,
    /^ALTER TABLE attachments ADD CONSTRAINT attachments_jeden_vlastnik CHECK \(/i,
    /^INSERT INTO (shop_poptavky|user_access) \(/i,
  ];
  for (const p of prikazy()) {
    assert.ok(povolene.some((vzor) => vzor.test(p)), `nečekaný příkaz: ${p.slice(0, 100)}`);
    assert.doesNotMatch(p, /\bALTER TABLE (shops|shop_orders)\b/i, 'shops a shop_orders čte každý požadavek Toneráčku');
    // „ON DELETE CASCADE/SET NULL“ u cizích klíčů nových tabulek je v pořádku.
    const bezCizichKlicu = p.replace(/ON DELETE (CASCADE|SET NULL)/gi, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(TRUNCATE|UPDATE|DELETE|RENAME)\b|ALTER COLUMN|SET DEFAULT|DO UPDATE/i,
      `nic nemaže ani nepřepisuje: ${p.slice(0, 100)}`);
  }
});

test('jediné DROP je CHECK příloh a hned za ním ADD se všemi vlastníky', () => {
  const vse = prikazy();
  const dropy = vse.map((p, i) => [p, i]).filter(([p]) => /\bDROP\b/i.test(p));
  assert.equal(dropy.length, 1, `DROP: ${dropy.map(([p]) => p).join(' | ')}`);
  const [[, i]] = dropy;
  const add = vse[i + 1];
  assert.match(add, /^ALTER TABLE attachments ADD CONSTRAINT attachments_jeden_vlastnik CHECK \(/i);
  for (const sloupec of VLASTNICI) assert.match(add, new RegExp(`\\(${sloupec} IS NOT NULL\\)::int`), sloupec);
  assert.match(add, /= 1 \)$/, 'právě jeden vlastník');
  // Sloupec poptávky musí existovat dřív, než ho CHECK použije.
  const sloupec = vse.findIndex((p) => /ADD COLUMN IF NOT EXISTS poptavka_id/i.test(p));
  assert.ok(sloupec >= 0 && sloupec < i, 'attachments.poptavka_id vzniká před výměnou CHECK');
});

test('data zapisuje jen seed Dílny a práv, bez přepisu', () => {
  const zapisy = prikazy().filter((p) => /^INSERT\b/i.test(p));
  assert.equal(zapisy.length, 2);
  const [dilna, prava] = zapisy;
  assert.match(dilna, /^INSERT INTO shop_poptavky \(shop_id, vyrobni_kroky\) SELECT id, TRUE FROM shops WHERE slug = 'dilnavlnenka' ON CONFLICT \(shop_id\) DO NOTHING$/);
  assert.match(prava, /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\) SELECT user_id, 'ucetnictvi\.poptavky', allowed, NOW\(\) FROM user_access WHERE access_key = 'ucetnictvi\.objednavky' ON CONFLICT \(user_id, access_key\) DO NOTHING$/);
});

const DATABASE_URL = process.env.DATABASE_URL || '';
const volby = { skip: !DATABASE_URL && 'bez DATABASE_URL' };
const ZRUSIT = new Error('rollback');

async function vTransakci(telo) {
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(DATABASE_URL).hostname), 'jen lokální databáze');
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await sql.begin(async (tx) => {
      // Migrace 065 přidala sedmého vlastníka příloh (pletařka). Starý CHECK
      // z 058 by řádky s pletarka_id odmítl; rollback na konci je vrátí.
      const [sloupec] = await tx`
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'attachments' AND column_name = 'pletarka_id'`;
      if (sloupec) await tx`DELETE FROM attachments WHERE pletarka_id IS NOT NULL`;
      await telo(tx);
      throw ZRUSIT;
    });
  } catch (e) {
    if (e !== ZRUSIT) throw e;
  } finally {
    await sql.end();
  }
}

const r = `m58${Date.now().toString(36)}`;
const zalozPoptavku = async (tx, pripona) => {
  const id = `${r}${pripona}`;
  await tx`INSERT INTO poptavky (id, cislo) VALUES (${id}, ${`T${id}`})`;
  return id;
};

test('jde spustit dvakrát a CHECK příloh zná všech šest vlastníků', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const [{ definice }] = await tx`
    SELECT pg_get_constraintdef(c.oid) AS definice FROM pg_constraint c
     WHERE c.conname = 'attachments_jeden_vlastnik' AND c.conrelid = 'attachments'::regclass`;
  for (const sloupec of VLASTNICI) assert.match(definice, new RegExp(sloupec), sloupec);
}));

test('příloha patří právě jednomu vlastníkovi', volby, () => vTransakci(async (tx) => {
  const poptavka = await zalozPoptavku(tx, 'a');
  const pokus = async (radek) => {
    try {
      await tx.savepoint((sp) => sp`INSERT INTO attachments ${sp({ path: `${r}.png`, ...radek })}`);
      return 'projde';
    } catch (e) {
      if (e.code !== '23514' || e.constraint_name !== 'attachments_jeden_vlastnik') throw e;
      return 'odmítne';
    }
  };
  assert.equal(await pokus({ poptavka_id: poptavka }), 'projde');
  assert.equal(await pokus({}), 'odmítne', 'bez vlastníka');
  // CHECK se vyhodnotí dřív než cizí klíč, cizí id tedy stačí.
  assert.equal(await pokus({ poptavka_id: poptavka, document_id: `${r}-cizi` }), 'odmítne', 'dva vlastníci');
}));

test('smazání poptávky smaže řádky příloh, nabídky i historie', volby, () => vTransakci(async (tx) => {
  const poptavka = await zalozPoptavku(tx, 'b');
  const jina = await zalozPoptavku(tx, 'c');
  for (const id of [poptavka, jina]) {
    await tx`INSERT INTO attachments (path, poptavka_id) VALUES (${`${id}.png`}, ${id})`;
    await tx`INSERT INTO poptavky_polozky (poptavka_id, nazev) VALUES (${id}, 'Řádek')`;
    await tx`INSERT INTO poptavky_udalosti (poptavka_id, druh) VALUES (${id}, 'prijata')`;
  }
  await tx`DELETE FROM poptavky WHERE id = ${poptavka}`;
  const pocty = async (id) => (await tx`
    SELECT (SELECT COUNT(*) FROM attachments WHERE poptavka_id = ${id})::int AS prilohy,
           (SELECT COUNT(*) FROM poptavky_polozky WHERE poptavka_id = ${id})::int AS radky,
           (SELECT COUNT(*) FROM poptavky_udalosti WHERE poptavka_id = ${id})::int AS udalosti`)[0];
  assert.deepEqual({ ...(await pocty(poptavka)) }, { prilohy: 0, radky: 0, udalosti: 0 });
  assert.deepEqual({ ...(await pocty(jina)) }, { prilohy: 1, radky: 1, udalosti: 1 }, 'jiná poptávka zůstane');
}));

test('Poptávky dostane, kdo smí na Přijaté objednávky; uložené právo se nepřepíše', volby, () => vTransakci(async (tx) => {
  const uzivatel = async (pripona) => (await tx`
    INSERT INTO users (email, password_hash, is_active, is_admin)
    VALUES (${`${r}${pripona}@example.invalid`}, 'x', TRUE, FALSE) RETURNING id`)[0].id;
  const pravo = (id, klic, allowed) => tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${id}, ${klic}, ${allowed})`;
  const zakazany = await uzivatel('z');
  await pravo(zakazany, 'ucetnictvi.objednavky', false);
  const povoleny = await uzivatel('p');
  await pravo(povoleny, 'ucetnictvi.objednavky', true);
  const vlastni = await uzivatel('v');
  await pravo(vlastni, 'ucetnictvi.objednavky', false);
  await pravo(vlastni, 'ucetnictvi.poptavky', true);
  const bezRadku = await uzivatel('b');

  await tx.unsafe(OBSAH);

  const radky = await tx`
    SELECT user_id, allowed FROM user_access
     WHERE access_key = 'ucetnictvi.poptavky' AND user_id IN ${tx([zakazany, povoleny, vlastni, bezRadku])}`;
  const podle = Object.fromEntries(radky.map((x) => [x.user_id, x.allowed]));
  assert.equal(podle[zakazany], false, 'komu správce vzal objednávky, nevidí ani poptávky');
  assert.equal(podle[povoleny], true);
  assert.equal(podle[vlastni], true, 'uložené právo zůstane');
  assert.equal(bezRadku in podle, false, 'bez řádku u objednávek ani u poptávek (výchozí jako objednávky)');
}));

test('Dílna dostane výrobní kroky, uložená volba se nepřepíše', volby, () => vTransakci(async (tx) => {
  let [dilna] = await tx`SELECT id FROM shops WHERE slug = 'dilnavlnenka'`;
  if (!dilna) [dilna] = await tx`INSERT INTO shops (slug, name, url, active) VALUES ('dilnavlnenka', 'Dílna Vlněnka', '', FALSE) RETURNING id`;
  await tx`DELETE FROM shop_poptavky WHERE shop_id = ${dilna.id}`;
  await tx.unsafe(OBSAH);
  const [nastaveni] = await tx`SELECT vyrobni_kroky, uchovani_mesicu, formular_aktivni FROM shop_poptavky WHERE shop_id = ${dilna.id}`;
  assert.deepEqual({ ...nastaveni }, { vyrobni_kroky: true, uchovani_mesicu: 12, formular_aktivni: false });

  await tx`UPDATE shop_poptavky SET vyrobni_kroky = FALSE WHERE shop_id = ${dilna.id}`;
  await tx.unsafe(OBSAH);
  const [znovu] = await tx`SELECT vyrobni_kroky FROM shop_poptavky WHERE shop_id = ${dilna.id}`;
  assert.equal(znovu.vyrobni_kroky, false);
}));

test('číslo poptávky POPrr-0001 jde po jedné', volby, () => vTransakci(async (tx) => {
  const [{ prvni }] = await tx`SELECT dalsi_interni_cislo('POP', '2026-12-04'::date) AS prvni`;
  const [{ druhe }] = await tx`SELECT dalsi_interni_cislo('POP', '2026-12-05'::date) AS druhe`;
  assert.match(prvni, /^POP26-\d{4}$/);
  assert.equal(Number(druhe.slice(6)), Number(prvni.slice(6)) + 1);
  const [{ jinyRok }] = await tx`SELECT dalsi_interni_cislo('POP', '2099-01-01'::date) AS "jinyRok"`;
  assert.equal(jinyRok, 'POP99-0001', 'každý rok od jedničky');
}));
