// Migrace 103 (rozpracovaná inventura, 27. 12. 2026) poběží při startu nad živou
// databází. Hlídá se: lock_timeout jako první příkaz, jen jedna nová tabulka
// s odkazy na sklad_polozky a users, meze počtu, smazání s kartou a že
// opakované spuštění nechá uložené počty být.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-103.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/103_inventura_rozpracovana.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout a jen jedna nová tabulka', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000);
  assert.equal(PRIKAZY.length, 2);
  assert.deepEqual(noveTabulky(PRIKAZY), ['sklad_inventura_rozpracovana']);
  assert.deepEqual(odkazy(PRIKAZY[1]), ['sklad_polozky', 'users']);
});

test('databáze: meze počtu, jedna karta jednou, mizí s kartou, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await tx`DROP TABLE IF EXISTS sklad_inventura_rozpracovana`;
    await tx.unsafe(OBSAH);
    const [k] = await tx`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`M103-${Date.now()}`}, 'M103') RETURNING id`;
    const vloz = (n) => (sp) => sp`INSERT INTO sklad_inventura_rozpracovana (sklad_polozka_id, napocitano, znacka) VALUES (${k.id}, ${n}, 'x')`;
    assert.equal(await pokus(tx, vloz(-1)), '23514');
    assert.equal(await pokus(tx, vloz(100001)), '23514');
    assert.equal(await pokus(tx, vloz(5)), 'projde');
    assert.equal(await pokus(tx, vloz(6)), '23505');
    await tx.unsafe(OBSAH);
    assert.equal((await tx`SELECT napocitano FROM sklad_inventura_rozpracovana WHERE sklad_polozka_id = ${k.id}`)[0].napocitano, 5);
    await tx`DELETE FROM sklad_polozky WHERE id = ${k.id}`;
    assert.equal((await tx`SELECT 1 FROM sklad_inventura_rozpracovana WHERE sklad_polozka_id = ${k.id}`).length, 0);
  });
});
