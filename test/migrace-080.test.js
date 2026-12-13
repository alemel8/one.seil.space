// Migrace 080 (vydané objednávky zboží, etapa E1) poběží při startu nad
// živou databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - žádná nová tabulka; ALTER jen nad nakupni_doklady, hr_work_reports
//    a shops: přidané sloupce bez NOT NULL a DEFAULT (starý kontejner do
//    nich nic nezapisuje), DROP jen u CHECK, který se hned vrací jako
//    nadmnožina původního;
//  - jediný UPDATE vyplní prázdného dodavatele zboží e-shopu, jediný INSERT
//    převezme právo z Přijatých faktur a uložené řádky nepřepíše;
//  - v databázi: třetí druh se svými stavy, objednávka smí mít předchůdce,
//    termín a vydaná nabídka jen u objednávky, nejvýš jedna objednávka na
//    nabídku, smazaná vydaná nabídka vazbu uvolní, dodavatel podle IČO
//    (i s mezerami, nejstarší firma), vyplněný se nepřepíše, opakované
//    spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-080.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyUzivatel, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/080_vydane_objednavky_zbozi.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('bez nové tabulky; ALTER jen přidává sloupce s NULL a vyměňuje CHECK', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  const altery = PRIKAZY.filter(p => /^ALTER\b/i.test(p));
  for (const p of altery) {
    assert.match(p, /^ALTER TABLE (nakupni_doklady|hr_work_reports|shops) (ADD COLUMN IF NOT EXISTS|DROP CONSTRAINT IF EXISTS|ADD CONSTRAINT) /, p);
    if (/ADD COLUMN/.test(p)) assert.doesNotMatch(p, /NOT NULL|DEFAULT/i, `sloupec bez NOT NULL a DEFAULT: ${p}`);
  }
  // Každý zahozený CHECK se vrací (stejný název), kromě přejmenovaného
  // nakupni_doklady_predchozi_jen_nabidka → nakupni_doklady_predchozi_druh.
  const zahozene = altery.map(p => p.match(/DROP CONSTRAINT IF EXISTS (\w+)/)?.[1]).filter(Boolean);
  const pridane = altery.map(p => p.match(/ADD CONSTRAINT (\w+) CHECK/)?.[1]).filter(Boolean);
  assert.deepEqual(zahozene.filter(n => !pridane.includes(n)), ['nakupni_doklady_predchozi_jen_nabidka']);
  assert.ok(pridane.includes('nakupni_doklady_predchozi_druh'));
  const sloupce = altery.filter(p => /ADD COLUMN/.test(p));
  assert.deepEqual(sloupce.map(p => p.match(/ADD COLUMN IF NOT EXISTS (\w+)/)[1]), ['dodat_do', 'nabidka_id', 'nabidka_id', 'dodavatel_crm_company_id']);
  assert.deepEqual(sloupce.flatMap(odkazy), ['nabidky', 'nabidky', 'crm_companies']);
  for (const p of sloupce.filter(x => /REFERENCES/.test(x))) assert.match(p, /ON DELETE SET NULL$/, p);
  for (const p of PRIKAZY) assert.doesNotMatch(p, /^(DELETE|TRUNCATE)\b|\bDROP (TABLE|COLUMN|INDEX)\b/i, p.slice(0, 60));
});

test('jediný UPDATE plní prázdného dodavatele, jediný INSERT práva bez přepisu', () => {
  const update = PRIKAZY.filter(p => /^UPDATE\b/i.test(p));
  assert.equal(update.length, 1);
  assert.match(update[0], /^UPDATE shops s SET dodavatel_crm_company_id = /);
  assert.match(update[0], /AND s\.dodavatel_crm_company_id IS NULL$/);
  const insert = PRIKAZY.filter(p => /^INSERT\b/i.test(p));
  assert.equal(insert.length, 1);
  assert.match(insert[0], /^INSERT INTO user_access [\s\S]+'ucetnictvi\.vydane-objednavky-zbozi'[\s\S]+WHERE access_key = 'ucetnictvi\.prijate-faktury' ON CONFLICT \(user_id, access_key\) DO NOTHING$/);
});

test('databáze: druh, stavy, řetěz, dodavatel podle IČO, práva, dvakrát', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m080${Date.now()}`;
    const doklad = (sp, pripona, sloupce) => sp`
      INSERT INTO nakupni_doklady ${sp({ id: `${r}${pripona}`, cislo: `T${r}${pripona}`, nazev: 'Test', ...sloupce })}`;

    // Dodavatelé: dvě firmy s IČO Vlna-Hep (nejstarší vyhraje, i s mezerami), TOP v CRM chybí.
    await tx`INSERT INTO crm_companies (id, name, ico, created_at) VALUES
      (${`${r}-nova`}, 'VLNA - HEP novější', '18383254', NOW()),
      (${`${r}-stara`}, 'VLNA - HEP', '183 83 254', NOW() - INTERVAL '1 day')`;
    await tx`UPDATE crm_companies SET ico = '' WHERE regexp_replace(COALESCE(ico, ''), '\\s', '', 'g') IN ('18383254', '01546449') AND id NOT LIKE ${`${r}%`}`;
    for (const [slug, jmeno] of [['dilnavlnenka', 'Dílna Vlněnka'], ['toneracek', 'Toneráček.cz']]) {
      await tx`INSERT INTO shops (slug, name, url) VALUES (${slug}, ${jmeno}, '') ON CONFLICT (slug) DO NOTHING`;
    }
    await tx`UPDATE shops SET dodavatel_crm_company_id = NULL WHERE slug IN ('dilnavlnenka', 'toneracek')`;
    const [jiny] = await tx`INSERT INTO shops (slug, name, url) VALUES (${`${r}-s`}, ${r}, '') RETURNING id`;

    // Práva: zakázané faktury → zakázané zboží, uložené zboží zůstane.
    const bezFaktur = await novyUzivatel(tx, `${r}-a@zbozi-test.cz`);
    const sVlastnim = await novyUzivatel(tx, `${r}-b@zbozi-test.cz`);
    await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES
      (${bezFaktur}, 'ucetnictvi.prijate-faktury', FALSE),
      (${sVlastnim}, 'ucetnictvi.prijate-faktury', FALSE),
      (${sVlastnim}, 'ucetnictvi.vydane-objednavky-zbozi', TRUE)
      ON CONFLICT (user_id, access_key) DO UPDATE SET allowed = EXCLUDED.allowed`;

    await tx.unsafe(OBSAH);

    const dodavatele = Object.fromEntries((await tx`
      SELECT slug, dodavatel_crm_company_id AS d FROM shops WHERE slug IN ('dilnavlnenka', 'toneracek')`).map(s => [s.slug, s.d]));
    assert.deepEqual(dodavatele, { dilnavlnenka: `${r}-stara`, toneracek: null }, 'nejstarší firma s IČO, chybějící zůstane prázdný');
    const prava = await tx`
      SELECT user_id, allowed FROM user_access WHERE access_key = 'ucetnictvi.vydane-objednavky-zbozi' AND user_id IN (${bezFaktur}, ${sVlastnim}) ORDER BY user_id`;
    assert.deepEqual(prava.map(p => p.allowed), [false, true], 'převzato z faktur, uložené nepřepsáno');

    // Vyplněný dodavatel se nepřepíše.
    await tx`UPDATE shops SET dodavatel_crm_company_id = ${`${r}-nova`} WHERE slug = 'dilnavlnenka'`;
    await tx.unsafe(OBSAH);
    const [{ d }] = await tx`SELECT dodavatel_crm_company_id AS d FROM shops WHERE slug = 'dilnavlnenka'`;
    assert.equal(d, `${r}-nova`, 'opakované spuštění nepřepíše vybraného dodavatele');

    // Druh a stavy.
    await doklad(tx, 'vp', { druh: 'vydana_poptavka', stav: 'zodpovezena' });
    await doklad(tx, 'pn', { druh: 'prijata_nabidka', stav: 'schvalena', predchozi_id: `${r}vp` });
    for (const stav of ['rozpracovana', 'objednana', 'dodana', 'zrusena']) {
      assert.equal(await pokus(tx, (sp) => doklad(sp, `vo-${stav}`, { druh: 'vydana_objednavka', stav, shop_id: jiny.id })), 'projde', stav);
    }
    assert.equal(await pokus(tx, (sp) => doklad(sp, 'vo-x', { druh: 'vydana_objednavka', stav: 'nova' })), '23514', 'stav nabídky objednávka nemá');
    assert.equal(await pokus(tx, (sp) => doklad(sp, 'jine', { druh: 'prijata_faktura', stav: 'nova' })), '23514', 'jiný druh ne');

    // Řetěz: objednávka smí mít předchůdce, nejvýš jedna na nabídku; poptávka předchůdce mít nesmí.
    assert.equal(await pokus(tx, (sp) => doklad(sp, 'vo', { druh: 'vydana_objednavka', stav: 'rozpracovana', predchozi_id: `${r}pn` })), 'projde');
    assert.equal(await pokus(tx, (sp) => doklad(sp, 'vo2', { druh: 'vydana_objednavka', stav: 'rozpracovana', predchozi_id: `${r}pn` })), '23505', 'jedna objednávka na nabídku');
    assert.equal(await pokus(tx, (sp) => doklad(sp, 'vp2', { druh: 'vydana_poptavka', stav: 'rozpracovana', predchozi_id: `${r}pn` })), '23514', 'poptávka bez předchůdce');
    assert.equal(await pokus(tx, (sp) => sp`DELETE FROM nakupni_doklady WHERE id = ${`${r}pn`}`), '23503', 'nabídka s objednávkou se nesmaže');

    // Termín a vydaná nabídka jen u objednávky; smazaná nabídka vazbu uvolní.
    await tx`INSERT INTO poptavky (id, cislo) VALUES (${`${r}-pop`}, ${`P${r}`})`;
    await tx`INSERT INTO nabidky (id, cislo, poptavka_id) VALUES (${`${r}-q`}, ${`Q${r}`}, ${`${r}-pop`})`;
    await tx`UPDATE nakupni_doklady SET dodat_do = '2027-01-31', nabidka_id = ${`${r}-q`} WHERE id = ${`${r}vo`}`;
    assert.equal(await pokus(tx, (sp) => sp`UPDATE nakupni_doklady SET dodat_do = '2027-01-31' WHERE id = ${`${r}pn`}`), '23514', 'termín dodání jen objednávka');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE nakupni_doklady SET nabidka_id = ${`${r}-q`} WHERE id = ${`${r}vp`}`), '23514', 'vydaná nabídka jen objednávka');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE nakupni_doklady SET nabidka_id = 'neni' WHERE id = ${`${r}vo`}`), '23503', 'jen existující nabídka');
    await tx`DELETE FROM nabidky WHERE id = ${`${r}-q`}`;
    const [{ nabidka_id: po }] = await tx`SELECT nabidka_id FROM nakupni_doklady WHERE id = ${`${r}vo`}`;
    assert.equal(po, null, 'smazaná nabídka vazbu uvolní');

    // Objednávka práce i dodavatel e-shopu: SET NULL.
    const fk = await tx`
      SELECT conrelid::regclass::text AS tabulka, confdeltype FROM pg_constraint
       WHERE contype = 'f' AND confrelid IN ('nabidky'::regclass, 'crm_companies'::regclass)
         AND conrelid IN ('hr_work_reports'::regclass, 'shops'::regclass)
         AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = conrelid AND attname IN ('nabidka_id', 'dodavatel_crm_company_id'))]::smallint[]
       ORDER BY 1`;
    assert.deepEqual(fk.map(x => [x.tabulka, x.confdeltype]), [['hr_work_reports', 'n'], ['shops', 'n']]);
    await tx`DELETE FROM crm_companies WHERE id = ${`${r}-nova`}`;
    const [{ d: poSmazani }] = await tx`SELECT dodavatel_crm_company_id AS d FROM shops WHERE slug = 'dilnavlnenka'`;
    assert.equal(poSmazani, null, 'smazaná firma dodavatele uvolní');
  });
});
