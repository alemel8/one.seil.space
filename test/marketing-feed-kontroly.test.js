// Kontrola položek produktových feedů (src/marketing/feed-kontroly.js):
// nálezy a jejich závažnost, porovnání cen mezi feedy, prodávané zboží
// mimo feedy a stav položek z Merchant Center. Čisté funkce.
//
//   node --test test/marketing-feed-kontroly.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROBLEMY, klicSku, mapaMerchantu, stavMerchantu, zavaznostNalezu, zkontrolujFeedy,
} from '../src/marketing/feed-kontroly.js';

/** Úplná položka bez nálezů; přepis upraví, co test potřebuje. */
const polozka = (sku, prepis = {}) => ({
  sku, nazev: `Produkt ${sku}`, popis: 'Popis', odkaz: `https://e.cz/${sku}`, obrazek: `https://e.cz/${sku}.jpg`,
  cena: 100, mena: 'CZK', dostupnost: 'skladem', ean: '8595724304395', bezIdentifikatoru: false, kategorie: 'Příze', skupina: '',
  ...prepis,
});

const radek = (vysledek, kanal, sku) => vysledek.get(kanal).radky.find(r => r.sku === sku);

test('každý nález má závažnost 0–2 a popis', () => {
  for (const [kod, p] of Object.entries(PROBLEMY)) {
    assert.ok([0, 1, 2].includes(p.zavaznost), kod);
    assert.ok(p.popis.length > 3, kod);
  }
  assert.equal(zavaznostNalezu([]), 0);
  assert.equal(zavaznostNalezu(['nedostupne', 'bez_popisu']), 1);
  assert.equal(zavaznostNalezu(['bez_popisu', 'bez_obrazku']), 2);
});

test('úplná položka nemá nález', () => {
  const v = zkontrolujFeedy({ feedy: [{ kanal: 'google', polozky: [polozka('A')] }] });
  const r = radek(v, 'google', 'A');
  assert.deepEqual(r.problemy, []);
  assert.equal(r.zavaznost, 0);
  assert.deepEqual(v.get('google').souhrn, { polozek: 1, bezId: 0, chyb: 0, varovani: 0, problemy: {}, merchantMimoFeed: null });
});

test('skupina variant (item_group_id) jde do detailu snímku, prázdná ne', () => {
  const v = zkontrolujFeedy({ feedy: [{ kanal: 'google', polozky: [polozka('A', { skupina: ' molise ' }), polozka('B')] }] });
  assert.equal(radek(v, 'google', 'A').detail.skupina, 'molise');
  assert.equal('skupina' in radek(v, 'google', 'B').detail, false);
});

test('chybějící název, odkaz, obrázek a cena jsou chyby; popis varování; není skladem informace', () => {
  const v = zkontrolujFeedy({ feedy: [{ kanal: 'heureka', polozky: [
    polozka('A', { nazev: ' ', odkaz: '', obrazek: '', cena: 0, popis: '' }),
    polozka('B', { cena: null }),
    polozka('C', { dostupnost: 'nedostupne' }),
  ] }] });
  assert.deepEqual(radek(v, 'heureka', 'A').problemy, ['bez_nazvu', 'bez_odkazu', 'bez_obrazku', 'bez_ceny', 'bez_popisu']);
  assert.equal(radek(v, 'heureka', 'A').zavaznost, 2);
  assert.deepEqual(radek(v, 'heureka', 'B').problemy, ['bez_ceny']);
  assert.deepEqual(radek(v, 'heureka', 'C').problemy, ['nedostupne']);
  assert.equal(radek(v, 'heureka', 'C').zavaznost, 0);
  const s = v.get('heureka').souhrn;
  assert.equal(s.chyb, 2);
  assert.equal(s.varovani, 0);
  assert.equal(s.problemy.bez_ceny, 2);
});

test('EAN: Google varuje jen bez identifier_exists=no, srovnávač informuje a mlčí, když Google říká „bez identifikátoru“', () => {
  const v = zkontrolujFeedy({ feedy: [
    { kanal: 'google', polozky: [polozka('A', { ean: '' }), polozka('B', { ean: '', bezIdentifikatoru: true })] },
    { kanal: 'heureka', polozky: [polozka('A', { ean: '' }), polozka('B', { ean: '' })] },
    { kanal: 'meta', polozky: [polozka('A', { ean: '' })] },
  ] });
  assert.deepEqual(radek(v, 'google', 'A').problemy, ['bez_ean']);
  assert.deepEqual(radek(v, 'google', 'B').problemy, []);
  assert.deepEqual(radek(v, 'heureka', 'A').problemy, ['bez_ean_srovnavac']);
  assert.equal(radek(v, 'heureka', 'A').zavaznost, 0);
  assert.deepEqual(radek(v, 'heureka', 'B').problemy, [], 'Google říká, že zboží EAN nemá');
  assert.deepEqual(radek(v, 'meta', 'A').problemy, [], 'Meta EAN nevyžaduje');
});

test('dlouhý název: Google nad 150 znaků, Meta nad 200, srovnávače se nehlídají', () => {
  const dlouhy = 'x'.repeat(151);
  const v = zkontrolujFeedy({ feedy: [
    { kanal: 'google', polozky: [polozka('A', { nazev: dlouhy })] },
    { kanal: 'meta', polozky: [polozka('A', { nazev: dlouhy })] },
    { kanal: 'zbozi', polozky: [polozka('A', { nazev: 'x'.repeat(300) })] },
  ] });
  assert.deepEqual(radek(v, 'google', 'A').problemy, ['nazev_dlouhy']);
  assert.deepEqual(radek(v, 'meta', 'A').problemy, []);
  assert.deepEqual(radek(v, 'zbozi', 'A').problemy, []);
});

test('zdvojené ID: jeden řádek s nálezem a počtem výskytů; položky bez ID se jen spočítají', () => {
  const v = zkontrolujFeedy({ feedy: [{ kanal: 'zbozi', polozky: [polozka('A'), polozka('a ', { nazev: 'druhé' }), polozka(''), polozka('  ')] }] });
  const s = v.get('zbozi');
  assert.equal(s.radky.length, 1);
  assert.deepEqual(s.radky[0].problemy, ['duplicita']);
  assert.equal(s.radky[0].detail.vyskytu, 2);
  assert.equal(s.radky[0].nazev, 'Produkt A', 'první výskyt');
  assert.equal(s.souhrn.bezId, 2);
  assert.equal(s.souhrn.polozek, 1);
});

test('jiná cena než v referenčním feedu (Google), haléřový rozdíl se nehlásí', () => {
  const v = zkontrolujFeedy({ feedy: [
    { kanal: 'heureka', polozky: [polozka('A', { cena: 90 }), polozka('B', { cena: 100.4 }), polozka('C', { cena: 90 })] },
    { kanal: 'google', polozky: [polozka('A', { cena: 100 }), polozka('B', { cena: 100 })] },
    { kanal: 'zbozi', polozky: [polozka('C', { cena: 95 })] },
  ] });
  assert.deepEqual(radek(v, 'google', 'A').problemy, [], 'Google je reference, sám se nehlásí');
  const a = radek(v, 'heureka', 'A');
  assert.deepEqual(a.problemy, ['cena_rozdil']);
  assert.deepEqual(a.detail, { referencniCena: 100, referencniKanal: 'google' });
  assert.deepEqual(radek(v, 'heureka', 'B').problemy, []);
  // C v Googlu není: referencí je Heureka (pořadí google, meta, heureka, zbozi).
  assert.deepEqual(radek(v, 'heureka', 'C').problemy, []);
  assert.equal(radek(v, 'zbozi', 'C').detail.referencniKanal, 'heureka');
});

test('prodávané zboží mimo feedy: v žádném = varování, jinde ano = informace, pseudo-položky ne', () => {
  const prodane = [
    { sku: 'X1', nazev: 'Prodávané', kusu: 3, objednavek: 2, posledni: '2026-12-01' },
    { sku: 'A', nazev: 'Je v Googlu', kusu: 1, objednavek: 1 },
    { sku: 'DOPRAVA', nazev: 'Doprava', kusu: 9, objednavek: 9 },
  ];
  const v = zkontrolujFeedy({ feedy: [
    { kanal: 'google', polozky: [polozka('a')] },
    { kanal: 'heureka', polozky: [polozka('B')] },
  ], prodane });
  const x = radek(v, 'google', 'X1');
  assert.equal(x.ve_feedu, false);
  assert.deepEqual(x.problemy, ['chybi']);
  assert.equal(x.zavaznost, 1);
  assert.deepEqual(x.detail.prodano, { kusu: 3, objednavek: 2, posledni: '2026-12-01' });
  assert.deepEqual(radek(v, 'heureka', 'A').problemy, ['chybi_zde'], 'je v Googlu (velikost písmen nevadí)');
  assert.equal(radek(v, 'google', 'a').detail.prodano.kusu, 1, 'prodej u položky, která ve feedu je');
  assert.equal(v.get('google').radky.some(r => r.sku === 'DOPRAVA'), false);
  // Nepřečtený feed: „není v žádném“ by mohla být nepravda.
  const castecne = zkontrolujFeedy({ feedy: [{ kanal: 'google', polozky: [] }], prodane, vsechnyPrecteny: false });
  assert.deepEqual(radek(castecne, 'google', 'X1').problemy, ['chybi_zde']);
});

test('Merchant Center: stav z destinací a problémů', () => {
  assert.deepEqual(stavMerchantu({}), { stav: 'schvaleno', problemy: [] });
  assert.equal(stavMerchantu({ productStatus: { destinationStatuses: [{ reportingContext: 'SHOPPING_ADS', disapprovedCountries: ['CZ'] }] } }).stav, 'zamitnuto');
  assert.equal(stavMerchantu({ productStatus: { destinationStatuses: [{ pendingCountries: ['CZ'] }] } }).stav, 'ceka');
  assert.equal(stavMerchantu({ productStatus: { destinationStatuses: [{ pendingCountries: ['CZ'], approvedCountries: ['SK'] }] } }).stav, 'schvaleno');
  const omezeno = stavMerchantu({ productStatus: { itemLevelIssues: [
    { code: 'image_too_small', severity: 'DEMOTED', description: 'Malý obrázek', attribute: 'image link', reportingContext: 'SHOPPING_ADS' },
    { code: 'rada', severity: 'NOT_IMPACTED', description: 'Jen rada' },
  ] } });
  assert.equal(omezeno.stav, 'omezeno');
  assert.equal(omezeno.problemy.length, 1, 'NOT_IMPACTED se vynechá');
  assert.deepEqual(omezeno.problemy[0], {
    kod: 'image_too_small', popis: 'Malý obrázek', detail: '', atribut: 'image link', zavaznost: 'DEMOTED', kontext: 'SHOPPING_ADS', odkaz: '',
  });
  assert.equal(stavMerchantu({ productStatus: { itemLevelIssues: [{ severity: 'DISAPPROVED', description: 'Zakázané zboží' }] } }).stav, 'zamitnuto');
});

test('Merchant Center: nálezy u Google feedu, párování bez ohledu na velikost písmen, položky mimo feed', () => {
  const merchant = mapaMerchantu([
    { offerId: 't06234', productStatus: { destinationStatuses: [{ disapprovedCountries: ['CZ'] }], itemLevelIssues: [{ severity: 'DISAPPROVED', description: 'Chybí GTIN' }] } },
    { offerId: 'B', productStatus: { itemLevelIssues: [{ severity: 'DEMOTED', description: 'Dlouhý titulek' }] } },
    { offerId: 'JEN-V-MERCHANTU' },
    { offerId: '' },
  ]);
  assert.equal(merchant.size, 3);
  const v = zkontrolujFeedy({ feedy: [
    { kanal: 'google', polozky: [polozka('T06234'), polozka('B'), polozka('C')] },
    { kanal: 'heureka', polozky: [polozka('T06234')] },
  ], merchant });
  const a = radek(v, 'google', 'T06234');
  assert.deepEqual(a.problemy, ['merchant_zamitnuto']);
  assert.equal(a.merchant_stav, 'zamitnuto');
  assert.equal(a.merchant_problemy[0].popis, 'Chybí GTIN');
  assert.deepEqual(radek(v, 'google', 'B').problemy, ['merchant_omezeno']);
  assert.equal(radek(v, 'google', 'C').merchant_stav, 'nezname', 'Merchant položku nezná');
  assert.equal(radek(v, 'heureka', 'T06234').merchant_stav, '', 'Merchant se týká jen Googlu');
  assert.equal(v.get('google').souhrn.merchantMimoFeed, 1);
  assert.equal(v.get('heureka').souhrn.merchantMimoFeed, null);
});

test('klíč SKU: bez mezer, malými', () => {
  assert.equal(klicSku('  VH-162005 '), 'vh-162005');
  assert.equal(klicSku(null), '');
});
