// Jednotkový test automatické expedice do skladu – běží bez databáze i serveru:
//
//   node --test test/expedice.test.js
//
// Hlídá tři věci, na kterých stojí celý automat: že se číslo zásilky ve všech
// zápisech sloučí na jeden klíč, že řádek pro sklad má přesně dohodnutý tvar
// „kód - 2x - název", a že se okno i obnova po restartu rozhodují správně
// (pátek večer → pondělí, odeslaný e-mail se nikdy neposílá podruhé), a to
// i podle kadence e-shopu (Dílna ve středu a v neděli v 19:00).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  VYCHOZI_KADENCE, formatujCisloZasilky, jeMultipack, jePseudoPolozka, jeVOkne, kadenceEshopu,
  kadenceZFormulare, normalizujCisloZasilky, popisKadence, prazskyCas, pristiExpedice, radekPolozky,
  rozhodniBeh, seskupPodleZasilek, sestavEmail, zasilkyPlural,
} from '../src/expedice.js';

describe('číslo zásilky', () => {
  test('různé zápisy téhož čísla dají jeden klíč', () => {
    for (const zapis of ['Z 864 684', 'Z864684', ' z864684 ', '864684', '864 684']) {
      assert.equal(normalizujCisloZasilky(zapis), 'Z864684', `zápis ${zapis}`);
    }
  });

  test('volný text z Airtable není číslo zásilky', () => {
    // Historické objednávky mají v tracking_number, co kdo napsal rukou.
    for (const nesmysl of ['', null, undefined, 'ručně', 'předáno osobně', 'Z12345']) {
      assert.equal(normalizujCisloZasilky(nesmysl), '', `hodnota ${nesmysl}`);
    }
  });

  test('zobrazení po trojicích zleva, osamocená číslice se přilepí', () => {
    assert.equal(formatujCisloZasilky('Z864684'), 'Z 864 684');
    assert.equal(formatujCisloZasilky('Z1234567890'), 'Z 123 456 7890');
    assert.equal(formatujCisloZasilky('Z12345678'), 'Z 123 456 78');
    // Idempotence: už naformátované číslo projde beze změny
    assert.equal(formatujCisloZasilky('Z 864 684'), 'Z 864 684');
    assert.equal(formatujCisloZasilky(''), '');
  });
});

describe('položky objednávky', () => {
  test('dopočtené řádky e-shopu se do skladu neposílají', () => {
    for (const sku of ['SLEVA-REG', 'DOPRAVA', 'DOBIRKA', 'PRACE', ' prace ']) {
      assert.equal(jePseudoPolozka(sku), true, sku);
    }
    assert.equal(jePseudoPolozka('T03065'), false);
    assert.equal(jePseudoPolozka(''), false);
  });

  test('multipack se pozná podle prefixu', () => {
    // V katalogu jsou obě řady: MC pro inkousty, MT pro tonery.
    assert.equal(jeMultipack('MT0603'), true);
    assert.equal(jeMultipack('MC0319'), true);
    assert.equal(jeMultipack('T03065'), false);
    assert.equal(jeMultipack('C05142'), false);
    assert.equal(jeMultipack(''), false);
  });

  test('řádek má přesně dohodnutý tvar', () => {
    const r = radekPolozky({ supplier_code: '11208', quantity: 2, name: 'Canon CRG-737' });
    assert.equal(r.text, '11208 - 2x - Canon CRG-737');
    assert.equal(r.varovani, null);
  });

  test('bez kódu dodavatele se tiskne SKU a řádek si nese varování', () => {
    const r = radekPolozky({ supplier_code: '', sku: 'T03065', quantity: 1, name: 'Canon CRG-737' });
    assert.equal(r.text, 'T03065 - 1x - Canon CRG-737');
    assert.equal(r.varovani, 'chybí kód dodavatele');
  });

  test('multipack a prázdná položka se nerozbijí', () => {
    assert.equal(radekPolozky({ supplier_code: '', sku: 'MT0603', quantity: 1, name: 'Sada' }).varovani,
      'multipack, chybí kód dodavatele');
    assert.equal(radekPolozky({ supplier_code: '10952', sku: 'MT0603', quantity: 1, name: 'Sada' }).varovani,
      'multipack');
    // Objednávky přenesené z Airtable mají prázdné sku i cenu
    assert.equal(radekPolozky({ sku: '', name: 'Toner', quantity: 1 }).text, '? - 1x - Toner');
  });
});

describe('seskupení podle zásilek', () => {
  const objednavky = [
    { id: 'o1', order_number: '10234', tracking_number: 'Z 864 684' },
    { id: 'o2', order_number: '10235', tracking_number: 'Z864684' },
    { id: 'o3', order_number: '10236', tracking_number: 'ručně' },
  ];
  const polozky = new Map([
    ['o1', [{ supplier_code: '11208', sku: 'T1', name: 'Canon CRG-737', quantity: 2 },
            { supplier_code: '', sku: 'DOPRAVA', name: 'Doprava', quantity: 1 }]],
    ['o2', [{ supplier_code: '13409', sku: 'T2', name: 'HP 278', quantity: 1 }]],
    ['o3', [{ supplier_code: '99999', sku: 'T3', name: 'Nikdy', quantity: 1 }]],
  ]);

  test('stejná zásilka ve dvou zápisech je jeden nadpis', () => {
    const skupiny = seskupPodleZasilek(objednavky, polozky);
    assert.equal(skupiny.length, 1);
    assert.equal(skupiny[0].zobrazeni, 'Z 864 684');
    assert.deepEqual(skupiny[0].orderNumbers, ['10234', '10235']);
  });

  test('doprava se nevychystává, pořadí položek zůstává', () => {
    const [skupina] = seskupPodleZasilek(objednavky, polozky);
    assert.deepEqual(skupina.radky.map(r => r.text),
      ['11208 - 2x - Canon CRG-737', '13409 - 1x - HP 278']);
  });
});

describe('pražský čas a okno odeslání', () => {
  // Fixní okamžiky v UTC – test nesmí záviset na TZ stroje ani kontejneru.
  test('letní čas: 04:59 UTC je v Praze 06:59', () => {
    const c = prazskyCas(new Date('2026-09-04T04:59:00Z'));
    assert.deepEqual([c.datum, c.den, c.hodina], ['2026-09-04', 5, 6]);
  });

  test('letní čas: 05:00 UTC je v Praze 07:00', () => {
    assert.equal(prazskyCas(new Date('2026-09-04T05:00:00Z')).hodina, 7);
  });

  test('zimní čas: 06:00 UTC je v Praze 07:00', () => {
    assert.equal(prazskyCas(new Date('2026-12-04T06:00:00Z')).hodina, 7);
  });

  test('po půlnoci pražského času už platí další den', () => {
    assert.equal(prazskyCas(new Date('2026-09-04T22:30:00Z')).datum, '2026-09-05');
  });

  test('víkend oknem neprojde, takže pátek jde až v pondělí', () => {
    assert.equal(jeVOkne(prazskyCas(new Date('2026-09-05T08:00:00Z'))), false); // sobota
    assert.equal(jeVOkne(prazskyCas(new Date('2026-09-06T08:00:00Z'))), false); // neděle
    assert.equal(jeVOkne(prazskyCas(new Date('2026-09-07T05:00:00Z'))), true);  // pondělí 07:00
  });

  test('okno nemá horní hranici – po výpadku se pošle i odpoledne', () => {
    assert.equal(jeVOkne({ den: 1, hodina: 5 }), false);
    assert.equal(jeVOkne({ den: 1, hodina: 6 }), true);
    assert.equal(jeVOkne({ den: 5, hodina: 15 }), true);
  });
});

describe('kadence e-shopu', () => {
  // Dílna Vlněnka podle zadání: středa a neděle v 19:00. Řádek tak, jak ho
  // vrací postgres.js (SMALLINT[] jako čísla, TIME jako „19:00:00“).
  const dilna = kadenceEshopu({ warehouse_dispatch_days: [7, 3], warehouse_dispatch_time: '19:00:00' });

  test('řádek e-shopu: dny seřazené, čas bez sekund; bez sloupců výchozí kadence', () => {
    assert.deepEqual(dilna, { dny: [3, 7], cas: '19:00' });
    assert.deepEqual(kadenceEshopu({}), { dny: [1, 2, 3, 4, 5], cas: '06:00' });
    assert.deepEqual(kadenceEshopu({ warehouse_dispatch_days: [], warehouse_dispatch_time: '06:00:00' }).dny, [],
      'prázdné pole je „jen ručně“, ne výchozí kadence');
  });

  test('výchozí kadence je dosavadní chování: všední dny v 6:00', () => {
    assert.deepEqual([...VYCHOZI_KADENCE.dny], [1, 2, 3, 4, 5]);
    assert.equal(VYCHOZI_KADENCE.cas, '06:00');
  });

  test('okno: jen ve zvolené dny a od zvoleného času, i s minutami', () => {
    // 2. 12. 2026 je středa, zimní čas (UTC+1).
    assert.equal(jeVOkne(prazskyCas(new Date('2026-12-02T17:59:00Z')), dilna), false, 'středa 18:59');
    assert.equal(jeVOkne(prazskyCas(new Date('2026-12-02T18:00:00Z')), dilna), true, 'středa 19:00');
    assert.equal(jeVOkne(prazskyCas(new Date('2026-12-02T23:30:00Z')), dilna), false, 'po půlnoci je čtvrtek');
    assert.equal(jeVOkne(prazskyCas(new Date('2026-12-02T22:30:00Z')), dilna), true, 'středa 23:30 – bez horní hranice');
    assert.equal(jeVOkne(prazskyCas(new Date('2026-12-06T18:05:00Z')), dilna), true, 'neděle 19:05');
    assert.equal(jeVOkne(prazskyCas(new Date('2026-12-04T18:05:00Z')), dilna), false, 'pátek ne');
    assert.equal(jeVOkne({ den: 1, hodina: 6, minuta: 29 }, { dny: [1], cas: '06:30' }), false);
    assert.equal(jeVOkne({ den: 1, hodina: 6, minuta: 30 }, { dny: [1], cas: '06:30' }), true);
  });

  test('bez dnů automat neposílá nikdy', () => {
    for (let den = 1; den <= 7; den++) assert.equal(jeVOkne({ den, hodina: 23, minuta: 59 }, { dny: [], cas: '00:00' }), false);
  });

  test('popis řečí obsluhy', () => {
    assert.equal(popisKadence(VYCHOZI_KADENCE), 've všední dny v 6:00');
    assert.equal(popisKadence(dilna), 've středu a v neděli v 19:00');
    assert.equal(popisKadence({ dny: [1, 2, 3, 4, 5, 6, 7], cas: '07:30' }), 'každý den v 7:30');
    assert.equal(popisKadence({ dny: [1, 3, 5], cas: '06:00' }), 'v pondělí, ve středu a v pátek v 6:00');
    assert.equal(popisKadence({ dny: [4], cas: '12:00' }), 've čtvrtek v 12:00');
    assert.equal(popisKadence({ dny: [], cas: '06:00' }), 'jen ručně, automat neposílá');
  });

  test('příští termín: dnešek s uplynulým časem se přeskočí', () => {
    assert.equal(pristiExpedice(dilna, new Date('2026-12-02T17:59:00Z')), 'st 2. 12. v 19:00');
    assert.equal(pristiExpedice(dilna, new Date('2026-12-02T18:01:00Z')), 'ne 6. 12. v 19:00');
    // Pátek po šesté → pondělí, přes konec měsíce i roku.
    assert.equal(pristiExpedice(VYCHOZI_KADENCE, new Date('2026-12-04T06:00:00Z')), 'po 7. 12. v 6:00');
    assert.equal(pristiExpedice(VYCHOZI_KADENCE, new Date('2026-12-31T12:00:00Z')), 'pá 1. 1. v 6:00');
    assert.equal(pristiExpedice({ dny: [3], cas: '06:00' }, new Date('2026-12-02T12:00:00Z')), 'st 9. 12. v 6:00',
      'jediný den v týdnu, dnešní čas minul → za týden');
    assert.equal(pristiExpedice({ dny: [], cas: '06:00' }), null);
  });

  test('formulář: dny 1–7 bez duplicit, čas HH:MM, jinak null', () => {
    assert.deepEqual(kadenceZFormulare({ dny: ['7', '3', '3', '9', 'x'], cas: '19:00' }), { dny: [3, 7], cas: '19:00' });
    assert.deepEqual(kadenceZFormulare({ dny: '5', cas: '6:05' }), { dny: [5], cas: '06:05' }, 'jeden den přijde jako řetězec');
    assert.deepEqual(kadenceZFormulare({ dny: undefined, cas: '06:00' }), { dny: [], cas: '06:00' }, 'nic nezaškrtnuto');
    assert.equal(kadenceZFormulare({ dny: ['1'], cas: '24:00' }), null);
    assert.equal(kadenceZFormulare({ dny: ['1'], cas: '' }), null);
  });
});

describe('rozhodnutí o běhu', () => {
  const now = new Date('2026-09-07T07:00:00Z');
  const pred = (minut) => new Date(now.getTime() - minut * 60_000);

  test('dnes ještě neběželo → založit', () => {
    assert.equal(rozhodniBeh({ dnesni: null, now }).akce, 'zalozit');
  });

  test('doběhlý den se neopakuje', () => {
    for (const status of ['odeslano', 'prazdno']) {
      assert.equal(rozhodniBeh({ dnesni: { status, started_at: pred(60) }, now }).akce, 'nic');
    }
  });

  test('rozběhnutý běh se nechá být', () => {
    assert.equal(rozhodniBeh({ dnesni: { status: 'probiha', started_at: pred(5) }, now }).akce, 'nic');
    assert.equal(rozhodniBeh({ dnesni: { status: 'probiha', started_at: pred(99) }, now, bezi: true }).akce, 'nic');
  });

  test('zamrzlý běh s odeslaným e-mailem se jen dopíše, neposílá podruhé', () => {
    const dnesni = { status: 'probiha', started_at: pred(31), email_sent_at: pred(30) };
    assert.equal(rozhodniBeh({ dnesni, now }).akce, 'dokoncit');
  });

  test('zamrzlý běh bez e-mailu je chyba k zopakování', () => {
    const dnesni = { status: 'probiha', started_at: pred(31), email_sent_at: null };
    const { akce, duvod } = rozhodniBeh({ dnesni, now });
    assert.equal(akce, 'oznacit-chybu');
    assert.match(duvod, /restart/i);
  });

  test('backoff se prodlužuje s každým pokusem', () => {
    assert.equal(rozhodniBeh({ dnesni: { status: 'chyba', attempt: 1, started_at: pred(9) }, now }).akce, 'nic');
    assert.equal(rozhodniBeh({ dnesni: { status: 'chyba', attempt: 1, started_at: pred(11) }, now }).akce, 'opakovat');
    assert.equal(rozhodniBeh({ dnesni: { status: 'chyba', attempt: 3, started_at: pred(25) }, now }).akce, 'nic');
    assert.equal(rozhodniBeh({ dnesni: { status: 'chyba', attempt: 3, started_at: pred(31) }, now }).akce, 'opakovat');
  });

  test('po šesti pokusech si běh řekne o obsluhu', () => {
    assert.equal(rozhodniBeh({ dnesni: { status: 'chyba', attempt: 6, started_at: pred(999) }, now }).akce, 'nic');
  });
});

describe('e-mail skladu', () => {
  const skupiny = [{
    norm: 'Z864684', zobrazeni: 'Z 864 684', orderNumbers: ['10234'],
    radky: [
      radekPolozky({ supplier_code: '11208', quantity: 2, name: 'Canon CRG-737' }),
      radekPolozky({ supplier_code: '13409', quantity: 1, name: 'HP 278' }),
    ],
  }];

  test('nadpisem je tučné číslo zásilky, pod ním řádky položek', () => {
    const { html } = sestavEmail({
      shopName: 'Toneráček', obdobiOd: null,
      obdobiDo: new Date('2026-09-07T05:00:00Z'), skupiny,
    });
    assert.match(html, /<strong>Z 864 684<\/strong>/);
    const nadpis = html.indexOf('Z 864 684');
    const radek  = html.indexOf('11208 - 2x - Canon CRG-737');
    assert.ok(nadpis > -1 && radek > nadpis, 'nadpis musí být před položkami');
    assert.match(html, /13409 - 1x - HP 278/);
  });

  test('název položky se escapuje', () => {
    const s = [{ ...skupiny[0], radky: [radekPolozky({ supplier_code: '1', quantity: 1, name: 'HP <A&B>' })] }];
    const { html } = sestavEmail({ shopName: 'T', obdobiDo: new Date('2026-09-07T05:00:00Z'), skupiny: s });
    assert.match(html, /HP &lt;A&amp;B&gt;/);
    assert.doesNotMatch(html, /HP <A/);
  });

  test('předmět nese počet zásilek ve správném pádu', () => {
    const predmet = (n) => sestavEmail({
      shopName: 'Toneráček', obdobiDo: new Date('2026-09-07T05:00:00Z'),
      skupiny: Array.from({ length: n }, () => ({ ...skupiny[0], radky: [] })),
    }).subject;
    assert.match(predmet(1), /1 zásilka/);
    assert.match(predmet(3), /3 zásilky/);
    assert.match(predmet(7), /7 zásilek/);
    assert.equal(zasilkyPlural(0), 'zásilek');
  });

  test('období se uvede, jen když je odkud počítat', () => {
    const s = { shopName: 'T', obdobiDo: new Date('2026-09-07T05:00:00Z'), skupiny };
    assert.match(sestavEmail({ ...s, obdobiOd: new Date('2026-09-04T05:01:00Z') }).html, /za období od/);
    assert.doesNotMatch(sestavEmail({ ...s, obdobiOd: null }).html, /za období od/);
  });

  test('objednávka bez položek se v e-mailu přizná, místo aby zmizela', () => {
    const s = [{ ...skupiny[0], radky: [] }];
    const { html } = sestavEmail({ shopName: 'T', obdobiDo: new Date('2026-09-07T05:00:00Z'), skupiny: s });
    assert.match(html, /bez položek/);
  });
});
