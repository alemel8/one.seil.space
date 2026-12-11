// Výpočty sortimentu (src/sortiment-vypocty.js): pole, která v Airtable
// Toneráčku počítají vzorce a souhrny, a ceny bez DPH Dílny. Na skutečných datech
// je ověřuje scripts/kontrola-vypoctu-sortimentu.js; tady jsou pravidla
// a okrajové případy, na kterých Airtable stojí.
//
//   node --test test/sortiment-vypocty.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  ciste, porovnejVypocty, prepocetDilny, prepocetToneracku, vypocetVariantyDilny, vypoctiDilnu, vypoctiToneracek, VYPOCTY, zamernaOdchylka,
} from '../src/sortiment-vypocty.js';

const produkt = (id, pole) => ({ id, pole });

/** Dvě náplně v multipacku MC1, třetí navíc v MC2, čtvrtá bez multipacku. */
function data() {
  return {
    produkty: [
      produkt('recP1', { sku: 'C1', costPrice: [75], stock: [86], weight: 0.15, color: 'Černá', category: 'Inkousty', multipackLinks: ['recM1'], printerLinks: ['recT1', 'recT2'] }),
      produkt('recP2', { sku: 'C2', costPrice: [100.5], stock: [3], weight: 0.15, color: 'Žlutá', category: 'Inkousty', multipackLinks: ['recM1', 'recM2'], printerLinks: ['recT1'] }),
      produkt('recP3', { sku: 'C3', costPrice: [20], stock: [0], weight: 0.15, category: 'Inkousty', multipackLinks: ['recM2'] }),
      produkt('recP4', { sku: 'T4', costPrice: [688], stock: [5], capacity: 3000, category: 'Tonery' }),
      produkt('recP5', { sku: 'T5', category: 'Tonery' }),
    ],
    multipacky: [
      produkt('recM1', { sku: 'MC1', productLinks: ['recP1', 'recP2'] }),
      produkt('recM2', { sku: 'MC2', productLinks: ['recP2', 'recP3'] }),
    ],
    tiskarny: [produkt('recT1', { brand: 'Epson', model: 'XP-4100' }), produkt('recT2', { brand: 'HP' })],
  };
}

describe('Toneráček', () => {
  const v = vypoctiToneracek(data());

  test('cena = nákupní × 1,8 (surová, web zaokrouhlí); bez nákupní 0', () => {
    assert.equal(v.get('recP1').price, 135);
    assert.equal(v.get('recP2').price, 180.9);
    assert.equal(v.get('recP5').price, 0);
  });

  test('cena za stránku jen u tonerů a jen s kapacitou', () => {
    assert.equal(v.get('recP4').pricePerPage, '0.41 Kč / 1 x A4', '688 × 1,8 / 3000 = 0,41');
    assert.equal(v.get('recP1').pricePerPage, undefined, 'inkoust');
    assert.equal(v.get('recP5').pricePerPage, undefined, 'bez kapacity nic (Airtable by napsal Infinity)');
  });

  test('SKU multipacků a upsell: náplně ze stejných multipacků bez opakování, multipacky čárkou, bez vlastního SKU', () => {
    assert.deepEqual(v.get('recP1').multipackSku, ['MC1']);
    assert.equal(v.get('recP1').upsell, 'C2,MC1');
    assert.equal(v.get('recP2').upsell, 'C1,C3,MC1,MC2');
    assert.equal(v.get('recP4').multipackSku, undefined);
    assert.equal(v.get('recP4').upsell, ',', 'bez multipacku samotná čárka jako v Airtable (web prázdné vynechá)');
  });

  test('multipack: 0,9 × součet cen, nejmenší sklad, součet hmotností bez šumu, barvy a tiskárny náplní', () => {
    const m1 = v.get('recM1');
    assert.equal(m1.price, ciste((135 + 180.9) * 0.9));
    assert.equal(m1.stock, 3);
    assert.equal(m1.weight, 0.3);
    assert.deepEqual(m1.colors, ['Černá', 'Žlutá']);
    assert.deepEqual(m1.printerLinks, ['recT1', 'recT2', 'recT1'], 'tiskárna tolikrát, kolik náplní ji má');
    const m2 = v.get('recM2');
    assert.deepEqual(m2.colors, ['Žlutá'], 'náplň bez barvy se vynechá');
    assert.equal(m2.stock, 0);
  });

  test('náplň bez skladu TOP se do nejmenšího skladu nepočítá (jako MIN v Airtable)', () => {
    const d = data();
    delete d.produkty[0].pole.stock;
    assert.equal(vypoctiToneracek(d).get('recM1').stock, 3);
    delete d.produkty[1].pole.stock;
    assert.equal(vypoctiToneracek(d).get('recM1').stock, 0, 'žádná náplň se skladem = 0');
  });

  test('šum plovoucí čárky se do výsledku nedostane', () => {
    const d = data();
    d.produkty.forEach((p) => { p.pole.weight = 0.1; });
    d.multipacky[0].pole.productLinks = ['recP1', 'recP2', 'recP3'];
    assert.equal(vypoctiToneracek(d).get('recM1').weight, 0.3, '0,1 + 0,1 + 0,1');
  });

  test('tiskárna: značka a model', () => {
    assert.equal(v.get('recT1').name, 'Epson XP-4100');
    assert.equal(v.get('recT2').name, 'HP ', 'chybějící model jako v Airtable');
  });
});

describe('přepočet po změně vstupů', () => {
  /** Tabulky s vypočtenými poli doplněnými jako po importu z Airtable. */
  function spocitane() {
    const d = data();
    const v = vypoctiToneracek(d);
    for (const z of Object.values(d).flat()) {
      for (const [k, h] of Object.entries(v.get(z.id) ?? {})) if (h !== undefined) z.pole[k] = h;
    }
    return d;
  }
  const kopie = (d) => structuredClone(d);

  test('beze změny vstupů se nemění nic', () => {
    const d = spocitane();
    assert.deepEqual(prepocetToneracku(d, kopie(d)), []);
  });

  test('nová nákupní cena přepočítá cenu náplně, cenu za stránku i oba multipacky, kde je', () => {
    const pred = spocitane();
    const po = kopie(pred);
    po.produkty[1].pole.costPrice = [110];
    const zmeny = prepocetToneracku(pred, po);
    assert.deepEqual(zmeny.map((z) => `${z.tabulka}:${z.id}:${z.zmeny.map((x) => x.pole).join('+')}`), [
      'produkty:recP2:price', 'multipacky:recM1:price', 'multipacky:recM2:price',
    ]);
    assert.equal(zmeny[0].pole.price, 198);
    assert.equal(zmeny[0].pole.sku, 'C2', 'pole záznamu zůstanou celá');
  });

  test('ruční cena (už předtím mimo vzorec) zůstane, multipack se přepočítá z ní', () => {
    const pred = spocitane();
    pred.produkty[1].pole.price = 149;
    const po = kopie(pred);
    po.produkty[1].pole.costPrice = [110];
    const zmeny = prepocetToneracku(pred, po);
    assert.equal(zmeny.some((z) => z.id === 'recP2'), false, 'ruční cena náplně zůstane');
    assert.deepEqual(zmeny.map((z) => z.id), ['recM1', 'recM2'], 'multipacky stojí na vzorci ze vstupů');
  });

  test('ruční cena multipacku zůstane, sklad multipacku se přepočítá vždy', () => {
    const pred = spocitane();
    pred.multipacky[0].pole.price = 250;
    const po = kopie(pred);
    po.produkty[0].pole.costPrice = [80];
    po.produkty[0].pole.stock = [1];
    const m1 = prepocetToneracku(pred, po).find((z) => z.id === 'recM1');
    assert.deepEqual(m1.zmeny.map((x) => x.pole), ['stock']);
    assert.equal(m1.pole.price, 250);
    assert.equal(m1.pole.stock, 1);
  });

  test('nový produkt dostane vypočtená pole, odebraný multipack zmizí z upsellu', () => {
    const pred = spocitane();
    const po = kopie(pred);
    po.produkty.push(produkt('recP6', { sku: 'C6', costPrice: [10], category: 'Inkousty' }));
    po.produkty[0].pole.multipackLinks = [];
    po.multipacky[0].pole.productLinks = ['recP2'];
    const zmeny = Object.fromEntries(prepocetToneracku(pred, po).map((z) => [z.id, z]));
    assert.equal(zmeny.recP6.pole.price, 18);
    assert.equal(zmeny.recP6.pole.upsell, ',');
    assert.equal('multipackSku' in zmeny.recP1.pole, false, 'prázdné vypočtené pole zmizí');
    assert.equal(zmeny.recP1.pole.upsell, ',');
  });
});

describe('srovnání s Airtable', () => {
  test('shoda, rozdíl a záměrná odchylka', () => {
    const d = data();
    d.produkty[0].pole.price = 135;
    d.produkty[1].pole.price = 999;
    d.produkty[4].pole.pricePerPage = 'Infinity Kč / 1 x A4';
    d.produkty[1].pole.upsell = 'C1,C3,MC1MC2';
    const s = porovnejVypocty(d, vypoctiToneracek(d));
    assert.deepEqual([s['produkty.price'].shod, s['produkty.price'].rozdilu], [1, 4], 'chybějící hodnota je taky rozdíl');
    assert.deepEqual([s['produkty.pricePerPage'].rozdilu, s['produkty.pricePerPage'].zamernych], [1, 1], 'Infinity je záměrná odchylka, chybějící 0,41 rozdíl');
    assert.equal(s['produkty.upsell'].zamernych, 1);
    assert.equal(zamernaOdchylka('produkty.upsell', 'C1,MC1', 'C1,MC2'), null, 'jiné SKU není odchylka');
  });
});

describe('Dílna', () => {
  test('ceny bez DPH jako vzorec Airtable: ÷ 1,21 surově, prázdné = 0', () => {
    // Hodnoty, které vrátil Airtable 12. 12. 2026 (VH-START41266).
    assert.deepEqual(vypocetVariantyDilny({ nakupCenaDph: 19.6, cena: 26 }), { nakupCena: 16.198347107438018, prodejCenaBezDph: 21.487603305785125 });
    assert.deepEqual(vypocetVariantyDilny({}), { nakupCena: 0, prodejCenaBezDph: 0 });
    assert.deepEqual(vypocetVariantyDilny({ nakupCenaDph: 'x', cena: 0 }), { nakupCena: undefined, prodejCenaBezDph: 0 });
  });

  test('počítá jen varianty a prodejní cenu nechává člověku', () => {
    const d = { produkty: [produkt('recPR', { nazev: 'Nepál' })], varianty: [produkt('recV1', { nakupCenaDph: 36.3, cena: 55 })] };
    const v = vypoctiDilnu(d);
    assert.deepEqual([...v.keys()], ['recV1']);
    assert.equal('cena' in v.get('recV1'), false);
    assert.equal(VYPOCTY.dilnavlnenka, vypoctiDilnu);
  });

  test('přepočet: nová nákupní cena změní nákupní bez DPH, prodejní cenu ne', () => {
    const pole = { nakupCenaDph: 36.3, cena: 55 };
    const pred = { varianty: [produkt('recV1', { ...pole, ...vypocetVariantyDilny(pole) })] };
    assert.deepEqual(prepocetDilny(pred, structuredClone(pred)), []);
    const po = structuredClone(pred);
    po.varianty[0].pole.nakupCenaDph = 40;
    const [z] = prepocetDilny(pred, po);
    assert.deepEqual(z.zmeny.map((x) => x.pole), ['nakupCena']);
    assert.equal(z.pole.cena, 55);
    assert.ok(Math.abs(z.pole.nakupCena - 40 / 1.21) < 1e-12);
  });

  test('ručně změněná prodejní cena přepočítá prodejní bez DPH', () => {
    const pole = { nakupCenaDph: 36.3, cena: 55 };
    const pred = { varianty: [produkt('recV1', { ...pole, ...vypocetVariantyDilny(pole) })] };
    const po = structuredClone(pred);
    po.varianty[0].pole.cena = 60;
    const [z] = prepocetDilny(pred, po);
    assert.deepEqual(z.zmeny.map((x) => x.pole), ['prodejCenaBezDph']);
  });
});
