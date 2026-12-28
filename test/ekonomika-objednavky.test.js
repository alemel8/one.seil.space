// Ekonomika přijaté objednávky (src/ekonomika-objednavky.js, záložka
// Ekonomika na detailu objednávky): čistý výpočet bez databáze.
//
//  - Toneráček se snímky nákupní ceny: řádky, součty, procenta a shoda marže
//    zboží s Marketingem (marzeObjednavek) na haléř;
//  - pořadí zdrojů nákupní ceny (VO, snímek, katalog) a jejich popisky, VO
//    s cenami s DPH, víc cen ve VO s rozpadem i bez něj, jednotka balení;
//  - chybějící cena, balíček, Dílna s dopravou zdarma a dobírkou, sleva,
//    práce pletařky (známá, neznámá, skrytá), dorovnání celkové ceny;
//  - ruční nákup dopravy, zaokrouhlení jen výsledku, kdy spočítat nelze,
//    neplátce DPH a klíč řádku shodný s expedicí.
//
//   node --test test/ekonomika-objednavky.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { klicPolozky, spoctiEkonomikuObjednavky } from '../src/ekonomika-objednavky.js';
import { marzeObjednavek } from '../src/marketing/kpi.js';

const ZDROJ = readFileSync(new URL('../src/ekonomika-objednavky.js', import.meta.url), 'utf8');
const DOHODA = readFileSync(new URL('../src/pletarky-dohoda.js', import.meta.url), 'utf8');
const EXPEDICE = readFileSync(new URL('../src/expedice.js', import.meta.url), 'utf8').replace(/\s+/g, ' ');
const ROZPAD = readFileSync(new URL('../src/rozpad-nakupu.js', import.meta.url), 'utf8').replace(/\s+/g, ' ');

const zbozi = (over = {}) => ({ id: 1, sku: 'T1', supplier_code: '', name: 'Toner', quantity: 1, price: '121.00', cost_price: null, cost_price_vat_included: null, ...over });
const radek = (sku, price, quantity = 1) => ({ id: 99, sku, supplier_code: '', name: sku, quantity, price: String(price), cost_price: null, cost_price_vat_included: null });
const celkem = (polozky, navic = 0) => String(polozky.reduce((s, p) => s + Number(p.price) * p.quantity, 0) + navic);
const vo = (dokladId, cislo, kod, cena, over = {}) => ({
  dokladId, cislo, url: `/ucetnictvi/vydane-objednavky/zbozi/${dokladId}`, kod, jednotka: 'ks', cena, sDph: false, mena: 'CZK', ...over,
});
const spocti = (polozky, volby = {}) => spoctiEkonomikuObjednavky({ totalPrice: celkem(polozky), mena: 'CZK', polozky, ...volby });

/** Součet složek tržeb (zboží, sleva, práce, doprava) proti tržbám, s tolerancí haléře na složku. */
function souctySedi(e) {
  const slozky = e.zbozi.prodej + e.sleva + e.prace.prodej + e.doprava.prodej;
  assert.ok(Math.abs(slozky - e.vysledek.trzby) <= 0.04 + 1e-9, `složky ${slozky} ≈ tržby ${e.vysledek.trzby}`);
}

describe('čistý modul', () => {
  test('importuje jen sazbu a pseudo řádky z Marketingu, zaokrouhlení a dohodu s pletařkou, ani ta netáhne databázi', () => {
    const importy = (zdroj) => zdroj.split('\n').filter((r) => /^import\b/.test(r));
    assert.deepEqual(importy(ZDROJ), [
      "import { SAZBA_DPH, jePseudoPolozka } from './marketing/kpi.js';",
      "import { zaokrouhli2 } from './marketing/normalizace.js';",
      "import { platnaDohoda } from './pletarky-dohoda.js';",
    ]);
    assert.deepEqual(importy(DOHODA), [
      "import { jenDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';",
      "import { rozdilDni } from './marketing/obdobi.js';",
    ]);
    assert.ok(!ZDROJ.includes('\u2014'), 'bez dlouhé pomlčky');
  });

  test('klíč řádku je kód řádku VO z expedice: kód dodavatele, jinak SKU, velkými písmeny', () => {
    assert.equal(klicPolozky({ supplier_code: ' 11208 ', sku: 'c123' }), '11208');
    assert.equal(klicPolozky({ supplier_code: '', sku: ' mt0807 ' }), 'MT0807');
    assert.equal(klicPolozky({ supplier_code: '   ', sku: 'ab-1' }), 'AB-1', 'kód z mezer se nebere');
    assert.equal(klicPolozky({ supplier_code: 'dr-2400 + tn-2421 × 2', sku: 'M1' }), 'DR-2400 + TN-2421 × 2');
    assert.equal(klicPolozky({ supplier_code: 'x'.repeat(120) }), 'X'.repeat(100), 'nejvýš 100 znaků jako kodRadku');
    assert.equal(klicPolozky({}), '', 'bez kódů prázdný klíč, ne „?“ (VO s řádkem „?“ by spárovala cizí položky)');
    assert.equal(klicPolozky(null), '');
    // Kopie pravidla z expedice a rozpadu: když se tam změní, musí se změnit i tady.
    assert.ok(EXPEDICE.includes("const kodDodavatele = String(item?.supplier_code ?? '').trim(); const sku = String(item?.sku ?? '').trim(); const kod = kodDodavatele || sku || '?';"),
      'radekPolozky v expedice.js se změnil – sjednotit klicPolozky');
    assert.ok(EXPEDICE.includes("kod: kod.slice(0, 100)"), 'řádek VO z expedice nese kód z radekPolozky');
    assert.ok(ROZPAD.includes("export const kodRadku = (kod) => String(kod ?? '').trim().toUpperCase().slice(0, 100);"),
      'kodRadku v rozpad-nakupu.js se změnil – sjednotit klicPolozky');
  });
});

describe('Toneráček se snímky nákupní ceny', () => {
  const polozky = [
    zbozi({ id: 1, sku: 'T03065', supplier_code: '11208', quantity: 2, price: '1210.00', cost_price: '600.00', cost_price_vat_included: false }),
    zbozi({ id: 2, sku: 'C05142', supplier_code: '20001', quantity: 1, price: '605.00', cost_price: '363.00', cost_price_vat_included: true }),
    radek('DOPRAVA', 79),
    radek('DOBIRKA', 39),
  ];

  test('řádky, součty, procenta na jedno desetinné místo', () => {
    const e = spocti(polozky);
    assert.equal(e.lzeSpocitat, true);
    assert.equal(e.platce, true);
    const [a, b] = e.zbozi.radky;
    assert.deepEqual({ ...a, zdroj: a.zdroj.popis }, {
      id: 1, nazev: 'Toner', sku: 'T03065', kod: '11208', ks: 2, prodejKs: 1000, nakupKs: 600, prodej: 2000, nakup: 1200,
      marze: 800, marzePct: 40, zdroj: 'nákup z objednávky', balicek: false,
    });
    assert.equal(b.nakupKs, 300, 'snímek s DPH se dělí 1,21');
    assert.equal(b.marze, 200);
    assert.equal(e.zbozi.radky.length, 2, 'doprava a dobírka nejsou zboží');
    assert.deepEqual({ ...e.zbozi, radky: undefined }, { radky: undefined, prodej: 2500, nakup: 1500, marze: 1000, marzePct: 40, chybi: 0, hlaska: '' });
    assert.equal(e.doprava.prodej, 97.52);
    assert.deepEqual(e.doprava.rozpis, [
      { druh: 'doprava', popis: 'doprava', castka: 65.29 },
      { druh: 'dobirka', popis: 'dobírka', castka: 32.23 },
    ]);
    assert.equal(e.doprava.nakup, 97.52, 'bez ručního zápisu stejně jako prodej');
    assert.equal(e.doprava.zisk, 0);
    assert.equal(e.doprava.zdarma, false);
    assert.equal(e.doprava.upozorneni, '');
    assert.deepEqual(e.vysledek, { trzby: 2597.52, naklady: 1597.52, zisk: 1000, ziskPct: 38.5, uplny: true, neuplne: [], text: '' });
    assert.equal(e.sleva, 0);
    assert.equal(e.prace.ma, false);
    assert.deepEqual(e.upozorneni, []);
    souctySedi(e);
  });

  test('marže zboží = marzeObjednavek(…).zname na haléř, i na mnoha náhodných objednávkách', () => {
    assert.equal(spocti(polozky).zbozi.marze, marzeObjednavek(polozky, 0).zname);
    let x = 7;
    const nahoda = (n) => { x = (x * 1103515245 + 12345) % 2147483648; return x % n; };
    for (let i = 0; i < 300; i++) {
      const p = Array.from({ length: 1 + nahoda(5) }, (_, j) => zbozi({
        id: j, sku: `T${j}`, quantity: 1 + nahoda(7), price: (nahoda(300000) / 100).toFixed(2),
        cost_price: nahoda(5) === 0 ? null : (nahoda(250000) / 100).toFixed(2), cost_price_vat_included: nahoda(2) === 0,
      }));
      if (nahoda(2)) p.push(radek('DOPRAVA', 79));
      assert.equal(spocti(p).zbozi.marze, marzeObjednavek(p, 0).zname, JSON.stringify(p));
    }
  });
});

describe('zdroj nákupní ceny', () => {
  const katalog = new Map([
    ['S1', { cena: 130, sDph: false }],
    ['S2', { cena: 60, sDph: false }],
    ['20001', { cena: 50, sDph: false }],
    ['S4', { cena: 55, sDph: false }],
    ['30001', { cena: 45, sDph: false }],
  ]);
  const polozky = [
    zbozi({ id: 1, sku: 'S1', supplier_code: '11208', price: '242.00', cost_price: '150.00', cost_price_vat_included: false }),
    zbozi({ id: 2, sku: 'S2', supplier_code: '', price: '121.00', cost_price: '70.00', cost_price_vat_included: false }),
    zbozi({ id: 3, sku: 'S3', supplier_code: '20001', price: '121.00' }),
    zbozi({ id: 4, sku: 'S4', supplier_code: '30001', price: '121.00' }),
    zbozi({ id: 5, sku: 'S5', supplier_code: 'k-d', price: '242.00' }),
  ];
  const cenyVo = [vo('vo1', 'VO26-0012', '11208', 140), vo('vo2', 'VO26-0013', ' K-D ', 121, { sDph: true })];

  test('VO před snímkem, snímek před katalogem, v katalogu SKU před kódem dodavatele', () => {
    const e = spocti(polozky, { cenyVo, cenyKatalogu: katalog });
    const [a, b, c, d, f] = e.zbozi.radky;
    assert.equal(a.nakupKs, 140, 'VO vyhrává nad snímkem i katalogem');
    assert.deepEqual(a.zdroj, { druh: 'vo', popis: 'nákup z VO26-0012', doklady: [{ id: 'vo1', cislo: 'VO26-0012', url: '/ucetnictvi/vydane-objednavky/zbozi/vo1' }] });
    assert.equal(b.nakupKs, 70, 'snímek vyhrává nad katalogem');
    assert.deepEqual(b.zdroj, { druh: 'objednavka', popis: 'nákup z objednávky', doklady: [] });
    assert.equal(c.nakupKs, 50, 'katalog podle kódu dodavatele');
    assert.deepEqual(c.zdroj, { druh: 'katalog', popis: 'nákup z katalogu (dnešní cena)', doklady: [] });
    assert.equal(d.nakupKs, 55, 'shoda podle SKU má přednost před kódem dodavatele');
    assert.equal(f.nakupKs, 100, 'VO s cenami s DPH se dělí 1,21; kód VO bez ohledu na mezery a velikost písmen');
    assert.equal(f.zdroj.popis, 'nákup z VO26-0013');
    assert.equal(e.zbozi.chybi, 0);
  });

  test('bez katalogu a VO zůstane jen snímek, jinak cena chybí', () => {
    const e = spocti(polozky);
    assert.deepEqual(e.zbozi.radky.map((r) => r.zdroj.druh), ['objednavka', 'objednavka', null, null, null]);
    assert.deepEqual(e.zbozi.radky.map((r) => r.zdroj.popis).slice(2), ['nákupní cena chybí', 'nákupní cena chybí', 'nákupní cena chybí']);
    assert.equal(e.zbozi.chybi, 3);
  });

  test('nulová nákupní cena ve snímku je známá cena (jako v Marketingu)', () => {
    const e = spocti([zbozi({ cost_price: '0.00', cost_price_vat_included: false })]);
    assert.equal(e.zbozi.radky[0].nakupKs, 0);
    assert.equal(e.zbozi.chybi, 0);
    assert.equal(e.zbozi.marze, 100);
  });
});

describe('vydaná objednávka s víc cenami', () => {
  const polozky = [zbozi({ sku: 'S1', supplier_code: '11208', quantity: 4, price: '242.00', cost_price: '90.00', cost_price_vat_included: false })];
  const dve = [vo('vo1', 'VO26-0012', '11208', 100), vo('vo2', 'VO26-0015', '11208', 110)];

  test('bez rozpadu je cena nejednoznačná: upozornění a další zdroj', () => {
    const e = spocti(polozky, { cenyVo: dve });
    assert.equal(e.zbozi.radky[0].nakupKs, 90);
    assert.equal(e.zbozi.radky[0].zdroj.druh, 'objednavka');
    assert.deepEqual(e.upozorneni, ['VO26-0012 a VO26-0015 mají pro kód 11208 různou cenu. Nákupní cena se proto bere z dalšího zdroje.']);
  });

  test('s rozpadem vážený průměr podle kusů této objednávky', () => {
    const e = spocti(polozky, { cenyVo: dve, rozpad: [{ dokladId: 'vo1', kod: '11208', kusu: 1 }, { dokladId: 'vo2', kod: ' 11208 ', kusu: 3 }] });
    const r = e.zbozi.radky[0];
    assert.equal(r.nakupKs, 107.5, '(100 × 1 + 110 × 3) ÷ 4');
    assert.equal(r.nakup, 430);
    assert.equal(r.zdroj.popis, 'nákup z VO26-0012 a VO26-0015');
    assert.deepEqual(r.zdroj.doklady.map((d) => d.cislo), ['VO26-0012', 'VO26-0015']);
    assert.deepEqual(e.upozorneni, []);
  });

  test('rozpad jen u jedné VO: cena té, která kusy objednávce dala', () => {
    const e = spocti(polozky, { cenyVo: dve, rozpad: [{ dokladId: 'vo2', kod: '11208', kusu: 4 }] });
    assert.equal(e.zbozi.radky[0].nakupKs, 110);
    assert.equal(e.zbozi.radky[0].zdroj.popis, 'nákup z VO26-0015');
  });

  test('dvě ceny kódu v jedné VO rozpad nerozliší', () => {
    const e = spocti(polozky, { cenyVo: [vo('vo1', 'VO26-0012', '11208', 100), vo('vo1', 'VO26-0012', '11208', 105)], rozpad: [{ dokladId: 'vo1', kod: '11208', kusu: 4 }] });
    assert.equal(e.zbozi.radky[0].zdroj.druh, 'objednavka');
    assert.deepEqual(e.upozorneni, ['VO26-0012 má pro kód 11208 víc různých cen. Nákupní cena se proto bere z dalšího zdroje.']);
  });

  test('tatáž cena jednou s DPH a jednou bez je jedna cena', () => {
    const e = spocti(polozky, { cenyVo: [vo('vo1', 'VO26-0012', '11208', 121, { sDph: true }), vo('vo2', 'VO26-0015', '11208', 100)] });
    assert.equal(e.zbozi.radky[0].nakupKs, 100);
    assert.equal(e.zbozi.radky[0].zdroj.popis, 'nákup z VO26-0012 a VO26-0015');
    assert.deepEqual(e.upozorneni, []);
  });

  test('jednotka balení, cizí měna a řádek bez ceny se neberou', () => {
    const e = spocti(polozky, { cenyVo: [
      vo('vo1', 'VO26-0012', '11208', 900, { jednotka: 'bal' }),
      vo('vo2', 'VO26-0015', '11208', 4, { mena: 'EUR' }),
      vo('vo3', 'VO26-0016', '11208', 0),
      vo('vo4', 'VO26-0017', '', 50),
    ] });
    assert.equal(e.zbozi.radky[0].zdroj.druh, 'objednavka');
    assert.deepEqual(e.upozorneni, []);
    const ks = spocti(polozky, { cenyVo: [vo('vo1', 'VO26-0012', '11208', 95, { jednotka: ' KS ' })] });
    assert.equal(ks.zbozi.radky[0].nakupKs, 95, 'jednotka ks bez ohledu na velikost písmen');
  });
});

describe('chybějící cena a balíček', () => {
  test('řádek bez nákupu stojí mimo nákup, marži i zisk; procento ze známých tržeb', () => {
    const polozky = [
      zbozi({ id: 1, sku: 'A', price: '1210.00', cost_price: '600.00', cost_price_vat_included: false }),
      zbozi({ id: 2, sku: 'B', price: '605.00' }),
      zbozi({ id: 3, sku: 'C', price: '121.00', quantity: 2 }),
    ];
    const e = spocti(polozky);
    assert.equal(e.zbozi.prodej, 1700, 'prodej zboží je celý');
    assert.equal(e.zbozi.nakup, 600, 'nákup jen známých');
    assert.equal(e.zbozi.marze, 400);
    assert.equal(e.zbozi.marzePct, 40, 'marže % ze známých řádků');
    assert.equal(e.zbozi.chybi, 2);
    assert.equal(e.zbozi.hlaska, 'U 2 položek chybí nákupní cena. Do nákupu, marže ani čistého zisku se nepočítají.');
    assert.deepEqual(e.zbozi.radky.slice(1).map((r) => [r.nakup, r.marze, r.marzePct]), [[null, null, null], [null, null, null]]);
    assert.equal(e.vysledek.zisk, 400);
    assert.equal(e.vysledek.ziskPct, 40, 'zisk ÷ (tržby − prodej řádků bez nákupu)');
    assert.equal(e.vysledek.uplny, false);
    assert.equal(e.vysledek.text, 'Výsledek je neúplný: chybí nákupní cena u 2 položek.');
    const jedna = spocti(polozky.slice(0, 2));
    assert.equal(jedna.zbozi.hlaska, 'U 1 položky chybí nákupní cena. Do nákupu, marže ani čistého zisku se nepočítá.');
    assert.deepEqual(jedna.vysledek.neuplne, ['chybí nákupní cena u 1 položky']);
  });

  test('balíček a multipack bez ceny dostanou příznak, obyčejná položka ne', () => {
    const e = spocti([
      zbozi({ id: 1, sku: 'BAL-CEPICE+ODST-1+ODST-2', supplier_code: '5501 + 5502 × 2', price: '590.00' }),
      zbozi({ id: 2, sku: 'BAL-SALA*13.2.0', supplier_code: '', price: '490.00' }),
      zbozi({ id: 3, sku: 'MT0807', supplier_code: '11208 + 11209', price: '990.00' }),
      zbozi({ id: 4, sku: 'MERINO-01', supplier_code: '5501', price: '189.00' }),
      zbozi({ id: 5, sku: 'MT0808', supplier_code: '11208 + 11210', price: '990.00', cost_price: '500.00', cost_price_vat_included: false }),
    ]);
    assert.deepEqual(e.zbozi.radky.map((r) => r.balicek), [true, true, true, false, false]);
  });
});

describe('Dílna: doprava zdarma, dobírka, sleva, katalog', () => {
  const katalog = new Map([['MERINO-01', { cena: 99.17, sDph: false }]]);
  const zaklad = [
    zbozi({ id: 1, sku: 'MERINO-01', supplier_code: '5501', name: 'Merino', quantity: 3, price: '189.00' }),
    radek('DOPRAVA', 0),
    radek('SLEVA-REG', -50),
  ];

  test('DOPRAVA 0 Kč: příznak doprava zdarma a upozornění, nákup 0 Kč', () => {
    const e = spocti(zaklad, { cenyKatalogu: katalog });
    assert.equal(e.zbozi.radky[0].nakupKs, 99.17);
    assert.equal(e.zbozi.radky[0].zdroj.popis, 'nákup z katalogu (dnešní cena)');
    assert.equal(e.doprava.zdarma, true);
    assert.deepEqual(e.doprava.rozpis, [{ druh: 'doprava', popis: 'doprava zdarma', castka: 0 }]);
    assert.equal(e.doprava.prodej, 0);
    assert.equal(e.doprava.nakup, 0);
    assert.equal(e.doprava.upozorneni, 'Doprava byla pro zákazníka zdarma, nákup dopravy je proto 0 Kč. Skutečnou cenu zadejte ručně.');
    assert.equal(e.sleva, -41.32, 'záporná SLEVA-REG ÷ 1,21');
    assert.equal(e.zbozi.marze, 171.09, '(189 ÷ 1,21 − 99,17) × 3');
    assert.equal(e.vysledek.zisk, 129.76, '171,085… − 41,322…: zaokrouhluje se až výsledek, ne 171,09 − 41,32');
    souctySedi(e);
  });

  test('s dobírkou je nákup jen dobírka, ručně zadaný nákup upozornění vypne', () => {
    const s = [...zaklad, radek('DOBIRKA', 49)];
    const e = spocti(s, { cenyKatalogu: katalog });
    assert.deepEqual(e.doprava.rozpis, [
      { druh: 'doprava', popis: 'doprava zdarma', castka: 0 },
      { druh: 'dobirka', popis: 'dobírka', castka: 40.5 },
    ]);
    assert.equal(e.doprava.upozorneni, 'Doprava byla pro zákazníka zdarma, nákup dopravy je proto jen dobírka 40,50 Kč. Skutečnou cenu zadejte ručně.');
    const rucne = spocti(s, { cenyKatalogu: katalog, dopravaNakup: '65.29' });
    assert.equal(rucne.doprava.upozorneni, '');
    assert.equal(rucne.doprava.nakup, 65.29);
    assert.equal(rucne.doprava.zisk, -24.79, '40,50 − 65,29');
    assert.equal(e.vysledek.zisk, 129.76, 'dobírka bez ručního nákupu zisk nemění');
    assert.equal(rucne.vysledek.zisk, 104.97, '129,762… + (40,495… − 65,29)');
  });

  test('objednávka bez řádku dopravy a bez dorovnání je také doprava zdarma', () => {
    const e = spocti([zbozi({ cost_price: '50.00', cost_price_vat_included: false })]);
    assert.equal(e.doprava.zdarma, true);
    assert.deepEqual(e.doprava.rozpis, []);
  });
});

describe('práce pletařky', () => {
  const polozky = [
    zbozi({ id: 1, sku: 'MERINO-01', price: '242.00', cost_price: '100.00', cost_price_vat_included: false }),
    radek('PRACE', 1500),
    radek('DOPRAVA', 79),
  ];

  test('s cenou vybrané pletařky jde do zisku celá, bez odpočtu DPH', () => {
    const e = spocti(polozky, { nakupPrace: 800 });
    assert.deepEqual(e.prace, { ma: true, prodej: 1239.67, nakup: 800, skryto: false, znamy: true, zisk: 439.67 });
    assert.equal(e.vysledek.zisk, 539.67, 'marže 100 + práce 439,67 + doprava 0');
    assert.equal(e.vysledek.naklady, 965.29, 'zboží 100 + práce 800 + doprava 65,29');
    assert.equal(e.vysledek.uplny, true);
    assert.equal(e.zbozi.radky.length, 1, 'práce není zboží');
    souctySedi(e);
  });

  test('bez ceny pletařky je výsledek neúplný a procento bez tržby za práci', () => {
    const e = spocti(polozky, { nakupPrace: null });
    assert.equal(e.prace.ma, true);
    assert.equal(e.prace.znamy, false);
    assert.equal(e.prace.zisk, null);
    assert.equal(e.vysledek.zisk, 100);
    assert.deepEqual(e.vysledek.neuplne, ['chybí cena práce pletařky']);
    assert.equal(e.vysledek.ziskPct, Math.round(100 / (200 + 65.2892562) * 1000) / 10, 'zisk ÷ (tržby − práce)');
  });

  test('bez práva k poptávkám skryto a mimo zisk', () => {
    const e = spocti(polozky, { nakupPrace: 'skryto' });
    assert.equal(e.prace.skryto, true);
    assert.equal(e.prace.nakup, null);
    assert.equal(e.vysledek.zisk, 100);
    assert.deepEqual(e.vysledek.neuplne, ['cena práce pletařky je skrytá']);
  });

  test('cena pletařky bez řádku práce se odečte jako náklad', () => {
    const e = spocti(polozky.filter((p) => p.sku !== 'PRACE'), { nakupPrace: 300 });
    assert.equal(e.prace.ma, true);
    assert.equal(e.prace.prodej, 0);
    assert.equal(e.prace.zisk, -300);
    assert.equal(e.vysledek.zisk, -200);
  });
});

describe('dorovnání celkové ceny', () => {
  const polozky = [zbozi({ price: '121.00', cost_price: '50.00', cost_price_vat_included: false })];

  test('kladný rozdíl je doprava a poplatky, záporný sleva, pod haléř nic', () => {
    const vic = spoctiEkonomikuObjednavky({ totalPrice: '151.25', polozky });
    assert.deepEqual(vic.doprava.rozpis, [{ druh: 'dorovnani', popis: 'dorovnání celkové ceny', castka: 25 }]);
    assert.equal(vic.doprava.prodej, 25);
    assert.equal(vic.doprava.zdarma, false);
    assert.equal(vic.sleva, 0);
    souctySedi(vic);

    const min = spoctiEkonomikuObjednavky({ totalPrice: '108.90', polozky });
    assert.equal(min.sleva, -10);
    assert.equal(min.doprava.prodej, 0);
    assert.equal(min.vysledek.zisk, 40, 'marže 50 − sleva 10');
    souctySedi(min);

    const halir = spoctiEkonomikuObjednavky({ totalPrice: '121.004', polozky });
    assert.equal(halir.sleva, 0);
    assert.deepEqual(halir.doprava.rozpis, []);
    const zapornyHalir = spoctiEkonomikuObjednavky({ totalPrice: '120.996', polozky });
    assert.equal(zapornyHalir.sleva, 0);
  });
});

describe('ruční nákup dopravy', () => {
  const polozky = [zbozi({ price: '121.00', cost_price: '50.00', cost_price_vat_included: false }), radek('DOPRAVA', 79)];

  test('NULL = stejně jako prodej, 0 a ruční hodnota platí', () => {
    const bez = spocti(polozky, { dopravaNakup: null });
    assert.deepEqual([bez.doprava.nakup, bez.doprava.rucne, bez.doprava.zadano, bez.doprava.zisk], [65.29, false, null, 0]);
    const nula = spocti(polozky, { dopravaNakup: '0.00' });
    assert.deepEqual([nula.doprava.nakup, nula.doprava.rucne, nula.doprava.zadano, nula.doprava.zisk], [0, true, 0, 65.29]);
    const rucne = spocti(polozky, { dopravaNakup: '58.50' });
    assert.deepEqual([rucne.doprava.nakup, rucne.doprava.rucne, rucne.doprava.zadano, rucne.doprava.zisk], [58.5, true, 58.5, 6.79]);
    assert.equal(rucne.vysledek.zisk, 56.79, 'marže 50 + doprava 6,79');
    assert.equal(rucne.vysledek.naklady, 108.5);
    assert.equal(rucne.doprava.prodejBezDph, 65.29, 'placeholder pole');
  });
});

describe('zaokrouhlení a součty', () => {
  test('3 × 33,33: počítá se nezaokrouhleně, zaokrouhluje se až výsledek', () => {
    const e = spocti([zbozi({ quantity: 3, price: '33.33', cost_price: '10.00', cost_price_vat_included: false })]);
    const r = e.zbozi.radky[0];
    assert.equal(r.prodejKs, 27.55);
    assert.equal(r.prodej, 82.64, 'ne 27,55 × 3 = 82,65');
    assert.equal(r.marze, 52.64);
    assert.equal(e.vysledek.trzby, 82.64);
    souctySedi(e);
  });

  test('součet složek sedí s tržbami na haléře i na náhodných objednávkách', () => {
    let x = 11;
    const nahoda = (n) => { x = (x * 1103515245 + 12345) % 2147483648; return x % n; };
    for (let i = 0; i < 200; i++) {
      const p = Array.from({ length: 1 + nahoda(4) }, (_, j) => zbozi({ id: j, sku: `Z${j}`, quantity: 1 + nahoda(5), price: (nahoda(99999) / 100).toFixed(2) }));
      if (nahoda(2)) p.push(radek('DOPRAVA', nahoda(2) ? 79 : 0));
      if (nahoda(3) === 0) p.push(radek('DOBIRKA', 49));
      if (nahoda(3) === 0) p.push(radek('SLEVA-REG', -(nahoda(5000) / 100)));
      if (nahoda(4) === 0) p.push(radek('PRACE', 1200));
      const e = spoctiEkonomikuObjednavky({ totalPrice: celkem(p, (nahoda(400) - 200) / 100), polozky: p });
      souctySedi(e);
      for (const k of [e.vysledek.trzby, e.vysledek.zisk, e.zbozi.prodej, e.doprava.prodej, e.sleva]) {
        assert.equal(Math.round(k * 100) / 100, k, 'částky na haléře');
      }
    }
  });

  test('záporná nula se neukáže', () => {
    const e = spocti([zbozi({ price: '121.00', cost_price: '100.00', cost_price_vat_included: false })], { dopravaNakup: '0' });
    assert.ok(!Object.is(e.doprava.zisk, -0) && !Object.is(e.sleva, -0) && !Object.is(e.zbozi.marze, -0));
  });
});

describe('kdy spočítat nelze', () => {
  test('cizí měna', () => {
    const e = spoctiEkonomikuObjednavky({ totalPrice: '100', mena: 'EUR', polozky: [zbozi()] });
    assert.equal(e.lzeSpocitat, false);
    assert.equal(e.duvod, 'Ekonomika se počítá jen u objednávek v korunách.');
    assert.equal(e.zbozi, null);
    assert.equal(spoctiEkonomikuObjednavky({ totalPrice: '100', mena: ' czk ', polozky: [zbozi()] }).lzeSpocitat, true, 'malá písmena a mezery');
    assert.equal(spoctiEkonomikuObjednavky({ totalPrice: '100', mena: null, polozky: [zbozi()] }).lzeSpocitat, true, 'bez měny = CZK (výchozí sloupce)');
  });

  test('objednávka z Airtable bez cen položek', () => {
    const e = spoctiEkonomikuObjednavky({ totalPrice: '540', polozky: [{ id: 1, sku: '', supplier_code: '', name: 'Toner HP', quantity: 2, price: '0.00' }] });
    assert.equal(e.lzeSpocitat, false);
    assert.equal(e.duvod, 'Objednávka převzatá z Airtable nemá ceny položek, ekonomiku nelze spočítat.');
  });

  test('bez položek', () => {
    const e = spoctiEkonomikuObjednavky({ totalPrice: '0', polozky: [] });
    assert.equal(e.lzeSpocitat, false);
    assert.equal(e.duvod, 'Objednávka nemá žádné položky, ekonomiku nelze spočítat.');
  });

  test('jen práce a doprava (zakázka bez zboží) spočítat jde', () => {
    const e = spocti([radek('PRACE', 1210), radek('DOPRAVA', 79)], { nakupPrace: 600 });
    assert.equal(e.lzeSpocitat, true);
    assert.deepEqual(e.zbozi.radky, []);
    assert.equal(e.zbozi.marzePct, null, 'bez zboží marže % není');
    assert.equal(e.vysledek.zisk, 400);
  });
});

describe('neplátce DPH', () => {
  test('bez dělení 1,21: prodej s DPH, nákup bez DPH × 1,21, ruční doprava také', () => {
    const polozky = [
      zbozi({ id: 1, price: '1210.00', cost_price: '600.00', cost_price_vat_included: false }),
      zbozi({ id: 2, sku: 'T2', price: '605.00', cost_price: '363.00', cost_price_vat_included: true }),
      radek('DOPRAVA', 79),
    ];
    const e = spocti(polozky, { platce: false, dopravaNakup: '50.00', cenyVo: [] });
    assert.equal(e.platce, false);
    assert.deepEqual(e.zbozi.radky.map((r) => [r.prodejKs, r.nakupKs, r.marze]), [[1210, 726, 484], [605, 363, 242]]);
    assert.equal(e.doprava.prodej, 79);
    assert.equal(e.doprava.nakup, 60.5);
    assert.equal(e.vysledek.trzby, 1894, 'tržby = celková cena s DPH');
    assert.equal(e.vysledek.zisk, 744.5, '484 + 242 + (79 − 60,5)');
    const voNeplatce = spocti([zbozi({ supplier_code: '11208' })], { platce: false, cenyVo: [vo('vo1', 'VO26-0012', '11208', 121, { sDph: true })] });
    assert.equal(voNeplatce.zbozi.radky[0].nakupKs, 121, 'cena VO s DPH zůstane celá');
  });
});
