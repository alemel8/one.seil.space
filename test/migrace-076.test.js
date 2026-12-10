// Migrace 076 (stránka Marketing → Produkty) poběží při startu nad živou
// databází. Nezakládá tabulky ani sloupce, jen převezme práva na novou
// stránku z Přehledu marketingu. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - kromě něj jediný příkaz: INSERT práv, který nic nepřepíše;
//  - v databázi: kdo nesmí na Přehled, nesmí ani na Produkty; uložené
//    právo zůstane; bez řádku u Přehledu bez řádku i u Produktů.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-076.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, volbyDb, vTransakci, novyUzivatel } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/076_marketing_produkty.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediný další příkaz: práva na Produkty převzatá z Přehledu, nic se nepřepíše', () => {
  assert.equal(PRIKAZY.length, 2);
  assert.match(PRIKAZY[1], /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\)\s+SELECT user_id, 'marketing\.produkty', allowed, NOW\(\)\s+FROM user_access\s+WHERE access_key = 'marketing\.prehled'\s+ON CONFLICT \(user_id, access_key\) DO NOTHING$/);
});

test('databáze: Produkty dostane, kdo smí na Přehled; uložené právo se nepřepíše', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m076${Date.now()}`;
    const pravo = (id, klic, allowed) => tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${id}, ${klic}, ${allowed})`;
    const zakazany = await novyUzivatel(tx, `${r}z@produkty-test.cz`);
    await pravo(zakazany, 'marketing.prehled', false);
    const povoleny = await novyUzivatel(tx, `${r}p@produkty-test.cz`);
    await pravo(povoleny, 'marketing.prehled', true);
    const vlastni = await novyUzivatel(tx, `${r}v@produkty-test.cz`);
    await pravo(vlastni, 'marketing.prehled', false);
    await pravo(vlastni, 'marketing.produkty', true);
    const bezRadku = await novyUzivatel(tx, `${r}b@produkty-test.cz`);

    await tx.unsafe(OBSAH);

    const radky = await tx`
      SELECT user_id, allowed FROM user_access
       WHERE access_key = 'marketing.produkty' AND user_id IN ${tx([zakazany, povoleny, vlastni, bezRadku])}`;
    const podle = Object.fromEntries(radky.map((x) => [x.user_id, x.allowed]));
    assert.equal(podle[zakazany], false, 'komu správce vzal Přehled, nevidí ani Produkty');
    assert.equal(podle[povoleny], true);
    assert.equal(podle[vlastni], true, 'uložené právo zůstane');
    assert.equal(bezRadku in podle, false, 'bez řádku u Přehledu ani u Produktů (výchozí „vidí“)');
  });
});
