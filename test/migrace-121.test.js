// Migrace 121 (Emailing: segment vsichni a index pro výsledky rozesílek,
// 29. 12. 2026) poběží při startu nad živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen rozšířený výčet segmentů a index, žádný zásah do dat;
//  - v databázi: nový segment projde, dosavadní dál projdou, neznámý ne,
//    opakované spuštění nic nezmění.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-121.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, volbyDb, vTransakci, pokus, novyEshop } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/121_emailing_vsichni_a_vysledky.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout první, jinak jen výčet segmentů a index', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000);
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  assert.equal(PRIKAZY.length, 4);
  for (const p of PRIKAZY.slice(1)) {
    assert.match(p, /^(ALTER TABLE rozesilky (DROP|ADD) CONSTRAINT |CREATE INDEX IF NOT EXISTS rozesilky_prijemci_email_idx )/);
  }
});

test('databáze: nový segment projde, dosavadní dál, neznámý ne, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const shop = await novyEshop(tx, `m121${Date.now()}`);
    for (let i = 0; i < 2; i++) {
      await tx.unsafe(OBSAH);
      for (const segment of ['pletarky', 'zakaznici', 'souhlas', 'zakaznici_a_ucty', 'vsichni']) {
        assert.equal(await pokus(tx, (sp) => sp`INSERT INTO rozesilky (shop_id, segment) VALUES (${shop}, ${segment})`), 'projde', segment);
      }
      assert.equal(await pokus(tx, (sp) => sp`INSERT INTO rozesilky (shop_id, segment) VALUES (${shop}, 'kdokoli')`), '23514');
    }
  });
});
