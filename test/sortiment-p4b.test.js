// Správa sortimentu: vazby, založení záznamu a napojení webu
// (src/sortiment-sprava.js, src/routes/obchod-sortiment.js). Hlídá:
//
//  - vazby s protějškem (Toneráček: produkt ↔ multipack, produkt ↔ tiskárna):
//    změna na jedné straně se zapíše i na druhou, přidaný záznam na konec;
//  - pole „Přidat“ u vazby: záznam podle SKU, názvu nebo ID;
//  - založení záznamu: SKU velkými písmeny a volné, nové ID rec…,
//    protějšky, přepočet, událost;
//  - ruční cena: uložení jiného pole cenu ze vzorce nezmrazí (134,982),
//    smazaná ruční cena se vrátí ke vzorci;
//  - stránky: karta Napojení webu jen pro správce a bez přepínání zdroje,
//    Nový záznam, návrhy pro výběr vazby.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/sortiment-p4b.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { vlozSortiment } from './pomocnici/sortiment.js';
import { SCHEMATA, VZOR_ID, tabulkaSchematu } from '../src/sortiment.js';
import { vypoctiToneracek } from '../src/sortiment-vypocty.js';
import {
  noveIdZaznamu, procNeupravit, protejsekVazby, sPrepoctem, stejneNaMista, ulozZaznam, upravitelnaPole,
  upravyProtejsku, zalozZaznam,
} from '../src/sortiment-sprava.js';

const D = SCHEMATA.dilna;
const T = SCHEMATA.toneracek;
const r = crypto.randomBytes(4).toString('hex');
const rid = (znak, n = 0) => `rec${znak}${String(n).padStart(13, '0')}`;
const tab = (schema, klic) => tabulkaSchematu(schema, klic);
const def = (schema, tabulka, klic) => tab(schema, tabulka).pole.find((p) => p.klic === klic);

/** Malý sortiment Toneráčku: dvě náplně v multipacku, dvě tiskárny; vypočtená pole sedí na vzorce. */
function sortimentToneracku(pripona = '') {
  const tabulky = {
    produkty: [
      { id: rid('Q', 1), pole: { name: `Toner A${pripona}`, sku: `TA${pripona}`, zobrazeno: true, costPrice: [100], weight: 10, color: 'Černá', multipackLinks: [rid('N', 1)], printerLinks: [rid('K', 1)] } },
      { id: rid('Q', 2), pole: { name: `Toner B${pripona}`, sku: `TB${pripona}`, zobrazeno: true, costPrice: [50], weight: 5, color: 'Azurová', multipackLinks: [rid('N', 1)] } },
      { id: rid('Q', 3), pole: { name: `Toner C${pripona}`, sku: `TC${pripona}`, costPrice: [10], weight: 2 } },
    ],
    multipacky: [{ id: rid('N', 1), pole: { name: `Sada AB${pripona}`, sku: `MCAB${pripona}`, zobrazeno: true, productLinks: [rid('Q', 1), rid('Q', 2)] } }],
    tiskarny: [
      { id: rid('K', 1), pole: { brand: 'Brother', model: `HL-1${pripona}`, productLinks: [rid('Q', 1)] } },
      { id: rid('K', 2), pole: { brand: 'Brother', model: `HL-2${pripona}` } },
    ],
  };
  const vypocet = vypoctiToneracek(tabulky);
  for (const z of Object.values(tabulky).flat()) {
    for (const [k, v] of Object.entries(vypocet.get(z.id) ?? {})) if (v !== undefined) z.pole[k] = v;
  }
  return tabulky;
}

describe('vazby s protějškem a založení bez databáze', () => {
  test('protějšek: produkt ↔ multipack a produkt ↔ tiskárna; vypočtená vazba ani nadřazená kategorie ne', () => {
    const p = protejsekVazby(T, tab(T, 'produkty'), def(T, 'produkty', 'printerLinks'));
    assert.deepEqual([p.tabulka.klic, p.pole.klic], ['tiskarny', 'productLinks']);
    const m = protejsekVazby(T, tab(T, 'multipacky'), def(T, 'multipacky', 'productLinks'));
    assert.deepEqual([m.tabulka.klic, m.pole.klic], ['produkty', 'multipackLinks']);
    assert.equal(protejsekVazby(T, tab(T, 'multipacky'), def(T, 'multipacky', 'printerLinks')), null, 'vypočtená vazba');
    assert.equal(protejsekVazby(D, tab(D, 'kategorie'), def(D, 'kategorie', 'nadrazena')), null);
    assert.equal(protejsekVazby(D, tab(D, 'varianty'), def(D, 'varianty', 'produkt')), null, 'Dílna protějšky nemá');
  });

  test('při založení jde vyplnit povinné neměnné pole (SKU, adresa Dílny), nepovinné neměnné ne', () => {
    const novy = (schema, t) => upravitelnaPole(schema, tab(schema, t), { novy: true }).map((p) => p.klic);
    assert.ok(novy(T, 'produkty').includes('sku'));
    assert.ok(!novy(T, 'produkty').includes('slug'), 'stará adresa z WordPressu');
    assert.ok(novy(D, 'produkty').includes('slug'));
    assert.ok(!novy(D, 'produkty').includes('skupinaDodavatele'));
    assert.ok(novy(D, 'varianty').includes('sku'));
    assert.match(procNeupravit(T, tab(T, 'produkty'), def(T, 'produkty', 'sku')), /Neměnit/, 'u existujícího záznamu dál ne');
    for (const k of ['price', 'printerLinks', 'multipackLinks']) assert.ok(novy(T, 'produkty').includes(k), k);
    for (const k of ['stock', 'costPrice', 'vytvoreno']) assert.ok(!novy(T, 'produkty').includes(k), k);
  });

  test('protějšky: přidaný na konec, odebraný pryč, beze změny nic, chybějící cíl se přeskočí', () => {
    const tabulky = sortimentToneracku();
    const produkt = tabulky.produkty[0];
    const po = { ...produkt.pole, printerLinks: [rid('K', 2)], multipackLinks: [rid('N', 1), rid('N', 9)] };
    const upravy = upravyProtejsku(T, tab(T, 'produkty'), produkt.id, produkt.pole, po, tabulky, '2026-12-13T10:00:00.000Z');
    assert.deepEqual([...upravy.keys()].sort(), [rid('K', 1), rid('K', 2)]);
    assert.equal('productLinks' in upravy.get(rid('K', 1)).pole, false, 'prázdná vazba chybí');
    assert.deepEqual(upravy.get(rid('K', 2)).pole.productLinks, [rid('Q', 1)]);
    assert.deepEqual(upravy.get(rid('K', 2)).zmeny, [{ pole: 'productLinks', bylo: undefined, bude: [rid('Q', 1)] }]);
    assert.equal(upravy.get(rid('K', 2)).pole.zmeneno, '2026-12-13T10:00:00.000Z', 'Poslední změna protějšku');

    const doTiskarny = upravyProtejsku(T, tab(T, 'produkty'), rid('Q', 3), tabulky.produkty[2].pole, { ...tabulky.produkty[2].pole, printerLinks: [rid('K', 1)] }, tabulky);
    assert.deepEqual(doTiskarny.get(rid('K', 1)).pole.productLinks, [rid('Q', 1), rid('Q', 3)], 'na konec: pořadí u tiskárny rozhoduje');
    assert.equal(upravyProtejsku(T, tab(T, 'produkty'), produkt.id, produkt.pole, { ...produkt.pole }, tabulky).size, 0);
  });

  test('přepočet s novým záznamem: nová náplň v multipacku přepočte multipack', () => {
    const tabulky = sortimentToneracku();
    const id = rid('Q', 9);
    const pole = { name: 'Toner D', sku: 'TD', weight: 7, multipackLinks: [rid('N', 1)] };
    const protejsky = upravyProtejsku(T, tab(T, 'produkty'), id, {}, pole, tabulky);
    const zaznamy = sPrepoctem(T, tabulky, protejsky, [{ id, tabulka: 'produkty', pole, zmeny: [], rucne: [], poradi: 4 }]);
    const novy = zaznamy.find((z) => z.id === id);
    assert.equal(novy.novy, true);
    assert.equal(novy.poradi, 4);
    assert.equal(novy.pole.price, 0, 'bez nákupní ceny 0 = neprodává se');
    const mp = zaznamy.find((z) => z.id === rid('N', 1));
    assert.deepEqual(mp.pole.productLinks, [rid('Q', 1), rid('Q', 2), id]);
    assert.equal(mp.pole.weight, 22);
    assert.ok(mp.zmeny.some((z) => z.pole === 'weight' && z.vypocet));
  });

  test('číslo z formuláře proti uloženému na ukládaná místa', () => {
    const cena = def(T, 'produkty', 'price');
    assert.ok(stejneNaMista(cena, 134.982, 134.98));
    assert.ok(stejneNaMista(cena, 4872.960000000001, 4872.96));
    assert.ok(!stejneNaMista(cena, 134.982, 135));
    assert.ok(!stejneNaMista(def(T, 'produkty', 'name'), 1, 1), 'jen čísla');
    assert.ok(!stejneNaMista(cena, undefined, 0));
  });

  test('nové ID má tvar rec a 14 znaků', () => {
    const ids = new Set(Array.from({ length: 200 }, () => noveIdZaznamu()));
    assert.equal(ids.size, 200);
    for (const id of ids) assert.match(id, VZOR_ID);
  });
});

describe('vazby, založení a stránky proti databázi a serveru', { skip: PRESKOCIT }, () => {
  let sql;
  const shopy = [];
  const lide = [];
  const sessions = [];
  const ctx = {};

  async function zalozEshop(nazev) {
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`test-p4b-${nazev}-${r}`}, ${`Test P4b ${nazev} ${r}`}, 'https://example.invalid', TRUE)
      RETURNING id, slug`;
    shopy.push(shop.id);
    await vlozSortiment(sql, shop.id, 'toneracek', sortimentToneracku(`-${nazev}-${r}`), { api: true });
    return { ...shop, pripona: `-${nazev}-${r}` };
  }

  async function clovek(jmeno, { admin = false, povolit = ['obchod.katalog'] } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`p4b-${jmeno}-${r}@example.invalid`}, 'x', ${jmeno}, 'Test', ${admin}, TRUE)
      RETURNING id`;
    lide.push(u.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${k}, TRUE)`;
    const { sid, cookie } = await prihlas(sql, u.id);
    sessions.push(sid);
    return { id: u.id, req: pozadavky(cookie) };
  }

  const zaznam = async (shopId, id) => (await sql`SELECT pole, poradi, zmeneno::text AS verze FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ${id}`)[0];
  const nastaveni = async (shopId) => (await sql`SELECT zdroj, api, verze::int AS verze FROM sortiment_eshopu WHERE shop_id = ${shopId}`)[0];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    ctx.a = await zalozEshop('a');
  });

  after(async () => {
    if (!sql) return;
    if (sessions.length) await sql`DELETE FROM session WHERE sid = ANY(${sessions})`;
    if (lide.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${lide})`;
      await sql`DELETE FROM users WHERE id = ANY(${lide})`;
    }
    if (shopy.length) await sql`DELETE FROM shops WHERE id = ANY(${shopy})`;
    await sql.end();
  });

  test('úprava vazby produktu se zapíše i do tiskáren a multipacku; přidat jde podle názvu i SKU', async () => {
    const id = ctx.a.id;
    const pred = await zaznam(id, rid('Q', 3));
    const telo = {
      pole: ['printerLinks', 'multipackLinks'], verze: pred.verze,
      pridat_printerLinks: `brother hl-2${ctx.a.pripona}`, pridat_multipackLinks: ` mcab${ctx.a.pripona} `,
    };
    const res = await sql.begin((tx) => ulozZaznam(tx, id, rid('Q', 3), telo, {}));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.protejsku, 2);
    const produkt = await zaznam(id, rid('Q', 3));
    assert.deepEqual(produkt.pole.printerLinks, [rid('K', 2)]);
    assert.deepEqual(produkt.pole.multipackLinks, [rid('N', 1)]);
    assert.deepEqual((await zaznam(id, rid('K', 2))).pole.productLinks, [rid('Q', 3)]);
    const mp = await zaznam(id, rid('N', 1));
    assert.deepEqual(mp.pole.productLinks, [rid('Q', 1), rid('Q', 2), rid('Q', 3)]);
    assert.equal(mp.pole.weight, 17, 'multipack přepočtený');
    assert.ok(mp.pole.zmeneno, 'Poslední změna multipacku');
    const [u] = await sql`SELECT text, detail FROM sortiment_udalosti WHERE shop_id = ${id} AND zaznam_id = ${rid('K', 2)} ORDER BY id DESC LIMIT 1`;
    assert.match(u.text, /^Změna vazby u „Toner C.*“ \(Produkty\): Produkty$/);

    // Odebrání z druhé strany: tiskárna bez náplně C, produkt C bez tiskárny.
    const tiskarna = await zaznam(id, rid('K', 2));
    const odebrat = await sql.begin((tx) => ulozZaznam(tx, id, rid('K', 2), { pole: ['productLinks'], verze: tiskarna.verze }, {}));
    assert.equal(odebrat.protejsku, 1);
    assert.equal('printerLinks' in (await zaznam(id, rid('Q', 3))).pole, false);
  });

  test('pole Přidat: neznámý záznam nic neuloží, SKU z jiné tabulky se nenajde', async () => {
    const id = ctx.a.id;
    const pred = await zaznam(id, rid('Q', 1));
    const nic = await sql.begin((tx) => ulozZaznam(tx, id, rid('Q', 1), { pole: ['printerLinks'], p_printerLinks: rid('K', 1), pridat_printerLinks: 'Žádná tiskárna', verze: pred.verze }, {}));
    assert.deepEqual(nic, { chyba: 'vazba-nenalezena', pole: 'printerLinks' });
    const jinde = await sql.begin((tx) => ulozZaznam(tx, id, rid('Q', 1), { pole: ['multipackLinks'], pridat_multipackLinks: `TB${ctx.a.pripona}`, verze: pred.verze }, {}));
    assert.deepEqual(jinde, { chyba: 'vazba-nenalezena', pole: 'multipackLinks' });
  });

  test('založení: SKU velkými písmeny a volné; protějšky, pořadí, událost', async () => {
    const id = ctx.a.id;
    assert.deepEqual(await sql.begin((tx) => zalozZaznam(tx, id, 'produkty', { p_sku: 'TN1' }, {})), { chyba: 'povinne', pole: 'name' });
    assert.deepEqual(await sql.begin((tx) => zalozZaznam(tx, id, 'produkty', { p_name: 'X', p_sku: `ta${ctx.a.pripona}` }, {})), { chyba: 'sku-obsazene', pole: 'sku' });
    assert.deepEqual(await sql.begin((tx) => zalozZaznam(tx, id, 'produkty', { p_name: 'X', p_sku: 'TN 1' }, {})), { chyba: 'sku-tvar', pole: 'sku' });
    const v = (await nastaveni(id)).verze;

    const sku = `tn-nova${ctx.a.pripona}`;
    const res = await sql.begin((tx) => zalozZaznam(tx, id, 'produkty', {
      p_name: 'Toner nový', p_sku: sku, p_price: '399', p_weight: '3', p_zobrazeno: '1', p_printerLinks: rid('K', 1),
    }, {}));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(res.id, VZOR_ID);
    assert.equal(res.protejsku, 1);
    const novy = await zaznam(id, res.id);
    assert.equal(novy.pole.sku, sku.toUpperCase());
    assert.equal(novy.pole.price, 399, 'ruční cena při založení zůstane');
    assert.equal(novy.pole.zobrazeno, true);
    assert.ok(novy.pole.vytvoreno && novy.pole.zmeneno);
    assert.equal(novy.poradi, 4, 'na konec tabulky');
    assert.deepEqual((await zaznam(id, rid('K', 1))).pole.productLinks, [rid('Q', 1), res.id]);
    assert.equal((await nastaveni(id)).verze, v + 1);
    const [u] = await sql`SELECT druh, text, detail FROM sortiment_udalosti WHERE shop_id = ${id} AND zaznam_id = ${res.id}`;
    assert.equal(u.druh, 'zalozeni');
    assert.equal(u.detail.pole.sku, sku.toUpperCase());

    assert.deepEqual(await sql.begin((tx) => zalozZaznam(tx, id, 'tiskarny', {}, {})), { chyba: 'bez-nazvu' });
    const tiskarna = await sql.begin((tx) => zalozZaznam(tx, id, 'tiskarny', { p_brand: 'Canon', p_model: 'MX-1', p_productLinks: res.id }, {}));
    assert.equal((await zaznam(id, tiskarna.id)).pole.name, 'Canon MX-1');
    assert.deepEqual((await zaznam(id, res.id)).pole.printerLinks, [rid('K', 1), tiskarna.id]);
  });

  test('ruční cena: uložení jiného pole cenu ze vzorce nezmrazí, smazaná ruční cena se vrátí ke vzorci', async () => {
    const id = ctx.a.id;
    // 74,99 × 1,8 = 134,982 (formulář ukazuje a posílá 134,98).
    await sql`UPDATE sortiment_zaznamy SET pole = pole || '{"costPrice":[74.99],"price":134.982}'::jsonb WHERE shop_id = ${id} AND id = ${rid('Q', 2)}`;
    let z = await zaznam(id, rid('Q', 2));
    const hmotnost = await sql.begin((tx) => ulozZaznam(tx, id, rid('Q', 2), { pole: ['price', 'weight'], p_price: '134,98', p_weight: '6', verze: z.verze }, {}));
    assert.ok(hmotnost.zmeny.some((x) => x.pole === 'weight'));
    assert.ok(!hmotnost.zmeny.some((x) => x.pole === 'price'), JSON.stringify(hmotnost.zmeny));
    assert.equal((await zaznam(id, rid('Q', 2))).pole.price, 134.982);

    z = await zaznam(id, rid('Q', 2));
    await sql.begin((tx) => ulozZaznam(tx, id, rid('Q', 2), { pole: ['price'], p_price: '300', verze: z.verze }, {}));
    assert.equal((await zaznam(id, rid('Q', 2))).pole.price, 300);
    z = await zaznam(id, rid('Q', 2));
    const zrusit = await sql.begin((tx) => ulozZaznam(tx, id, rid('Q', 2), { pole: ['price'], p_price: '', verze: z.verze }, {}));
    assert.deepEqual(zrusit.zmeny.filter((x) => x.pole === 'price').map((x) => [x.bylo, x.bude]), [[300, 134.982]]);
    assert.equal((await zaznam(id, rid('Q', 2))).pole.price, 134.982, 'zpátky podle vzorce, ne prázdná');
  });

  describe('stránky', () => {
    before(async () => {
      await serverBezi();
      ctx.spravce = await clovek('Spravce', { admin: true });
      ctx.k = await clovek('Katalog');
    });

    test('karta Napojení webu jen pro správce; přepnutí zdroje ani vypnutí API tu není', async () => {
      const spravce = await (await ctx.spravce.req.get(`/obchod/katalog/sortiment?eshop=${ctx.a.slug}`)).text();
      assert.match(spravce, /data-napojeni/);
      assert.doesNotMatch(spravce, /sortiment\/nastaveni/);
      assert.doesNotMatch(spravce, /Airtable/);
      const k = await (await ctx.k.req.get(`/obchod/katalog/sortiment?eshop=${ctx.a.slug}`)).text();
      assert.doesNotMatch(k, /data-napojeni/);

      // Stará adresa z otevřené stránky (Vrátit na Airtable, Vypnout API) nic nezmění.
      const pred = await nastaveni(ctx.a.id);
      for (const akce of ['vratit', 'api-vypnout']) {
        assert.equal((await ctx.spravce.req.post('/obchod/katalog/sortiment/nastaveni', { eshop: ctx.a.slug, akce })).status, 404, akce);
      }
      assert.deepEqual(await nastaveni(ctx.a.id), pred);
    });

    test('návrhy pro výběr vazby: podle SKU i názvu, krátký dotaz nic', async () => {
      const res = await ctx.k.req.get(`/obchod/katalog/sortiment/hledat?eshop=${ctx.a.slug}&t=multipacky&q=${encodeURIComponent(`mcab${ctx.a.pripona}`)}`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data.zaznamy.map((z) => z.id), [rid('N', 1)]);
      assert.equal(data.zaznamy[0].sku, `MCAB${ctx.a.pripona}`);
      const tiskarny = await (await ctx.k.req.get(`/obchod/katalog/sortiment/hledat?eshop=${ctx.a.slug}&t=tiskarny&q=${encodeURIComponent(`HL-2${ctx.a.pripona}`)}`)).json();
      assert.deepEqual(tiskarny.zaznamy.map((z) => z.titulek), [`Brother HL-2${ctx.a.pripona}`]);
      assert.deepEqual(await (await ctx.k.req.get(`/obchod/katalog/sortiment/hledat?eshop=${ctx.a.slug}&t=tiskarny&q=H`)).json(), { zaznamy: [] });
      assert.equal((await ctx.k.req.get(`/obchod/katalog/sortiment/hledat?eshop=neni&t=tiskarny&q=HL`)).status, 404);
    });

    test('detail: vazba na víc než 40 záznamů výběrem psaním, menší zaškrtávátky, obě s protějškem', async () => {
      // Tiskáren je na Toneráčku přes 7 000: 41 dalších stačí na výběr psaním.
      await sql`
        INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole, poradi)
        SELECT ${ctx.a.id}, 'recK' || lpad(g::text, 13, '0'), 'tiskarny',
               jsonb_build_object('brand', 'HP', 'model', 'X' || g, 'name', 'HP X' || g), 100 + g
          FROM generate_series(100, 140) g`;
      const [{ public_id: verejne }] = await sql`SELECT public_id FROM sortiment_zaznamy WHERE shop_id = ${ctx.a.id} AND id = ${rid('Q', 1)}`;
      const html = await (await ctx.k.req.get(`/obchod/katalog/sortiment/${verejne}?upravit=1`)).text();
      assert.match(html, /name="pole" value="printerLinks"/);
      assert.match(html, /name="pole" value="multipackLinks"/);
      assert.match(html, /data-vazba-vyber data-tabulka="tiskarny"/);
      assert.match(html, /name="pridat_printerLinks"/);
      assert.match(html, /Změna se zapíše i na druhou stranu \(Kompatibilní tiskárny → Produkty\)/);
      assert.doesNotMatch(html, /name="pridat_multipackLinks"/, 'jeden multipack: zaškrtávátka');
      assert.match(html, /name="p_multipackLinks" value="recN0000000000001"[^>]*checked/);
      assert.match(html, /Změna se zapíše i na druhou stranu \(Multipacky → Produkty\)/);
    });

    test('nový záznam: formulář, chyba nechá vyplněné, založení vede na detail', async () => {
      const seznam = await (await ctx.k.req.get(`/obchod/katalog/sortiment?eshop=${ctx.a.slug}&t=tiskarny`)).text();
      assert.match(seznam, /data-novy-zaznam/);
      const form = await (await ctx.k.req.get(`/obchod/katalog/sortiment/novy?eshop=${ctx.a.slug}&t=produkty`)).text();
      assert.match(form, /data-rezim="novy"/);
      assert.match(form, /name="p_sku"/);
      assert.doesNotMatch(form, /name="p_slug"/);
      assert.doesNotMatch(form, /name="p_stock"/);

      const chyba = await ctx.k.req.post('/obchod/katalog/sortiment/novy', { eshop: ctx.a.slug, t: 'produkty', p_name: 'Rozepsaný toner', p_sku: `TA${ctx.a.pripona}` });
      assert.equal(chyba.status, 422);
      const chybaHtml = await chyba.text();
      assert.match(chybaHtml, /Pole „SKU“ už má jiný záznam sortimentu/);
      assert.match(chybaHtml, /Rozepsaný toner/);

      const ok = await ctx.k.req.post('/obchod/katalog/sortiment/novy', { eshop: ctx.a.slug, t: 'tiskarny', p_brand: 'Epson', p_model: `L-1${r}` });
      assert.equal(ok.status, 302);
      const misto = new URL(ok.headers.get('location'), 'http://x');
      assert.match(misto.pathname, /^\/obchod\/katalog\/sortiment\/[0-9a-f]{32}$/);
      assert.equal(misto.searchParams.get('saved'), 'zalozeno');
      const detail = await (await ctx.k.req.get(`${misto.pathname}${misto.search}`)).text();
      assert.match(detail, /Založeno\./);
      assert.match(detail, new RegExp(`Epson L-1${r}`));
    });

  });
});
