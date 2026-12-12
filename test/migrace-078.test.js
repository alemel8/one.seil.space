// Migrace 078 (Přístupy → rozsah e-shopů) poběží při startu nad živou
// databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka user_eshopy, odkazuje na users a shops;
//  - users dostane jediný sloupec NOT NULL DEFAULT FALSE (konstantní
//    výchozí hodnota = bez přepisu tabulky) a ALTER TABLE users je až
//    poslední změna; jinak se nic nemění: žádný UPDATE, DELETE ani DROP;
//  - v databázi: všichni zůstanou neomezení, výběr je unikátní a maže
//    se kaskádou s člověkem i e-shopem.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-078.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyUzivatel, novyEshop, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/078_rozsah_eshopu.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka user_eshopy, odkazuje na users a shops s kaskádou', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['user_eshopy']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka).sort(), ['shops', 'users']);
  assert.match(tabulka, /REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /REFERENCES shops\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /PRIMARY KEY \(user_id, shop_id\)/);
});

test('existující tabulky: jen sloupec users s konstantní výchozí hodnotou, až nakonec', () => {
  const zmeny = PRIKAZY.filter(p => !/^(SET LOCAL|CREATE TABLE IF NOT EXISTS user_eshopy|COMMENT ON)/.test(p));
  assert.deepEqual(zmeny, ['ALTER TABLE users ADD COLUMN IF NOT EXISTS jen_vybrane_eshopy BOOLEAN NOT NULL DEFAULT FALSE']);
  const posledniZmena = PRIKAZY.filter(p => !p.startsWith('COMMENT ON')).at(-1);
  assert.equal(posledniZmena, zmeny[0], 'ALTER TABLE users (čte ho každý požadavek) je poslední');
  for (const p of PRIKAZY) assert.doesNotMatch(p, /^(UPDATE|DELETE|DROP|TRUNCATE|INSERT)\b|\bDROP\b/i, p.slice(0, 60));
});

test('databáze: nikdo se neomezí, výběr unikátní a s kaskádou', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m078${Date.now()}`;
    await tx.unsafe(OBSAH);

    const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM users WHERE jen_vybrane_eshopy`;
    assert.equal(n, 0, 'po nasazení vidí všichni všechno jako dřív');

    const clovek = await novyUzivatel(tx, `${r}@rozsah-test.cz`);
    const [u] = await tx`SELECT jen_vybrane_eshopy FROM users WHERE id = ${clovek}`;
    assert.equal(u.jen_vybrane_eshopy, false, 'nový člověk je neomezený');

    const shopId = await novyEshop(tx, r);
    await tx`INSERT INTO user_eshopy (user_id, shop_id) VALUES (${clovek}, ${shopId})`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO user_eshopy (user_id, shop_id) VALUES (${clovek}, ${shopId})`), '23505', 'e-shop jednou na člověka');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO user_eshopy (user_id, shop_id) VALUES (${clovek}, -1)`), '23503', 'jen existující e-shop');

    await tx`DELETE FROM shops WHERE id = ${shopId}`;
    const [{ m }] = await tx`SELECT COUNT(*)::int AS m FROM user_eshopy WHERE user_id = ${clovek}`;
    assert.equal(m, 0, 'kaskáda se smazáním e-shopu');

    const druhy = await novyEshop(tx, `${r}b`);
    await tx`INSERT INTO user_eshopy (user_id, shop_id) VALUES (${clovek}, ${druhy})`;
    await tx`DELETE FROM users WHERE id = ${clovek}`;
    const [{ k }] = await tx`SELECT COUNT(*)::int AS k FROM user_eshopy WHERE shop_id = ${druhy}`;
    assert.equal(k, 0, 'kaskáda se smazáním člověka');
  });
});
