// Migrace 093 (rozpad vydané objednávky zboží, etapa R1) poběží při startu
// nad živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka nakupni_doklady_rozpad (bez vlastního id, kaskáda
//    s dokladem i objednávkou, karta RESTRICT, autor SET NULL) a jeden
//    přidaný sloupec nakupni_doklady.rozpad_at s NULL;
//  - žádný UPDATE ani mazání: starý kontejner o tabulce neví;
//  - v databázi: zbytek do skladu (objednávka NULL) jednou na řádek a kartu,
//    kusy kladné, smazaná objednávka a doklad rozpad vezmou, karta se
//    rozpadem smazat nedá, opakované spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-093.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/093_rozpad_vydanych_objednavek.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka nakupni_doklady_rozpad s kaskádami a bez id', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['nakupni_doklady_rozpad']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka).sort(), ['nakupni_doklady', 'shop_orders', 'sklad_polozky', 'users']);
  assert.match(tabulka, /doklad_id TEXT NOT NULL REFERENCES nakupni_doklady\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /order_id TEXT REFERENCES shop_orders\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /sklad_polozka_id INT NOT NULL REFERENCES sklad_polozky\(id\) ON DELETE RESTRICT/);
  assert.match(tabulka, /created_by INT REFERENCES users\(id\) ON DELETE SET NULL/);
  assert.match(tabulka, /UNIQUE NULLS NOT DISTINCT \(doklad_id, kod, sklad_polozka_id, order_id\)/);
  assert.doesNotMatch(tabulka, /\bid (TEXT|SERIAL|INT|BIGSERIAL)/, 'vazební tabulka bez vlastního id (test/public-id.test.js)');
});

test('jen přidává: sloupec s NULL, tabulka, indexy, komentáře a širší CHECK problémů', () => {
  for (const p of PRIKAZY) {
    assert.match(p, /^(SET LOCAL|CREATE TABLE IF NOT EXISTS|CREATE INDEX IF NOT EXISTS|COMMENT ON|ALTER TABLE nakupni_doklady ADD COLUMN IF NOT EXISTS rozpad_at TIMESTAMPTZ$|ALTER TABLE obchod_problemy (DROP|ADD) CONSTRAINT)/, p.slice(0, 80));
  }
  // Nový CHECK je nadmnožinou toho z migrace 072 (starý kontejner zapisuje dál).
  const stary = readFileSync(new URL('../migrations/072_sklad_podle_faktur.sql', import.meta.url), 'utf8');
  const druhy = (text) => new Set([...text.slice(text.lastIndexOf('obchod_problemy_druh_check CHECK')).matchAll(/'([a-z-]+)'/g)].map(m => m[1]));
  const nove = druhy(OBSAH);
  for (const d of druhy(stary)) assert.ok(nove.has(d), `druh ${d} zůstává`);
  assert.ok(nove.has('dodavka-chybi'));
});

test('databáze: zbytek jednou, kusy, kaskády, karta, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m093${Date.now()}`;
    await tx.unsafe(OBSAH);
    const [shop] = await tx`INSERT INTO shops (slug, name) VALUES (${r}, ${r}) RETURNING id`;
    await tx`INSERT INTO shop_orders (id, shop_id, order_number, status, email, total_price) VALUES (${`${r}o`}, ${shop.id}, ${r}, 'Přijata', 'm@example.invalid', 1)`;
    const [karta] = await tx`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`M093-${Date.now()}`}, 'Test') RETURNING id`;
    await tx`INSERT INTO nakupni_doklady ${tx({ id: `${r}vo`, druh: 'vydana_objednavka', cislo: `T${r}vo`, stav: 'objednana', nazev: 'Test' })}`;
    const [{ rozpad_at: pred }] = await tx`SELECT rozpad_at FROM nakupni_doklady WHERE id = ${`${r}vo`}`;
    assert.equal(pred, null, 'nový sloupec je NULL');

    await tx`INSERT INTO nakupni_doklady_rozpad (doklad_id, kod, sklad_polozka_id, order_id, pocet)
             VALUES (${`${r}vo`}, '123', ${karta.id}, ${`${r}o`}, 4), (${`${r}vo`}, '123', ${karta.id}, NULL, 6)`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO nakupni_doklady_rozpad (doklad_id, kod, sklad_polozka_id, order_id, pocet)
      VALUES (${`${r}vo`}, '123', ${karta.id}, NULL, 1)`), '23505', 'zbytek do skladu jednou na řádek a kartu');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO nakupni_doklady_rozpad (doklad_id, kod, sklad_polozka_id, order_id, pocet)
      VALUES (${`${r}vo`}, '124', ${karta.id}, NULL, 0)`), '23514', 'kusy kladné');
    assert.equal(await pokus(tx, (sp) => sp`DELETE FROM sklad_polozky WHERE id = ${karta.id}`), '23503', 'karta s rozpadem se smazat nedá');
    const pocet = async () => (await tx`SELECT COUNT(*)::int AS n FROM nakupni_doklady_rozpad WHERE doklad_id = ${`${r}vo`}`)[0].n;

    await tx`DELETE FROM shop_orders WHERE id = ${`${r}o`}`;
    assert.equal(await pocet(), 1, 'smazaná objednávka svůj rozpad vezme, zbytek zůstane');

    await tx.unsafe(OBSAH);
    assert.equal(await pocet(), 1, 'opakované spuštění nic nezmění');

    await tx`DELETE FROM nakupni_doklady WHERE id = ${`${r}vo`}`;
    assert.equal(await pocet(), 0, 'smazaný doklad rozpad vezme');
  });
});
