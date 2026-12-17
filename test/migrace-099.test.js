// Migrace 099 (opravy fáze 2 po kontrole 17. 12. 2026: značka „skladem“
// u objednávky, kódy zbytku a příznak smíšené ve vazbě objednávky na
// vydanou objednávku) poběží při startu nad živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka objednavky_vykryte_skladem bez vlastního id:
//    objednávka kaskádou, autor SET NULL, zdroj s CHECK;
//  - jen dva ALTERy: nové sloupce kody_zbytku (výchozí '{}') a smisena
//    (výchozí FALSE) v nakupni_doklady_objednavky; žádný UPDATE, DELETE ani
//    DROP, nic v shop_orders (API e-shopů vrací objednávky jako SELECT o.*,
//    vzor 074);
//  - v databázi: stávající vazby dostanou '{}' a FALSE (vazba s celým zbožím
//    jako dřív), CHECK zdroje, objednávka musí existovat, jedna značka na
//    objednávku, smazaný autor zůstane jako NULL, smazaná objednávka vezme
//    značku i vazbu, opakované spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-099.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, novyEshop, novyUzivatel } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/099_vykryto_skladem.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka objednavky_vykryte_skladem: kaskáda s objednávkou, autor SET NULL, CHECK zdroje, bez id', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['objednavky_vykryte_skladem']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka).sort(), ['shop_orders', 'users']);
  assert.match(tabulka, /order_id TEXT PRIMARY KEY REFERENCES shop_orders\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /zdroj TEXT NOT NULL CHECK \(zdroj IN \('plan-webu', 'sklad'\)\)/);
  assert.match(tabulka, /detail JSONB NOT NULL DEFAULT '\{\}'/);
  assert.match(tabulka, /created_by INTEGER REFERENCES users\(id\) ON DELETE SET NULL/);
  assert.match(tabulka, /created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/);
  assert.doesNotMatch(tabulka, /\bid (TEXT|SERIAL|INT|INTEGER|BIGSERIAL)/, 'bez vlastního id (test/public-id.test.js): záznam s adresou to není');
});

test('jen přidává: tabulka, sloupce kody_zbytku s výchozím {} a smisena s výchozím FALSE a komentáře; shop_orders beze změny', () => {
  assert.deepEqual(PRIKAZY.filter((p) => /^ALTER\b/i.test(p)), [
    "ALTER TABLE nakupni_doklady_objednavky ADD COLUMN IF NOT EXISTS kody_zbytku TEXT[] NOT NULL DEFAULT '{}'",
    'ALTER TABLE nakupni_doklady_objednavky ADD COLUMN IF NOT EXISTS smisena BOOLEAN NOT NULL DEFAULT FALSE',
  ]);
  for (const p of PRIKAZY) {
    assert.match(p, /^(SET LOCAL lock_timeout|CREATE TABLE IF NOT EXISTS objednavky_vykryte_skladem \(|COMMENT ON (TABLE|COLUMN) (objednavky_vykryte_skladem|nakupni_doklady_objednavky\.(kody_zbytku|smisena))\b|ALTER TABLE nakupni_doklady_objednavky ADD COLUMN IF NOT EXISTS (kody_zbytku|smisena) )/, p.slice(0, 80));
    assert.doesNotMatch(p, /\b(UPDATE|DELETE FROM|DROP|INSERT|TRUNCATE)\b/i, p.slice(0, 80));
  }
  assert.ok(!/ALTER TABLE shop_orders/i.test(OBSAH), 'žádný sloupec v shop_orders: SELECT o.* by ho poslal e-shopům');
  assert.equal((OBSAH.match(/Migrace 099\./g) ?? []).length, 3, 'komentář tabulky i obou sloupců nese číslo migrace');
});

test('databáze: stávající vazby s celým zbožím, CHECK, cizí klíče, kaskáda, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m099${Date.now()}`;
    // Stav před migrací (transakce se na konci vrátí): tabulka ani sloupce nejsou.
    await tx`DROP TABLE IF EXISTS objednavky_vykryte_skladem`;
    await tx`ALTER TABLE nakupni_doklady_objednavky DROP COLUMN IF EXISTS kody_zbytku`;
    await tx`ALTER TABLE nakupni_doklady_objednavky DROP COLUMN IF EXISTS smisena`;
    const shop = await novyEshop(tx, r);
    const autor = await novyUzivatel(tx, `${r}@example.invalid`);
    await tx`INSERT INTO shop_orders (id, shop_id, order_number, status, email, total_price)
             VALUES (${`${r}o`}, ${shop}, ${r}, 'Přijata', 'm@example.invalid', 100)`;
    await tx`INSERT INTO nakupni_doklady (id, druh, cislo, stav, shop_id) VALUES (${`${r}vo`}, 'vydana_objednavka', ${`VO-${r}`}, 'rozpracovana', ${shop})`;
    await tx`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${`${r}vo`}, ${`${r}o`})`;

    await tx.unsafe(OBSAH);
    const vazba = async () => (await tx`SELECT kody_zbytku FROM nakupni_doklady_objednavky WHERE doklad_id = ${`${r}vo`}`)[0]?.kody_zbytku;
    const smisena = async () => (await tx`SELECT smisena FROM nakupni_doklady_objednavky WHERE doklad_id = ${`${r}vo`}`)[0]?.smisena;
    assert.deepEqual(await vazba(), [], 'stávající vazba je s celým zbožím');
    assert.equal(await smisena(), false, 'a není smíšená');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE nakupni_doklady_objednavky SET kody_zbytku = NULL WHERE doklad_id = ${`${r}vo`}`), '23502', 'NOT NULL');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE nakupni_doklady_objednavky SET smisena = NULL WHERE doklad_id = ${`${r}vo`}`), '23502', 'NOT NULL smisena');

    await tx`INSERT INTO objednavky_vykryte_skladem (order_id, zdroj, created_by) VALUES (${`${r}o`}, 'plan-webu', ${autor})`;
    const [z] = await tx`SELECT zdroj, detail, created_by, created_at FROM objednavky_vykryte_skladem WHERE order_id = ${`${r}o`}`;
    assert.deepEqual([z.zdroj, z.detail, z.created_by], ['plan-webu', {}, autor]);
    assert.ok(z.created_at instanceof Date, 'created_at má výchozí NOW()');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE objednavky_vykryte_skladem SET zdroj = 'jine' WHERE order_id = ${`${r}o`}`), '23514', 'jen plan-webu a sklad');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE objednavky_vykryte_skladem SET zdroj = 'sklad' WHERE order_id = ${`${r}o`}`), 'projde');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO objednavky_vykryte_skladem (order_id, zdroj) VALUES (${`${r}neni`}, 'sklad')`), '23503', 'objednávka musí existovat');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO objednavky_vykryte_skladem (order_id, zdroj) VALUES (${`${r}o`}, 'sklad')`), '23505', 'jedna značka na objednávku');

    // Opakované spuštění: značka, kódy zbytku i příznak smíšené zůstanou.
    await tx`UPDATE nakupni_doklady_objednavky SET kody_zbytku = '{A1}', smisena = TRUE WHERE doklad_id = ${`${r}vo`}`;
    await tx.unsafe(OBSAH);
    assert.deepEqual(await vazba(), ['A1'], 'opakované spuštění kódy nemění');
    assert.equal(await smisena(), true, 'ani příznak smíšené');
    const pocet = async () => (await tx`SELECT COUNT(*)::int AS n FROM objednavky_vykryte_skladem WHERE order_id = ${`${r}o`}`)[0].n;
    assert.equal(await pocet(), 1, 'opakované spuštění značku nechá');

    await tx`DELETE FROM users WHERE id = ${autor}`;
    assert.equal((await tx`SELECT created_by FROM objednavky_vykryte_skladem WHERE order_id = ${`${r}o`}`)[0].created_by, null,
      'smazaný autor zůstane jako NULL, značka ne');

    await tx`DELETE FROM shop_orders WHERE id = ${`${r}o`}`;
    assert.equal(await pocet(), 0, 'smazaná objednávka vezme značku');
    assert.equal(await vazba(), undefined, 'i vazbu (jako dřív)');
  });
});
