// Migrace 081 (veřejné ID záznamů) poběží při startu nad živou databází
// a přidá sloupec do všech tabulek s `id`. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz, pak jediný blok DO;
//  - blok jen přidává sloupec public_id a unikátní index, nic nemaže
//    ani nepřepisuje (žádný UPDATE, DELETE, DROP);
//  - v databázi: tabulka s `id` dostane public_id (32 malých hex znaků,
//    u každého řádku jiné), nový řádek ho dostane sám, duplicitu index
//    odmítne, tabulka bez `id` zůstane beze změny a opakované spuštění
//    nic nezmění (users.public_id z migrace 024 zůstane, jak je).
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-081.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, volbyDb, vTransakci, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/081_public_id.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz, pak jediný blok DO', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
  assert.equal(PRIKAZY.length, 2);
  assert.match(PRIKAZY[1], /^DO \$\$/);
});

test('blok jen přidává sloupec a unikátní index', () => {
  const blok = PRIKAZY[1];
  assert.match(blok, /ALTER TABLE %I ADD COLUMN public_id TEXT NOT NULL DEFAULT replace\(gen_random_uuid\(\)::text, %L, %L\)/);
  assert.match(blok, /CREATE UNIQUE INDEX %I ON %I \(public_id\)/);
  assert.match(blok, /a\.attname = 'public_id'/, 'tabulku, která sloupec má, přeskočí');
  assert.doesNotMatch(blok, /\b(UPDATE|DELETE|DROP|TRUNCATE|RENAME)\b/i);
});

test('databáze: nové veřejné ID u tabulek s id, bez id nic, opakování nic nezmění', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m081_${Date.now()}`;
    const sId = `${r}_s_id`;
    const bezId = `${r}_bez_id`;
    await tx.unsafe(`CREATE TABLE ${sId} (id SERIAL PRIMARY KEY, nazev TEXT)`);
    await tx.unsafe(`CREATE TABLE ${bezId} (klic TEXT PRIMARY KEY)`);
    await tx.unsafe(`INSERT INTO ${sId} (nazev) VALUES ('a'), ('b'), ('c')`);
    const prvni = async () => (await tx`SELECT public_id FROM users ORDER BY id LIMIT 1`)[0]?.public_id;
    const pred = await prvni();

    await tx.unsafe(OBSAH);

    const radky = await tx.unsafe(`SELECT id, public_id FROM ${sId} ORDER BY id`);
    assert.equal(radky.length, 3);
    for (const x of radky) assert.match(x.public_id, /^[0-9a-f]{32}$/);
    assert.equal(new Set(radky.map((x) => x.public_id)).size, 3, 'každý řádek jiné');

    const [novy] = await tx.unsafe(`INSERT INTO ${sId} (nazev) VALUES ('d') RETURNING public_id`);
    assert.match(novy.public_id, /^[0-9a-f]{32}$/, 'nový řádek dostane veřejné ID sám');
    assert.equal(
      await pokus(tx, (sp) => sp.unsafe(`INSERT INTO ${sId} (nazev, public_id) VALUES ('e', '${radky[0].public_id}')`)),
      '23505', 'duplicitu odmítne unikátní index');

    const sloupce = await tx`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${bezId}`;
    assert.deepEqual(sloupce.map((s) => s.column_name), ['klic'], 'tabulka bez id beze změny');

    assert.equal(await prvni(), pred, 'users.public_id z migrace 024 zůstane');

    await tx.unsafe(OBSAH);
    const znovu = await tx.unsafe(`SELECT id, public_id FROM ${sId} WHERE id <= 3 ORDER BY id`);
    assert.deepEqual(znovu, radky, 'opakované spuštění hodnoty nepřepíše');
  });
});
