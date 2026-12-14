// Migrace 091 (naposledy otevřené stránky) poběží při startu nad živou
// databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka user_naposledy, odkazuje jen na users s kaskádou;
//  - existující tabulky se nemění: žádný ALTER, UPDATE, DELETE ani DROP;
//  - v databázi: stránka jednou na člověka, jen existující člověk, řádky
//    zmizí s člověkem.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-091.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyUzivatel, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/091_naposledy_otevrene.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka user_naposledy, odkazuje na users s kaskádou', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['user_naposledy']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka), ['users']);
  assert.match(tabulka, /REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /PRIMARY KEY \(user_id, stranka\)/);
});

test('existující tabulky se nemění', () => {
  const zmeny = PRIKAZY.filter(p => !/^(SET LOCAL|CREATE TABLE IF NOT EXISTS user_naposledy|COMMENT ON)/.test(p));
  assert.deepEqual(zmeny, []);
  for (const p of PRIKAZY) assert.doesNotMatch(p, /^(ALTER|UPDATE|DELETE|DROP|TRUNCATE|INSERT)\b|\bDROP\b/i, p.slice(0, 60));
});

test('databáze: stránka jednou na člověka, jen existující člověk, kaskáda', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m091${Date.now()}`;
    await tx.unsafe(OBSAH);

    const clovek = await novyUzivatel(tx, `${r}@naposledy-test.cz`);
    await tx`INSERT INTO user_naposledy (user_id, stranka) VALUES (${clovek}, 'crm.firmy')`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO user_naposledy (user_id, stranka) VALUES (${clovek}, 'crm.firmy')`), '23505', 'stránka jednou na člověka');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO user_naposledy (user_id, stranka) VALUES (-1, 'crm.firmy')`), '23503', 'jen existující člověk');

    await tx`DELETE FROM users WHERE id = ${clovek}`;
    const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM user_naposledy WHERE user_id = ${clovek}`;
    assert.equal(n, 0, 'kaskáda se smazáním člověka');
  });
});
