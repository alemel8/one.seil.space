// Migrace 082 (vydaná objednávka z expedice do skladu, etapa E3) poběží při
// startu nad živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka nakupni_doklady_objednavky (bez vlastního id,
//    kaskáda s dokladem i objednávkou);
//  - ALTER jen přidává sloupce (příznaky s výchozím FALSE, vazba na běh
//    s SET NULL) a CHECK; jediný UPDATE zapne Toneráček;
//  - v databázi: příznak e-shopu i běhu je výchozí FALSE (starý kontejner
//    je nezná), vazba na běh jen u objednávky a nejvýš jedna na běh,
//    smazaný běh vazbu uvolní, vazby objednávek mizí s dokladem
//    i objednávkou, opakované spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-082.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/082_objednavka_z_expedice.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka nakupni_doklady_objednavky s kaskádami a bez id', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['nakupni_doklady_objednavky']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka).sort(), ['nakupni_doklady', 'shop_orders']);
  assert.match(tabulka, /doklad_id TEXT NOT NULL REFERENCES nakupni_doklady\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /order_id TEXT NOT NULL REFERENCES shop_orders\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /PRIMARY KEY \(doklad_id, order_id\)/);
  assert.doesNotMatch(tabulka, /\bid (TEXT|SERIAL|INT)/, 'vazební tabulka bez vlastního id (test/public-id.test.js ve větvi UUID)');
});

test('ALTER jen přidává sloupce a CHECK, jediný UPDATE zapne Toneráček', () => {
  const altery = PRIKAZY.filter(p => /^ALTER\b/i.test(p));
  for (const p of altery) {
    assert.match(p, /^ALTER TABLE (shops|warehouse_dispatches|nakupni_doklady) (ADD COLUMN IF NOT EXISTS|DROP CONSTRAINT IF EXISTS|ADD CONSTRAINT) /, p);
  }
  const sloupce = altery.filter(p => /ADD COLUMN/.test(p));
  assert.deepEqual(sloupce.map(p => p.match(/ADD COLUMN IF NOT EXISTS (\w+)/)[1]), ['expedice_objednavka', 's_objednavkou', 'warehouse_dispatch_id']);
  for (const p of sloupce.slice(0, 2)) assert.match(p, /BOOLEAN NOT NULL DEFAULT FALSE$/, 'starý kontejner příznak nezná, výchozí ne');
  assert.match(sloupce[2], /REFERENCES warehouse_dispatches\(id\) ON DELETE SET NULL$/);
  const zahozene = altery.map(p => p.match(/DROP CONSTRAINT IF EXISTS (\w+)/)?.[1]).filter(Boolean);
  assert.deepEqual(zahozene, ['nakupni_doklady_expedice_jen_objednavka'], 'zahazuje jen vlastní CHECK (opakované spuštění)');
  const update = PRIKAZY.filter(p => /^UPDATE\b/i.test(p));
  assert.deepEqual(update, ["UPDATE shops SET expedice_objednavka = TRUE WHERE slug = 'toneracek' AND NOT expedice_objednavka"]);
  for (const p of PRIKAZY) assert.doesNotMatch(p, /^(DELETE|TRUNCATE|INSERT)\b|\bDROP (TABLE|COLUMN|INDEX)\b/i, p.slice(0, 60));
});

test('databáze: příznaky, vazba na běh, vazby objednávek, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m082${Date.now()}`;
    await tx`INSERT INTO shops (slug, name, url) VALUES ('toneracek', 'Toneráček.cz', '') ON CONFLICT (slug) DO NOTHING`;
    await tx.unsafe(OBSAH);

    const [ton] = await tx`SELECT expedice_objednavka FROM shops WHERE slug = 'toneracek'`;
    assert.equal(ton.expedice_objednavka, true, 'Toneráček zapnutý');
    const [shop] = await tx`INSERT INTO shops (slug, name, url) VALUES (${`${r}-s`}, ${r}, '') RETURNING id, expedice_objednavka`;
    assert.equal(shop.expedice_objednavka, false, 'nový e-shop vypnutý');
    const [beh] = await tx`
      INSERT INTO warehouse_dispatches (shop_id, kind, run_date, status, attempt) VALUES (${shop.id}, 'rucni', '2026-12-14', 'odeslano', 1)
      RETURNING id, s_objednavkou`;
    assert.equal(beh.s_objednavkou, false, 'běh starého kontejneru bez příznaku');

    const doklad = (sp, pripona, sloupce) => sp`
      INSERT INTO nakupni_doklady ${sp({ id: `${r}${pripona}`, cislo: `T${r}${pripona}`, nazev: 'Test', ...sloupce })}`;
    assert.equal(await pokus(tx, (sp) => doklad(sp, 'vo', { druh: 'vydana_objednavka', stav: 'objednana', warehouse_dispatch_id: beh.id })), 'projde');
    assert.equal(await pokus(tx, (sp) => doklad(sp, 'vo2', { druh: 'vydana_objednavka', stav: 'objednana', warehouse_dispatch_id: beh.id })), '23505', 'jedna objednávka na běh');
    assert.equal(await pokus(tx, (sp) => doklad(sp, 'pn', { druh: 'prijata_nabidka', stav: 'nova', warehouse_dispatch_id: beh.id })), '23514', 'běh jen u objednávky');

    await tx`INSERT INTO shop_orders (id, shop_id, order_number) VALUES (${`${r}-o1`}, ${shop.id}, '1'), (${`${r}-o2`}, ${shop.id}, '2')`;
    await tx`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${`${r}vo`}, ${`${r}-o1`}), (${`${r}vo`}, ${`${r}-o2`})`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${`${r}vo`}, ${`${r}-o1`})`), '23505', 'vazba jednou');
    await tx`DELETE FROM shop_orders WHERE id = ${`${r}-o2`}`;
    const pocet = async () => (await tx`SELECT COUNT(*)::int AS n FROM nakupni_doklady_objednavky WHERE doklad_id = ${`${r}vo`}`)[0].n;
    assert.equal(await pocet(), 1, 'smazaná objednávka vazbu vezme');

    await tx.unsafe(OBSAH);
    assert.equal(await pocet(), 1, 'opakované spuštění nic nezmění');

    await tx`DELETE FROM warehouse_dispatches WHERE id = ${beh.id}`;
    const [{ warehouse_dispatch_id: po }] = await tx`SELECT warehouse_dispatch_id FROM nakupni_doklady WHERE id = ${`${r}vo`}`;
    assert.equal(po, null, 'smazaný běh vazbu uvolní');
    await tx`DELETE FROM nakupni_doklady WHERE id = ${`${r}vo`}`;
    assert.equal(await pocet(), 0, 'smazaný doklad vazby vezme');
  });
});
