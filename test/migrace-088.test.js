// Migrace 088 (Marketing → Rozesílky, e-mail po objednávce) poběží při
// startu nad živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen nové tabulky, odkazy jen na shops, users, shop_orders a sebe;
//    v existujících tabulkách nic: žádný ALTER, UPDATE, DELETE ani DROP;
//  - práva na novou stránku převzatá z Přehledu marketingu, nic se nepřepíše;
//  - v databázi: adresy jen malými písmeny, CHECK stavů a dní, jedna
//    adresa na rozesílku, jeden záznam na objednávku a kaskády.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-088.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyUzivatel, novyEshop, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/088_rozesilky.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const TABULKY = ['rozesilky_adresy', 'rozesilky', 'rozesilky_prijemci', 'automaticke_emaily', 'emaily_po_objednavce'];

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jen nové tabulky s odkazy na shops, users, shop_orders a sebe', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), TABULKY);
  const povolene = new Set(['shops', 'users', 'shop_orders', 'rozesilky']);
  for (const p of PRIKAZY.filter((x) => x.startsWith('CREATE TABLE'))) {
    for (const cil of odkazy(p)) assert.ok(povolene.has(cil), `${p.slice(0, 50)} → ${cil}`);
  }
});

test('existující tabulky: jen INSERT práv, nic se nemění, nemaže ani nepřepisuje', () => {
  const zmeny = PRIKAZY.filter((p) => !/^(SET LOCAL|CREATE TABLE IF NOT EXISTS|CREATE INDEX IF NOT EXISTS|COMMENT ON TABLE rozesilky_adresy)/.test(p));
  assert.equal(zmeny.length, 1, `kromě nových tabulek jen INSERT práv, ne: ${zmeny.map((p) => p.slice(0, 40)).join(' | ')}`);
  assert.match(zmeny[0], /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\)\s+SELECT user_id, 'marketing\.rozesilky', allowed, NOW\(\)\s+FROM user_access\s+WHERE access_key = 'marketing\.prehled'\s+ON CONFLICT \(user_id, access_key\) DO NOTHING$/);
  for (const p of PRIKAZY) assert.doesNotMatch(p, /^(UPDATE|DELETE|DROP|TRUNCATE|ALTER)\b|\bDROP\b/i, p.slice(0, 60));
  for (const p of PRIKAZY.filter((x) => x.startsWith('CREATE INDEX'))) {
    const tabulka = p.match(/ ON (\w+) /)?.[1];
    assert.ok(TABULKY.includes(tabulka), `index jen na nové tabulce: ${p.slice(0, 80)}`);
  }
});

test('databáze: převzatá práva, omezení a kaskády', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m088${Date.now()}`;
    const pravo = (id, klic, allowed) => tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${id}, ${klic}, ${allowed})`;
    const zakazany = await novyUzivatel(tx, `${r}z@rozesilky-test.cz`);
    await pravo(zakazany, 'marketing.prehled', false);
    const povoleny = await novyUzivatel(tx, `${r}p@rozesilky-test.cz`);
    await pravo(povoleny, 'marketing.prehled', true);
    const vlastni = await novyUzivatel(tx, `${r}v@rozesilky-test.cz`);
    await pravo(vlastni, 'marketing.prehled', false);
    await pravo(vlastni, 'marketing.rozesilky', true);
    const bezRadku = await novyUzivatel(tx, `${r}b@rozesilky-test.cz`);

    await tx.unsafe(OBSAH);

    const radky = await tx`
      SELECT user_id, allowed FROM user_access
       WHERE access_key = 'marketing.rozesilky' AND user_id IN ${tx([zakazany, povoleny, vlastni, bezRadku])}`;
    const podle = Object.fromEntries(radky.map((x) => [x.user_id, x.allowed]));
    assert.equal(podle[zakazany], false, 'komu správce vzal Přehled, nevidí ani rozesílky');
    assert.equal(podle[povoleny], true);
    assert.equal(podle[vlastni], true, 'uložené právo zůstane');
    assert.equal(bezRadku in podle, false, 'bez řádku u Přehledu ani u rozesílek (výchozí „vidí“)');

    const shopId = await novyEshop(tx, r);
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO rozesilky_adresy (shop_id, email, token) VALUES (${shopId}, 'Velka@x.cz', 't1')`), '23514', 'adresa jen malými písmeny');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO rozesilky_adresy (shop_id, email, token, zdroj) VALUES (${shopId}, 'a@x.cz', 't1', 'import')`), '23514', 'neznámý zdroj');
    await tx`INSERT INTO rozesilky_adresy (shop_id, email, token) VALUES (${shopId}, 'a@x.cz', ${`tok-${r}`})`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO rozesilky_adresy (shop_id, email, token) VALUES (${shopId}, 'b@x.cz', ${`tok-${r}`})`), '23505', 'token je jedinečný');

    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO rozesilky (shop_id, segment) VALUES (${shopId}, 'zakaznici')`), '23514', 'neznámý segment');
    const [{ id }] = await tx`INSERT INTO rozesilky (shop_id, segment) VALUES (${shopId}, 'pletarky') RETURNING id`;
    assert.equal(await pokus(tx, (sp) => sp`UPDATE rozesilky SET stav = 'hotovo' WHERE id = ${id}`), '23514', 'neznámý stav');
    await tx`INSERT INTO rozesilky_prijemci (rozesilka_id, email) VALUES (${id}, 'a@x.cz')`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO rozesilky_prijemci (rozesilka_id, email) VALUES (${id}, 'a@x.cz')`), '23505', 'adresa jednou na rozesílku');

    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO automaticke_emaily (shop_id, druh, dni) VALUES (${shopId}, 'po_objednavce', 5)`), '23514', 'nejméně 7 dní');
    await tx`INSERT INTO automaticke_emaily (shop_id, druh) VALUES (${shopId}, 'po_objednavce')`;
    const [a] = await tx`SELECT zapnuto, dni FROM automaticke_emaily WHERE shop_id = ${shopId}`;
    assert.deepEqual({ ...a }, { zapnuto: false, dni: 30 }, 'výchozí vypnuto, 30 dní');

    const objednavka = `m088-${r}`;
    await tx`INSERT INTO shop_orders (id, shop_id, order_number, status, email) VALUES (${objednavka}, ${shopId}, ${objednavka}, 'Vyřízena', 'a@x.cz')`;
    await tx`INSERT INTO emaily_po_objednavce (order_id, shop_id, email, stav) VALUES (${objednavka}, ${shopId}, 'a@x.cz', 'odeslano')`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO emaily_po_objednavce (order_id, shop_id, email, stav) VALUES (${objednavka}, ${shopId}, 'a@x.cz', 'chyba')`), '23505', 'jeden záznam na objednávku');
    await tx`DELETE FROM shop_orders WHERE id = ${objednavka}`;
    assert.equal((await tx`SELECT 1 FROM emaily_po_objednavce WHERE order_id = ${objednavka}`).length, 0, 'kaskáda s objednávkou');

    await tx`DELETE FROM rozesilky WHERE id = ${id}`;
    assert.equal((await tx`SELECT 1 FROM rozesilky_prijemci WHERE rozesilka_id = ${id}`).length, 0, 'kaskáda s rozesílkou');
    await tx`DELETE FROM shops WHERE id = ${shopId}`;
    assert.equal((await tx`SELECT 1 FROM rozesilky_adresy WHERE shop_id = ${shopId}`).length, 0, 'adresy se smazáním e-shopu');
    assert.equal((await tx`SELECT 1 FROM automaticke_emaily WHERE shop_id = ${shopId}`).length, 0, 'nastavení se smazáním e-shopu');
  });
});
