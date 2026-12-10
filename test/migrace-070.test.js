// Migrace 070 (katalog e-shopů) poběží při startu nad živou databází, na
// které visí Toneráček a Dílna. Hlídá se tu, co z ní dělá bezpečnou změnu:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen nové tabulky a indexy na nich, seed práva a závěrečný DO blok;
//  - žádný ALTER, LOCK, DROP, UPDATE ani DELETE existujících tabulek;
//  - žádný cizí klíč na objednávky, položky, přílohy ani faktury;
//  - cizí klíč na shops jen v posledním příkazu;
//  - CHECKy, cizí klíče, unikátnost, druhý běh beze změny, seed práva.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-070.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, novyEshop, novyUzivatel,
} from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/070_katalog.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const NOVE = noveTabulky(PRIKAZY);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('zakládá právě tabulky katalogu a evidenci pokladny', () => {
  assert.deepEqual(NOVE, [
    'shop_katalog', 'katalog_kolekce', 'katalog_produkty', 'katalog_ceny', 'katalog_parametry',
    'katalog_obsah', 'katalog_fotky', 'katalog_fotky_soubory', 'katalog_udalosti', 'pokladna_objednavky',
  ]);
});

test('jen přidávající příkazy: nové tabulky, indexy na nich, seed práva a závěrečný DO blok', () => {
  const posledni = PRIKAZY.length - 1;
  PRIKAZY.forEach((p, i) => {
    if (i === 0) return;
    const index = p.match(/^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (\w+) /i);
    const povoleny = /^CREATE TABLE IF NOT EXISTS \w+ \(/i.test(p)
      || (index && NOVE.includes(index[2]))
      || /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\) SELECT u\.id, 'obchod\.katalog', TRUE, NOW\(\) FROM users u WHERE u\.is_admin AND u\.is_active ON CONFLICT \(user_id, access_key\) DO NOTHING$/i.test(p)
      || (i === posledni && /^DO \$\$/i.test(p));
    assert.ok(povoleny, `nečekaný příkaz: ${p.slice(0, 140)}`);
    if (i !== posledni) {
      assert.doesNotMatch(p, /\b(ALTER|LOCK|DROP|TRUNCATE|UPDATE|DELETE FROM|RENAME)\b/i, `nic se nemění ani nemaže: ${p.slice(0, 100)}`);
    }
  });
});

test('cizí klíče jen na nové tabulky a users; na shops jen poslední příkaz, nikdy na objednávky', () => {
  const posledni = PRIKAZY.length - 1;
  PRIKAZY.forEach((p, i) => {
    for (const cil of odkazy(p)) {
      assert.doesNotMatch(cil, /^(shop_orders|shop_order_items|attachments|accounting_invoices|crm_\w+)$/i, `zakázaný cizí klíč na ${cil}`);
      if (cil === 'shops') {
        assert.equal(i, posledni, 'cizí klíč na shops je až poslední příkaz');
        continue;
      }
      assert.ok(NOVE.includes(cil) || cil === 'users', `cizí klíč na ${cil}`);
    }
  });
  const blok = PRIKAZY[posledni];
  assert.match(blok, /IF NOT EXISTS \(SELECT 1 FROM pg_constraint WHERE conname = 'shop_katalog_shop_fkey'\)/);
  assert.match(blok, /ALTER TABLE shop_katalog ADD CONSTRAINT shop_katalog_shop_fkey FOREIGN KEY \(shop_id\) REFERENCES shops\(id\) ON DELETE CASCADE/);
  const zbytek = blok.replace(/ALTER TABLE shop_katalog ADD CONSTRAINT/, '').replace(/ON DELETE CASCADE/, '');
  assert.doesNotMatch(zbytek, /\b(ALTER|DROP|UPDATE|DELETE)\b/i, 'DO blok jen přidá cizí klíč');
});

const r = `m70${Date.now().toString(36)}`;

/** E-shop s katalogem a kolekcí; vrátí { shop, kolekce }. */
async function katalog(tx, pripona = '') {
  const shop = await novyEshop(tx, `${r}${pripona}`);
  await tx`INSERT INTO shop_katalog (shop_id) VALUES (${shop})`;
  const [k] = await tx`INSERT INTO katalog_kolekce (shop_id, slug, nazev) VALUES (${shop}, 'nature', 'Nature') RETURNING id`;
  return { shop, kolekce: k.id };
}

test('jde spustit dvakrát; výchozí hodnoty brány katalogu', volbyDb, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const shop = await novyEshop(tx, r);
  await tx`INSERT INTO shop_katalog (shop_id) VALUES (${shop})`;
  const [k] = await tx`
    SELECT aktivni, aktivni_od, prodej_zastaven, verze, doprava_max_kc, dobirka_max_kc, sleva_max_pct::float AS sleva,
           max_kusu_polozky, max_kusu_objednavky
      FROM shop_katalog WHERE shop_id = ${shop}`;
  assert.deepEqual({ ...k, verze: Number(k.verze) }, {
    aktivni: false, aktivni_od: null, prodej_zastaven: false, verze: 1, doprava_max_kc: 200, dobirka_max_kc: 100,
    sleva: 0, max_kusu_polozky: 3, max_kusu_objednavky: 5,
  });
}));

test('CHECK: zveřejnění bez ceny, pomocné SKU, limity kusů, aktivní bez data, pokladna bez součtu', volbyDb, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const { shop, kolekce } = await katalog(tx);
  const produkt = (sku, sloupce = {}) => pokus(tx, (sp) => sp`
    INSERT INTO katalog_produkty ${sp({ shop_id: shop, kolekce_id: kolekce, sku, slug: sku.toLowerCase(), nazev: `Sada ${sku}`, ...sloupce })}`);
  assert.equal(await produkt('OS-AKA', { cena: 4990 }), 'projde');
  assert.equal(await produkt('OS-SHIRO', { zverejneno: true, poprve_zverejneno_at: new Date() }), '23514', 'zveřejnění bez ceny');
  assert.equal(await produkt('OS-UMI', { cena: 4990, zverejneno: true }), '23514', 'zveřejnění bez data prvního zveřejnění');
  assert.equal(await produkt('OS-YORU', { cena: 4990, zverejneno: true, poprve_zverejneno_at: new Date() }), 'projde');
  assert.equal(await produkt('DOPRAVA'), '23514', 'SKU pomocného řádku');
  assert.equal(await produkt('os-maly'), '23514', 'SKU malými písmeny');
  assert.equal(await produkt('OS-NULA', { cena: 0 }), '23514', 'nulová cena');
  assert.equal(await produkt('OS-AKA', { slug: 'jina' }), '23505', 'SKU v e-shopu jen jednou');

  const brana = (sloupce) => pokus(tx, async (sp) => {
    const s = await novyEshop(sp, `${r}b${Math.random().toString(36).slice(2, 7)}`);
    await sp`INSERT INTO shop_katalog ${sp({ shop_id: s, ...sloupce })}`;
  });
  assert.equal(await brana({ max_kusu_polozky: 6, max_kusu_objednavky: 5 }), '23514', 'víc kusů na položku než na objednávku');
  assert.equal(await brana({ aktivni: true }), '23514', 'aktivní katalog bez data zapnutí');
  assert.equal(await brana({ sleva_max_pct: 101 }), '23514', 'sleva nad 100 %');
  assert.equal(await brana({ aktivni: true, aktivni_od: new Date() }), 'projde');

  const pokladna = (sloupce) => pokus(tx, (sp) => sp`
    INSERT INTO pokladna_objednavky ${sp({ shop_id: shop, otisk: 'a'.repeat(64), ...sloupce })}`);
  assert.equal(await pokladna({ klic: `${r}k1`, order_id: `${r}o1` }), '23514', 'objednávka bez ověřeného součtu');
  assert.equal(await pokladna({ klic: `${r}k2`, celkem: 0, order_id: `${r}o2` }), '23514', 'nulový součet');
  assert.equal(await pokladna({ klic: 'kratky' }), '23514', 'krátký idempotenční klíč');
  assert.equal(await pokladna({ klic: `${r}k3` }), 'projde', 'rozpracovaná uvnitř transakce');
  assert.equal(await pokladna({ klic: `${r}k4`, order_id: `${r}o4`, celkem: 5069 }), 'projde');
  assert.equal(await pokladna({ klic: `${r}k5`, order_id: `${r}o4`, celkem: 5069 }), '23505', 'jedna objednávka jen jednou');
  assert.equal(await pokladna({ klic: `${r}k4`, order_id: `${r}o6`, celkem: 10 }), '23505', 'klíč v e-shopu jen jednou');
}));

test('cizí klíče: kolekce jiného e-shopu, smazání e-shopu smaže jeho katalog', volbyDb, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const a = await katalog(tx, 'a');
  const b = await katalog(tx, 'b');
  assert.equal(await pokus(tx, (sp) => sp`
    INSERT INTO katalog_produkty (shop_id, kolekce_id, sku, slug, nazev) VALUES (${a.shop}, ${b.kolekce}, 'OS-CIZI', 'cizi', 'Cizí')`),
  '23503', 'produkt s kolekcí cizího e-shopu');
  const [p] = await tx`
    INSERT INTO katalog_produkty (shop_id, kolekce_id, sku, slug, nazev, cena) VALUES (${a.shop}, ${a.kolekce}, 'OS-AKA', 'aka', 'Aka', 4990) RETURNING id`;
  await tx`INSERT INTO katalog_ceny (shop_id, produkt_id, sku, cena) VALUES (${a.shop}, ${p.id}, 'OS-AKA', 4990)`;
  await tx`INSERT INTO katalog_parametry (produkt_id, nazev, hodnota) VALUES (${p.id}, 'Čepel', 'VG-10')`;
  await tx`INSERT INTO katalog_obsah (produkt_id, nazev, delka_cm) VALUES (${p.id}, 'Gyuto', 21)`;
  const [f] = await tx`
    INSERT INTO katalog_fotky (produkt_id, zdroj_sha256, master, sirka, vyska)
    VALUES (${p.id}, ${'b'.repeat(64)}, ${`${'c'.repeat(32)}.jpg`}, 2400, 1600) RETURNING id`;
  await tx`INSERT INTO katalog_fotky_soubory (fotka_id, nazev, sirka, vyska, typ, bajtu)
           VALUES (${f.id}, ${`${'d'.repeat(32)}-800.webp`}, 800, 533, 'image/webp', 41000)`;
  assert.equal(await pokus(tx, (sp) => sp`
    INSERT INTO katalog_fotky (produkt_id, zdroj_sha256, master, sirka, vyska)
    VALUES (${p.id}, ${'b'.repeat(64)}, ${`${'e'.repeat(32)}.jpg`}, 2400, 1600)`), '23505', 'stejná fotka u produktu dvakrát');
  assert.equal(await pokus(tx, (sp) => sp`
    INSERT INTO katalog_fotky_soubory (fotka_id, nazev, sirka, vyska, typ, bajtu)
    VALUES (${f.id}, '../../etc/passwd', 1, 1, 'image/jpeg', 1)`), '23514', 'jméno souboru jen podle vzoru');
  await tx`INSERT INTO katalog_udalosti (shop_id, produkt_id, druh, text) VALUES (${a.shop}, ${p.id}, 'zalozen', 'Založen')`;

  await tx`DELETE FROM shops WHERE id = ${a.shop}`;
  const [zbyva] = await tx`
    SELECT (SELECT count(*) FROM katalog_produkty WHERE shop_id = ${a.shop})::int AS produkty,
           (SELECT count(*) FROM katalog_fotky_soubory WHERE fotka_id = ${f.id})::int AS soubory,
           (SELECT count(*) FROM katalog_kolekce WHERE shop_id = ${b.shop})::int AS cizi_kolekce`;
  assert.deepEqual({ ...zbyva }, { produkty: 0, soubory: 0, cizi_kolekce: 1 });
}));

test('seed práva: aktivní správce ho dostane, neaktivní ne, uložené FALSE se nepřepíše', volbyDb, () => vTransakci(async (tx) => {
  const spravce = await novyUzivatel(tx, `${r}a@example.invalid`, { admin: true });
  const neaktivni = await novyUzivatel(tx, `${r}n@example.invalid`, { admin: true, aktivni: false });
  const bezny = await novyUzivatel(tx, `${r}b@example.invalid`);
  const odebrany = await novyUzivatel(tx, `${r}o@example.invalid`, { admin: true });
  await tx`DELETE FROM user_access WHERE access_key = 'obchod.katalog' AND user_id IN ${tx([spravce, neaktivni, bezny, odebrany])}`;
  await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${odebrany}, 'obchod.katalog', FALSE)`;
  await tx.unsafe(OBSAH);
  const radky = await tx`
    SELECT user_id, allowed FROM user_access
     WHERE access_key = 'obchod.katalog' AND user_id IN ${tx([spravce, neaktivni, bezny, odebrany])} ORDER BY user_id`;
  assert.deepEqual(radky.map((x) => ({ ...x })), [
    { user_id: spravce, allowed: true },
    { user_id: odebrany, allowed: false },
  ]);
}));
