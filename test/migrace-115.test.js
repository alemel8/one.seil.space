// Migrace 115 (účtenka jako doklad o odměně) poběží při startu nad živou
// databází a zamkne účtenky i proti čtení. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a hned za ním účtenky, odměny
//    až potom. Na rozjeté uložení účtenky migrace počká a nezablokuje se s ním
//    (naživo dvěma spojeními);
//  - starý kontejner účtenky dál čte i přes SELECT * a dál je zakládá;
//  - jen sloupec s výchozí hodnotou a klíč, žádný zápis dat;
//  - účtenku, na kterou ukazuje odměna, databáze nesmaže, ostatní ano;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradami tabulek: účtenky by jinak do konce testu
// zamkla souběžným testovacím souborům. Že skutečné tabulky dostaly totéž,
// hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-115.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, podobaTabulky, nazivo,
} from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/115_uctenky_odmeny.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const r = `m115${Date.now().toString(36)}`;

test('pořadí příkazů: lock_timeout, sloupec účtenek, klíč odměn, popis', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /.test(p)) return 'lock_timeout';
    if (p === "ALTER TABLE receipts ADD COLUMN IF NOT EXISTS pohoda_cleneni_dph TEXT NOT NULL DEFAULT ''") return 'sloupec';
    if (/^DO \$\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM pg_constraint .*conrelid = 'pletarky_odmeny'::regclass\) THEN ALTER TABLE pletarky_odmeny ADD CONSTRAINT pletarky_odmeny_receipt_fkey FOREIGN KEY /.test(p)) return 'klic';
    if (/^COMMENT ON COLUMN receipts\.pohoda_cleneni_dph IS '/.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  assert.deepEqual(PRIKAZY.map(druh), ['lock_timeout', 'sloupec', 'klic', 'popis']);
});

test('jen přidává: žádná nová tabulka ani zápis dat, jediná stávající tabulka jsou účtenky', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  assert.deepEqual(PRIKAZY.flatMap(odkazy), ['receipts']);
  for (const p of PRIKAZY) {
    const bezCizichKlicu = p.replace(/ON DELETE RESTRICT/g, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER COLUMN|LOCK TABLE/i, p.slice(0, 100));
    assert.doesNotMatch(p, /ALTER TABLE (?!receipts\b|pletarky_odmeny\b)/, p.slice(0, 100));
  }
});

const SCHEMA = `${r}s`;
/** Náhrady tabulek, na které migrace sahá: účtenka z doby před ní a odměna, která zatím na nic neukazuje. */
const NAHRADY = `
  CREATE TABLE receipts (id SERIAL PRIMARY KEY, vendor TEXT NOT NULL DEFAULT '', account_debit TEXT NOT NULL DEFAULT '');
  CREATE TABLE pletarky_odmeny (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, receipt_id INTEGER);
  INSERT INTO receipts (vendor, account_debit) VALUES ('Papírnictví', '5Pf');
  INSERT INTO pletarky_odmeny (receipt_id) VALUES (NULL);
`;

/** Vlastní schéma s náhradami; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
}

const uctenky = async (tx) => (await tx`SELECT vendor, account_debit, pohoda_cleneni_dph FROM receipts ORDER BY id`).map((x) => ({ ...x }));

/** Co migrace přidala účtenkám a odměnám v tom schématu, které je zrovna první. */
async function podoba(tx) {
  const [t, odmeny] = [await podobaTabulky(tx, 'receipts'), await podobaTabulky(tx, 'pletarky_odmeny')];
  return {
    sloupec: t.sloupce.filter((s) => s.column_name === 'pohoda_cleneni_dph'),
    popis: t.popisy.filter((p) => p.attname === 'pohoda_cleneni_dph'),
    klic: odmeny.omezeni.filter((o) => o.conname === 'pletarky_odmeny_receipt_fkey'),
  };
}

test('databáze: stávající účtenky i starý INSERT dostanou prázdné členění DPH, zbytek beze změny', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`INSERT INTO receipts (vendor) VALUES ('Nádraží')`;
    assert.deepEqual(await uctenky(tx), [
      { vendor: 'Papírnictví', account_debit: '5Pf', pohoda_cleneni_dph: '' }, { vendor: 'Nádraží', account_debit: '', pohoda_cleneni_dph: '' },
    ]);
    assert.equal(await pokus(tx, (sp) => sp`UPDATE receipts SET pohoda_cleneni_dph = NULL`), '23502');
    const { sloupec, klic, popis } = await podoba(tx);
    assert.deepEqual(sloupec, [{ column_name: 'pohoda_cleneni_dph', data_type: 'text', is_nullable: 'NO', column_default: "''::text", is_identity: 'NO' }]);
    assert.deepEqual(klic, [{ conname: 'pletarky_odmeny_receipt_fkey', definice: 'FOREIGN KEY (receipt_id) REFERENCES receipts(id) ON DELETE RESTRICT' }]);
    assert.match(popis[0].description, /^Zkratka členění DPH z POHODY/);
  });
});

test('databáze: skutečné tabulky mají totéž, co migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const skutecna = await podoba(tx);
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await podoba(tx), skutecna);
    assert.deepEqual([skutecna.sloupec.length, skutecna.klic.length, skutecna.popis.length], [1, 1, 1]);
  });
});

test('databáze: účtenku s odměnou nejde smazat, ani když je odměna zrušená; ostatní ano', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const uctenka = async () => (await tx`INSERT INTO receipts (vendor, total_amount) VALUES (${r}, 800) RETURNING id`)[0].id;
    const [sOdmenou, bez] = [await uctenka(), await uctenka()];
    const vloz = (receiptId) => pokus(tx, (sp) => sp`
      INSERT INTO pletarky_odmeny ${sp({ shop_id: 1, contact_id: r, pletarka_id: r, osloveni_id: 1, poptavka_id: r, stav: 'schvalena', druh: 'doklad', castka: 800, k_vyplate: 800, receipt_id: receiptId })}`);
    assert.equal(await vloz(999_999_999), '23503', 'účtenka, která není');
    assert.equal(await vloz(sOdmenou), 'projde');
    const smaz = (id) => pokus(tx, (sp) => sp`DELETE FROM receipts WHERE id = ${id}`);
    // RESTRICT hlásí starší PostgreSQL jako 23503, nový jako 23001.
    assert.match(await smaz(sOdmenou), /^(23503|23001)$/);
    await tx`UPDATE pletarky_odmeny SET stav = 'storno' WHERE receipt_id = ${sOdmenou}`;
    assert.match(await smaz(sOdmenou), /^(23503|23001)$/, 'zrušený doklad zůstává');
    assert.equal(await smaz(bez), 'projde');
  });
});

test('databáze: druhé spuštění nic nezmění a klíč nezdvojí', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`UPDATE receipts SET pohoda_cleneni_dph = 'UN'`;
    await tx`UPDATE pletarky_odmeny SET receipt_id = (SELECT id FROM receipts)`;
    const stav = async () => ({ radky: await uctenky(tx), podoba: await podoba(tx), odmeny: await podobaTabulky(tx, 'pletarky_odmeny') });
    const pred = await stav();
    assert.equal(pred.radky[0].pohoda_cleneni_dph, 'UN');
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});

test('databáze: na rozjeté uložení účtenky migrace počká a neuvázne s ním', volbyDb, () => nazivo({
  schema: `${r}z`, obsah: OBSAH, nahrady: NAHRADY,
}, async ({ sprava, aplikace, spustit, ceka }) => {
  let migrace;
  await aplikace.begin(async (tx) => {
    await tx`SELECT id FROM receipts FOR UPDATE`;
    migrace = spustit();
    assert.ok(await ceka(), 'migrace počká na uložení');
    await tx`UPDATE receipts SET vendor = 'Papírnictví U mostu'`;
  });
  await migrace;
  assert.deepEqual(await uctenky(sprava), [{ vendor: 'Papírnictví U mostu', account_debit: '5Pf', pohoda_cleneni_dph: '' }]);
  assert.equal((await podoba(sprava)).klic.length, 1, 'migrace doběhla');
}));

test('databáze: starý kontejner účtenky přes SELECT * dál čte, i když přibyl sloupec', volbyDb, () => nazivo({
  schema: `${r}y`, obsah: OBSAH, nahrady: NAHRADY,
}, async ({ aplikace, spustit }) => {
  // Tentýž připravený dotaz před migrací a po ní, jako stránka Účtenky.
  const cti = async (vendor) => (await aplikace`SELECT * FROM receipts WHERE vendor = ${vendor}`).map((x) => ({ ...x }));
  assert.deepEqual(await cti('Papírnictví'), [{ id: 1, vendor: 'Papírnictví', account_debit: '5Pf' }]);
  await spustit();
  assert.deepEqual(await cti('Papírnictví'), [{ id: 1, vendor: 'Papírnictví', account_debit: '5Pf', pohoda_cleneni_dph: '' }]);
}));
