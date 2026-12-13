// Stránka Marketing → Produkty (src/marketing/produkty.js): součty po
// produktech, kategoriích a skupinách, štítky, pokrytí nákladů, filtr
// a řazení. Čisté funkce, bez databáze.
//
//   node --test test/marketing-produkty.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BEZ_SKUPINY, MIMO_FEED, PRAH_UTRATY, PRAH_ZOBRAZENI, RAZENI, STITKY, filtrujARad, klicHeureky, nazevSkupiny, pno, proHledani, sestavProdukty,
} from '../src/marketing/produkty.js';

const KDY = '2026-12-01T10:00:00Z';
const OBJEDNAVKY = [
  { id: 'o1', touch_last_at: KDY, click_id_kind_last: 'gclid' },  // Google Ads
  { id: 'o2', touch_last_at: null },                               // bez atribuce
];
const POLOZKY = [
  { order_id: 'o1', sku: 'T02007', name: 'Toner z objednávky', quantity: 2, price: 121, cost_price: 60, cost_price_vat_included: false },
  { order_id: 'o1', sku: 'DOPRAVA', name: 'Doprava', quantity: 1, price: 99 },
  { order_id: 'o2', sku: 't02007 ', name: 'Toner z objednávky', quantity: 1, price: 242, cost_price: null },
  { order_id: 'o2', sku: 'VH-1', name: 'Molise černá', quantity: 1, price: 121, cost_price: null },
  { order_id: 'o2', sku: 'B-1', name: 'Bez reklamy', quantity: 1, price: 121, cost_price: 50, cost_price_vat_included: false },
  { order_id: 'o2', sku: 'Z-1', name: 'Ztrátový', quantity: 1, price: 121, cost_price: 90, cost_price_vat_included: false },
  { order_id: 'o9', sku: 'T02007', name: 'Objednávka mimo období', quantity: 5, price: 121 },
];
const REKLAMA = [
  { platform: 'google_ads', segment: 't02007', naklady: 50, kliky: 5, zobrazeni: 100, konverze: 1, hodnota: 200 },
  { platform: 'google_ads', segment: 'x-999', naklady: 150, kliky: 10, zobrazeni: 300 },
  { platform: 'google_ads', segment: 'z-1', naklady: 30, kliky: 2 },
  { platform: 'heureka', segment: 'VH-1 Molise - Black z Heureky', naklady: 20, kliky: 4 },
  { platform: 'heureka', segment: 'karta 5', naklady: 7, kliky: 1 },
];
const FEED = [
  { sku: 'T02007', nazev: 'Toner HP', kategorie: 'Tonery > HP', skupina: '', kanal: 'google', ve_feedu: true },
  { sku: 'VH-1', nazev: 'Molise - Black', kategorie: 'Příze', skupina: 'molise', kanal: 'google', ve_feedu: true },
  { sku: 'VH-2', nazev: 'Molise - Beige', kategorie: 'Příze', skupina: 'molise', kanal: 'google', ve_feedu: true },
  { sku: 'B-1', nazev: 'Prodaný mimo feed', kategorie: '', skupina: '', kanal: 'google', ve_feedu: false },
];
const PLATFORMY = [{ platform: 'google_ads', naklady: 300 }, { platform: 'heureka', naklady: 27 }];

const sestav = (dalsi = {}) => sestavProdukty({
  objednavky: OBJEDNAVKY, polozky: POLOZKY, reklama: REKLAMA, feed: FEED, zamitnute: ['X-999'], platformy: PLATFORMY, marzePct: 30, ...dalsi,
});
const najdi = (radky, klic) => radky.find(r => r.klic === klic);

test('produkt: prodeje z objednávek, náklady z reklamy a název ze snímku feedu, SKU bez ohledu na velikost', () => {
  const { produkty } = sestav();
  const t = najdi(produkty, 't02007');
  assert.equal(t.sku, 'T02007', 'kód ze snímku feedu');
  assert.equal(t.nazev, 'Toner HP');
  assert.equal(t.kategorie, 'Tonery > HP');
  assert.equal(t.kusy, 3, 'doprava a objednávka mimo období se nepočítají');
  assert.equal(t.objednavky, 2);
  assert.equal(t.trzby, 400, '2 × 100 + 200 bez DPH');
  assert.equal(t.marze, 140, '(100 − 60) × 2 známá + 200 × 30 % odhad');
  assert.equal(t.marzeZnama, true);
  assert.equal(t.odhadMarze, true);
  assert.deepEqual(t.kanaly, { google_ads: 200, neznamy: 200 });
  assert.equal(t.trzbyPlacene, 200);
  assert.equal(t.naklady, 50);
  assert.deepEqual(t.nakladyPlatforem, { google_ads: 50 });
  assert.equal(t.kliky, 5);
  assert.equal(t.konverze, 1);
  assert.equal(t.hodnotaKonverzi, 200);
  assert.equal(t.pno, 12.5);
  assert.deepEqual(t.stitky, []);
});

test('štítky: utrácí bez prodeje, zamítnutý, ztrátový, prodává bez reklamy', () => {
  const { produkty } = sestav();
  const x = najdi(produkty, 'x-999');
  assert.equal(x.kategorie, MIMO_FEED);
  assert.equal(x.nazev, 'x-999', 'bez feedu a objednávky jen kód');
  assert.deepEqual(x.stitky, ['zamitnuty', 'utraci_bez_prodeje']);
  assert.equal(x.pno, null, 'bez tržeb PNO není');

  const z = najdi(produkty, 'z-1');
  assert.equal(z.marze, 10);
  assert.deepEqual(z.stitky, ['ztratovy'], 'náklady 30 > marže 10');

  const b = najdi(produkty, 'b-1');
  assert.deepEqual(b.stitky, ['bez_reklamy']);
  assert.equal(b.kategorie, MIMO_FEED, 'v snímku jen jako prodaný mimo feed');
  assert.equal(b.nazev, 'Bez reklamy', 'název z objednávky, ne z řádku mimo feed');

  const v = najdi(produkty, 'vh-1');
  assert.equal(v.nazev, 'Molise - Black');
  assert.equal(v.skupina, 'molise');
  assert.deepEqual(v.nakladyPlatforem, { heureka: 20 }, 'Heureka se páruje podle ID před názvem');
  assert.deepEqual(v.stitky, []);

  assert.equal(najdi(produkty, 'vh-2'), undefined, 'produkt bez prodeje a nákladů ve výpisu není');
});

test('štítky: bez známé marže není ztrátový, bez nákladů po produktech nikdo nemá „bez reklamy“, práh útraty', () => {
  const bezMarze = sestav({ marzePct: null });
  const v = najdi(bezMarze.produkty, 'vh-1');
  assert.equal(v.marzeZnama, false);
  assert.ok(!v.stitky.includes('ztratovy'));

  const bezReklamy = sestav({ reklama: [] });
  assert.ok(bezReklamy.produkty.every(r => !r.stitky.includes('bez_reklamy')));
  assert.equal(bezReklamy.souhrn.maReklamuPoProduktech, false);

  const podPrahem = sestav({ reklama: [{ platform: 'google_ads', segment: 'x-999', naklady: PRAH_UTRATY - 1, kliky: 3 }] });
  assert.ok(!najdi(podPrahem.produkty, 'x-999').stitky.includes('utraci_bez_prodeje'));
});

test('souhrn: součty, objednávky jednou, štítky a pokrytí nákladů platforem', () => {
  const { souhrn } = sestav();
  assert.equal(souhrn.produktu, 5);
  assert.equal(souhrn.objednavky, 2);
  assert.equal(souhrn.trzby, 400 + 100 + 100 + 100);
  assert.equal(souhrn.naklady, 50 + 150 + 30 + 20);
  assert.equal(souhrn.pno, 35.71);
  assert.deepEqual(souhrn.stitky, { utraci_bez_prodeje: 1, ztratovy: 1, bez_reklamy: 1, zamitnuty: 1, prohlizeny_neprodava: 0 });
  assert.equal(souhrn.maWeb, false, 'bez řádků GA4 web chybí');
  assert.equal(souhrn.zobrazeniWebu, 0);
  assert.deepEqual(souhrn.pokryti, [
    { platform: 'google_ads', celkem: 300, poProduktech: 230, bezProduktu: 0 },
    { platform: 'heureka', celkem: 27, poProduktech: 20, bezProduktu: 7 },
  ]);
  assert.equal(souhrn.maFeed, true);
  assert.equal(souhrn.maSkupiny, true);
});

test('web z GA4: zobrazení a košíky po SKU, poměr objednávek a štítek Prohlížený, neprodává od 30 zobrazení', () => {
  assert.equal(PRAH_ZOBRAZENI, 30, 'práh schválený majitelem 13. 12. 2026');
  const web = [
    { segment: 'T02007', zobrazeni: 80, kosik: 6, nakupy: 2 },         // prodává (2 objednávky)
    { segment: 'vh-2', zobrazeni: PRAH_ZOBRAZENI, kosik: 3, nakupy: 0 }, // jen ve feedu, bez objednávky → štítek
    { segment: 'NOVY-1', zobrazeni: PRAH_ZOBRAZENI - 1, kosik: 0 },   // pod prahem
    { segment: 'DOPRAVA', zobrazeni: 99 },                              // pseudo-položka se přeskočí
    { segment: '', zobrazeni: 5 },
  ];
  const { produkty, souhrn, skupiny } = sestav({ web });
  const t = najdi(produkty, 't02007');
  assert.equal(t.zobrazeniWebu, 80);
  assert.equal(t.doKosiku, 6);
  assert.equal(t.objNaZobrazeni, 2.5, '2 objednávky / 80 zobrazení');
  assert.ok(!t.stitky.includes('prohlizeny_neprodava'));

  const v = najdi(produkty, 'vh-2');
  assert.equal(v.nazev, 'Molise - Beige', 'produkt jen z webu dostane název z feedu');
  assert.equal(v.objednavky, 0);
  assert.equal(v.objNaZobrazeni, 0);
  assert.deepEqual(v.stitky, ['prohlizeny_neprodava']);
  assert.deepEqual(najdi(produkty, 'novy-1').stitky, [], 'pod prahem bez štítku');
  assert.equal(najdi(produkty, 'doprava'), undefined);
  assert.equal(najdi(produkty, 'x-999').objNaZobrazeni, null, 'bez zobrazení není poměr');

  assert.equal(souhrn.maWeb, true);
  assert.equal(souhrn.zobrazeniWebu, 80 + PRAH_ZOBRAZENI + PRAH_ZOBRAZENI - 1);
  assert.equal(souhrn.doKosiku, 9);
  assert.equal(souhrn.stitky.prohlizeny_neprodava, 1);
  const molise = skupiny.find(s => s.klic === 'molise');
  assert.equal(molise.zobrazeniWebu, PRAH_ZOBRAZENI, 'skupina sčítá zobrazení');
  assert.ok(!molise.stitky.includes('prohlizeny_neprodava'), 'skupina Molise prodává (VH-1)');

  assert.ok(RAZENI.has('zobrazeniWebu'), 'řadit jde i podle zobrazení');
  assert.equal(filtrujARad(produkty, { razeni: 'zobrazeniWebu' })[0].klic, 't02007');
  assert.equal(STITKY.prohlizeny_neprodava.ton, 'varovani');
});

test('kategorie a skupiny: součty přes produkty, objednávky jednou, název skupiny ze společného začátku', () => {
  const { kategorie, skupiny } = sestav();
  assert.deepEqual(kategorie.map(k => k.nazev).sort(), ['Mimo feed', 'Příze', 'Tonery > HP']);
  const mimo = kategorie.find(k => k.nazev === MIMO_FEED);
  assert.equal(mimo.produktu, 3);
  assert.equal(mimo.zamitnutych, 1);
  assert.equal(mimo.objednavky, 1, 'B-1 a Z-1 jsou v téže objednávce');
  assert.equal(mimo.naklady, 180);
  assert.deepEqual(mimo.stitky, ['ztratovy'], 'skupina se počítá jako celek: náklady 180 > marže 50 + 10');
  assert.deepEqual(kategorie.find(k => k.nazev === 'Tonery > HP').stitky, []);

  const molise = skupiny.find(s => s.klic === 'molise');
  assert.equal(molise.produktu, 1);
  assert.equal(molise.nazev, 'Molise', 'název ze všech položek skupiny ve feedu, i neprodaných');
  assert.equal(skupiny.find(s => s.klic === BEZ_SKUPINY).produktu, 4);

  const bezSkupin = sestav({ feed: FEED.map(f => ({ ...f, skupina: '' })) });
  assert.deepEqual(bezSkupin.skupiny, []);
  assert.equal(bezSkupin.souhrn.maSkupiny, false);
});

test('bez snímku feedu: vše Mimo feed, název z objednávky nebo z Heureky', () => {
  const { produkty, souhrn } = sestav({ feed: [] });
  assert.equal(souhrn.maFeed, false);
  assert.ok(produkty.every(r => r.kategorie === MIMO_FEED));
  assert.equal(najdi(produkty, 't02007').nazev, 'Toner z objednávky');
  assert.equal(najdi(produkty, 'vh-1').nazev, 'Molise černá', 'objednávka má přednost před Heurekou');
  const jenHeureka = sestav({ feed: [], polozky: [] });
  assert.equal(najdi(jenHeureka.produkty, 'vh-1').nazev, 'Molise - Black z Heureky');
});

test('klicHeureky: ID před mezerou, karta a řádek bez položky k produktu nepatří', () => {
  assert.deepEqual(klicHeureky('T02007 Kompatibilní toner'), { klic: 't02007', sku: 'T02007', nazev: 'Kompatibilní toner' });
  assert.deepEqual(klicHeureky('VH-1'), { klic: 'vh-1', sku: 'VH-1', nazev: '' });
  assert.equal(klicHeureky('karta 123'), null);
  assert.equal(klicHeureky('(bez položky)'), null);
  assert.equal(klicHeureky(''), null);
});

test('nazevSkupiny: společný začátek bez rozděleného slova a oddělovačů', () => {
  assert.equal(nazevSkupiny(['Molise - Black Beauty (č. 162005)', 'Molise - Bright White (č. 162010)', 'Molise - Beige (č. 162050)']), 'Molise');
  assert.equal(nazevSkupiny(['Alize Baby best - 001', 'Alize Baby best - 019']), 'Alize Baby best');
  assert.equal(nazevSkupiny(['Míč červený', 'Míč modrý']), 'Míč', 'č na konci slova zůstane');
  assert.equal(nazevSkupiny(['Ab 1', 'Ac 2']), null, 'krátký začátek nestačí');
  assert.equal(nazevSkupiny(['Jediný název']), 'Jediný název');
  assert.equal(nazevSkupiny([]), null);
});

test('filtrujARad: hledání bez diakritiky, štítek, řazení s PNO bez tržeb na konci', () => {
  const { produkty } = sestav();
  assert.deepEqual(filtrujARad(produkty).map(r => r.klic), ['x-999', 't02007', 'z-1', 'vh-1', 'b-1'], 'výchozí podle nákladů');
  assert.deepEqual(filtrujARad(produkty, { razeni: 'trzby' }).map(r => r.klic).slice(0, 1), ['t02007']);
  const podlePno = filtrujARad(produkty, { razeni: 'pno' }).map(r => r.klic);
  assert.equal(podlePno.at(-1), 'x-999', 'bez tržeb až na konci');
  assert.equal(podlePno[0], 'z-1', 'PNO 30 % je nejvyšší');
  assert.deepEqual(filtrujARad(produkty, { razeni: 'nazev' }).map(r => r.nazev)[0], 'Bez reklamy');
  assert.deepEqual(filtrujARad(produkty, { hledat: 'PRIZE' }).map(r => r.klic), ['vh-1'], 'kategorie Příze bez diakritiky');
  assert.deepEqual(filtrujARad(produkty, { hledat: 't020' }).map(r => r.klic), ['t02007']);
  assert.deepEqual(filtrujARad(produkty, { stitek: 'ztratovy' }).map(r => r.klic), ['z-1']);
  assert.deepEqual(filtrujARad(produkty, { razeni: 'neznamy' }).map(r => r.klic)[0], 'x-999', 'neznámé řazení = náklady');
  assert.equal(proHledani('Příze Č'), 'prize c');
  assert.equal(pno(30, 0), null);
  assert.equal(pno(25, 100), 25);
});
