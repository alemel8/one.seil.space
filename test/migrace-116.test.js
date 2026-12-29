// Migrace 116 (přijatá faktura jako doklad o odměně) poběží při startu nad
// živou databází a do konce zamkne faktury proti zápisu. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu. Na rozjeté uložení faktury
//    migrace počká a nezablokuje se s ním, čtení a zámky řádků běží dál
//    (naživo dvěma spojeními);
//  - jen klíč odměn, na fakturách se nic nemění a data se nezapisují;
//  - fakturu, na kterou ukazuje odměna, databáze nesmaže, ostatní ano;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradami tabulek: faktury by jinak do konce testu
// zamkla souběžným testovacím souborům. Že skutečné tabulky dostaly totéž,
// hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-116.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, podobaTabulky, nazivo,
} from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/116_faktury_odmeny.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const r = `m116${Date.now().toString(36)}`;

test('pořadí příkazů: lock_timeout a klíč odměn, nic víc', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  assert.equal(PRIKAZY.length, 2);
  assert.match(PRIKAZY[1], /^DO \$\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM pg_constraint .*conrelid = 'pletarky_odmeny'::regclass\) THEN ALTER TABLE pletarky_odmeny ADD CONSTRAINT pletarky_odmeny_invoice_fkey FOREIGN KEY /);
});

test('jen přidává: žádná nová tabulka ani zápis dat, jediná stávající tabulka jsou faktury', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  assert.deepEqual(PRIKAZY.flatMap(odkazy), ['accounting_invoices']);
  for (const p of PRIKAZY) {
    const bezCizichKlicu = p.replace(/ON DELETE RESTRICT/g, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER COLUMN|LOCK TABLE/i, p.slice(0, 100));
    assert.doesNotMatch(p, /ALTER TABLE (?!pletarky_odmeny\b)/, p.slice(0, 100));
  }
});

const SCHEMA = `${r}s`;
/** Náhrady tabulek, na které migrace sahá: přijatá faktura a odměna, která zatím na nic neukazuje. */
const NAHRADY = `
  CREATE TABLE accounting_invoices (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'Nezaplacena');
  CREATE TABLE pletarky_odmeny (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, invoice_id TEXT);
  INSERT INTO accounting_invoices (id) VALUES ('f');
  INSERT INTO pletarky_odmeny (invoice_id) VALUES (NULL);
`;

/** Vlastní schéma s náhradami; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
}

const klic = async (tx) => (await podobaTabulky(tx, 'pletarky_odmeny')).omezeni.filter((o) => o.conname === 'pletarky_odmeny_invoice_fkey');

test('databáze: faktury zůstanou, jak byly, a starý INSERT projde', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    const pred = await podobaTabulky(tx, 'accounting_invoices');
    await tx.unsafe(OBSAH);
    await tx`INSERT INTO accounting_invoices (id) VALUES ('g')`;
    assert.deepEqual(await podobaTabulky(tx, 'accounting_invoices'), pred);
    assert.deepEqual([...await tx`SELECT id, status FROM accounting_invoices ORDER BY id`].map((x) => ({ ...x })),
      [{ id: 'f', status: 'Nezaplacena' }, { id: 'g', status: 'Nezaplacena' }]);
    assert.deepEqual(await klic(tx), [{ conname: 'pletarky_odmeny_invoice_fkey', definice: 'FOREIGN KEY (invoice_id) REFERENCES accounting_invoices(id) ON DELETE RESTRICT' }]);
  });
});

test('databáze: skutečná tabulka odměn má tentýž klíč', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const skutecny = await klic(tx);
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.equal(skutecny.length, 1);
    assert.deepEqual(await klic(tx), skutecny);
  });
});

test('databáze: fakturu s odměnou nejde smazat, ani když je odměna zrušená; ostatní ano', volbyDb, async () => {
  await vTransakci(async (tx) => {
    for (const id of ['a', 'b']) {
      await tx`INSERT INTO accounting_invoices (id, type, number, supplier, total_amount) VALUES (${`${r}${id}`}, 'received', ${`${r}${id}`}, ${`${r}${id}`}, 800)`;
    }
    const vloz = (invoiceId) => pokus(tx, (sp) => sp`
      INSERT INTO pletarky_odmeny ${sp({ shop_id: 1, contact_id: r, pletarka_id: r, osloveni_id: 1, poptavka_id: r, stav: 'schvalena', druh: 'faktura', castka: 800, k_vyplate: 800, invoice_id: invoiceId })}`);
    assert.equal(await vloz(`${r}neni`), '23503', 'faktura, která není');
    assert.equal(await vloz(`${r}a`), 'projde');
    const smaz = (id) => pokus(tx, (sp) => sp`DELETE FROM accounting_invoices WHERE id = ${`${r}${id}`}`);
    // RESTRICT hlásí starší PostgreSQL jako 23503, nový jako 23001.
    assert.match(await smaz('a'), /^(23503|23001)$/);
    await tx`UPDATE pletarky_odmeny SET stav = 'storno' WHERE invoice_id = ${`${r}a`}`;
    assert.match(await smaz('a'), /^(23503|23001)$/, 'zrušený doklad zůstává');
    assert.equal(await smaz('b'), 'projde');
  });
});

test('databáze: druhé spuštění nic nezmění a klíč nezdvojí', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`UPDATE pletarky_odmeny SET invoice_id = 'f'`;
    const stav = async () => ({
      faktury: await podobaTabulky(tx, 'accounting_invoices'), odmeny: await podobaTabulky(tx, 'pletarky_odmeny'),
      radky: (await tx`SELECT invoice_id FROM pletarky_odmeny`).map((x) => x.invoice_id),
    });
    const pred = await stav();
    assert.deepEqual(pred.radky, ['f']);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});

test('databáze: na rozjeté uložení faktury migrace počká a neuvázne s ním', volbyDb, () => nazivo({
  schema: `${r}z`, obsah: OBSAH, nahrady: NAHRADY,
}, async ({ sprava, aplikace, spustit, ceka }) => {
  let migrace;
  await aplikace.begin(async (tx) => {
    await tx`UPDATE accounting_invoices SET status = 'Zaplacena' WHERE id = 'f'`;
    migrace = spustit();
    assert.ok(await ceka(), 'migrace počká na uložení');
    await tx`INSERT INTO accounting_invoices (id) VALUES ('g')`;
  });
  await migrace;
  assert.deepEqual((await sprava`SELECT status FROM accounting_invoices ORDER BY id`).map((x) => x.status), ['Zaplacena', 'Nezaplacena']);
  assert.equal((await klic(sprava)).length, 1, 'migrace doběhla');
}));

test('databáze: čtení faktur ani zámek řádku migraci nezdrží', volbyDb, () => nazivo({
  schema: `${r}y`, obsah: OBSAH, nahrady: NAHRADY,
}, async ({ sprava, aplikace, spustit }) => {
  await aplikace.begin(async (tx) => {
    await tx`SELECT id FROM accounting_invoices WHERE id = 'f' FOR UPDATE`;
    await spustit();
  });
  assert.equal((await klic(sprava)).length, 1, 'migrace doběhla');
}));
