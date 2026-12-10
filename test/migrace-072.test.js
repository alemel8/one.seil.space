// Migrace 072 (sklad podle faktur) poběží při startu nad živou databází.
// Hlídá se tu, co z ní dělá bezpečnou změnu:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - mění jen tabulky skladu z migrace 071 (shop_sklad, sklad_polozky,
//    sklad_doklady, obchod_problemy), žádnou tabulku Toneráčku ani Dílny;
//  - žádný cizí klíč (faktura_id je TEXT bez FK jako order_id), nic se
//    nemaže, DROP jen omezení, které se hned znovu přidá;
//  - CHECKy: Evidence s datem, výdejka s objednávkou i fakturou a jen jedna
//    na objednávku, faktura jen u příjemky a výdejky, kód dodavatele.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-072.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, odkazy, volbyDb, vTransakci, pokus, novyEshop } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/072_sklad_podle_faktur.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const TABULKY_071 = ['shop_sklad', 'sklad_polozky', 'sklad_doklady', 'obchod_problemy'];

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jen úpravy tabulek skladu z 071, bez cizích klíčů a bez mazání', () => {
  PRIKAZY.forEach((p, i) => {
    if (i === 0) return;
    const alter = p.match(/^ALTER TABLE (\w+) /i);
    const index = p.match(/^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (\w+) /i);
    const update = /^UPDATE shop_sklad SET faktury_od = /i.test(p);
    assert.ok((alter && TABULKY_071.includes(alter[1])) || (index && TABULKY_071.includes(index[2])) || update, `nečekaný příkaz: ${p.slice(0, 140)}`);
    assert.deepEqual(odkazy(p), [], `bez cizích klíčů: ${p.slice(0, 100)}`);
    assert.doesNotMatch(p, /\b(DROP (TABLE|COLUMN|INDEX)|TRUNCATE|DELETE FROM|RENAME|LOCK)\b/i, `nic se nemaže: ${p.slice(0, 100)}`);
    if (alter) assert.match(p, /^ALTER TABLE \w+ (ADD COLUMN IF NOT EXISTS|DROP CONSTRAINT IF EXISTS|ADD CONSTRAINT) /i, p.slice(0, 100));
  });
  // Každé shozené omezení se hned v dalším příkazu přidá znovu.
  PRIKAZY.forEach((p, i) => {
    const drop = p.match(/^ALTER TABLE (\w+) DROP CONSTRAINT IF EXISTS (\w+)$/i);
    if (!drop) return;
    const dalsi = PRIKAZY.slice(i + 1).find((x) => !/^--/.test(x));
    assert.match(dalsi, new RegExp(`^ALTER TABLE ${drop[1]} ADD CONSTRAINT ${drop[2]} CHECK`, 'i'), `${drop[2]} se vrací hned`);
  });
});

const r = `m72${Date.now().toString(36)}`;

test('jde spustit dvakrát; dosavadní zapnutý sklad dostane datum faktur', volbyDb, () => vTransakci(async (tx) => {
  const shop = await novyEshop(tx, r);
  await tx`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od) VALUES (${shop}, 'soubeh', '2026-12-09T23:30:00Z')`;
  await tx`UPDATE shop_sklad SET faktury_od = NULL WHERE shop_id = ${shop}`;
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const [s] = await tx`SELECT to_char(faktury_od, 'YYYY-MM-DD') AS od FROM shop_sklad WHERE shop_id = ${shop}`;
  assert.equal(s.od, '2026-12-10', 'den sledování v pražském čase');
}));

test('CHECKy: Evidence s datem, výdejka s objednávkou a fakturou jednou, faktura jen u příjmu a výdeje', volbyDb, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const sklad = (sloupce) => pokus(tx, async (sp) => {
    const s = await novyEshop(sp, `${r}p${Math.random().toString(36).slice(2, 7)}`);
    await sp`INSERT INTO shop_sklad ${sp({ shop_id: s, ...sloupce })}`;
  });
  const ted = new Date();
  assert.equal(await sklad({ rezim: 'evidence', sledovat_od: ted }), '23514', 'Evidence bez data faktur');
  assert.equal(await sklad({ rezim: 'evidence', sledovat_od: ted, faktury_od: '2026-12-01' }), 'projde');
  assert.equal(await sklad({ rezim: 'soubeh', sledovat_od: ted }), 'projde', 'Souběh bez data jen nevystavuje výdejky');
  assert.equal(await sklad({ rezim: 'vypnuto' }), 'projde');

  const doklad = (sloupce) => pokus(tx, (sp) => sp`
    INSERT INTO sklad_doklady ${sp({ cislo: `X${r}${Math.random().toString(36).slice(2, 9)}`, ...sloupce })}`);
  assert.equal(await doklad({ druh: 'vydej', order_id: `O-${r}` }), '23514', 'výdejka bez faktury');
  assert.equal(await doklad({ druh: 'vydej', faktura_id: `F-${r}` }), '23514', 'výdejka bez objednávky');
  assert.equal(await doklad({ druh: 'vydej', order_id: `O-${r}`, faktura_id: `F-${r}` }), 'projde');
  assert.equal(await pokus(tx, (sp) => sp`
    INSERT INTO sklad_doklady (cislo, druh, order_id, faktura_id) VALUES (${`Y${r}`}, 'vydej', ${`O-${r}`}, ${`F2-${r}`})`), '23505', 'druhá výdejka objednávky');
  assert.equal(await doklad({ druh: 'prijem', faktura_id: `P-${r}` }), 'projde');
  assert.equal(await doklad({ druh: 'prijem', order_id: `O2-${r}` }), '23514', 'příjemka k objednávce ne');
  assert.equal(await doklad({ druh: 'vratka', order_id: `O2-${r}`, faktura_id: `F-${r}` }), '23514', 'vratka k faktuře ne');
  assert.equal(await doklad({ druh: 'oprava', faktura_id: `F-${r}` }), '23514', 'oprava k faktuře ne');

  const karta = (kod, kd) => pokus(tx, (sp) => sp`INSERT INTO sklad_polozky (kod, nazev, kod_dodavatele) VALUES (${kod}, 'Příze', ${kd})`);
  assert.equal(await karta(`K1-${r}`.toUpperCase(), 'x'.repeat(61)), '23514', 'kód dodavatele nejvýš 60');
  assert.equal(await karta(`K2-${r}`.toUpperCase(), '12345'), 'projde');

  assert.equal(await pokus(tx, (sp) => sp`
    INSERT INTO obchod_problemy (druh, predmet, text) VALUES ('faktura-smazana', ${`doklad:${r}`}, 'x')`), 'projde');
}));
