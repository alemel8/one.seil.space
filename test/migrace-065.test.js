// Migrace 065 poběží při startu nad živou databází, na které visí přihlášení
// do e-shopů (každé zapisuje crm_contact_shops). Hlídá se tu, co z ní dělá
// bezpečnou změnu, aby to pozdější úprava souboru nerozbila potichu:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a zámek příloh dřív, než
//    cizí klíče zamknou účty e-shopů a uživatele;
//  - tabulky e-shopů a objednávek nezmiňuje vůbec, profil odkazuje jen na
//    účet (crm_contact_shops) a převzatá ID z Airtable (pletarky_airtable)
//    jen na profil, shop_id bez cizího klíče;
//  - jediné DROP je výměna CHECK attachments_jeden_vlastnik a hned za ním
//    stojí ADD se všemi dosavadními vlastníky a pletařkou;
//  - data zapisuje jen seed práva Pletařky z Kontaktů, ON CONFLICT DO
//    NOTHING: nic nepřepisuje ani nemaže.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-065.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { bezPrilohMimo } from './pomocnici/migrace.js';

const OBSAH = readFileSync(new URL('../migrations/065_pletarky.sql', import.meta.url), 'utf8');
const VLASTNICI = ['work_report_id', 'payroll_run_id', 'payroll_item_id', 'document_id', 'task_id', 'poptavka_id', 'pletarka_id'];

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

test('zámek příloh hned za lock_timeout, dřív než cizí klíče na účty e-shopů', () => {
  // CREATE TABLE pletarky drží zámky crm_contact_shops a users až do konce
  // migrace: čekání na přílohy až po něm by celou dobu zdržovalo přihlášení.
  const vse = prikazy();
  const prvniTabulka = vse.findIndex((p) => /^CREATE TABLE/i.test(p));
  assert.equal(vse[1], 'LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE');
  assert.ok(prvniTabulka > 1, 'CREATE TABLE až po zámku příloh');
  for (const p of vse.slice(prvniTabulka)) {
    assert.doesNotMatch(p, /^LOCK TABLE\b/i, `po CREATE TABLE už žádné další čekání: ${p.slice(0, 80)}`);
  }
});

test('jen známé druhy příkazů, tabulky e-shopů a objednávek se nezmiňují', () => {
  const povolene = [
    /^SET LOCAL lock_timeout /i,
    /^LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE$/i,
    /^CREATE TABLE IF NOT EXISTS (pletarky|pletarky_airtable) \(/i,
    /^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (pletarky|pletarky_airtable|attachments) /i,
    /^COMMENT ON COLUMN (pletarky|pletarky_airtable)\.\w+ IS /i,
    /^ALTER TABLE attachments ADD COLUMN IF NOT EXISTS pletarka_id TEXT REFERENCES pletarky\(id\) ON DELETE CASCADE$/i,
    /^ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_jeden_vlastnik$/i,
    /^ALTER TABLE attachments ADD CONSTRAINT attachments_jeden_vlastnik CHECK \(/i,
    /^INSERT INTO user_access \(/i,
  ];
  for (const p of prikazy()) {
    assert.ok(povolene.some((vzor) => vzor.test(p)), `nečekaný příkaz: ${p.slice(0, 100)}`);
    assert.doesNotMatch(p, /\b(shops|shop_orders)\b/i, 'shops a shop_orders čte každý požadavek Toneráčku');
    // „ON DELETE CASCADE/SET NULL“ u cizích klíčů je v pořádku.
    const bezCizichKlicu = p.replace(/ON DELETE (CASCADE|SET NULL)/gi, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(TRUNCATE|UPDATE|DELETE|RENAME)\b|ALTER COLUMN|SET DEFAULT|DO UPDATE/i,
      `nic nemaže ani nepřepisuje: ${p.slice(0, 100)}`);
  }
  // Ani v komentářích: nikdo pak nemusí přemýšlet, jestli se o ně migrace opírá.
  assert.doesNotMatch(OBSAH, /\b(shops|shop_orders)\b/i);
});

test('profil odkazuje na účet e-shopu, ne na kontakt ani e-shop zvlášť', () => {
  const tabulka = prikazy().find((p) => /^CREATE TABLE IF NOT EXISTS pletarky \(/i.test(p));
  assert.match(tabulka, /FOREIGN KEY \(contact_id, shop_id\) REFERENCES crm_contact_shops \(contact_id, shop_id\) ON DELETE CASCADE/);
  assert.match(tabulka, /UNIQUE \(contact_id, shop_id\)/);
  assert.equal((tabulka.match(/\bREFERENCES\b/g) || []).length, 3, 'účet a dvakrát users (created_by, modified_by)');
  assert.match(tabulka, /CHECK \(stav IN \('spolupracuje', 'nespolupracuje'\)\)/);
  assert.match(tabulka, /CHECK \(zdroj IN \('formular-novy', 'formular-ucet', 'obsluha', 'import'\)\)/);
});

test('převzatá ID z Airtable odkazují jen na profil, e-shop bez cizího klíče', () => {
  const tabulka = prikazy().find((p) => /^CREATE TABLE IF NOT EXISTS pletarky_airtable \(/i.test(p));
  assert.ok(tabulka, 'tabulka pletarky_airtable');
  // Části definice oddělené čárkou mimo závorky.
  const telo = tabulka.slice(tabulka.indexOf('(') + 1, tabulka.lastIndexOf(')'));
  const casti = [];
  let hloubka = 0;
  let zacatek = 0;
  for (let i = 0; i < telo.length; i++) {
    if (telo[i] === '(') hloubka++;
    else if (telo[i] === ')') hloubka--;
    else if (telo[i] === ',' && hloubka === 0) { casti.push(telo.slice(zacatek, i).trim()); zacatek = i + 1; }
  }
  casti.push(telo.slice(zacatek).trim());
  assert.deepEqual(casti, [
    'shop_id INTEGER NOT NULL',
    'airtable_id TEXT NOT NULL',
    'pletarka_id TEXT REFERENCES pletarky(id) ON DELETE SET NULL',
    'prevzato_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
    'PRIMARY KEY (shop_id, airtable_id)',
  ]);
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
  const sloupec = vse.findIndex((p) => /ADD COLUMN IF NOT EXISTS pletarka_id/i.test(p));
  assert.ok(sloupec >= 0 && sloupec < i, 'attachments.pletarka_id vzniká před výměnou CHECK');
});

test('data zapisuje jen seed práva Pletařky z Kontaktů, bez přepisu', () => {
  const zapisy = prikazy().filter((p) => /^INSERT\b/i.test(p));
  assert.equal(zapisy.length, 1);
  assert.match(zapisy[0], /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\) SELECT user_id, 'crm\.pletarky', allowed, NOW\(\) FROM user_access WHERE access_key = 'crm\.kontakty' ON CONFLICT \(user_id, access_key\) DO NOTHING$/);
});

const DATABASE_URL = process.env.DATABASE_URL || '';
const volby = { skip: !DATABASE_URL && 'bez DATABASE_URL' };
const ZRUSIT = new Error('rollback');

async function vTransakci(telo) {
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(DATABASE_URL).hostname), 'jen lokální databáze');
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await sql.begin(async (tx) => {
      // Nákupní doklad (068) je osmý vlastník příloh; CHECK z 065 by jeho
      // řádky odmítl. Rollback na konci je vrátí.
      await bezPrilohMimo(tx, VLASTNICI);
      await telo(tx);
      throw ZRUSIT;
    });
  } catch (e) {
    if (e !== ZRUSIT) throw e;
  } finally {
    await sql.end();
  }
}

const r = `m65${Date.now().toString(36)}`;

/** E-shop, kontakt a jeho účet v e-shopu (vše jen v transakci testu). */
async function ucet(tx, pripona, shopId = null) {
  const shop = shopId ?? (await tx`
    INSERT INTO shops (slug, name, url, active) VALUES (${`${r}-${pripona}`}, ${`Test ${r} ${pripona}`}, '', FALSE)
    RETURNING id`)[0].id;
  const contactId = `${r}${pripona}`;
  await tx`INSERT INTO crm_contacts (id, email) VALUES (${contactId}, ${`${r}${pripona}@pletarky-test.cz`})`;
  await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${contactId}, ${shop}, TRUE)`;
  return { shopId: shop, contactId };
}

const pletarka = (tx, { contactId, shopId }, sloupce = {}) => tx`
  INSERT INTO pletarky ${tx({ id: `${contactId}p`, contact_id: contactId, shop_id: shopId, smazat_po: '2028-12-07', zdroj: 'formular-novy', ...sloupce })}
  RETURNING id`.then(([x]) => x.id);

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

test('jde spustit dvakrát a CHECK příloh zná všech sedm vlastníků', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const kontroly = await tx`
    SELECT pg_get_constraintdef(c.oid) AS definice FROM pg_constraint c
     WHERE c.conname = 'attachments_jeden_vlastnik' AND c.conrelid = 'attachments'::regclass`;
  assert.equal(kontroly.length, 1);
  for (const sloupec of VLASTNICI) assert.match(kontroly[0].definice, new RegExp(sloupec), sloupec);
}));

test('příloha patří právě jednomu vlastníkovi, i pletařce', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const id = await pletarka(tx, await ucet(tx, 'a'));
  const priloha = (radek) => pokus(tx, (sp) => sp`INSERT INTO attachments ${sp({ path: `${r}-${Math.random()}.png`, ...radek })}`);
  assert.equal(await priloha({ pletarka_id: id }), 'projde');
  assert.equal(await priloha({}), '23514', 'bez vlastníka');
  // CHECK se vyhodnotí dřív než cizí klíč, cizí id tedy stačí.
  assert.equal(await priloha({ pletarka_id: id, poptavka_id: `${r}-cizi` }), '23514', 'dva vlastníci');
}));

test('profil: stav a zdroj z výčtu, jeden na účet, externí klíč jedinečný v e-shopu', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const a = await ucet(tx, 'b');
  const b = await ucet(tx, 'c', a.shopId);
  const c = await ucet(tx, 'd');
  const zkus = (u, sloupce) => pokus(tx, (sp) => pletarka(sp, u, sloupce));

  assert.equal(await zkus(a, { stav: 'jiny' }), '23514', 'neznámý stav');
  assert.equal(await zkus(a, { zdroj: 'airtable' }), '23514', 'neznámý zdroj');
  assert.equal(await zkus(a, { externi_id: 'formular-1' }), 'projde');
  const [vychozi] = await tx`SELECT stav, dovednosti, airtable_ids, novy_ucet, email_overen_at, profil_smazan_at FROM pletarky WHERE contact_id = ${a.contactId}`;
  assert.deepEqual({ ...vychozi }, { stav: 'spolupracuje', dovednosti: [], airtable_ids: [], novy_ucet: false, email_overen_at: null, profil_smazan_at: null });

  assert.equal(await zkus(a, { id: `${r}jiny` }), '23505', 'druhý profil téhož účtu');
  assert.equal(await zkus(b, { externi_id: 'formular-1' }), '23505', 'týž klíč odesílatele v témž e-shopu');
  assert.equal(await zkus(c, { externi_id: 'formular-1' }), 'projde', 'v jiném e-shopu klíč platí zvlášť');
  assert.equal(await zkus(b, { externi_id: null }), 'projde', 'bez klíče kolik chce');
  assert.equal(await zkus({ contactId: `${r}e`, shopId: a.shopId }, {}), '23503', 'bez účtu e-shopu profil nevznikne');
}));

test('zrušený účet e-shopu vezme profil i řádky příloh, kontakt a jiné profily zůstanou', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const a = await ucet(tx, 'f');
  const b = await ucet(tx, 'g', a.shopId);
  for (const u of [a, b]) {
    const id = await pletarka(tx, u);
    await tx`INSERT INTO attachments (path, category, pletarka_id) VALUES (${`${id}.png`}, 'ukazka', ${id})`;
  }
  await tx`DELETE FROM crm_contact_shops WHERE contact_id = ${a.contactId} AND shop_id = ${a.shopId}`;
  const pocty = async (u) => (await tx`
    SELECT (SELECT COUNT(*) FROM pletarky WHERE contact_id = ${u.contactId})::int AS profily,
           (SELECT COUNT(*) FROM attachments WHERE pletarka_id = ${`${u.contactId}p`})::int AS prilohy,
           (SELECT COUNT(*) FROM crm_contacts WHERE id = ${u.contactId})::int AS kontakty`)[0];
  assert.deepEqual({ ...(await pocty(a)) }, { profily: 0, prilohy: 0, kontakty: 1 });
  assert.deepEqual({ ...(await pocty(b)) }, { profily: 1, prilohy: 1, kontakty: 1 }, 'jiná pletařka zůstane');
}));

test('převzaté ID přežije smazání profilu (pletarka_id NULL), v e-shopu jen jednou', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const a = await ucet(tx, 'h');
  const b = await ucet(tx, 'i', a.shopId);
  const pa = await pletarka(tx, a);
  const pb = await pletarka(tx, b);
  const prevzato = (sp, shopId, airtableId, pletarkaId) => sp`
    INSERT INTO pletarky_airtable (shop_id, airtable_id, pletarka_id) VALUES (${shopId}, ${airtableId}, ${pletarkaId})`;
  await prevzato(tx, a.shopId, `${r}rec1`, pa);
  await prevzato(tx, a.shopId, `${r}rec2`, pa);
  await prevzato(tx, a.shopId, `${r}rec3`, pb);
  assert.equal(await pokus(tx, (sp) => prevzato(sp, a.shopId, `${r}rec1`, pb)), '23505', 'totéž ID v témž e-shopu podruhé');
  assert.equal(await pokus(tx, (sp) => prevzato(sp, a.shopId + 1000000, `${r}rec1`, null)), 'projde', 'v jiném e-shopu zvlášť, e-shop bez cizího klíče');
  assert.equal(await pokus(tx, (sp) => prevzato(sp, a.shopId, `${r}rec4`, `${r}neni`)), '23503', 'jen na existující profil');

  // Smazání profilu (Spolupracuje) a zrušení účtu e-shopu (kaskáda přes profil).
  await tx`DELETE FROM pletarky WHERE id = ${pa}`;
  await tx`DELETE FROM crm_contact_shops WHERE contact_id = ${b.contactId} AND shop_id = ${b.shopId}`;
  const radky = await tx`
    SELECT airtable_id, pletarka_id FROM pletarky_airtable WHERE shop_id = ${a.shopId} ORDER BY airtable_id`;
  assert.deepEqual(radky.map((x) => ({ ...x })), [
    { airtable_id: `${r}rec1`, pletarka_id: null },
    { airtable_id: `${r}rec2`, pletarka_id: null },
    { airtable_id: `${r}rec3`, pletarka_id: null },
  ]);
}));

test('Pletařky dostane, kdo smí na Kontakty; uložené právo se nepřepíše', volby, () => vTransakci(async (tx) => {
  const uzivatel = async (pripona) => (await tx`
    INSERT INTO users (email, password_hash, is_active, is_admin)
    VALUES (${`${r}${pripona}@pletarky-test.cz`}, 'x', TRUE, FALSE) RETURNING id`)[0].id;
  const pravo = (id, klic, allowed) => tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${id}, ${klic}, ${allowed})`;
  const zakazany = await uzivatel('z');
  await pravo(zakazany, 'crm.kontakty', false);
  const povoleny = await uzivatel('p');
  await pravo(povoleny, 'crm.kontakty', true);
  const vlastni = await uzivatel('v');
  await pravo(vlastni, 'crm.kontakty', false);
  await pravo(vlastni, 'crm.pletarky', true);
  const bezRadku = await uzivatel('b');

  await tx.unsafe(OBSAH);

  const radky = await tx`
    SELECT user_id, allowed FROM user_access
     WHERE access_key = 'crm.pletarky' AND user_id IN ${tx([zakazany, povoleny, vlastni, bezRadku])}`;
  const podle = Object.fromEntries(radky.map((x) => [x.user_id, x.allowed]));
  assert.equal(podle[zakazany], false, 'komu správce vzal kontakty, nevidí ani pletařky');
  assert.equal(podle[povoleny], true);
  assert.equal(podle[vlastni], true, 'uložené právo zůstane');
  assert.equal(bezRadku in podle, false, 'bez řádku u kontaktů ani u pletařek (výchozí jako kontakty)');
}));
