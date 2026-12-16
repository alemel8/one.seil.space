// Migrace 096 (ekonomika objednávky: ruční nákup dopravy pro záložku
// Ekonomika na detailu přijaté objednávky) poběží při startu nad živou
// databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka ekonomika_objednavek bez vlastního id: objednávka
//    kaskádou, autor SET NULL, částka s CHECK;
//  - jen přidává: žádný UPDATE, DELETE, DROP ani ALTER, hlavně žádný sloupec
//    v shop_orders (API e-shopů vrací objednávky jako SELECT o.*, vzor 074);
//  - v databázi: CHECK odmítne zápornou částku i milion, NULL projde,
//    objednávka musí existovat, smazaný autor zůstane jako NULL, smazaná
//    objednávka vezme svůj řádek, opakované spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-096.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, novyEshop, novyUzivatel } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/096_ekonomika_objednavek.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka ekonomika_objednavek: kaskáda s objednávkou, autor SET NULL, bez id', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['ekonomika_objednavek']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka).sort(), ['shop_orders', 'users']);
  assert.match(tabulka, /order_id TEXT PRIMARY KEY REFERENCES shop_orders\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /doprava_nakup NUMERIC\(10,2\) CHECK \(doprava_nakup IS NULL OR \(doprava_nakup >= 0 AND doprava_nakup < 1000000\)\)/);
  assert.match(tabulka, /upravil INTEGER REFERENCES users\(id\) ON DELETE SET NULL/);
  assert.match(tabulka, /upraveno_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/);
  assert.doesNotMatch(tabulka, /\bid (TEXT|SERIAL|INT|INTEGER|BIGSERIAL)/, 'bez vlastního id (test/public-id.test.js), adresa je adresa objednávky');
  assert.doesNotMatch(tabulka, /doprava_nakup[^,]*NOT NULL/, 'NULL = stejně jako prodej dopravy');
});

test('jen přidává: tabulka a komentáře, do shop_orders ani jiné tabulky nesahá', () => {
  for (const p of PRIKAZY) {
    assert.match(p, /^(SET LOCAL lock_timeout|CREATE TABLE IF NOT EXISTS ekonomika_objednavek \(|COMMENT ON (TABLE|COLUMN) ekonomika_objednavek\b)/, p.slice(0, 80));
    assert.doesNotMatch(p, /\b(UPDATE|DELETE FROM|DROP|ALTER|INSERT|TRUNCATE)\b/i, p.slice(0, 80));
  }
  assert.ok(!/ALTER TABLE shop_orders/i.test(OBSAH), 'žádný sloupec v shop_orders: SELECT o.* by ho poslal e-shopům');
  assert.match(OBSAH, /Migrace 096\./, 'komentář tabulky nese číslo migrace');
});

test('databáze: CHECK, NULL, cizí klíče, kaskáda, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m096${Date.now()}`;
    await tx.unsafe(OBSAH);
    const shop = await novyEshop(tx, r);
    const autor = await novyUzivatel(tx, `${r}@example.invalid`);
    await tx`INSERT INTO shop_orders (id, shop_id, order_number, status, email, total_price)
             VALUES (${`${r}o`}, ${shop}, ${r}, 'Přijata', 'm@example.invalid', 100)`;
    await tx`INSERT INTO ekonomika_objednavek (order_id, doprava_nakup, upravil) VALUES (${`${r}o`}, 58.5, ${autor})`;
    const [radek] = await tx`SELECT doprava_nakup, upravil, upraveno_at FROM ekonomika_objednavek WHERE order_id = ${`${r}o`}`;
    assert.equal(radek.doprava_nakup, '58.50', 'NUMERIC(10,2) na haléře');
    assert.equal(radek.upravil, autor);
    assert.ok(radek.upraveno_at instanceof Date, 'upraveno_at má výchozí NOW()');

    const nastav = (hodnota) => pokus(tx, (sp) => sp`UPDATE ekonomika_objednavek SET doprava_nakup = ${hodnota} WHERE order_id = ${`${r}o`}`);
    assert.equal(await nastav(-1), '23514', 'záporná částka neprojde');
    assert.equal(await nastav(-0.01), '23514', 'ani haléř pod nulou');
    assert.equal(await nastav(1000000), '23514', 'milion neprojde');
    assert.equal(await nastav(999999.99), 'projde');
    assert.equal(await nastav(0), 'projde', 'nula projde (doprava zdarma i pro SEIL)');
    assert.equal(await nastav(null), 'projde', 'NULL = stejně jako prodej');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO ekonomika_objednavek (order_id, doprava_nakup) VALUES (${`${r}neni`}, 1)`), '23503', 'objednávka musí existovat');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO ekonomika_objednavek (order_id, doprava_nakup) VALUES (${`${r}o`}, 1)`), '23505', 'jeden řádek na objednávku');

    const pocet = async () => (await tx`SELECT COUNT(*)::int AS n FROM ekonomika_objednavek WHERE order_id = ${`${r}o`}`)[0].n;
    await tx.unsafe(OBSAH);
    assert.equal(await pocet(), 1, 'opakované spuštění nic nezmění');

    await tx`DELETE FROM users WHERE id = ${autor}`;
    const [poSmazani] = await tx`SELECT upravil FROM ekonomika_objednavek WHERE order_id = ${`${r}o`}`;
    assert.equal(poSmazani.upravil, null, 'smazaný autor zůstane jako NULL, řádek ne');

    await tx`DELETE FROM shop_orders WHERE id = ${`${r}o`}`;
    assert.equal(await pocet(), 0, 'smazaná objednávka vezme svůj řádek');
  });
});
