// Migrace 094 (potvrzení přijaté platby převodem) poběží při startu nad
// živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - ALTER jen přidává dva sloupce do shops: přepínač s výchozím FALSE
//    a okamžik zapnutí bez výchozí hodnoty (starý kontejner je nezná);
//  - jediná nová tabulka potvrzeni_plateb bez vlastního id, kaskáda
//    s objednávkou, smazaná zálohovka jen uvolní odkaz;
//  - jediný UPDATE zapne Toneráček a Dílnu Vlněnku, nic se nemaže;
//  - v databázi: oba e-shopy zapnuté od okamžiku migrace, nový e-shop
//    vypnutý, deník jen se známými stavy a nejvýš jeden řádek na
//    objednávku, opakované spuštění nic nezmění (ani okamžik zapnutí).
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-094.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/094_potvrzeni_platby.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('ALTER jen přidává dva sloupce do shops: přepínač s výchozím FALSE, okamžik zapnutí bez výchozí hodnoty', () => {
  assert.deepEqual(PRIKAZY.filter((p) => /^ALTER\b/i.test(p)), [
    'ALTER TABLE shops ADD COLUMN IF NOT EXISTS potvrzeni_platby BOOLEAN NOT NULL DEFAULT FALSE',
    'ALTER TABLE shops ADD COLUMN IF NOT EXISTS potvrzeni_platby_od TIMESTAMPTZ',
  ]);
});

test('jediná nová tabulka potvrzeni_plateb bez id: kaskáda s objednávkou, zálohovka SET NULL', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['potvrzeni_plateb']);
  const tabulka = PRIKAZY.find((p) => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka).sort(), ['accounting_invoices', 'shop_orders', 'shops']);
  assert.match(tabulka, /order_id TEXT PRIMARY KEY REFERENCES shop_orders\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /proforma_id TEXT REFERENCES accounting_invoices\(id\) ON DELETE SET NULL/);
  assert.match(tabulka, /stav TEXT NOT NULL CHECK \(stav IN \('odeslano', 'chyba'\)\)/);
  assert.match(tabulka, /pokusu SMALLINT NOT NULL DEFAULT 1 CHECK \(pokusu >= 1\)/);
  assert.doesNotMatch(tabulka, /\bid (TEXT|SERIAL|INT)/, 'deník bez vlastního id (test/public-id.test.js)');
});

test('jediný UPDATE zapne Toneráček a Dílnu Vlněnku, nic se nemaže', () => {
  assert.deepEqual(PRIKAZY.filter((p) => /^UPDATE\b/i.test(p)), [
    "UPDATE shops SET potvrzeni_platby = TRUE, potvrzeni_platby_od = NOW() WHERE slug IN ('toneracek', 'dilnavlnenka') AND NOT potvrzeni_platby",
  ]);
  for (const p of PRIKAZY) {
    assert.match(p, /^(SET LOCAL lock_timeout|ALTER TABLE shops ADD COLUMN IF NOT EXISTS|COMMENT ON|CREATE TABLE IF NOT EXISTS|UPDATE shops) /, p.slice(0, 60));
    assert.doesNotMatch(p, /^(DELETE|TRUNCATE|INSERT)\b|\bDROP\b/i, p.slice(0, 60));
  }
});

test('databáze: zapnuté e-shopy, nový vypnutý, deník, kaskády, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m094${Date.now()}`;
    for (const [slug, name] of [['toneracek', 'Toneráček.cz'], ['dilnavlnenka', 'Dílna Vlněnka']]) {
      await tx`INSERT INTO shops (slug, name, url) VALUES (${slug}, ${name}, '') ON CONFLICT (slug) DO NOTHING`;
    }
    // Stav před migrací: oba vypnuté, bez okamžiku zapnutí.
    await tx`UPDATE shops SET potvrzeni_platby = FALSE, potvrzeni_platby_od = NULL WHERE slug IN ('toneracek', 'dilnavlnenka')`;
    await tx.unsafe(OBSAH);

    const [{ ted }] = await tx`SELECT NOW() AS ted`;
    const zapnute = await tx`
      SELECT slug, potvrzeni_platby, potvrzeni_platby_od FROM shops WHERE slug IN ('toneracek', 'dilnavlnenka') ORDER BY slug`;
    assert.deepEqual(zapnute.map((s) => [s.slug, s.potvrzeni_platby, s.potvrzeni_platby_od?.getTime()]),
      [['dilnavlnenka', true, ted.getTime()], ['toneracek', true, ted.getTime()]], 'zapnuté od okamžiku migrace');

    const [shop] = await tx`INSERT INTO shops (slug, name, url) VALUES (${`${r}-s`}, ${r}, '') RETURNING id, potvrzeni_platby, potvrzeni_platby_od`;
    assert.deepEqual([shop.potvrzeni_platby, shop.potvrzeni_platby_od], [false, null], 'nový e-shop vypnutý');

    await tx`INSERT INTO shop_orders (id, shop_id, order_number) VALUES (${`${r}-o1`}, ${shop.id}, '1'), (${`${r}-o2`}, ${shop.id}, '2')`;
    await tx`INSERT INTO accounting_invoices (id, type, number, status, order_id, shop_id)
             VALUES (${`${r}-zf`}, 'proforma', ${`ZF${r}`}, 'Zaplacena', ${`${r}-o1`}, ${shop.id})`;
    const zapis = (sp, over = {}) => sp`
      INSERT INTO potvrzeni_plateb ${sp({ order_id: `${r}-o1`, shop_id: shop.id, email: 'jana@platba-test.cz', stav: 'odeslano', ...over })}`;
    assert.equal(await pokus(tx, (sp) => zapis(sp, { proforma_id: `${r}-zf` })), 'projde');
    const [radek] = await tx`SELECT pokusu, chyba, resend_id, odeslano_at, posledni_pokus_at FROM potvrzeni_plateb WHERE order_id = ${`${r}-o1`}`;
    assert.deepEqual([radek.pokusu, radek.chyba, radek.resend_id, radek.odeslano_at], [1, '', '', null], 'výchozí hodnoty');
    assert.ok(radek.posledni_pokus_at instanceof Date);
    assert.equal(await pokus(tx, (sp) => zapis(sp)), '23505', 'jeden řádek na objednávku');
    assert.equal(await pokus(tx, (sp) => zapis(sp, { order_id: `${r}-o2`, stav: 'jinak' })), '23514', 'jen známé stavy');
    assert.equal(await pokus(tx, (sp) => zapis(sp, { order_id: `${r}-o2`, pokusu: 0 })), '23514', 'aspoň jeden pokus');
    assert.equal(await pokus(tx, (sp) => zapis(sp, { order_id: `${r}-neni` })), '23503', 'jen k existující objednávce');

    await tx`DELETE FROM accounting_invoices WHERE id = ${`${r}-zf`}`;
    const [poZalohovce] = await tx`SELECT proforma_id FROM potvrzeni_plateb WHERE order_id = ${`${r}-o1`}`;
    assert.equal(poZalohovce.proforma_id, null, 'smazaná zálohovka jen uvolní odkaz');

    await tx`UPDATE shops SET potvrzeni_platby_od = '2026-12-01T00:00:00Z' WHERE slug = 'toneracek'`;
    await tx.unsafe(OBSAH);
    const [ton] = await tx`SELECT potvrzeni_platby, potvrzeni_platby_od FROM shops WHERE slug = 'toneracek'`;
    assert.deepEqual([ton.potvrzeni_platby, ton.potvrzeni_platby_od.toISOString()], [true, '2026-12-01T00:00:00.000Z'],
      'opakované spuštění okamžik zapnutí neposune');
    const pocet = async () => (await tx`SELECT COUNT(*)::int AS n FROM potvrzeni_plateb WHERE order_id = ${`${r}-o1`}`)[0].n;
    assert.equal(await pocet(), 1, 'deník opakované spuštění nechá');

    await tx`DELETE FROM shop_orders WHERE id = ${`${r}-o1`}`;
    assert.equal(await pocet(), 0, 'smazaná objednávka řádek vezme');
  });
});
