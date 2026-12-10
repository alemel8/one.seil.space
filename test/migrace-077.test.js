// Migrace 077 (Marketing → Návrh rozpočtu) poběží při startu nad živou
// databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka marketing_kampane, odkazuje jen na shops;
//  - shops dostane dva sloupce NOT NULL DEFAULT 0 (konstantní výchozí
//    hodnota = bez přepisu tabulky) a nic jiného se v existujících
//    tabulkách nemění: žádný UPDATE, DELETE ani DROP;
//  - práva na novou stránku převzatá z Přehledu, nic se nepřepíše;
//  - v databázi: CHECK platformy a stavu, unikátní kampaň na e-shop
//    a platformu, výchozí nuly u e-shopu, kaskáda při smazání e-shopu.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-077.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyUzivatel, novyEshop, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/077_marketing_rozpocet.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka marketing_kampane, odkazuje jen na shops', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['marketing_kampane']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka), ['shops']);
  assert.match(tabulka, /shop_id INT NOT NULL REFERENCES shops\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /UNIQUE \(shop_id, platform, kampan_id\)/);
});

test('existující tabulky: jen dva sloupce shops s konstantní nulou, nic se nemaže ani nepřepisuje', () => {
  const zmeny = PRIKAZY.filter(p => !/^(SET LOCAL|CREATE TABLE IF NOT EXISTS marketing_kampane|COMMENT ON)/.test(p));
  assert.deepEqual(zmeny.filter(p => p.startsWith('ALTER TABLE')), [
    'ALTER TABLE shops ADD COLUMN IF NOT EXISTS marketing_target_pno_pct NUMERIC(5,2) NOT NULL DEFAULT 0',
    'ALTER TABLE shops ADD COLUMN IF NOT EXISTS marketing_monthly_budget NUMERIC(12,2) NOT NULL DEFAULT 0',
  ]);
  const ostatni = zmeny.filter(p => !p.startsWith('ALTER TABLE'));
  assert.equal(ostatni.length, 1, `kromě sloupců jen INSERT práv, ne: ${ostatni.map(p => p.slice(0, 40)).join(' | ')}`);
  assert.match(ostatni[0], /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\)\s+SELECT user_id, 'marketing\.rozpocet', allowed, NOW\(\)\s+FROM user_access\s+WHERE access_key = 'marketing\.prehled'\s+ON CONFLICT \(user_id, access_key\) DO NOTHING$/);
  for (const p of PRIKAZY) assert.doesNotMatch(p, /^(UPDATE|DELETE|DROP|TRUNCATE)\b|\bDROP\b/i, p.slice(0, 60));
});

test('databáze: tabulka, výchozí nuly e-shopu, kaskáda a převzatá práva', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m077${Date.now()}`;
    const pravo = (id, klic, allowed) => tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${id}, ${klic}, ${allowed})`;
    const zakazany = await novyUzivatel(tx, `${r}z@rozpocet-test.cz`);
    await pravo(zakazany, 'marketing.prehled', false);
    const povoleny = await novyUzivatel(tx, `${r}p@rozpocet-test.cz`);
    await pravo(povoleny, 'marketing.prehled', true);
    const vlastni = await novyUzivatel(tx, `${r}v@rozpocet-test.cz`);
    await pravo(vlastni, 'marketing.prehled', false);
    await pravo(vlastni, 'marketing.rozpocet', true);
    const bezRadku = await novyUzivatel(tx, `${r}b@rozpocet-test.cz`);

    await tx.unsafe(OBSAH);

    const radky = await tx`
      SELECT user_id, allowed FROM user_access
       WHERE access_key = 'marketing.rozpocet' AND user_id IN ${tx([zakazany, povoleny, vlastni, bezRadku])}`;
    const podle = Object.fromEntries(radky.map((x) => [x.user_id, x.allowed]));
    assert.equal(podle[zakazany], false, 'komu správce vzal Přehled, nevidí ani návrh');
    assert.equal(podle[povoleny], true);
    assert.equal(podle[vlastni], true, 'uložené právo zůstane');
    assert.equal(bezRadku in podle, false, 'bez řádku u Přehledu ani u návrhu (výchozí „vidí“)');

    const shopId = await novyEshop(tx, r);
    const [s] = await tx`SELECT marketing_target_pno_pct::float8 AS cil, marketing_monthly_budget::float8 AS strop FROM shops WHERE id = ${shopId}`;
    assert.deepEqual(s, { cil: 0, strop: 0 });

    await tx`INSERT INTO marketing_kampane (shop_id, platform, kampan_id, nazev, stav, denni_rozpocet, ztrata_rozpoctem)
      VALUES (${shopId}, 'google_ads', '1600464120', 'Nakupy', 'aktivni', 300, 0.0760)`;
    assert.equal((await pokus(tx, (sp) => sp`INSERT INTO marketing_kampane (shop_id, platform, kampan_id, stav) VALUES (${shopId}, 'heureka', '1', 'aktivni')`)), '23514', 'Heureka rozpočet kampaní nemá');
    assert.equal((await pokus(tx, (sp) => sp`INSERT INTO marketing_kampane (shop_id, platform, kampan_id, stav) VALUES (${shopId}, 'meta', '1', 'bezi')`)), '23514', 'neznámý stav');
    assert.equal((await pokus(tx, (sp) => sp`INSERT INTO marketing_kampane (shop_id, platform, kampan_id, stav) VALUES (${shopId}, 'google_ads', '1600464120', 'aktivni')`)), '23505', 'kampaň jednou na e-shop a platformu');

    await tx`DELETE FROM shops WHERE id = ${shopId}`;
    const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM marketing_kampane WHERE shop_id = ${shopId}`;
    assert.equal(n, 0, 'kaskáda se smazáním e-shopu');
  });
});
