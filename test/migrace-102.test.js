// Migrace 102 (minimální cena zboží u slevových kódů a segment Emailingu
// zakaznici_a_ucty, 23. 12. 2026) poběží při startu nad živou databází.
// Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen přidává: sloupec slevove_kody.min_zbozi_kc s výchozí 0 a CHECK
//    0 až 1 000 000, rozšířený výčet segmentů rozesílek; žádný UPDATE,
//    DELETE, INSERT ani nová tabulka;
//  - v databázi: stávající kódy dostanou 0 (bez omezení), CHECK hlídá meze,
//    nový segment projde a neznámý ne, dosavadní segmenty dál projdou,
//    opakované spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-102.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, volbyDb, vTransakci, pokus, novyEshop } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/102_slevove_kody_minimum.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jen přidává: sloupec s výchozí 0 a CHECK, rozšířený výčet segmentů', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  assert.deepEqual(PRIKAZY.filter((p) => /^ALTER\b/i.test(p)), [
    'ALTER TABLE slevove_kody ADD COLUMN IF NOT EXISTS min_zbozi_kc INT NOT NULL DEFAULT 0 CHECK (min_zbozi_kc BETWEEN 0 AND 1000000)',
    'ALTER TABLE rozesilky DROP CONSTRAINT IF EXISTS rozesilky_segment_check',
    "ALTER TABLE rozesilky ADD CONSTRAINT rozesilky_segment_check CHECK (segment IN ('pletarky', 'zakaznici', 'souhlas', 'zakaznici_a_ucty'))",
  ]);
  for (const p of PRIKAZY) {
    assert.match(p, /^(SET LOCAL lock_timeout|COMMENT ON COLUMN slevove_kody\.min_zbozi_kc |ALTER TABLE (slevove_kody|rozesilky) )/, p.slice(0, 80));
    assert.doesNotMatch(p, /\b(UPDATE|DELETE FROM|INSERT|TRUNCATE|DROP (TABLE|COLUMN))\b/i, p.slice(0, 80));
  }
});

test('databáze: stávající kódy bez omezení, meze minima, segmenty, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m102${Date.now()}`;
    // Stav před migrací (transakce se na konci vrátí): sloupec není, výčet je z 089.
    await tx`ALTER TABLE slevove_kody DROP COLUMN IF EXISTS min_zbozi_kc`;
    await tx`ALTER TABLE rozesilky DROP CONSTRAINT IF EXISTS rozesilky_segment_check`;
    await tx`DELETE FROM rozesilky WHERE segment IN ('zakaznici_a_ucty', 'vsichni')`;
    await tx`ALTER TABLE rozesilky ADD CONSTRAINT rozesilky_segment_check CHECK (segment IN ('pletarky', 'zakaznici', 'souhlas'))`;
    const shop = await novyEshop(tx, r);
    await tx`INSERT INTO slevove_kody (shop_id, kod, procent, platnost_od, platnost_do) VALUES (${shop}, 'STARY5', 5, '2026-12-01', '2027-01-31')`;

    await tx.unsafe(OBSAH);
    const minimum = async (kod) => (await tx`SELECT min_zbozi_kc FROM slevove_kody WHERE shop_id = ${shop} AND kod = ${kod}`)[0]?.min_zbozi_kc;
    assert.equal(await minimum('STARY5'), 0, 'stávající kód je bez omezení');
    const novy = (kod, min) => (sp) => sp`INSERT INTO slevove_kody (shop_id, kod, procent, platnost_od, platnost_do, min_zbozi_kc)
                                          VALUES (${shop}, ${kod}, 5, '2026-12-24', '2027-01-08', ${min})`;
    assert.equal(await pokus(tx, novy('JEZISEK5', 500)), 'projde');
    assert.equal(await minimum('JEZISEK5'), 500);
    assert.equal(await pokus(tx, novy('ZAPORNY', -1)), '23514', 'záporné minimum ne');
    assert.equal(await pokus(tx, novy('MOC', 1_000_001)), '23514', 'nad milion ne');
    assert.equal(await pokus(tx, novy('BEZNULL', null)), '23502', 'NOT NULL');

    for (const segment of ['pletarky', 'zakaznici', 'souhlas', 'zakaznici_a_ucty']) {
      assert.equal(await pokus(tx, (sp) => sp`INSERT INTO rozesilky (shop_id, segment) VALUES (${shop}, ${segment})`), 'projde', segment);
    }
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO rozesilky (shop_id, segment) VALUES (${shop}, 'kdokoli')`), '23514');

    await tx.unsafe(OBSAH);
    assert.equal(await minimum('JEZISEK5'), 500, 'opakované spuštění minimum nemění');
    const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM rozesilky WHERE shop_id = ${shop} AND segment = 'zakaznici_a_ucty'`;
    assert.equal(n, 1, 'rozesílka s novým segmentem přežije opakované spuštění');
  });
});
