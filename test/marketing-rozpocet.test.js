// Návrh rozpočtu podle cílového PNO (src/marketing/rozpocet.js, etapa C):
// čistý výpočet `navrhniRozpocet()` – párování stavu se statistikami,
// rozdělení tržeb kanálu na kampaně, pravidla a měsíční strop.
//
//   node --test test/marketing-rozpocet.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AKCE, PRAVIDLA, navrhniRozpocet, omezeniRozpoctem, prahBezObjednavky } from '../src/marketing/rozpocet.js';

/** Stav kampaně jako z marketing_kampane (aktivní Google Ads se 100 Kč denně). */
const kampan = (o = {}) => ({
  platform: 'google_ads', kampan_id: o.nazev ?? 'K', nazev: 'K', typ: 'search', stav: 'aktivni', stav_platformy: 'ENABLED',
  denni_rozpocet: 100, sdileny_rozpocet: false, ztrata_rozpoctem: null, ...o,
});
/** Statistiky kampaně za 28 dní (dost dat: 200 kliků, 28 dní). */
const stat = (o = {}) => ({ platform: 'google_ads', nazev: 'K', naklady: 0, kliky: 200, konverze: 0, hodnota: 0, dni: 28, naklady7: 0, ...o });
const kanal = (trzbyBezDph, pocet = 5) => ({ google_ads: { pocet, trzbyBezDph } });
const jedna = (vysledek, nazev = 'K') => vysledek.radky.find(r => r.nazev === nazev);

describe('pravidla', () => {
  test('PNO nad cílem → snížit o 20 %', () => {
    const v = navrhniRozpocet({ kampane: [kampan()], statistiky: [stat({ naklady: 2800, konverze: 5, hodnota: 10000 })], kanaly: kanal(10000), cilPno: 20 });
    const r = jedna(v);
    assert.equal(r.pno, 28);
    assert.equal(r.pnoZdroj, 'kampan');
    assert.equal(r.akce, 'snizit');
    assert.equal(r.navrh, 80);
    assert.equal(r.zmena, -20);
    assert.match(r.duvod, /PNO 28 % je nad cílem 20 %/);
  });

  test('PNO pod cílem: zvýšit jen když rozpočet omezuje (ztráta Googlu, nebo využití posledních 7 dní)', () => {
    const zakladni = { naklady: 1400, konverze: 5, hodnota: 10000 };
    let r = jedna(navrhniRozpocet({ kampane: [kampan({ ztrata_rozpoctem: 0.15 })], statistiky: [stat({ ...zakladni, naklady7: 350 })], kanaly: kanal(10000), cilPno: 20 }));
    assert.equal(r.pno, 14);
    assert.equal(r.akce, 'zvysit');
    assert.equal(r.navrh, 120);
    assert.match(r.duvod, /kvůli rozpočtu ztrácí 15 % zobrazení/);

    r = jedna(navrhniRozpocet({ kampane: [kampan({ ztrata_rozpoctem: 0.02 })], statistiky: [stat({ ...zakladni, naklady7: 350 })], kanaly: kanal(10000), cilPno: 20 }));
    assert.equal(r.akce, 'ponechat', 'rozpočet se nevyčerpává – víc peněz nepomůže');
    assert.equal(r.navrh, 100);
    assert.match(r.duvod, /rozpočet kampaň neomezuje/);

    r = jedna(navrhniRozpocet({ kampane: [kampan()], statistiky: [stat({ ...zakladni, naklady7: 665 })], kanaly: kanal(10000), cilPno: 20 }));
    assert.equal(r.vyuziti, 0.95);
    assert.equal(r.akce, 'zvysit');
    assert.match(r.duvod, /utratila 95 % rozpočtu/);
  });

  test('PNO v pásmu cíle ± 10 % → ponechat', () => {
    const r = jedna(navrhniRozpocet({ kampane: [kampan({ ztrata_rozpoctem: 0.5 })], statistiky: [stat({ naklady: 2100, konverze: 5, hodnota: 10000 })], kanaly: kanal(10000), cilPno: 20 }));
    assert.equal(r.pno, 21);
    assert.equal(r.akce, 'ponechat');
    assert.equal(r.zmena, 0);
    assert.equal(r.duvod, 'PNO 21 % je v pásmu cíle 20 % (18–22 %).');
  });

  test('útrata nad prahem bez objednávky i konverze → zvážit pozastavení; pod prahem málo dat', () => {
    let v = navrhniRozpocet({ kampane: [kampan()], statistiky: [stat({ naklady: 600 })], kanaly: kanal(0, 0), cilPno: 20, prumernaObjednavka: 1000 });
    assert.equal(v.souhrn.prah, 400, '2 objednávky × 1000 Kč × 20 %');
    let r = jedna(v);
    assert.equal(r.akce, 'pozastavit');
    assert.equal(r.navrh, 0);
    assert.match(r.duvod, /utratila 600 Kč bez objednávky i konverze \(práh 400 Kč\)/);

    v = navrhniRozpocet({ kampane: [kampan()], statistiky: [stat({ naklady: 200, kliky: 10, dni: 10 })], kanaly: kanal(0, 0), cilPno: 20, prumernaObjednavka: 1000 });
    r = jedna(v);
    assert.equal(r.akce, 'malo-dat');
    assert.equal(r.navrh, 100, 'málo dat = rozpočet beze změny');

    r = jedna(navrhniRozpocet({ kampane: [kampan()], statistiky: [stat({ naklady: 200 })], kanaly: kanal(0, 0), cilPno: 20, prumernaObjednavka: 1000 }));
    assert.equal(r.akce, 'ponechat');
    assert.match(r.duvod, /pod prahem 400 Kč/);
  });

  test('platforma hlásí konverze, One SEIL kanálu nic nepřiřadil → bez návrhu (click-id)', () => {
    const r = jedna(navrhniRozpocet({ kampane: [kampan()], statistiky: [stat({ naklady: 900, konverze: 3, hodnota: 3000 })], kanaly: kanal(0, 0), cilPno: 20 }));
    assert.equal(r.pno, null);
    assert.equal(r.pnoPlatformy, 30);
    assert.equal(r.akce, 'bez-navrhu');
    assert.match(r.duvod, /3 konverzí \(PNO podle ní 30 %\).*click-id/);
  });

  test('stav: pozastavená bez útraty skrytá, s útratou bez návrhu; bez stavu, bez denního rozpočtu, sdílený, stejné jméno', () => {
    const v = navrhniRozpocet({
      kampane: [
        kampan({ nazev: 'Canon', stav: 'pozastavena', stav_platformy: 'PAUSED' }),
        kampan({ nazev: 'Brother', stav: 'pozastavena', stav_platformy: 'PAUSED' }),
        kampan({ nazev: 'PMax', denni_rozpocet: null }),
        kampan({ nazev: 'Sdílená', sdileny_rozpocet: true }),
        kampan({ nazev: 'Dvojče', kampan_id: '1' }),
        kampan({ nazev: 'Dvojče', kampan_id: '2' }),
        kampan({ nazev: 'V kontrole', stav: 'jiny', stav_platformy: 'PENDING' }),
      ],
      statistiky: [stat({ nazev: 'Brother', naklady: 50 }), stat({ nazev: 'Nová', naklady: 80 }), stat({ nazev: 'Dvojče', naklady: 500 })],
      kanaly: kanal(10000), cilPno: 20,
    });
    assert.equal(v.souhrn.skryto, 1, 'Canon bez útraty');
    const duvod = (n) => v.radky.filter(r => r.nazev === n).map(r => [r.akce, r.duvod]);
    assert.deepEqual(duvod('Brother'), [['bez-navrhu', 'Kampaň je pozastavená.']]);
    assert.match(duvod('Nová')[0][1], /nestáhl/);
    assert.match(duvod('PMax')[0][1], /nemá denní rozpočet/);
    assert.match(duvod('Sdílená')[0][1], /Sdílený rozpočet/);
    assert.equal(duvod('Dvojče').length, 2);
    assert.ok(duvod('Dvojče').every(([a, d]) => a === 'bez-navrhu' && /stejného názvu/.test(d)));
    assert.match(duvod('V kontrole')[0][1], /Stav v platformě: PENDING/);
    assert.equal(v.souhrn.sdilenych, 1);
    assert.equal(v.souhrn.rozpocetDnes, 200, 'jen aktivní s vlastním nesdíleným rozpočtem: dvojčata');
    assert.deepEqual(v.radky.filter(r => r.nazev === 'Dvojče').map(r => r.naklady).sort(), [0, 500], 'statistiky jména jen jednou, ne dvakrát');
  });

  test('bez cílového PNO: PNO se spočítá, návrh ne', () => {
    const v = navrhniRozpocet({ kampane: [kampan()], statistiky: [stat({ naklady: 2800, konverze: 5, hodnota: 10000 })], kanaly: kanal(10000), cilPno: 0, strop: 100 });
    const r = jedna(v);
    assert.equal(r.pno, 28);
    assert.equal(r.akce, 'bez-navrhu');
    assert.equal(v.souhrn.cilPno, null);
    assert.equal(v.souhrn.krateno, false, 'bez cíle se strop neuplatní');
    assert.equal(v.souhrn.kZasahu, 0);
  });
});

describe('tržby a PNO kampaní', () => {
  test('tržby kanálu se dělí podle hodnoty konverzí z platformy', () => {
    const v = navrhniRozpocet({
      kampane: [kampan({ nazev: 'A' }), kampan({ nazev: 'B' })],
      statistiky: [stat({ nazev: 'A', naklady: 1000, konverze: 3, hodnota: 7500 }), stat({ nazev: 'B', naklady: 1000, konverze: 1, hodnota: 2500 })],
      kanaly: kanal(10000, 4), cilPno: 20,
    });
    const a = jedna(v, 'A');
    const b = jedna(v, 'B');
    assert.equal(a.trzby, 7500);
    assert.equal(a.objednavky, 3);
    assert.equal(a.pno, 13.33);
    assert.equal(b.trzby, 2500);
    assert.equal(b.pno, 40);
    assert.equal(b.akce, 'snizit');
    assert.deepEqual(v.platformy.google_ads, { naklady: 2000, trzby: 10000, objednavky: 4, pno: 20, kampani: 2 });
    assert.equal(v.souhrn.pno, 20);
  });

  test('bez hodnoty konverzí: jediná kampaň s útratou bere vše, víc kampaní dostane PNO celé platformy', () => {
    let v = navrhniRozpocet({ kampane: [kampan({ nazev: 'A' }), kampan({ nazev: 'B' })], statistiky: [stat({ nazev: 'A', naklady: 1000 })], kanaly: kanal(5000), cilPno: 20 });
    assert.equal(jedna(v, 'A').trzby, 5000);
    assert.equal(jedna(v, 'A').pno, 20);
    assert.equal(jedna(v, 'B').trzby, 0);

    v = navrhniRozpocet({
      kampane: [kampan({ nazev: 'A' }), kampan({ nazev: 'B' })],
      statistiky: [stat({ nazev: 'A', naklady: 1000 }), stat({ nazev: 'B', naklady: 1000 })], kanaly: kanal(10000), cilPno: 20,
    });
    for (const n of ['A', 'B']) {
      const r = jedna(v, n);
      assert.equal(r.trzby, null);
      assert.equal(r.pno, 20);
      assert.equal(r.pnoZdroj, 'platforma');
      assert.equal(r.akce, 'ponechat', 'kanál má tržby, nejde o kampaň bez prodeje');
      assert.match(r.duvod, /PNO celé platformy/);
    }
  });

  test('Sklik a Zboží mají každý svůj kanál', () => {
    const v = navrhniRozpocet({
      kampane: [kampan({ platform: 'sklik', nazev: 'S' }), kampan({ platform: 'zbozi', nazev: 'Z' })],
      statistiky: [stat({ platform: 'sklik', nazev: 'S', naklady: 300, hodnota: 1 }), stat({ platform: 'zbozi', nazev: 'Z', naklady: 600, hodnota: 1 })],
      kanaly: { sklik: { pocet: 1, trzbyBezDph: 3000 }, zbozi: { pocet: 2, trzbyBezDph: 2000 } }, cilPno: 20,
    });
    assert.equal(jedna(v, 'S').pno, 10);
    assert.equal(jedna(v, 'Z').pno, 30);
  });
});

describe('měsíční strop', () => {
  const dveZvysene = () => ({
    kampane: [kampan({ nazev: 'A', ztrata_rozpoctem: 0.3 }), kampan({ nazev: 'B', ztrata_rozpoctem: 0.3 })],
    statistiky: [stat({ nazev: 'A', naklady: 1000, hodnota: 5 }), stat({ nazev: 'B', naklady: 1000, hodnota: 5 })],
    kanaly: kanal(20000), cilPno: 20,
  });

  test('bez stropu se nekrátí', () => {
    const v = navrhniRozpocet(dveZvysene());
    assert.deepEqual(v.radky.map(r => [r.akce, r.navrh]), [['zvysit', 120], ['zvysit', 120]]);
    assert.equal(v.souhrn.krateno, false);
    assert.equal(v.souhrn.rozpocetNavrh, 240);
    assert.equal(v.souhrn.mesicneNavrh, Math.round(240 * PRAVIDLA.dniVMesici));
  });

  test('navýšení se poměrně krátí, aby součet nepřekročil strop', () => {
    const v = navrhniRozpocet({ ...dveZvysene(), strop: 230 * PRAVIDLA.dniVMesici });
    assert.equal(v.souhrn.krateno, true);
    assert.deepEqual(v.radky.map(r => [r.akce, r.navrh, r.krateno]), [['zvysit', 115, true], ['zvysit', 115, true]]);
    assert.match(v.radky[0].duvod, /kráceno na měsíční strop/);
    assert.ok(v.souhrn.rozpocetNavrh * PRAVIDLA.dniVMesici <= 230 * PRAVIDLA.dniVMesici + 0.01);
  });

  test('strop pod dnešními rozpočty: navýšení zrušit a zbytek poměrně snížit', () => {
    const v = navrhniRozpocet({
      kampane: [kampan({ nazev: 'A' }), kampan({ nazev: 'B' }), kampan({ nazev: 'C', ztrata_rozpoctem: 0.5 })],
      statistiky: [
        stat({ nazev: 'A', naklady: 3000, hodnota: 1 }),
        stat({ nazev: 'B', naklady: 2000, hodnota: 1 }),
        stat({ nazev: 'C', naklady: 1000, hodnota: 1 }),
      ],
      kanaly: kanal(30000), cilPno: 20, strop: 150 * PRAVIDLA.dniVMesici,
    });
    // A: PNO 30 → snížit na 80; B: PNO 20 → ponechat 100; C: PNO 10 a omezená → zvýšit, ale strop to zruší.
    const podle = Object.fromEntries(v.radky.map(r => [r.nazev, r]));
    assert.equal(podle.C.krateno, true);
    assert.notEqual(podle.C.akce, 'zvysit');
    assert.ok(v.radky.every(r => r.navrh <= r.rozpocet));
    assert.ok(v.souhrn.rozpocetNavrh <= 150, `součet ${v.souhrn.rozpocetNavrh} nad stropem 150`);
    assert.equal(podle.B.akce, 'snizit', 'krácení na strop z ponechání udělá snížení');
    assert.match(podle.B.duvod, /Kráceno na měsíční strop/);
  });

  test('krácení začíná u kampaní v cíli a nad ním: kampaň pod cílem zůstane', () => {
    const v = navrhniRozpocet({
      kampane: [kampan({ nazev: 'Drahá' }), kampan({ nazev: 'Dobrá', ztrata_rozpoctem: 0.5 })],
      statistiky: [stat({ nazev: 'Drahá', naklady: 3000, hodnota: 1 }), stat({ nazev: 'Dobrá', naklady: 1000, hodnota: 1 })],
      kanaly: kanal(20000), cilPno: 20, strop: 150 * PRAVIDLA.dniVMesici,
    });
    const podle = Object.fromEntries(v.radky.map(r => [r.nazev, r]));
    // Drahá PNO 30 → snížit na 80, Dobrá PNO 10 → zvýšit na 120; 200 > 150.
    assert.deepEqual([podle['Dobrá'].akce, podle['Dobrá'].navrh], ['ponechat', 100], 'navýšení zrušené, rozpočet nedotčený');
    assert.match(podle['Dobrá'].duvod, /Navýšení se nevejde do měsíčního stropu/);
    assert.deepEqual([podle['Drahá'].akce, podle['Drahá'].navrh], ['snizit', 50], 'zbytek přebytku nese kampaň nad cílem');
    assert.equal(v.souhrn.rozpocetNavrh, 150);
  });

  test('pozastavení se počítá jako nula, kampaně bez návrhu jak jsou', () => {
    const v = navrhniRozpocet({
      kampane: [kampan({ nazev: 'Ztrátová' }), kampan({ nazev: 'Nesoulad' })],
      statistiky: [stat({ nazev: 'Ztrátová', naklady: 900 }), stat({ nazev: 'Nesoulad', naklady: 900, konverze: 2, hodnota: 0 })],
      kanaly: { google_ads: { pocet: 0, trzbyBezDph: 0 } }, cilPno: 20, prumernaObjednavka: 1000, strop: 1000 * PRAVIDLA.dniVMesici,
    });
    const podle = Object.fromEntries(v.radky.map(r => [r.nazev, r]));
    assert.equal(podle['Ztrátová'].akce, 'pozastavit');
    assert.equal(podle.Nesoulad.akce, 'bez-navrhu');
    assert.equal(v.souhrn.rozpocetDnes, 200);
    assert.equal(v.souhrn.rozpocetNavrh, 100, 'pozastavená 0 + nesoulad svých 100');
    assert.equal(v.souhrn.krateno, false);
  });
});

describe('pomocníci a pořadí', () => {
  test('práh bez objednávky: 2 objednávky × cíl, nejméně 300 Kč, bez objednávek 500 Kč', () => {
    assert.equal(prahBezObjednavky({ prumernaObjednavka: 2000, cilPno: 25 }), 1000);
    assert.equal(prahBezObjednavky({ prumernaObjednavka: 400, cilPno: 10 }), 300);
    assert.equal(prahBezObjednavky({ prumernaObjednavka: null, cilPno: 20 }), 500);
    assert.equal(prahBezObjednavky({ prumernaObjednavka: 1000, cilPno: null }), 500);
  });

  test('omezení rozpočtem: Google 10 % zobrazení, Sklik 25 % dní, Meta jen využití', () => {
    assert.equal(omezeniRozpoctem({ platform: 'google_ads', ztrata: 0.1, vyuziti: 0 }).omezeno, true);
    assert.equal(omezeniRozpoctem({ platform: 'google_ads', ztrata: 0.09, vyuziti: 0.5 }).omezeno, false);
    assert.match(omezeniRozpoctem({ platform: 'sklik', ztrata: 0.25, vyuziti: null }).proc, /vyčerpal v 25 % dní/);
    assert.equal(omezeniRozpoctem({ platform: 'meta', ztrata: 0.9, vyuziti: 0.5 }).omezeno, false, 'Meta ztrátu nehlásí');
    assert.equal(omezeniRozpoctem({ platform: 'meta', ztrata: null, vyuziti: 0.9 }).omezeno, true);
  });

  test('pořadí: zásahy první, pak podle útraty; akce mají popis a tón', () => {
    const v = navrhniRozpocet({
      kampane: [kampan({ nazev: 'Dobrá', ztrata_rozpoctem: 0.4 }), kampan({ nazev: 'Drahá' }), kampan({ nazev: 'Malá' })],
      statistiky: [
        stat({ nazev: 'Dobrá', naklady: 500, hodnota: 1 }),
        stat({ nazev: 'Drahá', naklady: 4000, hodnota: 1 }),
        stat({ nazev: 'Malá', naklady: 50, kliky: 5, dni: 3, hodnota: 1 }),
      ],
      kanaly: kanal(20000), cilPno: 20,
    });
    assert.deepEqual(v.radky.map(r => [r.nazev, r.akce]), [['Drahá', 'snizit'], ['Dobrá', 'zvysit'], ['Malá', 'malo-dat']]);
    assert.deepEqual(v.souhrn.pocty, { zvysit: 1, snizit: 1, pozastavit: 0, ponechat: 0, 'malo-dat': 1, 'bez-navrhu': 0 });
    assert.equal(v.souhrn.kZasahu, 2);
    for (const [, a] of AKCE) assert.ok(a.popis && ['ok', 'varovani', 'chyba', 'neutral', 'info'].includes(a.ton));
  });
});
