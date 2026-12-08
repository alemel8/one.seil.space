// Migrace 069 (balík pletařce a odpis skladu) poběží při startu nad živou
// databází, na které visí Toneráček. Hlídá se tu, co z ní dělá bezpečnou
// změnu:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen přidávající příkazy na nabidky a shop_poptavky, žádný ALTER shops,
//    shop_orders, attachments ani tabulek pletařek;
//  - cizí klíč na pletarky a sloupec shop_poptavky až na konci;
//  - CHECK příjemce, výchozí hodnoty, druhý běh beze změny.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-069.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

const OBSAH = readFileSync(new URL('../migrations/069_doruceni_pletarce.sql', import.meta.url), 'utf8');

/** Příkazy bez komentářů, každý na jednom řádku. */
function prikazy() {
  const bezKomentaru = OBSAH.split('\n').map((radek) => radek.replace(/--.*$/, '')).join('\n');
  return bezKomentaru.split(';').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const [prvni] = prikazy();
  const shoda = prvni.match(/^SET LOCAL lock_timeout = '(\d+)\s*(ms|s)?'$/i);
  assert.ok(shoda, `první příkaz nastavuje lock_timeout, ne: ${prvni.slice(0, 80)}`);
  const ms = Number(shoda[1]) * ((shoda[2] || 'ms').toLowerCase() === 's' ? 1000 : 1);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
});

test('jen přidávající příkazy na nabidky a shop_poptavky; jediné DROP jsou výměny vlastních CHECKů', () => {
  const povolene = [
    /^SET LOCAL lock_timeout /i,
    /^ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS \w+ /i,
    /^ALTER TABLE nabidky DROP CONSTRAINT IF EXISTS nabidky_(doruceni|prijemce)_check$/i,
    /^ALTER TABLE nabidky ADD CONSTRAINT nabidky_(doruceni|prijemce)_check CHECK \(/i,
    /^ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS zakazky_z_nabidky BOOLEAN NOT NULL DEFAULT FALSE$/i,
    /^COMMENT ON COLUMN (nabidky|shop_poptavky)\.\w+ IS /i,
  ];
  for (const p of prikazy()) {
    assert.ok(povolene.some((vzor) => vzor.test(p)), `nečekaný příkaz: ${p.slice(0, 120)}`);
    assert.doesNotMatch(p, /\b(ALTER|LOCK) TABLE (shops|shop_orders|attachments|pletarky|pletarky_airtable|poptavky|poptavky_pletarky|crm_contact_shops)\b/i,
      `cizí tabulky se nemění: ${p.slice(0, 100)}`);
    if (/DROP CONSTRAINT IF EXISTS nabidky_/i.test(p)) continue;
    const bezCizichKlicu = p.replace(/ON DELETE SET NULL/gi, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(DROP|TRUNCATE|UPDATE|DELETE|RENAME|INSERT)\b|ALTER COLUMN|SET DEFAULT/i,
      `nic nemaže ani nepřepisuje: ${p.slice(0, 100)}`);
  }
});

test('nové sloupce mají konstantní výchozí hodnotu (bez přepisu tabulky); cizí klíč na pletarky a shop_poptavky až na konci', () => {
  const vse = prikazy();
  for (const p of vse.filter((x) => /ADD COLUMN/i.test(x))) {
    assert.match(p, /(NOT NULL DEFAULT ('[^']*'|FALSE)|TIMESTAMPTZ|REFERENCES pletarky\(id\) ON DELETE SET NULL)$/i, `sloupec bez přepisu: ${p}`);
  }
  const pletarka = vse.findIndex((p) => /prijemce_pletarka_id TEXT REFERENCES pletarky\(id\) ON DELETE SET NULL/i.test(p));
  const prepinac = vse.findIndex((p) => /ALTER TABLE shop_poptavky/i.test(p));
  const posledniNabidky = Math.max(...vse.map((p, i) => (/^ALTER TABLE nabidky (ADD|DROP) (COLUMN|CONSTRAINT)/i.test(p) && !/pletarka_id/i.test(p) ? i : -1)));
  assert.ok(pletarka > posledniNabidky, 'cizí klíč na pletarky až po ostatních sloupcích nabídky');
  assert.ok(prepinac > pletarka, 'shop_poptavky jako poslední tabulka');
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

const r = `m69${Date.now().toString(36)}`;

/** Příkaz v savepointu; vrátí 'projde', nebo kód chyby Postgresu. */
async function pokus(tx, dotaz) {
  try {
    await tx.savepoint((sp) => dotaz(sp));
    return 'projde';
  } catch (e) {
    if (!e.code) throw e;
    return e.code;
  }
}

test('jde spustit dvakrát; výchozí doručení zákazníkovi, přepínač e-shopu vypnutý', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  await tx`INSERT INTO poptavky (id, cislo) VALUES (${`${r}p`}, ${`T${r}p`})`;
  await tx`INSERT INTO nabidky (id, cislo, poptavka_id) VALUES (${`${r}n`}, ${`Q${r}n`}, ${`${r}p`})`;
  const [n] = await tx`
    SELECT doruceni, prijemce_jmeno, prijemce_prijmeni, prijemce_telefon, prijemce_email, prijemce_pletarka_id, sklad_vyzadan_at
      FROM nabidky WHERE id = ${`${r}n`}`;
  assert.deepEqual({ ...n }, {
    doruceni: 'zakaznik', prijemce_jmeno: '', prijemce_prijmeni: '', prijemce_telefon: '', prijemce_email: '',
    prijemce_pletarka_id: null, sklad_vyzadan_at: null,
  });
  const [s] = await tx`INSERT INTO shops (slug, name, url, active) VALUES (${`${r}-s`}, ${`Shop ${r}`}, '', FALSE) RETURNING id`;
  await tx`INSERT INTO shop_poptavky (shop_id) VALUES (${s.id})`;
  const [np] = await tx`SELECT zakazky_z_nabidky FROM shop_poptavky WHERE shop_id = ${s.id}`;
  assert.equal(np.zakazky_z_nabidky, false);
}));

test('CHECK: příjemce potřebuje jméno, příjmení a telefon; neznámé doručení neprojde', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx`INSERT INTO poptavky (id, cislo) VALUES (${`${r}p`}, ${`T${r}p`})`;
  const nabidka = (pripona, sloupce) => pokus(tx, (sp) => sp`
    INSERT INTO nabidky ${sp({ id: `${r}${pripona}`, cislo: `Q${r}${pripona}`, poptavka_id: `${r}p`, ...sloupce })}`);
  const plny = { doruceni: 'prijemce', prijemce_jmeno: 'Jana', prijemce_prijmeni: 'Pletařka', prijemce_telefon: '+420 777 000 111' };
  assert.equal(await nabidka('a', plny), 'projde');
  assert.equal(await nabidka('b', { ...plny, prijemce_email: 'jana@example.invalid' }), 'projde');
  assert.equal(await nabidka('c', { ...plny, prijemce_prijmeni: '' }), '23514', 'bez příjmení');
  assert.equal(await nabidka('d', { ...plny, prijemce_telefon: '' }), '23514', 'bez telefonu');
  assert.equal(await nabidka('e', { ...plny, prijemce_jmeno: '' }), '23514', 'bez jména');
  assert.equal(await nabidka('f', { doruceni: 'kuryr' }), '23514', 'neznámé doručení');
  assert.equal(await nabidka('g', { doruceni: 'zakaznik', prijemce_jmeno: '' }), 'projde', 'zákazník bez snímku');
  assert.equal(await nabidka('h', { ...plny, prijemce_pletarka_id: 'neexistuje' }), '23503', 'pletařka musí existovat');
}));
