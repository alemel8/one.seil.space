// Migrace 095 (balík Zásilkovny po zaplacení převodem) poběží při startu nad
// živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka podani_baliku bez vlastního id (kaskáda s
//    objednávkou, uživatel SET NULL) a dva přidané sloupce shops s výchozí
//    hodnotou: sloupce shop_orders se nemění (weby čtou objednávku jako o.*);
//  - jediný UPDATE zapíná přepínač Toneráčku a Dílny Vlněnky (rozhodnutí
//    majitele 16. 12. 2026) a jen tam, kde je vypnutý: Toneráček od NOW(),
//    Dílna od jednorázového podání balíků 16. 12. 2026 ve 13:33;
//  - v databázi: kódy, zdroj a délka chyby hlídané CHECKem, řádek na
//    objednávku, smazaná objednávka řádek vezme, smazaný uživatel zůstane
//    jako NULL, opakované spuštění neposune okamžik zapnutí.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-095.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, novyUzivatel } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/095_balik_po_zaplaceni.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka podani_baliku s kaskádou a bez id', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['podani_baliku']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka).sort(), ['shop_orders', 'users']);
  assert.match(tabulka, /order_id TEXT PRIMARY KEY REFERENCES shop_orders\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /uzivatel_id INT REFERENCES users\(id\) ON DELETE SET NULL/);
  assert.match(tabulka, /pokusu SMALLINT NOT NULL DEFAULT 0/);
  // nejiste: web vrátil 502 „Balík se nepodařilo podat“, zásilka mohla vzniknout (automat ho neopakuje).
  for (const kod of ['bez-odpovedi', 'chyba-webu', 'nejiste', 'odmitnuto', 'nastaveni', 'bez-vydejniho-mista', 'bez-emailu']) {
    assert.ok(tabulka.includes(`'${kod}'`), `kód ${kod} v CHECKu`);
  }
  assert.doesNotMatch(tabulka, /(^|[(,])\s*id\s/, 'bez vlastního id (test/public-id.test.js)');
});

test('jen přidává: tabulka, komentáře, dva sloupce shops a zapnutí dvou e-shopů', () => {
  for (const p of PRIKAZY) {
    assert.match(p, /^(SET LOCAL lock_timeout|CREATE TABLE IF NOT EXISTS podani_baliku|COMMENT ON|ALTER TABLE shops ADD COLUMN IF NOT EXISTS balik_po_zaplaceni(_od)? |UPDATE shops SET balik_po_zaplaceni = TRUE)/, p.slice(0, 90));
    assert.doesNotMatch(p, /ALTER TABLE shop_orders|DELETE FROM|DROP /i, 'shop_orders beze změny, nic se nemaže');
  }
  assert.ok(PRIKAZY.includes('ALTER TABLE shops ADD COLUMN IF NOT EXISTS balik_po_zaplaceni BOOLEAN NOT NULL DEFAULT FALSE'));
  assert.ok(PRIKAZY.includes('ALTER TABLE shops ADD COLUMN IF NOT EXISTS balik_po_zaplaceni_od TIMESTAMPTZ'));
  const zapnuti = PRIKAZY.filter(p => p.startsWith('UPDATE'));
  assert.deepEqual(zapnuti, [
    "UPDATE shops SET balik_po_zaplaceni = TRUE, balik_po_zaplaceni_od = CASE WHEN slug = 'dilnavlnenka' "
      + "THEN TIMESTAMPTZ '2026-12-16 13:33:00 Europe/Prague' ELSE NOW() END "
      + "WHERE slug IN ('toneracek', 'dilnavlnenka') AND NOT balik_po_zaplaceni",
  ]);
});

test('databáze: CHECKy, řádek na objednávku, kaskády, zapnutí e-shopů a opakování', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m095${Date.now()}`;
    // Přepínač obou e-shopů vypnutý: migrace je zapne. Chybějící e-shop se
    // v transakci založí (v čisté testovací databázi Dílna není).
    for (const slug of ['toneracek', 'dilnavlnenka']) {
      await tx`INSERT INTO shops (slug, name, active) VALUES (${slug}, ${slug}, FALSE) ON CONFLICT (slug) DO NOTHING`;
    }
    await tx.unsafe(OBSAH);
    await tx`UPDATE shops SET balik_po_zaplaceni = FALSE, balik_po_zaplaceni_od = NULL WHERE slug IN ('toneracek', 'dilnavlnenka')`;
    const [jiny] = await tx`INSERT INTO shops (slug, name, active) VALUES (${r}, ${r}, FALSE) RETURNING id, balik_po_zaplaceni, balik_po_zaplaceni_od`;
    assert.equal(jiny.balik_po_zaplaceni, false, 'nový e-shop má přepínač vypnutý');
    assert.equal(jiny.balik_po_zaplaceni_od, null);

    await tx.unsafe(OBSAH);
    const zapnute = await tx`SELECT slug, balik_po_zaplaceni, balik_po_zaplaceni_od IS NOT NULL AS od FROM shops
                             WHERE slug IN ('toneracek', 'dilnavlnenka', ${r}) ORDER BY slug`;
    assert.deepEqual(zapnute.map(s => [s.slug, s.balik_po_zaplaceni, s.od]).sort(), [
      ['dilnavlnenka', true, true], ['toneracek', true, true], [r, false, false],
    ].sort());
    // Dílna od jednorázového běhu 16. 12. 2026 ve 13:33 (pražský čas = 12:33 UTC),
    // Toneráček od chvíle migrace.
    const zacatky = Object.fromEntries((await tx`
      SELECT slug, balik_po_zaplaceni_od AS od, balik_po_zaplaceni_od = NOW() AS ted
        FROM shops WHERE slug IN ('toneracek', 'dilnavlnenka')`).map(s => [s.slug, s]));
    assert.equal(zacatky.dilnavlnenka.od.toISOString(), '2026-12-16T12:33:00.000Z');
    assert.equal(zacatky.toneracek.ted, true, 'Toneráček od NOW() transakce migrace');

    // Opakované spuštění okamžik zapnutí neposune.
    await tx`UPDATE shops SET balik_po_zaplaceni_od = '2026-12-01T08:00:00Z' WHERE slug IN ('toneracek', 'dilnavlnenka')`;
    await tx.unsafe(OBSAH);
    const od = await tx`SELECT balik_po_zaplaceni_od FROM shops WHERE slug IN ('toneracek', 'dilnavlnenka')`;
    for (const s of od) assert.equal(s.balik_po_zaplaceni_od.toISOString(), '2026-12-01T08:00:00.000Z');

    await tx`INSERT INTO shop_orders (id, shop_id, order_number, status, email, total_price) VALUES (${`${r}o`}, ${jiny.id}, ${r}, 'Zaplaceno', 'm@example.invalid', 1)`;
    const uzivatel = await novyUzivatel(tx, `${r}@example.invalid`);
    await tx`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, zdroj, uzivatel_id, posledni_pokus_at)
             VALUES (${`${r}o`}, 1, 'chyba-webu', 'HTTP 502', 'rucne', ${uzivatel}, NOW())`;
    const [radek] = await tx`SELECT * FROM podani_baliku WHERE order_id = ${`${r}o`}`;
    assert.equal(radek.pokusu, 1);
    assert.equal(radek.podano_at, null);
    assert.ok(radek.created_at instanceof Date);

    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO podani_baliku (order_id) VALUES (${`${r}o`})`), '23505', 'jeden řádek na objednávku');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE podani_baliku SET kod = 'jiny' WHERE order_id = ${`${r}o`}`), '23514', 'kód jen ze seznamu');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE podani_baliku SET zdroj = 'web' WHERE order_id = ${`${r}o`}`), '23514', 'zdroj jen ze seznamu');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE podani_baliku SET chyba = ${'x'.repeat(501)} WHERE order_id = ${`${r}o`}`), '23514', 'chyba nejvýš 500 znaků');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE podani_baliku SET pokusu = -1 WHERE order_id = ${`${r}o`}`), '23514', 'pokusy nezáporné');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO podani_baliku (order_id) VALUES (${`${r}neni`})`), '23503', 'jen k existující objednávce');
    for (const kod of ['', 'bez-odpovedi', 'chyba-webu', 'nejiste', 'odmitnuto', 'nastaveni', 'bez-vydejniho-mista', 'bez-emailu']) {
      assert.equal(await pokus(tx, (sp) => sp`UPDATE podani_baliku SET kod = ${kod} WHERE order_id = ${`${r}o`}`), 'projde', kod);
    }

    await tx`DELETE FROM users WHERE id = ${uzivatel}`;
    const [bezUzivatele] = await tx`SELECT uzivatel_id FROM podani_baliku WHERE order_id = ${`${r}o`}`;
    assert.equal(bezUzivatele.uzivatel_id, null, 'smazaný uživatel zůstane jako NULL');

    await tx.unsafe(OBSAH);
    const [{ n: poOpakovani }] = await tx`SELECT COUNT(*)::int AS n FROM podani_baliku WHERE order_id = ${`${r}o`}`;
    assert.equal(poOpakovani, 1, 'opakované spuštění řádky nemění');

    await tx`DELETE FROM shop_orders WHERE id = ${`${r}o`}`;
    const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM podani_baliku WHERE order_id = ${`${r}o`}`;
    assert.equal(n, 0, 'smazaná objednávka řádek vezme');
  });
});
