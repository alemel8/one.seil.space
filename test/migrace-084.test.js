// Migrace 084 (zapojení, noví uživatelé a zařízení z GA4) poběží při
// startu nad živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - marketing_daily_stats dostane tři celočíselné sloupce NOT NULL
//    DEFAULT 0 (konstantní výchozí hodnota = bez přepisu tabulky);
//  - CHECK druhu segmentu se vymění za týž seznam rozšířený o 'device'
//    (stará hodnota nezmizí – staré řádky ho splní);
//  - nic jiného se nemaže ani nepřepisuje: žádný UPDATE, DELETE, DROP
//    tabulky ani sloupce;
//  - v databázi: výchozí nuly, 'device' projde, neznámý druh ne.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-084.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, volbyDb, vTransakci, novyEshop, pokus } from './pomocnici/migrace-obchod.js';
import { SEGMENT_KINDS } from '../src/marketing/normalizace.js';

const OBSAH = readFileSync(new URL('../migrations/084_marketing_zapojeni.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const DRUHY_042 = ['', 'campaign', 'channel', 'query', 'page', 'country', 'product'];

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('tři sloupce s konstantní nulou, výměna CHECK o device a nic dalšího', () => {
  const zmeny = PRIKAZY.filter(p => !/^(SET LOCAL|COMMENT ON)/.test(p));
  assert.deepEqual(zmeny, [
    'ALTER TABLE marketing_daily_stats ADD COLUMN IF NOT EXISTS new_users INTEGER NOT NULL DEFAULT 0, '
      + 'ADD COLUMN IF NOT EXISTS engaged_sessions INTEGER NOT NULL DEFAULT 0, '
      + 'ADD COLUMN IF NOT EXISTS engagement_seconds INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE marketing_daily_stats DROP CONSTRAINT IF EXISTS marketing_daily_stats_segment_kind_check',
    `ALTER TABLE marketing_daily_stats ADD CONSTRAINT marketing_daily_stats_segment_kind_check CHECK (segment_kind IN (${[...DRUHY_042, 'device'].map(d => `'${d}'`).join(', ')}))`,
  ]);
  for (const p of PRIKAZY) assert.doesNotMatch(p, /^(UPDATE|DELETE|TRUNCATE|DROP)\b|DROP (TABLE|COLUMN)/i, p.slice(0, 60));
});

test('nový CHECK = SEGMENT_KINDS v kódu a obsahuje všechny staré druhy', () => {
  const m = OBSAH.match(/CHECK \(segment_kind IN \(([^)]*)\)\)/);
  const druhy = m[1].split(',').map(s => s.trim().replace(/^'|'$/g, ''));
  assert.deepEqual(druhy, SEGMENT_KINDS);
  for (const d of DRUHY_042) assert.ok(druhy.includes(d), `druh '${d}' zůstává`);
});

test('databáze: výchozí nuly, device projde, neznámý druh ne', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const shopId = await novyEshop(tx, `m084${Date.now()}`);
    const [radek] = await tx`
      INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, sessions)
      VALUES (${shopId}, 'ga4', '2026-12-01', '', '', 10)
      RETURNING new_users, engaged_sessions, engagement_seconds`;
    assert.deepEqual({ ...radek }, { new_users: 0, engaged_sessions: 0, engagement_seconds: 0 });
    assert.equal(await pokus(tx, (sp) => sp`
      INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, sessions, engaged_sessions, engagement_seconds)
      VALUES (${shopId}, 'ga4', '2026-12-01', 'device', 'mobile', 7, 5, 840)`), 'projde');
    assert.equal(await pokus(tx, (sp) => sp`
      INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment)
      VALUES (${shopId}, 'ga4', '2026-12-01', 'browser', 'Chrome')`), '23514', 'neznámý druh segmentu odmítne CHECK');
  });
});
