// Migrace 073 (kontrola produktových feedů) poběží při startu nad živou
// databází, na které visí Toneráček a Dílna. Hlídá se tu, co z ní dělá
// bezpečnou změnu:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen nové tabulky a indexy na nich, nic se nemění ani nemaže;
//    jediný zápis mimo ně: práva na Feedy převzatá ze Synchronizace;
//  - cizí klíče jen na shops, users a nové tabulky (žádný na objednávky);
//  - CHECKy kanálu, stavu a závažnosti, jeden automatický běh na e-shop
//    a den, nejvýš jeden rozběhnutý, mazání feedu vezme jeho snímek.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-073.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, novyEshop, novyUzivatel } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/073_marketing_feedy.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const NOVE = noveTabulky(PRIKAZY);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('zakládá právě tabulky feedů, běhů a snímku položek', () => {
  assert.deepEqual(NOVE, ['marketing_feedy', 'marketing_feed_behy', 'marketing_feed_polozky']);
});

const PRAVA = /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\)\s+SELECT user_id, 'marketing\.feedy', allowed, NOW\(\)\s+FROM user_access\s+WHERE access_key = 'marketing\.sync'\s+ON CONFLICT \(user_id, access_key\) DO NOTHING$/;

test('jen přidávající příkazy: nové tabulky, indexy na nich, komentáře a práva', () => {
  const prava = PRIKAZY.filter((p) => /^INSERT\b/i.test(p));
  assert.equal(prava.length, 1, 'jediný INSERT');
  assert.match(prava[0], PRAVA, 'práva na Feedy převzatá ze Synchronizace, nic se nepřepíše');
  PRIKAZY.slice(1).filter((p) => !prava.includes(p)).forEach((p) => {
    const index = p.match(/^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (\w+) /i);
    const komentar = p.match(/^COMMENT ON TABLE (\w+) IS /i);
    const povoleny = /^CREATE TABLE IF NOT EXISTS \w+ \(/i.test(p)
      || (index && NOVE.includes(index[2]))
      || (komentar && NOVE.includes(komentar[1]));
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

test('databáze: CHECKy, zámky běhů a mazání', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await tx.unsafe(OBSAH);
    const shopId = await novyEshop(tx, `m073${Date.now()}`);
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO marketing_feedy (shop_id, kanal) VALUES (${shopId}, 'tiktok')`), '23514', 'neznámý kanál');
    const [feed] = await tx`INSERT INTO marketing_feedy (shop_id, kanal) VALUES (${shopId}, 'google') RETURNING *`;
    assert.equal(feed.active, true);
    assert.equal(feed.url, '');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO marketing_feedy (shop_id, kanal) VALUES (${shopId}, 'google')`), '23505', 'jeden řádek na kanál');

    await tx`INSERT INTO marketing_feed_behy (shop_id, kind, run_date, status) VALUES (${shopId}, 'auto', '2026-12-10', 'hotovo')`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO marketing_feed_behy (shop_id, kind, run_date, status) VALUES (${shopId}, 'auto', '2026-12-10', 'chyba')`), '23505', 'jeden automatický běh na den');
    await tx`INSERT INTO marketing_feed_behy (shop_id, kind, run_date, status) VALUES (${shopId}, 'rucni', '2026-12-10', 'probiha')`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO marketing_feed_behy (shop_id, kind, run_date, status) VALUES (${shopId}, 'rucni', '2026-12-10', 'probiha')`), '23505', 'nejvýš jeden rozběhnutý');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO marketing_feed_behy (shop_id, kind, run_date, status) VALUES (${shopId}, 'rucni', '2026-12-10', 'jiny')`), '23514', 'neznámý stav');

    await tx`INSERT INTO marketing_feed_polozky (feed_id, shop_id, kanal, sku, problemy, zavaznost) VALUES (${feed.id}, ${shopId}, 'google', 'A', '{bez_ean}', 1)`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO marketing_feed_polozky (feed_id, shop_id, kanal, sku, zavaznost) VALUES (${feed.id}, ${shopId}, 'google', 'B', 3)`), '23514', 'závažnost 0–2');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO marketing_feed_polozky (feed_id, shop_id, kanal, sku) VALUES (${feed.id}, ${shopId}, 'google', 'A')`), '23505', 'SKU jednou ve feedu');

    await tx`DELETE FROM marketing_feedy WHERE id = ${feed.id}`;
    const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM marketing_feed_polozky WHERE shop_id = ${shopId}`;
    assert.equal(n, 0, 'smazání feedu vezme jeho snímek');
    await tx`DELETE FROM shops WHERE id = ${shopId}`;
    const [{ b }] = await tx`SELECT COUNT(*)::int AS b FROM marketing_feed_behy WHERE shop_id = ${shopId}`;
    assert.equal(b, 0, 'smazání e-shopu vezme běhy');
  });
});

test('databáze: Feedy dostane, kdo smí na Synchronizaci; uložené právo se nepřepíše', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m073p${Date.now()}`;
    const pravo = (id, klic, allowed) => tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${id}, ${klic}, ${allowed})`;
    const zakazany = await novyUzivatel(tx, `${r}z@feedy-test.cz`);
    await pravo(zakazany, 'marketing.sync', false);
    const povoleny = await novyUzivatel(tx, `${r}p@feedy-test.cz`);
    await pravo(povoleny, 'marketing.sync', true);
    const vlastni = await novyUzivatel(tx, `${r}v@feedy-test.cz`);
    await pravo(vlastni, 'marketing.sync', false);
    await pravo(vlastni, 'marketing.feedy', true);
    const bezRadku = await novyUzivatel(tx, `${r}b@feedy-test.cz`);

    await tx.unsafe(OBSAH);

    const radky = await tx`
      SELECT user_id, allowed FROM user_access
       WHERE access_key = 'marketing.feedy' AND user_id IN ${tx([zakazany, povoleny, vlastni, bezRadku])}`;
    const podle = Object.fromEntries(radky.map((x) => [x.user_id, x.allowed]));
    assert.equal(podle[zakazany], false, 'komu správce vzal Synchronizaci, nevidí ani Feedy');
    assert.equal(podle[povoleny], true);
    assert.equal(podle[vlastni], true, 'uložené právo zůstane');
    assert.equal(bezRadku in podle, false, 'bez řádku u Synchronizace ani u Feedů (výchozí „vidí“)');
  });
});
