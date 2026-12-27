// Migrace 105 (ceny konkurence, 27. 12. 2026) poběží při startu nad živou
// databází. Hlídá se: lock_timeout první, jen nové tabulky, výchozí
// konkurenti jen e-shopům se sortimentem, kaskády a opakované spuštění.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-105.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, volbyDb, vTransakci, pokus, novyEshop } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/105_ceny_konkurence.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout a jen nové tabulky', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000);
  assert.deepEqual(noveTabulky(PRIKAZY), ['konkurence_eshopy', 'konkurence_stranky', 'konkurence_vazby']);
  assert.ok(!PRIKAZY.some((p) => /^(ALTER|DROP|UPDATE|DELETE)/i.test(p)));
});

test('databáze: výchozí konkurenti, meze, kaskáda, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await tx`DROP TABLE IF EXISTS konkurence_vazby, konkurence_stranky, konkurence_eshopy`;
    const id = await novyEshop(tx, `m105${Date.now()}`);
    await tx`INSERT INTO sortiment_eshopu (shop_id, schema_webu) VALUES (${id}, 'dilna')`;
    const zaznam = `rec${'M'.repeat(14)}`;
    await tx`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole) VALUES (${id}, ${zaznam}, 'varianty', '{}')`;
    await tx.unsafe(OBSAH);
    await tx.unsafe(OBSAH);
    const k = await tx`SELECT id, domena FROM konkurence_eshopy WHERE shop_id = ${id} ORDER BY domena`;
    assert.deepEqual(k.map((x) => x.domena), ['klubkovlny.cz', 'mamincinohackovani.cz', 'nasegalanterie.cz', 'prizealize.cz']);
    const stranka = (url) => (sp) => sp`INSERT INTO konkurence_stranky (konkurent_id, url) VALUES (${k[0].id}, ${url})`;
    assert.equal(await pokus(tx, stranka('javascript:alert(1)')), '23514');
    assert.equal(await pokus(tx, stranka('https://klubkovlny.cz/a')), 'projde');
    assert.equal(await pokus(tx, stranka('https://klubkovlny.cz/a')), '23505');
    await tx`INSERT INTO konkurence_vazby (stranka_id, shop_id, zaznam_id, zpusob) SELECT id, ${id}, ${zaznam}, 'ean' FROM konkurence_stranky WHERE konkurent_id = ${k[0].id}`;
    await tx`DELETE FROM sortiment_zaznamy WHERE shop_id = ${id}`;
    assert.equal((await tx`SELECT 1 FROM konkurence_vazby WHERE shop_id = ${id}`).length, 0, 'vazba mizí se záznamem');
    assert.equal((await tx`SELECT 1 FROM konkurence_stranky WHERE konkurent_id = ${k[0].id}`).length, 1);
  });
});
