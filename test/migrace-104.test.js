// Migrace 104 (historie úprav položek objednávky, 27. 12. 2026) poběží při startu
// nad živou databází. Hlídá se: lock_timeout jako první příkaz, jen jedna nová
// tabulka, smazání s objednávkou, meze hodnot a že opakované spuštění nevadí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-104.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyEshop, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/104_uprava_objednavky.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout, jedna nová tabulka a index', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000);
  assert.equal(PRIKAZY.length, 3);
  assert.deepEqual(noveTabulky(PRIKAZY), ['objednavky_upravy']);
  assert.deepEqual(odkazy(PRIKAZY[1]), ['shop_orders', 'users']);
  assert.match(PRIKAZY[2], /^CREATE INDEX IF NOT EXISTS objednavky_upravy_order_idx ON objednavky_upravy \(/);
});

test('databáze: meze hodnot, mizí s objednávkou, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await tx`DROP TABLE IF EXISTS objednavky_upravy`;
    await tx.unsafe(OBSAH);
    const eshop = await novyEshop(tx);
    const shopId = eshop?.id ?? eshop;
    const id = `m104-${Date.now()}`;
    await tx`INSERT INTO shop_orders (id, shop_id, order_number) VALUES (${id}, ${shopId}, ${id})`;
    const vloz = ({ vratit = 0, dobirka = '' } = {}) => (sp) => sp`
      INSERT INTO objednavky_upravy (order_id, pred, po, celkem_pred, celkem_po, vratit, dobirka)
      VALUES (${id}, '[]', '[]', 100, 90, ${vratit}, ${dobirka})`;
    assert.equal(await pokus(tx, vloz({ vratit: -1 })), '23514');
    assert.equal(await pokus(tx, vloz({ dobirka: 'x' })), '23514');
    assert.equal(await pokus(tx, vloz({ vratit: 10, dobirka: 'zmenena' })), 'projde');
    await tx.unsafe(OBSAH);
    assert.equal((await tx`SELECT 1 FROM objednavky_upravy WHERE order_id = ${id}`).length, 1);
    await tx`DELETE FROM shop_orders WHERE id = ${id}`;
    assert.equal((await tx`SELECT 1 FROM objednavky_upravy WHERE order_id = ${id}`).length, 0);
  });
});
