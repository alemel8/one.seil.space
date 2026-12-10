// Migrace 075 (sortiment převzatý z Airtable) poběží při startu nad živou
// databází, na které visí Toneráček a Dílna. Hlídá se tu, co z ní dělá
// bezpečnou změnu:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen nové tabulky a indexy na nich, nic se nemění ani nemaže;
//  - cizí klíče jen na shops, users a nové tabulky;
//  - CHECKy schématu, zdroje (přepnutí jen s časem), tvaru ID a tabulky,
//    pole jen JSON objekt, druh události; smazání e-shopu vezme sortiment.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-075.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, novyEshop } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/075_sortiment.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const NOVE = noveTabulky(PRIKAZY);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('zakládá právě tabulky sortimentu, záznamů a událostí', () => {
  assert.deepEqual(NOVE, ['sortiment_eshopu', 'sortiment_zaznamy', 'sortiment_udalosti']);
});

test('jen přidávající příkazy: nové tabulky a indexy na nich', () => {
  PRIKAZY.slice(1).forEach((p) => {
    const index = p.match(/^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (\w+) /i);
    const povoleny = /^CREATE TABLE IF NOT EXISTS \w+ \(/i.test(p) || (index && NOVE.includes(index[2]));
    assert.ok(povoleny, `nečekaný příkaz: ${p.slice(0, 140)}`);
    assert.doesNotMatch(p, /\b(ALTER|LOCK|DROP|TRUNCATE|UPDATE|DELETE FROM|RENAME|INSERT)\b/i, `nic se nemění ani nemaže: ${p.slice(0, 100)}`);
  });
});

test('cizí klíče jen na shops, users a nové tabulky', () => {
  for (const p of PRIKAZY) {
    for (const cil of odkazy(p)) {
      assert.ok(['shops', 'users', ...NOVE].includes(cil), `nečekaný cizí klíč na ${cil}`);
    }
  }
});

test('databáze: CHECKy, výchozí hodnoty a kaskáda', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await tx.unsafe(OBSAH);
    const shopId = await novyEshop(tx, `m075${Date.now()}`);
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO sortiment_eshopu (shop_id, schema_webu) VALUES (${shopId}, 'osami')`), '23514', 'neznámé schéma');
    const [s] = await tx`INSERT INTO sortiment_eshopu (shop_id, schema_webu) VALUES (${shopId}, 'dilna') RETURNING *`;
    assert.deepEqual([s.zdroj, s.api, Number(s.verze), s.import_at, s.prepnuto_at], ['airtable', false, 1, null, null]);
    assert.equal(await pokus(tx, (sp) => sp`UPDATE sortiment_eshopu SET zdroj = 'one-seil' WHERE shop_id = ${shopId}`), '23514', 'přepnutí jen s časem přepnutí');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE sortiment_eshopu SET zdroj = 'jinde', prepnuto_at = NOW() WHERE shop_id = ${shopId}`), '23514', 'neznámý zdroj');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE sortiment_eshopu SET verze = 0 WHERE shop_id = ${shopId}`), '23514', 'verze kladná');

    const zaznam = (id, tabulka, pole) => (sp) => sp`
      INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole) VALUES (${shopId}, ${id}, ${tabulka}, ${pole}::text::jsonb)`;
    assert.equal(await pokus(tx, zaznam('recAAAAAAAAAAAAAA', 'varianty', '{"sku":"VH-1"}')), 'projde');
    assert.equal(await pokus(tx, zaznam('recBBBBBBBBBBBBBB', 'polozkyBalicku', '{}')), 'projde', 'klíč tabulky s velkými písmeny uvnitř');
    assert.equal(await pokus(tx, zaznam('recAAAAAAAAAAAAAA', 'produkty', '{}')), '23505', 'ID jednou na e-shop');
    assert.equal(await pokus(tx, zaznam('recKRATKE', 'varianty', '{}')), '23514', 'ID tvaru rec + 14 znaků');
    assert.equal(await pokus(tx, zaznam('recCCCCCCCCCCCC-C', 'varianty', '{}')), '23514', 'ID bez pomlček');
    assert.equal(await pokus(tx, zaznam('recDDDDDDDDDDDDDD', 'Varianty', '{}')), '23514', 'tabulka začíná malým písmenem');
    assert.equal(await pokus(tx, zaznam('recEEEEEEEEEEEEEE', 'var_ianty', '{}')), '23514', 'tabulka jen z písmen');
    assert.equal(await pokus(tx, zaznam('recFFFFFFFFFFFFFF', 'varianty', '[]')), '23514', 'pole je objekt');
    assert.equal(await pokus(tx, zaznam('recGGGGGGGGGGGGGG', 'varianty', JSON.stringify({ popis: 'x'.repeat(100_001) }))), '23514', 'pole nejvýš 100 000 znaků');

    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO sortiment_udalosti (shop_id, druh) VALUES (${shopId}, 'jine')`), '23514', 'neznámý druh události');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO sortiment_udalosti (shop_id, druh, text) VALUES (${shopId}, 'import', ${'x'.repeat(501)})`), '23514', 'text nejvýš 500 znaků');
    await tx`INSERT INTO sortiment_udalosti (shop_id, druh, zaznam_id) VALUES (${shopId}, 'smazani', 'recAAAAAAAAAAAAAA')`;
    await tx`DELETE FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = 'recAAAAAAAAAAAAAA'`;
    const [{ u }] = await tx`SELECT COUNT(*)::int AS u FROM sortiment_udalosti WHERE shop_id = ${shopId}`;
    assert.equal(u, 1, 'událost přežije smazání záznamu');

    const ostatni = await novyEshop(tx, `m075o${Date.now()}`);
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole) VALUES (${ostatni}, 'recHHHHHHHHHHHHHH', 'varianty', '{}')`), '23503', 'záznam jen pro e-shop se sortimentem');

    await tx`DELETE FROM shops WHERE id = ${shopId}`;
    const [{ z, e }] = await tx`
      SELECT (SELECT COUNT(*)::int FROM sortiment_zaznamy WHERE shop_id = ${shopId}) AS z,
             (SELECT COUNT(*)::int FROM sortiment_udalosti WHERE shop_id = ${shopId}) AS e`;
    assert.deepEqual([z, e], [0, 0], 'smazání e-shopu vezme záznamy i události');
  });
});
