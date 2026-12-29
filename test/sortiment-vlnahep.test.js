// Import feedu Vlna-Hep do sortimentu Dílny (src/sortiment-vlnahep.js),
// převzatý z webu Dílny i s jeho testy (src/__tests__/feed-vlnahep.test.ts):
// čtení XML, rozbor popisu, mapování, ceny a plán. Nejdůležitější je, co
// import při dalším běhu NESMÍ přepsat (od 12. 12. 2026 i prodejní cenu:
// ceny Dílny jsou individuální). Databázová část: zápis, ověření, verze
// a strop.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/sortiment-vlnahep.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT } from './pomocnici/server.js';
import { vlozSortiment } from './pomocnici/sortiment.js';
import {
  jePlatneSku, materialyZeSlozeni, nactiFeedXml, nakupSeSlevou, naplanujVlnaHep, noveIdZaznamu, odvodSlevy, overVlnaHep, provedPlan, sediNaSlevu,
  rozeberPopis, sestavKatalogZFeedu, skuZKodu, slevyKZapisu, zapisSlevy, zapisVlnaHep, sortimentPodleTabulekDilny,
} from '../src/sortiment-vlnahep.js';
import { ChybaImportu, VZOR_ID } from '../src/sortiment.js';

function polozkaXml(kod, nazev, sklad, navic = '') {
  return `<SHOPITEM>
    <ITEM_ID>${kod}</ITEM_ID>
    <PRODUCTNAME>${nazev}</PRODUCTNAME>
    <DESCRIPTION><![CDATA[Složení: 75% Akryl, 25% Vlna
Návin: 100g klubko - ca 190m
Jehlice: 4 - 6
Balení po 5 klubkách
Hřejivá příze <b>&amp;</b> měkká.]]></DESCRIPTION>
    <URL>https://vlna-hep.cz/cs/${kod.toLowerCase()}</URL>
    <IMGURL>https://vlna-hep.cz/images/product/1/2/${kod}.jpg</IMGURL>
    <PRICE>30.00</PRICE>
    <PRICE_VAT>36.30</PRICE_VAT>
    <CURRENCY>CZK</CURRENCY>
    <VAT>21%</VAT>
    <UNIT>KS</UNIT>
    <STOCK_QUANTITY>${sklad}</STOCK_QUANTITY>
    <DELIVERY_DATE>3</DELIVERY_DATE>
    <MANUFACTURER>Vlna-Hep</MANUFACTURER>
    <CATEGORYTEXT>Příze Vlna-Hep | Nepál</CATEGORYTEXT>
    ${navic}
    <ITEMGROUP_ID>305 NEPAL</ITEMGROUP_ID>
</SHOPITEM>`;
}
const feed = (...polozky) => `<?xml version="1.0"?><SHOP>${polozky.join('\n')}</SHOP>`;
const katalog = (xml) => sestavKatalogZFeedu(nactiFeedXml(xml));

/** Deterministická ID nových záznamů (rec + 14 číslic). */
function generator(start = 0) {
  let n = start;
  return () => `rec${String(++n).padStart(14, '0')}`;
}
const KAT_PRIZE = 'recKATPRIZE000000';
const KAT_GAL = 'recKATGALANTERIE0';

const prazdna = () => ({
  znacky: [],
  materialy: [],
  kategorie: [{ id: KAT_PRIZE, pole: { slug: 'prize' } }, { id: KAT_GAL, pole: { slug: 'galanterie' } }],
  produkty: [],
  varianty: [],
  balicky: [],
  polozkyBalicku: [],
});
const planuj = (xml, tabulky, volby = {}) => naplanujVlnaHep(katalog(xml), tabulky, { noveId: generator(1000), ...volby });

/** Sortiment po prvním importu: založené záznamy i s tím, co v nich změnil člověk. */
function bazePoImportu(xml) {
  return provedPlan(prazdna(), naplanujVlnaHep(katalog(xml), prazdna(), { noveId: generator() }));
}
const varianta = (baze, kod) => baze.varianty.find((z) => z.pole.kodDodavatele === kod);

describe('čtení XML', () => {
  test('přečte CDATA, entity a nepovinné značky', () => {
    const [p] = nactiFeedXml(feed(polozkaXml('NEPAL6002', 'Nepál  6002', 10, '<EAN>8594180817593</EAN>')));
    assert.deepEqual(
      { id: p.id, nazev: p.nazev, cena: p.cena, cenaDph: p.cenaDph, dph: p.dph, sklad: p.sklad, dodaciLhuta: p.dodaciLhuta, ean: p.ean },
      { id: 'NEPAL6002', nazev: 'Nepál 6002', cena: 30, cenaDph: 36.3, dph: 21, sklad: 10, dodaciLhuta: 3, ean: '8594180817593' },
    );
    assert.match(p.popis, /<b>&amp;<\/b>/);
  });

  test('neplatný EAN dodavatele se nečte, ať import nepřepíše ručně opravený', () => {
    const [kratky, gloria] = nactiFeedXml(feed(
      polozkaXml('2KRUH40', 'Kruhové jehlice 2 mm 40 cm', 5, '<EAN>89010347601</EAN>'),
      polozkaXml('GLORIA52070', 'Gloria 52070', 5, '<EAN>8953457120985</EAN>'),
    ));
    assert.equal(kratky.ean, undefined);
    assert.equal(gloria.ean, undefined);
  });

  test('useknutý feed import zastaví, ne napůl projde', () => {
    assert.throws(() => nactiFeedXml(`${feed(polozkaXml('A1', 'A 1', 1))}<SHOPITEM><ITEM_ID>A2`), (e) => e instanceof ChybaImportu && /přerušilo/.test(e.message));
  });

  test('položka bez ITEMGROUP_ID je samostatný produkt pod vlastním jménem, ne pod kategorií', () => {
    const bezSkupiny = polozkaXml('ME400', 'Merino 400', 5).replace('<ITEMGROUP_ID>305 NEPAL</ITEMGROUP_ID>', '');
    const polozky = nactiFeedXml(feed(bezSkupiny, polozkaXml('NEPAL6002', 'Nepál 6002', 10)));
    assert.deepEqual([polozky[0].id, polozky[0].skupina, polozky[0].bezSkupiny], ['ME400', 'ME400', true]);
    assert.equal(polozky[1].bezSkupiny, undefined);
    const samostatny = sestavKatalogZFeedu(polozky).find((p) => p.skupina === 'ME400');
    assert.equal(samostatny.nazev, 'Merino 400');
    assert.match(samostatny.slug, /merino-400/);
    assert.deepEqual(samostatny.varianty.map((v) => v.sku), ['VH-ME400']);
  });

  test('jiná měna nebo nečíselný sklad import zastaví', () => {
    assert.throws(() => nactiFeedXml(feed(polozkaXml('A1', 'A 1', 1).replace('CZK', 'EUR'))), /EUR/);
    assert.throws(() => nactiFeedXml(feed(polozkaXml('A1', 'A 1', 1).replace('<STOCK_QUANTITY>1', '<STOCK_QUANTITY>x'))), /STOCK_QUANTITY/);
  });
});

describe('rozbor popisu', () => {
  for (const [radek, baleni] of [
    ['Balení po 5 klubkách', 5], ['Balení po 1 klubku', 1], ['Balení po 5', 5], ['Balení po 24 ks', 24],
    ['Balení obsahuje 5 ks', 5], ['Baléní obsahuje 5x2 ks', 5], ['Balení obsahuje 5x5 ks', 5], ['Baleno po 10 ks', 10],
    ['Krabička obsahuje 5ks.', 5], ['Balení po 10 klubkách.', 10],
  ]) {
    test(`balení z „${radek}“ je ${baleni} a v popisu pro zákazníka nezůstane`, () => {
      const r = rozeberPopis(`Pěkná příze.\n${radek}`);
      assert.equal(r.baleni, baleni);
      assert.equal(r.popis, 'Pěkná příze.');
    });
  }

  test('věta o klubíčku se za balení nepovažuje', () => {
    assert.equal(rozeberPopis('Každé klubíčko má rozdílný návin barev.').baleni, undefined);
  });

  test('zápis Vlna-Hep i Vlnap', () => {
    const a = rozeberPopis('Složení: 100% Akryl (antipilling )\nNávin: 100g klubko - ca 170m\nJehlice: 4 - 5');
    assert.deepEqual([a.slozeni, a.hmotnostG, a.navinM, a.jehlice], ['100% Akryl (antipilling)', 100, 170, '4-5 mm']);
    const b = rozeberPopis('Složení – 100% akryl\nKlubko - 100g – cca 230 m\nJehlice – 4 – 4,5');
    assert.deepEqual([b.slozeni, b.hmotnostG, b.navinM, b.jehlice], ['100% akryl', 100, 230, '4-4,5 mm']);
  });

  test('fine yarns: síla, vzorek, tečka v číslech a nezlomitelná mezera', () => {
    const r = rozeberPopis('Složení:\u00a0100% merino vlna\nNávin: 50g klubko / ca. 115m \nJehlice: 4.5 - 5.5 mm\nKategorie: DK weight\nPletený vzorek: 10 x 10 cm = 20 ok x 28 řad');
    assert.deepEqual([r.slozeni, r.navinM, r.jehlice, r.sila, r.vzorek], ['100% merino vlna', 115, '4,5-5,5 mm', 'DK', '20 ok × 28 řad']);
  });

  test('výčet krátkých řádků slepí do jednoho odstavce', () => {
    assert.equal(
      rozeberPopis('Oblíbené jehlice\nMateriál:\nvelikost 2 mm hliník\nod velikosti 8 mm plast\n\nDalší věta.').popis,
      'Oblíbené jehlice\n\nMateriál: velikost 2 mm hliník, od velikosti 8 mm plast\n\nDalší věta.',
    );
  });
});

describe('mapování', () => {
  test('SKU je vždy platné a stálé', () => {
    for (const [kod, sku] of [
      ['DİVA001', 'VH-DIVA001'], ['EASY02,5', 'VH-EASY02.5'], ['DNO KAPESNIK 10X21CM', 'VH-DNO-KAPESNIK-10X21CM'],
      ['LATACKAMIXHNEDY', 'VH-LATACKAMIXHNEDY-1'], ['142630', 'VH-142630'],
    ]) {
      assert.equal(skuZKodu(kod), sku);
      assert.equal(jePlatneSku(sku), true);
    }
  });

  test('vlna se nesplete s bavlnou', () => {
    assert.deepEqual(materialyZeSlozeni('100% bavlna'), ['bavlna']);
    assert.deepEqual(materialyZeSlozeni('75% superwash, 25% polyamid'), ['vlna', 'polyamid']);
    assert.deepEqual(materialyZeSlozeni('84% akryl, 8% vlna, 8%moher'), ['vlna', 'akryl', 'moher']);
    assert.deepEqual(materialyZeSlozeni(undefined), []);
  });

  test('skupina je produkt, položka varianta; překlep v názvu název produktu nerozbije', () => {
    const nazvy = ['Gloria 51022', 'Gloria 51220', 'Gloria 52034', 'Gloria 52070', 'Gloria52124'];
    const [p] = katalog(feed(...nazvy.map((n, i) => polozkaXml(`G${i}`, n, 5))));
    assert.deepEqual([p.nazev, p.slug, p.typ, p.znacka, p.kategorie], ['Gloria', 'vlna-hep-gloria', 'Příze', 'Vlna-Hep', 'prize']);
    assert.deepEqual(p.varianty.map((v) => v.nazev), ['51022', '51220', '52034', '52070', '52124']);
    assert.deepEqual([p.varianty[0].cisloOdstinu, p.varianty[0].baleni], ['51022', 5]);
  });

  test('jehlice dostanou velikost v mm a délku', () => {
    const jehlice = (kod, nazev) => polozkaXml(kod, nazev, 5).replace(/Příze Vlna-Hep \| Nepál/, 'Doplňky | Jehlice | Jehlice kruhové 40cm').replace('305 NEPAL', '480 JKRUH40');
    const [p] = katalog(feed(jehlice('10KRUH40', 'Pony jehlice kruhová 40cm – 10,00'), jehlice('2,5KRUH40', 'Pony jehlice kruhová 40cm – 2,50')));
    assert.deepEqual([p.typ, p.kategorie, p.nazev], ['Jehlice', 'kruhove-jehlice', 'Jehlice kruhové 40 cm']);
    assert.deepEqual(p.varianty.map((v) => [v.nazev, v.velikostMm, v.delkaCm]), [['10 mm', 10, 40], ['2,5 mm', 2.5, 40]]);
  });
});

describe('plán importu', () => {
  const xml = feed(polozkaXml('NEPAL6002', 'Nepál 6002', 10), polozkaXml('NEPAL6019', 'Nepál 6019', 0));

  test('první běh založí číselníky, skrytý produkt a viditelné varianty bez ceny s prázdným interním skladem', () => {
    const plan = planuj(xml, prazdna());
    assert.deepEqual(plan.blokujici, []);
    assert.ok(plan.zalozit.every((z) => VZOR_ID.test(z.id)), 'nová ID ve tvaru rec…');
    const produkt = plan.zalozit.find((z) => z.tabulka === 'produkty');
    assert.deepEqual([produkt.pole.skupinaDodavatele, produkt.pole.nakupCenaOd, produkt.pole.sazbaDph], ['305 NEPAL', 36.3, 21]);
    assert.equal('zobrazeno' in produkt.pole, false, 'skrytý: nezaškrtnuté pole chybí jako v Airtable');
    assert.equal('zakladniCena' in produkt.pole, false);
    const klicPodleId = new Map(plan.zalozit.map((z) => [z.id, z.klic]));
    assert.deepEqual(produkt.pole.materialy.map((id) => klicPodleId.get(id)), ['vlna', 'akryl']);
    assert.deepEqual(produkt.pole.kategorie, [KAT_PRIZE]);
    const v = plan.zalozit.find((z) => z.klic === 'NEPAL6002');
    // Cenu nového produktu doplní člověk jako základní cenu produktu (je skrytý, dokud ji nemá).
    assert.deepEqual(
      ['sku', 'skladem', 'skladDodavatele', 'baleniDodavatele', 'nakupCenaDph', 'nakupCena', 'prodejCenaBezDph', 'cena', 'zobrazeno'].map((k) => v.pole[k]),
      ['VH-NEPAL6002', 0, 10, 5, 36.3, 30, 0, undefined, true],
    );
    assert.equal('slevaDodavatele' in produkt.pole, false, 'partnerskou slevu doplní člověk');
    assert.deepEqual(plan.upozorneni.length, 1);
    assert.match(plan.upozorneni[0], /Bez partnerské slevy 1 produkt \(Nepál\).*ceníkovou/);
    assert.deepEqual(v.pole.produkt, [produkt.id]);
  });

  test('opakovaný běh nad stejným feedem nic nezapíše', () => {
    const plan = planuj(xml, bazePoImportu(xml));
    assert.deepEqual([plan.zalozit, plan.upravit], [[], []]);
  });

  test('další běh změní jen pole feedu: zaškrtnutí, interní sklad a prodejní cena zůstanou', () => {
    const baze = bazePoImportu(xml);
    const v = varianta(baze, 'NEPAL6002');
    Object.assign(v.pole, { skladem: 4, cena: 99, prodejCenaBezDph: 99 / 1.21, nazev: 'Přejmenováno' });
    delete v.pole.zobrazeno;
    Object.assign(baze.produkty[0].pole, { zobrazeno: true, zakladniCena: 89, popis: 'Můj popis' });
    const plan = planuj(feed(polozkaXml('NEPAL6002', 'Nepál 6002', 25), polozkaXml('NEPAL6019', 'Nepál 6019', 0)), baze);
    assert.deepEqual(plan.zalozit, []);
    assert.equal(plan.upravit.length, 1);
    assert.equal(plan.upravit[0].id, v.id);
    assert.deepEqual(plan.upravit[0].zmeny.map((z) => z.pole), ['skladDodavatele']);
    assert.deepEqual(plan.upravit[0].pole, { skladDodavatele: 25 });
  });

  const sCenou = (cenaDph) => polozkaXml('NEPAL6002', 'Nepál 6002', 10).replace('<PRICE_VAT>36.30', `<PRICE_VAT>${cenaDph}`);
  /**
   * Sortiment po prvním importu, kde člověk vyplnil partnerskou slevu produktu
   * a ceny variant (nákupní po slevě, ceny bez DPH jako vzorec Airtable).
   */
  function bazeSCenami(x = xml, cena = 55, sleva = 0) {
    const baze = bazePoImportu(x);
    for (const p of baze.produkty) p.pole.slevaDodavatele = sleva;
    for (const v of baze.varianty) {
      const nakupCenaDph = nakupSeSlevou(36.3, sleva);
      Object.assign(v.pole, { nakupCenaDph, nakupCena: nakupCenaDph / 1.21, cena, prodejCenaBezDph: cena / 1.21 });
    }
    return baze;
  }

  test('nákupní cena: ceník × (1 − sleva) na dvě desetinná místa jako feed, se slevou i bez', () => {
    assert.equal(nakupSeSlevou(36.3, 0), 36.3);
    assert.equal(nakupSeSlevou(54.99, 0), 54.99);
    assert.equal(nakupSeSlevou(36.3, 20), 29.04);
    assert.equal(nakupSeSlevou(45.98, 20), 36.78);
    assert.equal(nakupSeSlevou(8.3, 30), 5.81);
    assert.equal(nakupSeSlevou(8.4, 30), 5.88);
    assert.equal(nakupSeSlevou(28.5, 30), 19.95);
    assert.equal(nakupSeSlevou(42.5, 30), 29.75);
    assert.equal(nakupSeSlevou(8.35, 30), 5.85, 'polovina haléře nahoru (8,35 × 0,7 = 5,845)');
  });

  test('zaokrouhlení na haléř je přesné u každé ceny do 1 000 Kč', () => {
    // V celých číslech: ceník v haléřích × (100 − sleva) jsou setiny haléře, polovina nahoru.
    for (const sleva of [0, 20, 30, 33]) {
      for (let haleru = 1; haleru <= 100_000; haleru++) {
        const presne = Math.floor((haleru * (100 - sleva) + 50) / 100) / 100;
        const vyslo = nakupSeSlevou(haleru / 100, sleva);
        if (vyslo !== presne) assert.fail(`ceník ${haleru / 100} Kč, sleva ${sleva} %: ${vyslo} místo ${presne}`);
      }
    }
  });

  test('na slevu sedí cena na haléře i starší na desetníky, hranice x,x5 Kč oběma směry, víc ne', () => {
    assert.equal(sediNaSlevu(29.75, 42.5, 30), true);
    assert.equal(sediNaSlevu(29.7, 42.5, 30), true);
    assert.equal(sediNaSlevu(29.8, 42.5, 30), true);
    assert.equal(sediNaSlevu(20, 28.5, 30), true);
    assert.equal(sediNaSlevu(19.9, 28.5, 30), true);
    assert.equal(sediNaSlevu(29.69, 42.5, 30), false);
    assert.equal(sediNaSlevu(29.81, 42.5, 30), false);
    assert.equal(sediNaSlevu(36.7, 45.98, 20), false);
    assert.equal(sediNaSlevu(54.99, 54.99, 0), true);
    assert.equal(sediNaSlevu(55, 54.99, 0), false, 'bez slevy na haléř');
  });

  test('starší cenu na desetníky i špatnou cenu import srovná na haléře, další import už nic nemění', () => {
    const baze = bazeSCenami(xml, 55, 30);
    const v = varianta(baze, 'NEPAL6002');
    const x = feed(sCenou('42.50'), polozkaXml('NEPAL6019', 'Nepál 6019', 0));
    for (const stara of [29.7, 29.8, 29.6, 29.74, 29.76]) {
      Object.assign(v.pole, { nakupCenaDph: stara, nakupCena: stara / 1.21 });
      const plan = planuj(x, baze);
      assert.deepEqual(plan.upravit.map((u) => [u.klic, u.pole]), [['NEPAL6002', { nakupCenaDph: 29.75, nakupCena: 29.75 / 1.21 }]], `${stara} (42,5 × 0,7 = 29,75), prodejní cena zůstane`);
      const po = provedPlan(baze, plan);
      assert.deepEqual(overVlnaHep(plan, po), []);
      assert.deepEqual(planuj(x, po).upravit, []);
    }
  });

  test('nová nákupní cena přepočítá nákupní bez DPH, prodejní cenu nechá', () => {
    const plan = planuj(feed(sCenou('38.72'), polozkaXml('NEPAL6019', 'Nepál 6019', 0)), bazeSCenami());
    assert.equal(plan.upravit.length, 1);
    assert.deepEqual(plan.upravit[0].pole, { nakupCenaDph: 38.72, nakupCena: 32 });
    assert.deepEqual(plan.upozorneni, []);
  });

  test('s partnerskou slevou: stejný ceník nic nezmění, nový se přepočítá po slevě', () => {
    const baze = bazeSCenami(xml, 55, 20);
    assert.deepEqual(planuj(xml, baze).upravit, []);
    const plan = planuj(feed(sCenou('38.72'), polozkaXml('NEPAL6019', 'Nepál 6019', 0)), baze);
    assert.deepEqual(plan.upravit.map((u) => u.pole.nakupCenaDph), [30.98], '38,72 × 0,8 = 30,976');
  });

  test('produkt bez partnerské slevy: nákupní ceny nemění a upozorní', () => {
    const baze = bazeSCenami(xml, 55, 20);
    delete baze.produkty[0].pole.slevaDodavatele;
    const plan = planuj(feed(sCenou('38.72'), polozkaXml('NEPAL6019', 'Nepál 6019', 0)), baze);
    assert.deepEqual(plan.upravit, []);
    assert.match(plan.upozorneni.join(), /Bez partnerské slevy 1 produkt \(Nepál\)/);
  });

  test('ceny bez DPH, které nesedí na vzorec, srovná', () => {
    const baze = bazeSCenami();
    varianta(baze, 'NEPAL6002').pole.prodejCenaBezDph = 33;
    const plan = planuj(xml, baze);
    assert.deepEqual(plan.upravit.map((u) => u.pole), [{ prodejCenaBezDph: 55 / 1.21 }]);
  });

  test('podezřelá změna nákupní ceny import zastaví, dokud ji člověk nepovolí', () => {
    const baze = bazeSCenami();
    const x = feed(sCenou('3.00'), polozkaXml('NEPAL6019', 'Nepál 6019', 0));
    assert.match(planuj(x, baze).blokujici.join(), /nákupní cena s DPH 36\.3 → 3 Kč.*--ceny/);
    assert.deepEqual(planuj(x, baze, { cenyJdou: true }).blokujici, []);
  });

  describe('cena nové varianty', () => {
    const sNovou = (cenaDph) => feed(
      polozkaXml('NEPAL6002', 'Nepál 6002', 10), polozkaXml('NEPAL6019', 'Nepál 6019', 0),
      polozkaXml('NEPAL7000', 'Nepál 7000', 3).replace('<PRICE_VAT>36.30', `<PRICE_VAT>${cenaDph}`),
    );
    const nova = (plan) => plan.zalozit.find((z) => z.klic === 'NEPAL7000');

    test('převezme cenu variant téhož produktu se stejnou nákupní cenou a je vidět', () => {
      const plan = planuj(sNovou('36.30'), bazeSCenami());
      const v = nova(plan);
      assert.deepEqual([v.pole.cena, v.pole.prodejCenaBezDph, v.pole.zobrazeno, v.pole.nakupCena], [55, 55 / 1.21, true, 30]);
      assert.deepEqual(plan.upozorneni, []);
    });

    test('se slevou porovná nákupní cenu po slevě', () => {
      const v = nova(planuj(sNovou('36.30'), bazeSCenami(xml, 55, 20)));
      assert.deepEqual([v.pole.nakupCenaDph, v.pole.cena, v.pole.zobrazeno], [29.04, 55, true]);
    });

    test('s jinou nákupní cenou zůstane skrytá bez ceny a import upozorní', () => {
      const plan = planuj(sNovou('48.40'), bazeSCenami());
      const v = nova(plan);
      assert.equal('cena' in v.pole, false);
      assert.equal('zobrazeno' in v.pole, false, 'skrytá: nezaškrtnuté pole chybí jako v Airtable');
      assert.equal(v.pole.prodejCenaBezDph, 0);
      assert.match(plan.upozorneni.join(), /Nepál.*NEPAL7000.*Zobrazeno/);
    });

    test('cena 0 (neprodává se) a nejednotné ceny se nedědí', () => {
      assert.equal('cena' in nova(planuj(sNovou('36.30'), bazeSCenami(xml, 0))).pole, false);
      const baze = bazeSCenami();
      Object.assign(varianta(baze, 'NEPAL6019').pole, { cena: 60 });
      assert.equal('cena' in nova(planuj(sNovou('36.30'), baze)).pole, false);
    });
  });

  describe('odvození partnerských slev z dnešních nákupních cen', () => {
    const bezSlevy = (sleva, x = xml) => {
      const baze = bazeSCenami(x, 55, sleva);
      delete baze.produkty[0].pole.slevaDodavatele;
      return baze;
    };

    test('sleva, na kterou sedí všechny varianty, jde k vyplnění', () => {
      const [s] = odvodSlevy(katalog(xml), bezSlevy(20));
      assert.deepEqual([s.nazev, s.sleva, s.stavajici, s.variant, s.sedi, s.nesedi], ['Nepál', 20, undefined, 2, 2, []]);
      assert.equal(slevyKZapisu([s]).length, 1);
    });

    test('ze starších cen na desetníky odvodí tutéž slevu', () => {
      for (const [cenik, ulozena] of [['36.30', 29], ['45.98', 36.8]]) {
        const x = xml.replaceAll('<PRICE_VAT>36.30', `<PRICE_VAT>${cenik}`);
        const baze = bezSlevy(20, x);
        for (const v of baze.varianty) v.pole.nakupCenaDph = ulozena;
        const [s] = odvodSlevy(katalog(x), baze);
        assert.deepEqual([s.sleva, s.nesedi, slevyKZapisu([s]).length], [20, [], 1], cenik);
      }
    });

    test('varianta mimo slevu se vypíše a produkt se nevyplní', () => {
      const tri = feed(polozkaXml('NEPAL6002', 'Nepál 6002', 10), polozkaXml('NEPAL6019', 'Nepál 6019', 0), polozkaXml('NEPAL7000', 'Nepál 7000', 3));
      const baze = bezSlevy(30, tri);
      varianta(baze, 'NEPAL6019').pole.nakupCenaDph = 30;
      const [s] = odvodSlevy(katalog(tri), baze);
      assert.deepEqual([s.sleva, s.sedi, s.variant], [30, 2, 3]);
      assert.deepEqual(s.nesedi.map((n) => [n.kod, n.nakup, n.poSleve]), [['NEPAL6019', 30, 25.41]]);
      assert.deepEqual(slevyKZapisu([s]), []);
    });

    test('vyplněnou slevu nepřepíše a 0 % je taky sleva', () => {
      assert.deepEqual(slevyKZapisu(odvodSlevy(katalog(xml), bazeSCenami(xml, 55, 20))), [], 'už vyplněná');
      const [s] = odvodSlevy(katalog(xml), bezSlevy(0));
      assert.deepEqual([s.sleva, slevyKZapisu([s]).length], [0, 1]);
    });
  });

  test('co feed neuvádí, nepřepíše: ručně doplněné balení zůstane', () => {
    const bezBaleni = (x) => x.replace('Balení po 5 klubkách\n', '');
    const xmlBez = feed(bezBaleni(polozkaXml('A1', 'Nepál 1', 3)), bezBaleni(polozkaXml('A2', 'Nepál 2', 3)));
    const baze = bazePoImportu(xmlBez);
    baze.varianty[0].pole.baleniDodavatele = 10;
    assert.deepEqual(planuj(xmlBez, baze).upravit, []);
  });

  test('zmizelá položka se nemaže, jen dostane nulový sklad dodavatele', () => {
    const plan = planuj(feed(polozkaXml('NEPAL6019', 'Nepál 6019', 0), polozkaXml('NEPAL7000', 'Nepál 7000', 1)), bazePoImportu(xml));
    assert.deepEqual(plan.vyrazene, ['NEPAL6002']);
    assert.equal(plan.upravit.length, 1);
    assert.deepEqual(plan.upravit[0].pole, { skladDodavatele: 0 });
    assert.deepEqual(plan.blokujici, []);
  });

  test('když zmizí velká část feedu, import se zastaví', () => {
    const polozky = Array.from({ length: 40 }, (_, i) => polozkaXml(`N${i}`, `Nepál ${i}`, 1));
    const baze = bazePoImportu(feed(...polozky));
    const maly = feed(polozky[0], polozky[1]);
    assert.match(planuj(maly, baze).blokujici.join(), /--vyradit/);
    assert.deepEqual(planuj(maly, baze, { vyraditJde: true }).blokujici, []);
  });

  test('na zboží z jiného zdroje se stejným SKU nesáhne', () => {
    const baze = prazdna();
    baze.varianty.push({ id: 'recJINE00000000000'.slice(0, 17), pole: { sku: 'VH-NEPAL6002' } });
    assert.match(planuj(xml, baze).blokujici.join(), /VH-NEPAL6002/);
  });

  test('nové ID se nepotká s existujícím', () => {
    const baze = bazePoImportu(xml);
    const kolize = [baze.varianty[0].id, baze.varianty[0].id, 'rec00000000009999'];
    let i = 0;
    const plan = naplanujVlnaHep(katalog(feed(polozkaXml('NEPAL7000', 'Nepál 7000', 1), polozkaXml('NEPAL6002', 'Nepál 6002', 10), polozkaXml('NEPAL6019', 'Nepál 6019', 0))), baze, { noveId: () => kolize[Math.min(i++, 2)] });
    assert.deepEqual(plan.zalozit.map((z) => z.id), ['rec00000000009999']);
  });

  test('noveIdZaznamu: rec a 14 znaků jako ostatní záznamy', () => {
    for (let i = 0; i < 50; i++) assert.match(noveIdZaznamu(), VZOR_ID);
  });

  describe('skupina doplněná dodatečně (Molise: 13. 11. bez ITEMGROUP_ID, 14. 11. s ním)', () => {
    const bezSkupiny = (kod, nazev) => polozkaXml(kod, nazev, 5).replace('<ITEMGROUP_ID>305 NEPAL</ITEMGROUP_ID>', '');
    const prvniDen = feed(bezSkupiny('162005', 'MOLISE 162005 Black Beauty'), bezSkupiny('162010', 'MOLISE 162010 Bright White'));
    const druhyDen = feed(polozkaXml('162005', 'MOLISE 162005 Black Beauty', 5), polozkaXml('162010', 'MOLISE 162010 Bright White', 5));

    test('první den vzniknou samostatné produkty s variantou bez názvu', () => {
      const baze = bazePoImportu(prvniDen);
      assert.deepEqual(baze.produkty.map((z) => z.pole.skupinaDodavatele), ['162005', '162010']);
      assert.deepEqual(baze.varianty.map((z) => z.pole.nazev), [undefined, undefined]);
    });

    test('druhý den import varianty přesune do nového produktu skupiny a doplní název a odstín', () => {
      const baze = bazePoImportu(prvniDen);
      const plan = planuj(druhyDen, baze);
      assert.deepEqual(plan.blokujici, []);
      assert.deepEqual(plan.zalozit.map((z) => `${z.tabulka}:${z.klic}`), ['produkty:305 NEPAL']);
      const novyProdukt = plan.zalozit[0].id;
      const upravy = plan.upravit.filter((u) => u.tabulka === 'varianty');
      assert.equal(upravy.length, 2);
      assert.deepEqual(upravy[0].pole.produkt, [novyProdukt]);
      assert.deepEqual([upravy[0].pole.nazev, upravy[0].pole.cisloOdstinu], ['Black Beauty', '162005']);
      assert.match(plan.upozorneni.join('\n'), /MOLISE 162005 Black Beauty.*Prázdný produkt smažte/);

      const po = provedPlan(baze, plan);
      assert.deepEqual(po.varianty.map((z) => z.pole.produkt), [[novyProdukt], [novyProdukt]]);
      assert.deepEqual(overVlnaHep(plan, po), []);
      const znovu = planuj(druhyDen, po);
      assert.deepEqual([znovu.zalozit, znovu.upravit], [[], []], 'třetí den už není co dělat');
    });

    test('ruční název ani odstín při přesunu nepřepíše', () => {
      const baze = bazePoImportu(prvniDen);
      Object.assign(baze.varianty[0].pole, { nazev: 'Černá', cisloOdstinu: '5' });
      const u = planuj(druhyDen, baze).upravit.find((z) => z.id === baze.varianty[0].id);
      assert.ok(u.pole.produkt);
      assert.equal('nazev' in u.pole, false);
      assert.equal('cisloOdstinu' in u.pole, false);
    });

    test('varianta ve skupinovém produktu, kterou feed vede jinde, jen upozorní: vazbu import nemění', () => {
      const baze = bazePoImportu(xml);
      const jina = polozkaXml('NEPAL6002', 'Nepál 6002', 10).replace('305 NEPAL', '306 JINY').replace('| Nepál', '| Jiný');
      const plan = planuj(feed(jina, polozkaXml('NEPAL6019', 'Nepál 6019', 0)), baze);
      assert.equal(plan.upravit.some((u) => 'produkt' in u.pole), false);
      assert.match(plan.upozorneni.join('\n'), /NEPAL6002 jsou v sortimentu u produktu „Nepál“, ve feedu ve skupině 306 JINY/);
      assert.deepEqual(plan.blokujici, []);
    });

    test('položka bez skupiny, jejíž varianta je u jiného produktu, prázdný produkt nezaloží (ponožky 36-37, 12. 12. 2026)', () => {
      // Varianta vznikla ručně u skupinového produktu, feed ji vede bez ITEMGROUP_ID.
      const tri = feed(polozkaXml('NEPAL6002', 'Nepál 6002', 10), polozkaXml('NEPAL6019', 'Nepál 6019', 0), polozkaXml('NEPAL6050', 'Nepál 6050', 0));
      const baze = bazeSCenami(tri, 55, 20);
      const nepal = baze.produkty[0].id;
      const sam = bezSkupiny('NEPAL6050', 'Nepál 6050').replace('<STOCK_QUANTITY>5', '<STOCK_QUANTITY>7').replace('<PRICE_VAT>36.30', '<PRICE_VAT>40');
      const dnes = feed(polozkaXml('NEPAL6002', 'Nepál 6002', 10), polozkaXml('NEPAL6019', 'Nepál 6019', 0), sam);
      const plan = planuj(dnes, baze);
      assert.deepEqual(plan.blokujici, []);
      assert.deepEqual(plan.zalozit, [], 'žádný nový produkt ani číselník');
      assert.deepEqual(plan.upozorneni, [], 'vazba varianty není ve sporu s feedem');
      const u = plan.upravit.find((z) => z.klic === 'NEPAL6050');
      // Sklad i nákupní cena po slevě produktu, u kterého varianta je; vazba zůstane.
      assert.deepEqual([u.pole.skladDodavatele, u.pole.nakupCenaDph, 'produkt' in u.pole], [7, 32, false]);
      assert.equal(plan.upravit.some((z) => z.tabulka === 'produkty'), false, 'samotná položka produkt nepřepisuje');

      const po = provedPlan(baze, plan);
      assert.deepEqual(po.produkty.map((z) => z.id), [nepal]);
      assert.deepEqual(varianta(po, 'NEPAL6050').pole.produkt, [nepal]);
      assert.deepEqual(overVlnaHep(plan, po), []);
      const znovu = planuj(dnes, po);
      assert.deepEqual([znovu.zalozit, znovu.upravit], [[], []]);
    });

    test('samostatný produkt položky bez skupiny zůstane jejím produktem', () => {
      const baze = bazePoImportu(prvniDen);
      baze.varianty[0].pole.skladDodavatele = 1;
      const plan = planuj(prvniDen, baze);
      assert.deepEqual(plan.zalozit, []);
      assert.deepEqual(plan.upravit.map((z) => `${z.tabulka}:${z.klic}`), ['varianty:162005']);
    });

    test('ověření pozná, že vazba po přesunu nesedí', () => {
      const baze = bazePoImportu(prvniDen);
      const plan = planuj(druhyDen, baze);
      const po = provedPlan(baze, plan);
      po.varianty[0].pole.produkt = [plan.zalozit[0].id, baze.produkty[0].id];
      assert.match(overVlnaHep(plan, po).join('\n'), /produkt/);
    });
  });

  test('ověření po zápisu pozná chybějící záznam i špatnou hodnotu', () => {
    const plan = naplanujVlnaHep(katalog(xml), prazdna(), { noveId: generator() });
    const po = provedPlan(prazdna(), plan);
    assert.deepEqual(overVlnaHep(plan, po), []);
    po.varianty[0].pole.skladDodavatele = 999;
    po.varianty.pop();
    const problemy = overVlnaHep(plan, po).join('\n');
    assert.match(problemy, /skladDodavatele/);
    assert.match(problemy, /v sortimentu chybí/);
  });
});

describe('zápis proti databázi', { skip: PRESKOCIT }, () => {
  let sql;
  const shopy = [];
  const r = crypto.randomBytes(4).toString('hex');
  const xml = feed(polozkaXml('NEPAL6002', 'Nepál 6002', 10), polozkaXml('NEPAL6019', 'Nepál 6019', 0));

  /** E-shop se sortimentem Dílny a výchozími kategoriemi. */
  async function dilna() {
    const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`vh-${shopy.length}-${r}`}, ${`Vlna-Hep ${r}`}, 'https://vh.example.invalid', FALSE) RETURNING id`;
    shopy.push(s.id);
    await vlozSortiment(sql, s.id, 'dilna', {
      kategorie: [{ id: KAT_PRIZE, pole: { slug: 'prize', nazev: 'Příze' } }, { id: KAT_GAL, pole: { slug: 'galanterie', nazev: 'Galanterie' } }],
    });
    return s.id;
  }
  const zapis = (shopId, x, volby = {}) => sql.begin((tx) => zapisVlnaHep(tx, shopId, katalog(x), volby));
  const verze = async (shopId) => Number((await sql`SELECT verze FROM sortiment_eshopu WHERE shop_id = ${shopId}`)[0].verze);
  // Bez neúspěchů: ty sem může zapsat souběžný test denního importu (sortiment-p5), tik bere všechny e-shopy.
  const udalosti = (shopId) => sql`
    SELECT druh, text FROM sortiment_udalosti
     WHERE shop_id = ${shopId} AND detail->>'ok' IS DISTINCT FROM 'false' ORDER BY id`;

  before(() => { sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} }); });
  after(async () => {
    if (!sql) return;
    if (shopy.length) await sql`DELETE FROM shops WHERE id = ANY(${shopy})`;
    await sql.end();
  });

  test('jen sortiment Dílny: Toneráčku ani e-shopu bez sortimentu nic nezapíše', async () => {
    const [bez] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`vh-bez-${r}`}, ${`Vlna-Hep bez ${r}`}, 'https://vh.example.invalid', FALSE) RETURNING id`;
    const [ton] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`vh-ton-${r}`}, ${`Vlna-Hep Toneráček ${r}`}, 'https://vh.example.invalid', FALSE) RETURNING id`;
    shopy.push(bez.id, ton.id);
    await vlozSortiment(sql, ton.id, 'toneracek');
    for (const { id } of [bez, ton]) {
      await assert.rejects(zapis(id, xml), (e) => e instanceof ChybaImportu && /nevede sortiment Dílny/.test(e.message));
    }
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM sortiment_zaznamy WHERE shop_id = ANY(${[bez.id, ton.id]})`;
    assert.equal(n, 0);
  });

  test('založí, ověří a zvýší verzi; opakovaný běh nic nezmění', async () => {
    const shopId = await dilna();
    const plan = await zapis(shopId, xml);
    assert.equal(plan.zalozit.length, 6, 'značka, 2 materiály, produkt a 2 varianty');
    assert.equal(await verze(shopId), 2);
    const tabulky = await sortimentPodleTabulekDilny(sql, shopId);
    const v = tabulky.varianty.find((z) => z.pole.kodDodavatele === 'NEPAL6002');
    assert.deepEqual([v.pole.sku, v.pole.cena, v.pole.skladDodavatele, v.pole.produkt], ['VH-NEPAL6002', undefined, 10, [tabulky.produkty[0].id]]);
    assert.deepEqual(tabulky.kategorie.map((z) => z.poradi), [1, 2], 'existující pořadí zůstane');
    assert.deepEqual(tabulky.varianty.map((z) => z.poradi), [1, 2], 'nové na konec tabulky');

    const znovu = await zapis(shopId, xml);
    assert.equal(znovu.zalozit.length + znovu.upravit.length, 0);
    assert.equal(await verze(shopId), 2, 'beze změny verze stojí');
    assert.deepEqual((await udalosti(shopId)).map((u) => u.text), ['Import Vlna-Hep: založeno 6, upraveno 0, vyřazeno 0', 'Import Vlna-Hep: založeno 0, upraveno 0, vyřazeno 0']);
  });

  test('ceny se slevou uložené na desetníky se zapíšou na haléře, prodejní cena zůstane a druhý běh nic nemění', async () => {
    const shopId = await dilna();
    await zapis(shopId, xml);
    await sql`UPDATE sortiment_zaznamy SET pole = pole || '{"slevaDodavatele": 20}'::jsonb WHERE shop_id = ${shopId} AND tabulka = 'produkty'`;
    await sql`UPDATE sortiment_zaznamy SET pole = pole || '{"nakupCenaDph": 29, "cena": 79}'::jsonb || jsonb_build_object('nakupCena', 29 / 1.21::float8, 'prodejCenaBezDph', 79 / 1.21::float8)
               WHERE shop_id = ${shopId} AND tabulka = 'varianty'`;
    const pred = await verze(shopId);
    const plan = await zapis(shopId, xml);
    assert.deepEqual(plan.upravit.map((u) => [u.tabulka, u.pole]), [['varianty', { nakupCenaDph: 29.04, nakupCena: 29.04 / 1.21 }], ['varianty', { nakupCenaDph: 29.04, nakupCena: 29.04 / 1.21 }]]);
    const { varianty } = await sortimentPodleTabulekDilny(sql, shopId);
    assert.deepEqual(varianty.map((v) => [v.pole.nakupCenaDph, v.pole.nakupCena, v.pole.cena]), [[29.04, 29.04 / 1.21, 79], [29.04, 29.04 / 1.21, 79]]);
    assert.equal(await verze(shopId), pred + 1);
    const znovu = await zapis(shopId, xml);
    assert.equal(znovu.zalozit.length + znovu.upravit.length, 0);
    assert.equal(await verze(shopId), pred + 1);
  });

  test('změna feedu přepíše jen pole feedu, ruční údaje v záznamu zůstanou', async () => {
    const shopId = await dilna();
    await zapis(shopId, xml);
    await sql`UPDATE sortiment_zaznamy SET pole = pole || '{"skladem": 4, "nazev": "Ruční", "cena": 55}'::jsonb || jsonb_build_object('prodejCenaBezDph', 55 / 1.21::float8) WHERE shop_id = ${shopId} AND pole->>'kodDodavatele' = 'NEPAL6002'`;
    const plan = await zapis(shopId, feed(polozkaXml('NEPAL6002', 'Nepál 6002', 25), polozkaXml('NEPAL6019', 'Nepál 6019', 0)));
    assert.deepEqual(plan.upravit.map((u) => u.pole), [{ skladDodavatele: 25 }]);
    const [v] = await sql`SELECT pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND pole->>'kodDodavatele' = 'NEPAL6002'`;
    assert.deepEqual([v.pole.skladDodavatele, v.pole.skladem, v.pole.nazev, v.pole.cena], [25, 4, 'Ruční', 55]);
    assert.equal(await verze(shopId), 3);
  });

  test('partnerské slevy se vyplní jednou, vyplněná se nepřepíše', async () => {
    const shopId = await dilna();
    const P = 'recPRODUKTNEPAL01';
    await sql`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole, poradi) VALUES
      (${shopId}, ${P}, 'produkty', ${JSON.stringify({ nazev: 'Nepál', skupinaDodavatele: '305 NEPAL' })}::text::jsonb, 1),
      (${shopId}, 'recVARIANTA000001', 'varianty', ${JSON.stringify({ sku: 'VH-NEPAL6002', kodDodavatele: 'NEPAL6002', nakupCenaDph: 29.04, produkt: [P] })}::text::jsonb, 1),
      (${shopId}, 'recVARIANTA000002', 'varianty', ${JSON.stringify({ sku: 'VH-NEPAL6019', kodDodavatele: 'NEPAL6019', nakupCenaDph: 29.04, produkt: [P] })}::text::jsonb, 2)`;
    const vyplnit = () => sql.begin(async (tx) => zapisSlevy(tx, shopId, odvodSlevy(katalog(xml), await sortimentPodleTabulekDilny(tx, shopId))));
    assert.equal(await vyplnit(), 1);
    const [p] = await sql`SELECT pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ${P}`;
    assert.deepEqual([p.pole.slevaDodavatele, p.pole.nazev], [20, 'Nepál']);
    assert.equal(await verze(shopId), 2);
    assert.equal(await vyplnit(), 0, 'vyplněnou nepřepíše');
    assert.equal(await verze(shopId), 2);
    assert.deepEqual((await udalosti(shopId)).map((u) => [u.druh, u.text]), [['uprava', 'Partnerské slevy z ceníku Vlna-Hep: vyplněno 1 produktů']]);
  });

  test('nad stropem a s blokující chybou se nezapíše nic', async () => {
    const shopId = await dilna();
    await assert.rejects(zapis(shopId, xml, { strop: 3 }), /strop je 3/);
    const jinySku = await dilna();
    await sql`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole) VALUES (${jinySku}, 'recJINEZBOZI00000', 'varianty', '{"sku":"VH-NEPAL6002"}')`;
    await assert.rejects(zapis(jinySku, xml), /VH-NEPAL6002/);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM sortiment_zaznamy WHERE shop_id = ANY(${[shopId, jinySku]})`;
    assert.equal(n, 5, 'jen výchozí kategorie a cizí varianta');
    assert.equal(await verze(shopId), 1);
  });
});
