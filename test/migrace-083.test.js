// Migrace 083 (přijaté faktury k vydaným objednávkám zboží, etapa E4)
// poběží při startu nad živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka nakupni_doklady_faktury (bez vlastního id,
//    kaskáda s dokladem i fakturou, autor SET NULL) a index na faktuře;
//  - žádný ALTER, UPDATE ani mazání: starý kontejner o tabulce neví;
//  - v databázi: vazba jednou, smazaná faktura i doklad vazbu vezmou,
//    smazaný autor ji nechá, opakované spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-083.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/083_nakupy_faktury.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka nakupni_doklady_faktury s kaskádami a bez id', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['nakupni_doklady_faktury']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka).sort(), ['accounting_invoices', 'nakupni_doklady', 'users']);
  assert.match(tabulka, /doklad_id\s+TEXT NOT NULL REFERENCES nakupni_doklady\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /invoice_id TEXT NOT NULL REFERENCES accounting_invoices\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /created_by INT REFERENCES users\(id\) ON DELETE SET NULL/);
  assert.match(tabulka, /PRIMARY KEY \(doklad_id, invoice_id\)/);
  assert.doesNotMatch(tabulka, /\bid (TEXT|SERIAL|INT)/, 'vazební tabulka bez vlastního id (test/public-id.test.js ve větvi UUID)');
  assert.ok(PRIKAZY.some(p => /^CREATE INDEX IF NOT EXISTS \w+ ON nakupni_doklady_faktury \(invoice_id\)$/.test(p)), 'index na faktuře');
});

test('jen přidává: žádný ALTER, UPDATE ani mazání', () => {
  for (const p of PRIKAZY) {
    assert.match(p, /^(SET LOCAL|CREATE TABLE IF NOT EXISTS|CREATE INDEX IF NOT EXISTS|COMMENT ON)\b/, p.slice(0, 80));
  }
});

test('databáze: vazba jednou, kaskády, autor, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m083${Date.now()}`;
    await tx.unsafe(OBSAH);
    const [autor] = await tx`
      INSERT INTO users (email, password_hash, first_name, last_name) VALUES (${`${r}@example.invalid`}, 'x', 'M', ${r}) RETURNING id`;
    await tx`INSERT INTO nakupni_doklady ${tx({ id: `${r}vo`, druh: 'vydana_objednavka', cislo: `T${r}vo`, stav: 'objednana', nazev: 'Test' })}`;
    await tx`INSERT INTO accounting_invoices ${tx({ id: `${r}f1`, type: 'received', number: `F1${r}`, supplier: 'TOP', issue_date: '2025-12-01', total_amount: 121 })}`;
    await tx`INSERT INTO accounting_invoices ${tx({ id: `${r}f2`, type: 'received', number: `F2${r}`, supplier: 'TOP', issue_date: '2025-12-02', total_amount: 242 })}`;

    await tx`INSERT INTO nakupni_doklady_faktury (doklad_id, invoice_id, created_by) VALUES (${`${r}vo`}, ${`${r}f1`}, ${autor.id}), (${`${r}vo`}, ${`${r}f2`}, NULL)`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO nakupni_doklady_faktury (doklad_id, invoice_id) VALUES (${`${r}vo`}, ${`${r}f1`})`), '23505', 'vazba jednou');
    const pocet = async () => (await tx`SELECT COUNT(*)::int AS n FROM nakupni_doklady_faktury WHERE doklad_id = ${`${r}vo`}`)[0].n;

    await tx`DELETE FROM users WHERE id = ${autor.id}`;
    const [{ created_by: po }] = await tx`SELECT created_by FROM nakupni_doklady_faktury WHERE invoice_id = ${`${r}f1`}`;
    assert.equal(po, null, 'smazaný autor vazbu nechá');

    await tx`DELETE FROM accounting_invoices WHERE id = ${`${r}f2`}`;
    assert.equal(await pocet(), 1, 'smazaná faktura vazbu vezme');

    await tx.unsafe(OBSAH);
    assert.equal(await pocet(), 1, 'opakované spuštění nic nezmění');

    await tx`DELETE FROM nakupni_doklady WHERE id = ${`${r}vo`}`;
    assert.equal(await pocet(), 0, 'smazaný doklad vazby vezme');
  });
});
