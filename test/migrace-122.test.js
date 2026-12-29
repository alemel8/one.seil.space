// Migrace 122 (předkontace účtenek podle kategorie a přepínač Vyměření DPH,
// 29. 12. 2026) poběží při startu nad živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen nové sloupce v company_settings a jejich vyplnění;
//  - v databázi: Vyměření DPH vypnuté, zkratky vyplněné, opakované spuštění
//    nepřepíše, co si mezitím někdo nastavil.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-122.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, volbyDb, vTransakci } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/122_pohoda_uctenky_a_vymereni_dph.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout první, jinak jen sloupce nastavení firmy a jejich hodnota', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000);
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  assert.equal(PRIKAZY.length, 3);
  assert.match(PRIKAZY[1], /^ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS pohoda_predkontace_uctenek JSONB NOT NULL/);
  assert.match(PRIKAZY[2], /^UPDATE company_settings SET pohoda_predkontace_uctenek = .* WHERE pohoda_predkontace_uctenek = '{}'$/);
});

test('databáze: zkratky účetní, Vyměření vypnuté, podruhé nic nepřepíše', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await tx`ALTER TABLE company_settings DROP COLUMN IF EXISTS pohoda_predkontace_uctenek, DROP COLUMN IF EXISTS pohoda_vymereni_dph`;
    await tx`INSERT INTO company_settings (name) SELECT 'Test' WHERE NOT EXISTS (SELECT 1 FROM company_settings)`;
    await tx.unsafe(OBSAH);
    const [po] = await tx`SELECT pohoda_predkontace_uctenek AS u, pohoda_vymereni_dph AS v FROM company_settings`;
    assert.deepEqual(po, { u: { PHM: { zavazek: 'PHM', pokladna: '10Pv' }, 'Stravné': { zavazek: 'REPRE' }, Reprezentace: { zavazek: 'REPRE' } }, v: false });
    await tx`UPDATE company_settings SET pohoda_predkontace_uctenek = ${tx.json({ PHM: { zavazek: '11x' } })}, pohoda_vymereni_dph = TRUE`;
    await tx.unsafe(OBSAH);
    const [znovu] = await tx`SELECT pohoda_predkontace_uctenek AS u, pohoda_vymereni_dph AS v FROM company_settings`;
    assert.deepEqual(znovu, { u: { PHM: { zavazek: '11x' } }, v: true });
  });
});
