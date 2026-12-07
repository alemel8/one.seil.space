// Migrace 067 (vydané nabídky) poběží při startu nad živou databází, na které
// visí Toneráček. Hlídá se tu, co z ní dělá bezpečnou změnu:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu;
//  - shops, shop_orders, attachments ani CHECK historie poptávky nemění,
//    cizí klíč na shop_orders přidává až poslední příkaz;
//  - data zapisuje jen převzetí práva z Přijatých poptávek, bez přepisu;
//  - CHECKy nabídky (objednávku má jen schválená, jedna nabídka na
//    objednávku), kaskáda z poptávky a druhý běh beze změny.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-067.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

const OBSAH = readFileSync(new URL('../migrations/067_vydane_nabidky.sql', import.meta.url), 'utf8');

/** Příkazy bez komentářů, každý na jednom řádku; blok DO $$ … $$ je jeden příkaz. */
function prikazy() {
  const bezKomentaru = OBSAH.split('\n').map((radek) => radek.replace(/--.*$/, '')).join('\n');
  const bloky = [];
  const sZastupci = bezKomentaru.replace(/DO \$\$[\s\S]*?\$\$/g, (blok) => `__BLOK${bloky.push(blok) - 1}__`);
  return sZastupci
    .split(';').map((p) => p.replace(/__BLOK(\d+)__/g, (_, i) => bloky[i]).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

test('lock_timeout nejvýš 2 s od prvního příkazu', () => {
  const [prvni] = prikazy();
  const shoda = prvni.match(/^SET LOCAL lock_timeout = '(\d+)\s*(ms|s)?'$/i);
  assert.ok(shoda, `první příkaz nastavuje lock_timeout, ne: ${prvni.slice(0, 80)}`);
  const ms = Number(shoda[1]) * ((shoda[2] || 'ms').toLowerCase() === 's' ? 1000 : 1);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
});

test('jen známé druhy příkazů; shops, shop_orders, attachments ani historie poptávky se nemění', () => {
  const povolene = [
    /^SET LOCAL lock_timeout /i,
    /^CREATE INDEX IF NOT EXISTS accounting_invoices_(order|proforma)_idx ON accounting_invoices \((order_id|proforma_invoice_id)\) WHERE \2 IS NOT NULL$/i,
    /^CREATE TABLE IF NOT EXISTS nabidky(_polozky|_udalosti)? \(/i,
    /^COMMENT ON COLUMN nabidky\.\w+ IS /i,
    /^CREATE (UNIQUE )?INDEX IF NOT EXISTS nabidky\w* ON nabidky(_polozky|_udalosti)? \(/i,
    /^INSERT INTO user_access \(/i,
    /^DO \$\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM pg_constraint WHERE conname = 'nabidky_shop_order_fkey'\) THEN ALTER TABLE nabidky ADD CONSTRAINT nabidky_shop_order_fkey FOREIGN KEY \(shop_order_id\) REFERENCES shop_orders\(id\) ON DELETE SET NULL; END IF; END \$\$$/i,
  ];
  for (const p of prikazy()) {
    assert.ok(povolene.some((vzor) => vzor.test(p)), `nečekaný příkaz: ${p.slice(0, 120)}`);
    assert.doesNotMatch(p, /\bALTER TABLE (shops|shop_orders|attachments|poptavky|poptavky_udalosti)\b/i, `cizí tabulky se nemění: ${p.slice(0, 100)}`);
    const bezCizichKlicu = p.replace(/ON DELETE (SET NULL|CASCADE)/gi, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(DROP|TRUNCATE|UPDATE|DELETE|RENAME)\b|ALTER COLUMN|SET DEFAULT|DO UPDATE/i,
      `nic nemaže ani nepřepisuje: ${p.slice(0, 100)}`);
  }
});

test('pořadí: indexy faktur hned po lock_timeout, cizí klíč na shop_orders až poslední', () => {
  const vse = prikazy();
  assert.match(vse[1], /^CREATE INDEX IF NOT EXISTS accounting_invoices_order_idx/i);
  assert.match(vse[2], /^CREATE INDEX IF NOT EXISTS accounting_invoices_proforma_idx/i);
  const naShopOrders = vse.map((p, i) => [p, i]).filter(([p]) => /\bshop_orders\b/i.test(p));
  assert.deepEqual(naShopOrders.map(([, i]) => i), [vse.length - 1], 'shop_orders zmiňuje jen poslední příkaz');
  for (const p of vse.slice(0, -1)) {
    if (/^CREATE TABLE IF NOT EXISTS nabidky \(/i.test(p)) {
      assert.match(p, /shop_order_id TEXT,/i, 'v CREATE TABLE je sloupec bez REFERENCES');
    }
  }
});

test('data zapisuje jen převzetí práva Přijatých poptávek, bez přepisu', () => {
  const zapisy = prikazy().filter((p) => /^INSERT\b/i.test(p));
  assert.equal(zapisy.length, 1);
  assert.match(zapisy[0], /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\) SELECT user_id, 'ucetnictvi\.vydane-nabidky', allowed, NOW\(\) FROM user_access WHERE access_key = 'ucetnictvi\.poptavky' ON CONFLICT \(user_id, access_key\) DO NOTHING$/);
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

const r = `m67${Date.now().toString(36)}`;
const odmitne = (tx, dotaz, kod) => assert.rejects(tx.savepoint((sp) => dotaz(sp)), (e) => e.code === kod);

async function poptavkaAObjednavka(tx, pripona) {
  const id = `${r}${pripona}`;
  await tx`INSERT INTO poptavky (id, cislo) VALUES (${id}, ${`T${id}`})`;
  const [s] = await tx`INSERT INTO shops (slug, name, url, active) VALUES (${`${id}-s`}, ${`Shop ${id}`}, '', FALSE) RETURNING id`;
  const orderId = `${id}o`;
  await tx`INSERT INTO shop_orders (id, shop_id, order_number, total_price, status) VALUES (${orderId}, ${s.id}, ${`O${id}`}, 100, 'Přijata')`;
  return { poptavkaId: id, orderId };
}

test('jde spustit dvakrát; cizí klíč na objednávku je jen jeden', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const klice = await tx`
    SELECT conname, pg_get_constraintdef(oid) AS definice FROM pg_constraint
     WHERE conrelid = 'nabidky'::regclass AND contype = 'f' AND pg_get_constraintdef(oid) LIKE '%shop_orders%'`;
  assert.equal(klice.length, 1);
  assert.match(klice[0].definice, /ON DELETE SET NULL/);
  const indexy = (await tx`SELECT indexname FROM pg_indexes WHERE tablename = 'accounting_invoices'`).map((x) => x.indexname);
  for (const nazev of ['accounting_invoices_order_idx', 'accounting_invoices_proforma_idx']) assert.ok(indexy.includes(nazev), nazev);
}));

test('objednávku má jen schválená nabídka a každou objednávku nejvýš jedna nabídka', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const { poptavkaId, orderId } = await poptavkaAObjednavka(tx, 'a');
  await tx`INSERT INTO nabidky (id, cislo, poptavka_id) VALUES (${`${r}n1`}, ${`Q${r}1`}, ${poptavkaId})`;
  await odmitne(tx, (sp) => sp`UPDATE nabidky SET shop_order_id = ${orderId} WHERE id = ${`${r}n1`}`, '23514');
  await tx`UPDATE nabidky SET stav = 'schvalena', shop_order_id = ${orderId} WHERE id = ${`${r}n1`}`;
  await tx`INSERT INTO nabidky (id, cislo, poptavka_id, stav) VALUES (${`${r}n2`}, ${`Q${r}2`}, ${poptavkaId}, 'schvalena')`;
  await odmitne(tx, (sp) => sp`UPDATE nabidky SET shop_order_id = ${orderId} WHERE id = ${`${r}n2`}`, '23505');
  await odmitne(tx, (sp) => sp`UPDATE nabidky SET stav = 'neznamy' WHERE id = ${`${r}n2`}`, '23514');
  await odmitne(tx, (sp) => sp`INSERT INTO nabidky (id, cislo, poptavka_id) VALUES (${`${r}n3`}, ${`Q${r}1`}, ${poptavkaId})`, '23505');
  await odmitne(tx, (sp) => sp`INSERT INTO nabidky (id, cislo, poptavka_id) VALUES (${`${r}n4`}, ${`Q${r}4`}, 'neexistuje')`, '23503');

  // Smazaná objednávka nabídku nechá (schválená zůstane), jen bez odkazu.
  await tx`DELETE FROM shop_orders WHERE id = ${orderId}`;
  const [n1] = await tx`SELECT stav, shop_order_id FROM nabidky WHERE id = ${`${r}n1`}`;
  assert.deepEqual({ ...n1 }, { stav: 'schvalena', shop_order_id: null });
}));

test('smazání poptávky vezme nabídky i s řádky a historií; řádek bez kladného počtu neprojde', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const { poptavkaId } = await poptavkaAObjednavka(tx, 'b');
  const id = `${r}nb`;
  await tx`INSERT INTO nabidky (id, cislo, poptavka_id) VALUES (${id}, ${`Q${r}b`}, ${poptavkaId})`;
  await tx`INSERT INTO nabidky_polozky (nabidka_id, nazev, pocet, cena_za_kus) VALUES (${id}, 'Svetr', 1, 3500)`;
  await odmitne(tx, (sp) => sp`INSERT INTO nabidky_polozky (nabidka_id, nazev, pocet) VALUES (${id}, 'Nic', 0)`, '23514');
  for (const druh of ['zalozena', 'uprava', 'odeslana', 'rozhodnuti', 'objednavka', 'platba', 'upozorneni']) {
    await tx`INSERT INTO nabidky_udalosti (nabidka_id, druh) VALUES (${id}, ${druh})`;
  }
  await odmitne(tx, (sp) => sp`INSERT INTO nabidky_udalosti (nabidka_id, druh) VALUES (${id}, 'neznamy')`, '23514');

  await tx`DELETE FROM poptavky WHERE id = ${poptavkaId}`;
  const [{ n, radky, udalosti }] = await tx`
    SELECT (SELECT COUNT(*)::int FROM nabidky WHERE id = ${id}) AS n,
           (SELECT COUNT(*)::int FROM nabidky_polozky WHERE nabidka_id = ${id}) AS radky,
           (SELECT COUNT(*)::int FROM nabidky_udalosti WHERE nabidka_id = ${id}) AS udalosti`;
  assert.deepEqual({ n, radky, udalosti }, { n: 0, radky: 0, udalosti: 0 });
}));

test('číslo nabídky z roční řady Q (funkce z 047 novou předponu zvládne)', volby, () => vTransakci(async (tx) => {
  await tx`DELETE FROM interni_rady WHERE druh = 'Q' AND rok = 41`;
  const [a] = await tx`SELECT dalsi_interni_cislo('Q', DATE '2041-03-01') AS c`;
  const [b] = await tx`SELECT dalsi_interni_cislo('Q', DATE '2041-12-31') AS c`;
  assert.deepEqual([a.c, b.c], ['Q41-0001', 'Q41-0002']);
}));

test('právo Vydané nabídky převezme uložené hodnoty Přijatých poptávek; uložené se nepřepíše', volby, () => vTransakci(async (tx) => {
  const uzivatel = async (pripona) => (await tx`
    INSERT INTO users (email, password_hash) VALUES (${`${r}${pripona}@example.invalid`}, 'x') RETURNING id`)[0].id;
  const ano = await uzivatel('a');
  const ne = await uzivatel('n');
  const bez = await uzivatel('b');
  const ulozeny = await uzivatel('u');
  await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ano}, 'ucetnictvi.poptavky', TRUE),
           (${ne}, 'ucetnictvi.poptavky', FALSE), (${ulozeny}, 'ucetnictvi.poptavky', TRUE),
           (${ulozeny}, 'ucetnictvi.vydane-nabidky', FALSE)`;

  await tx.unsafe(OBSAH);

  const radky = await tx`
    SELECT user_id, allowed FROM user_access
     WHERE access_key = 'ucetnictvi.vydane-nabidky' AND user_id IN ${tx([ano, ne, bez, ulozeny])}`;
  const podle = Object.fromEntries(radky.map((x) => [x.user_id, x.allowed]));
  assert.equal(podle[ano], true, 's Přijatými poptávkami');
  assert.equal(podle[ne], false, 'komu je správce vzal, ten nabídky taky nevidí');
  assert.equal(bez in podle, false, 'bez uloženého řádku zůstane výchozí hodnota katalogu');
  assert.equal(podle[ulozeny], false, 'uložený řádek se nepřepíše');
}));
