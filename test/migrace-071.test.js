// Migrace 071 (sklad e-shopů a dorovnání obchodu) poběží při startu nad
// živou databází, na které visí Toneráček a Dílna. Hlídá se tu, co z ní
// dělá bezpečnou změnu:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen nové tabulky a indexy na nich, seed práva, řádek pulsu a DO blok;
//  - žádný cizí klíč na objednávky, položky, přílohy ani faktury
//    (order_id je TEXT bez FK, smazanou objednávku pozná dorovnání);
//  - cizí klíč na shops jen v posledním příkazu;
//  - CHECKy knihy pohybů a rezervací, unikátnost, kola rezervací.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-071.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, novyEshop, novyUzivatel,
} from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/071_sklad.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const NOVE = noveTabulky(PRIKAZY);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('zakládá právě tabulky skladu, problémů a pulsu dorovnání', () => {
  assert.deepEqual(NOVE, [
    'shop_sklad', 'sklad_polozky', 'sklad_vazby', 'sklad_doklady', 'sklad_pohyby', 'sklad_objednavky',
    'sklad_potreby', 'sklad_rezervace', 'sklad_inventury_radky', 'obchod_problemy', 'obchod_dorovnani_beh',
  ]);
});

test('jen přidávající příkazy: nové tabulky, indexy na nich, seed a závěrečný DO blok', () => {
  const posledni = PRIKAZY.length - 1;
  PRIKAZY.forEach((p, i) => {
    if (i === 0) return;
    const index = p.match(/^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (\w+) /i);
    const povoleny = /^CREATE TABLE IF NOT EXISTS \w+ \(/i.test(p)
      || (index && NOVE.includes(index[2]))
      || /^INSERT INTO obchod_dorovnani_beh \(id\) VALUES \(1\) ON CONFLICT \(id\) DO NOTHING$/i.test(p)
      || /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\) SELECT u\.id, 'obchod\.(sklad|nastaveni)', TRUE, NOW\(\) FROM users u WHERE u\.is_admin AND u\.is_active ON CONFLICT \(user_id, access_key\) DO NOTHING$/i.test(p)
      || (i === posledni && /^DO \$\$/i.test(p));
    assert.ok(povoleny, `nečekaný příkaz: ${p.slice(0, 140)}`);
    if (i !== posledni) {
      assert.doesNotMatch(p, /\b(ALTER|LOCK|DROP|TRUNCATE|UPDATE|DELETE FROM|RENAME)\b/i, `nic se nemění ani nemaže: ${p.slice(0, 100)}`);
    }
  });
});

test('cizí klíče jen na nové tabulky, users a nakupni_doklady; na shops jen poslední příkaz', () => {
  const posledni = PRIKAZY.length - 1;
  PRIKAZY.forEach((p, i) => {
    for (const cil of odkazy(p)) {
      assert.doesNotMatch(cil, /^(shop_orders|shop_order_items|attachments|accounting_invoices|crm_\w+)$/i, `zakázaný cizí klíč na ${cil}`);
      if (cil === 'shops') {
        assert.equal(i, posledni, 'cizí klíč na shops je až poslední příkaz');
        continue;
      }
      assert.ok(NOVE.includes(cil) || ['users', 'nakupni_doklady'].includes(cil), `cizí klíč na ${cil}`);
    }
    if (/REFERENCES (users|nakupni_doklady)\s*\(/i.test(p)) {
      for (const m of p.matchAll(/REFERENCES (users|nakupni_doklady)\s*\(id\)( ON DELETE \w+( \w+)?)?/gi)) {
        assert.match(m[0], /ON DELETE SET NULL$/i, `mazání uživatele ani nákupního dokladu nesmí spadnout: ${m[0]}`);
      }
    }
  });
  const blok = PRIKAZY[posledni];
  assert.match(blok, /IF NOT EXISTS \(SELECT 1 FROM pg_constraint WHERE conname = 'shop_sklad_shop_fkey'\)/);
  assert.match(blok, /ALTER TABLE shop_sklad ADD CONSTRAINT shop_sklad_shop_fkey FOREIGN KEY \(shop_id\) REFERENCES shops\(id\) ON DELETE CASCADE/);
  const zbytek = blok.replace(/ALTER TABLE shop_sklad ADD CONSTRAINT/, '').replace(/ON DELETE CASCADE/, '');
  assert.doesNotMatch(zbytek, /\b(ALTER|DROP|UPDATE|DELETE)\b/i, 'DO blok jen přidá cizí klíč');
});

const r = `m71${Date.now().toString(36)}`;

/** E-shop se skladem a jednou kartou; vrátí { shop, karta }. */
async function sklad(tx, pripona = '') {
  const shop = await novyEshop(tx, `${r}${pripona}`);
  await tx`INSERT INTO shop_sklad (shop_id) VALUES (${shop})`;
  const [k] = await tx`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`OS-${r}${pripona}`.toUpperCase()}, 'Sada Aka') RETURNING id`;
  return { shop, karta: k.id };
}

/** Doklad daného druhu; vrátí id. */
async function doklad(tx, druh, sloupce = {}) {
  const [d] = await tx`
    INSERT INTO sklad_doklady ${tx({ cislo: `X${r}${Math.random().toString(36).slice(2, 9)}`, druh, ...sloupce })} RETURNING id`;
  return d.id;
}

test('jde spustit dvakrát; výchozí přepínač vypnutý, jeden řádek pulsu', volbyDb, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const { shop } = await sklad(tx);
  const [s] = await tx`
    SELECT rezim, sledovat_od, lhuta_karty_min, max_drzeni_karty_h, lhuta_prevodu_dni FROM shop_sklad WHERE shop_id = ${shop}`;
  assert.deepEqual({ ...s }, { rezim: 'vypnuto', sledovat_od: null, lhuta_karty_min: 120, max_drzeni_karty_h: 24, lhuta_prevodu_dni: 7 });
  const beh = await tx`SELECT id FROM obchod_dorovnani_beh`;
  assert.deepEqual(beh.map((x) => x.id), [1]);
  assert.equal(await pokus(tx, (sp) => sp`INSERT INTO obchod_dorovnani_beh (id) VALUES (2)`), '23514', 'puls má jen jeden řádek');
}));

test('CHECK přepínače: zapnutí bez data sledování, lhůta karty nad stropem', volbyDb, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const prepinac = (sloupce) => pokus(tx, async (sp) => {
    const s = await novyEshop(sp, `${r}p${Math.random().toString(36).slice(2, 7)}`);
    await sp`INSERT INTO shop_sklad ${sp({ shop_id: s, ...sloupce })}`;
  });
  assert.equal(await prepinac({ rezim: 'ostry' }), '23514', 'ostrý bez sledovat_od');
  assert.equal(await prepinac({ rezim: 'zapnuto', sledovat_od: new Date() }), '23514', 'neznámý režim');
  assert.equal(await prepinac({ lhuta_karty_min: 1440, max_drzeni_karty_h: 2 }), '23514', 'lhůta karty delší než strop');
  assert.equal(await prepinac({ lhuta_prevodu_dni: 1 }), '23514', 'lhůta převodu pod 3 dny');
  assert.equal(await prepinac({ rezim: 'soubeh', sledovat_od: new Date(), lhuta_prevodu_dni: null }), 'projde');
}));

test('CHECK knihy pohybů: znaménko, nákupní cena, původ; jedinečný klíč', volbyDb, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const { karta } = await sklad(tx);
  const prijemka = await doklad(tx, 'prijem');
  const pohyb = (sloupce) => pokus(tx, (sp) => sp`
    INSERT INTO sklad_pohyby ${sp({ sklad_polozka_id: karta, doklad_id: prijemka, ...sloupce })}`);
  assert.equal(await pohyb({ druh: 'prijem', mnozstvi: 3, nakupni_cena: 1820.5 }), 'projde');
  assert.equal(await pohyb({ druh: 'prijem', mnozstvi: -1 }), '23514', 'záporný příjem');
  assert.equal(await pohyb({ druh: 'vydej', mnozstvi: 1 }), '23514', 'kladný výdej');
  assert.equal(await pohyb({ druh: 'prijem', mnozstvi: 1, nakupni_cena: -5 }), '23514', 'záporná nákupní cena');
  assert.equal(await pohyb({ druh: 'prijem', mnozstvi: 1, nakupni_cena: 1000000 }), '23514', 'nákupní cena 1 000 000');
  assert.equal(await pohyb({ druh: 'vratka', mnozstvi: 1, nakupni_cena: 10 }), '23514', 'cena jen u příjmu');
  assert.equal(await pohyb({ druh: 'inventura', mnozstvi: 0 }), '23514', 'nulový pohyb');
  assert.equal(await pohyb({ druh: 'inventura', mnozstvi: -2 }), 'projde', 'inventura umí ubrat');
  assert.equal(await pohyb({ druh: 'oprava', mnozstvi: 1, doklad_id: null }), '23514', 'pohyb bez dokladu i rezervace');
  assert.equal(await pohyb({ druh: 'prijem', mnozstvi: 1, idempotentni_klic: `${r}-k` }), 'projde');
  assert.equal(await pohyb({ druh: 'prijem', mnozstvi: 1, idempotentni_klic: `${r}-k` }), '23505', 'stejný klíč pohybu dvakrát');
  assert.equal(await pokus(tx, (sp) => doklad(sp, 'prijem', { order_id: `${r}o` })), '23514', 'objednávka jen u vratky');
  assert.equal(await pokus(tx, (sp) => doklad(sp, 'vratka', { order_id: `${r}o` })), 'projde');
  assert.equal(await pokus(tx, (sp) => doklad(sp, 'prijem', { vedlejsi_naklady: -1 })), '23514', 'záporné vedlejší náklady');
}));

test('rezervace: stavy, vrácené kusy, jeden otevřený řádek, kola vydaných', volbyDb, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const { shop, karta } = await sklad(tx);
  const order = `${r}obj`;
  await tx`INSERT INTO sklad_objednavky (order_id, shop_id, zdroj, objednavka_at) VALUES (${order}, ${shop}, 'pokladna', NOW())`;
  await tx`INSERT INTO sklad_potreby (order_id, sklad_polozka_id, pocet) VALUES (${order}, ${karta}, 2)`;
  const prijemka = await doklad(tx, 'prijem');
  const [vydej1] = await tx`INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id) VALUES (${karta}, 'vydej', -1, ${prijemka}) RETURNING id`;
  const [vydej2] = await tx`INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id) VALUES (${karta}, 'vydej', -1, ${prijemka}) RETURNING id`;
  const rez = (sloupce) => pokus(tx, (sp) => sp`
    INSERT INTO sklad_rezervace ${sp({ order_id: order, sklad_polozka_id: karta, mnozstvi: 1, ...sloupce })}`);

  assert.equal(await rez({ kolo: 1, stav: 'vydana' }), '23514', 'vydaná bez pohybu výdeje');
  assert.equal(await rez({ kolo: 1, stav: 'aktivni', vydej_pohyb_id: vydej1.id }), '23514', 'pohyb výdeje jen u vydané');
  assert.equal(await rez({ kolo: 1, stav: 'uvolnena' }), '23514', 'uvolněná bez důvodu');
  assert.equal(await rez({ kolo: 1, stav: 'aktivni', uvolneno_duvod: 'storno' }), '23514', 'důvod jen u uvolněné');
  assert.equal(await rez({ kolo: 1, stav: 'aktivni', vraceno: 1 }), '23514', 'vrácené kusy jen u vydané');
  assert.equal(await rez({ kolo: 1, stav: 'vydana', vydej_pohyb_id: vydej1.id, vraceno: 2 }), '23514', 'vráceno víc, než se vydalo');
  assert.equal(await rez({ kolo: 1, stav: 'vydana', vydej_pohyb_id: vydej1.id, vraceno: 1 }), 'projde');
  assert.equal(await rez({ kolo: 2, stav: 'vydana', vydej_pohyb_id: vydej2.id }), 'projde', 'druhé kolo vydané');
  assert.equal(await rez({ kolo: 2, stav: 'aktivni' }), '23505', 'kolo jen jednou');
  assert.equal(await rez({ kolo: 3, stav: 'aktivni' }), 'projde');
  assert.equal(await rez({ kolo: 4, stav: 'chybi' }), '23505', 'jen jeden nevydaný řádek objednávky a karty');
  assert.equal(await rez({ kolo: 5, stav: 'aktivni', mnozstvi: 0 }), '23514', 'nulové množství');

  assert.equal(await pokus(tx, (sp) => sp`
    INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${shop}, 'OS-AKA', 2147483000)`), '23503', 'vazba na neexistující kartu');
  assert.equal(await pokus(tx, (sp) => sp`
    INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${shop}, 'os-aka', ${karta})`), '23514', 'SKU vazby velkými písmeny');
  assert.equal(await pokus(tx, (sp) => sp`
    INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${shop}, 'OS-AKA', ${karta})`), 'projde');

  await tx`DELETE FROM sklad_objednavky WHERE order_id = ${order}`;
  const [zbyva] = await tx`SELECT (SELECT count(*) FROM sklad_rezervace WHERE order_id = ${order})::int AS rez,
                                  (SELECT count(*) FROM sklad_potreby WHERE order_id = ${order})::int AS potreby`;
  assert.deepEqual({ ...zbyva }, { rez: 0, potreby: 0 });
}));

test('problémy: jen jeden otevřený stejného druhu a předmětu, vyřešený se může opakovat', volbyDb, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const problem = (sloupce = {}) => pokus(tx, (sp) => sp`
    INSERT INTO obchod_problemy ${sp({ druh: 'nekryta-rezervace', predmet: `rez:${r}`, text: 'Chybí kus', ...sloupce })}`);
  assert.equal(await problem(), 'projde');
  assert.equal(await problem(), '23505', 'druhý otevřený');
  await tx`UPDATE obchod_problemy SET vyresen_at = NOW(), jak_vyreseno = 'automaticky' WHERE predmet = ${`rez:${r}`}`;
  assert.equal(await problem(), 'projde', 'po vyřešení znovu');
  assert.equal(await problem({ druh: 'neznamy-druh', predmet: `x:${r}` }), '23514', 'neznámý druh');
}));

test('seed práva: aktivní správce ho dostane, neaktivní ne, uložené FALSE se nepřepíše', volbyDb, () => vTransakci(async (tx) => {
  const spravce = await novyUzivatel(tx, `${r}a@example.invalid`, { admin: true });
  const neaktivni = await novyUzivatel(tx, `${r}n@example.invalid`, { admin: true, aktivni: false });
  const bezny = await novyUzivatel(tx, `${r}b@example.invalid`);
  const odebrany = await novyUzivatel(tx, `${r}o@example.invalid`, { admin: true });
  await tx`DELETE FROM user_access WHERE access_key IN ('obchod.sklad', 'obchod.nastaveni') AND user_id IN ${tx([spravce, neaktivni, bezny, odebrany])}`;
  await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${odebrany}, 'obchod.sklad', FALSE)`;
  await tx.unsafe(OBSAH);
  const radky = await tx`
    SELECT user_id, allowed FROM user_access
     WHERE access_key = 'obchod.sklad' AND user_id IN ${tx([spravce, neaktivni, bezny, odebrany])} ORDER BY user_id`;
  assert.deepEqual(radky.map((x) => ({ ...x })), [
    { user_id: spravce, allowed: true },
    { user_id: odebrany, allowed: false },
  ]);
  // Obchod → Nastavení dostanou aktivní správci stejně (jen správce, adminOnly).
  const nastaveni = await tx`
    SELECT user_id, allowed FROM user_access
     WHERE access_key = 'obchod.nastaveni' AND user_id IN ${tx([spravce, neaktivni, bezny, odebrany])} ORDER BY user_id`;
  assert.deepEqual(nastaveni.map((x) => ({ ...x })), [
    { user_id: spravce, allowed: true },
    { user_id: odebrany, allowed: true },
  ]);
}));
