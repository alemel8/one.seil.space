// Jednotkový test generátoru POHODA XML – běží bez databáze i serveru:
//
//   node --test test/pohoda.test.js
//
// Hlídá připomínky účetní ze srpna 2026: doklad placený kartou nesmí spadnout
// do pokladny a u reprezentace se nesmí uplatnit odpočet DPH. A nálezy z kontroly
// účetní jednotky z prosince 2026: součty dokladu, předkontace podle agendy,
// variabilní symboly a Vyměření DPH.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildPohodaXml } from '../src/pohoda.js';
import {
  cleneni, isCashReceipt, isVatDeductible, nastaveniPohody, odchylkaSazby, parSymbol, poznamkaDokladu, receiptAgenda, rozpad, stredisko, varSymbol,
} from '../src/pohoda-uctovani.js';

const uctenka = (over = {}) => ({
  _type: 'receipt', id: 1, number: '2026001234', vendor: 'Kavárna s.r.o.', vendor_ico: '12345678',
  amount: 100, vat_amount: 21, total_amount: 121, currency: 'CZK',
  receipt_date: '2026-08-01', category: 'Provoz', ...over,
});

const faktura = (over = {}) => ({
  id: 'ab12cd', type: 'received', number: 'FV-2026/0042', supplier: 'Dodavatel a.s.',
  supplier_ico: '87654321', supplier_dic: 'CZ87654321', amount: 2000, vat_amount: 420,
  total_amount: 2420, currency: 'CZK', issue_date: '2026-08-03', due_date: '2026-08-17', ...over,
});

// <typ:priceNone>121.00</typ:priceNone> → 121
const cislo = (xml, tag) => {
  const m = xml.match(new RegExp(`<typ:${tag}>([-\\d.]+)</typ:${tag}>`));
  return m ? Number(m[1]) : null;
};
// Obsah prvního výskytu značky, např. <inv:accounting>…</inv:accounting>, a zkratka v něm.
const blok = (xml, tag) => xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? null;
const zkratka = (xml, tag) => blok(xml, tag)?.match(/^\s*<typ:ids>([^<]*)<\/typ:ids>\s*$/)?.[1] ?? null;

describe('účtenka podle formy úhrady', () => {
  test('hotovost jde do pokladny jako výdajový doklad', () => {
    const xml = buildPohodaXml([uctenka()], { ico: '04245610', cashAccount: 'Pokladna hlavní' });
    assert.match(xml, /<vou:voucherType>expense<\/vou:voucherType>/);
    assert.match(xml, /<typ:ids>Pokladna hlavní<\/typ:ids>/);
    assert.doesNotMatch(xml, /commitment/);
    // Evidenční číslo přiděluje POHODA z řady pokladny, číslo paragonu jde vedle
    assert.doesNotMatch(xml, /<vou:number>/);
    assert.match(xml, /<vou:originalDocument>2026001234<\/vou:originalDocument>/);
  });

  test('karta jde do ostatních závazků, ne do pokladny', () => {
    const xml = buildPohodaXml([uctenka({ payment_method: 'Karta' })], { ico: '04245610' });
    assert.match(xml, /<inv:invoiceType>commitment<\/inv:invoiceType>/);
    assert.match(xml, /<typ:paymentType>creditcard<\/typ:paymentType>/);
    assert.doesNotMatch(xml, /vou:voucher/);
  });

  test('převodem jde také mimo pokladnu, ale příkazem', () => {
    const xml = buildPohodaXml([uctenka({ payment_method: 'Převodem' })], { ico: '04245610' });
    assert.match(xml, /<inv:invoiceType>commitment<\/inv:invoiceType>/);
    assert.match(xml, /<typ:paymentType>draft<\/typ:paymentType>/);
  });

  test('agenda se dá zjistit i mimo generátor (pro seznam a filtry)', () => {
    assert.equal(isCashReceipt(uctenka()), true);
    assert.equal(receiptAgenda(uctenka()), 'Pokladna');
    assert.equal(receiptAgenda(uctenka({ payment_method: 'Karta' })), 'Ostatní závazky');
  });
});

describe('předkontace účtenky podle kategorie', () => {
  const nastaveni = { predkontace: '12Pv', predkontaceReceived: '7Fp', uctenky: { PHM: { zavazek: 'PHM', pokladna: '10Pv' }, Reprezentace: { zavazek: 'REPRE' } } };
  const pk = (over) => {
    const xml = buildPohodaXml([uctenka(over)], nastaveni);
    return zkratka(xml, 'inv:accounting') ?? zkratka(xml, 'vou:accounting');
  };

  test('zkratka platí jen ve své agendě, v Pokladně má palivo jinou', () => {
    assert.equal(pk({ category: 'PHM', payment_method: 'Karta' }), 'PHM');
    assert.equal(pk({ category: 'PHM' }), '10Pv');
    assert.equal(pk({ category: 'PHM', account_debit: '11x' }), '11x', 'zkratka z dokladu má přednost');
  });

  test('bez zkratky u kategorie: pokladna má výchozí, závazek nic, zkratka přijatých faktur tam neplatí', () => {
    assert.equal(pk({}), '12Pv');
    assert.equal(pk({ payment_method: 'Karta' }), null);
    assert.equal(pk({ category: 'Reprezentace', vat_deductible: false }), null, 'výchozí pokladny je s odpočtem');
  });
});

describe('doklad bez nároku na odpočet DPH (reprezentace)', () => {
  test('celá částka jde do nákladů a DPH se neodečítá', () => {
    const xml = buildPohodaXml([uctenka({ vat_deductible: false })], { ico: '04245610' });
    assert.equal(cislo(xml, 'priceNone'), 121);           // základ i DPH v nákladech
    assert.doesNotMatch(xml, /priceHigh/);                // žádný rozpad sazby
    assert.equal(zkratka(xml, 'vou:classificationVAT'), 'bez'); // do přiznání DPH nevstupuje
    assert.doesNotMatch(xml, /<vou:dateTax>/);            // bez data zdanitelného plnění
  });

  test('platí i pro účtenku placenou kartou', () => {
    const xml = buildPohodaXml([uctenka({ payment_method: 'Karta', vat_deductible: false })], {});
    assert.equal(cislo(xml, 'priceNone'), 121);
    assert.equal(zkratka(xml, 'inv:classificationVAT'), 'bez');
    assert.doesNotMatch(xml, /<inv:dateTax>|<inv:dateKHDPH>/);
  });

  test('platí i pro přijatou fakturu, i když má dodavatel jinak PD', () => {
    const xml = buildPohodaXml([faktura({ vat_deductible: false, _vzor: { predkontace: '11Fp', cleneni: 'PD' } })], {});
    assert.equal(cislo(xml, 'priceNone'), 2420);
    assert.equal(zkratka(xml, 'inv:classificationVAT'), 'bez');
    assert.doesNotMatch(xml, /priceHighVAT/);
  });

  test('s nárokem na odpočet zůstává rozpad podle sazby', () => {
    const xml = buildPohodaXml([uctenka()], {});
    assert.equal(cislo(xml, 'priceHigh'), 100);
    assert.equal(cislo(xml, 'priceHighVAT'), 21);
    assert.equal(zkratka(xml, 'vou:classificationVAT'), 'PDzjed');
    assert.equal(cleneni(uctenka({ amount: 10000, vat_amount: 2100, total_amount: 12100 })), 'PD', 'nad 10 000 Kč zjednodušený doklad není');
    assert.equal(isVatDeductible(uctenka()), true);
  });
});

describe('přijatá faktura', () => {
  test('evidenční číslo si přiděluje POHODA, dodavatelovo jde do pole Doklad', () => {
    const xml = buildPohodaXml([faktura()], { ico: '04245610' });
    assert.doesNotMatch(xml, /numberRequested/);
    assert.match(xml, /<inv:originalDocument>FV-2026\/0042<\/inv:originalDocument>/);
    assert.match(xml, /<inv:symVar>20260042<\/inv:symVar>/);   // VS jen z číslic
  });

  test('nese adresu dodavatele včetně DIČ a data účetního případu', () => {
    const xml = buildPohodaXml([faktura({
      supplier_address: 'Dlouhá 1', supplier_city: 'Praha', supplier_zip: '11000',
    })], {});
    assert.match(xml, /<typ:dic>CZ87654321<\/typ:dic>/);
    assert.match(xml, /<typ:street>Dlouhá 1<\/typ:street>/);
    assert.match(xml, /<inv:dateAccounting>2026-08-03<\/inv:dateAccounting>/);
    assert.match(xml, /<inv:dateDue>2026-08-17<\/inv:dateDue>/);
  });

  test('účetní případ je v den plnění, u objednávky placené předem v den vystavení', () => {
    const naPrelomu = { issue_date: '2027-01-04', taxable_date: '2026-12-30' };
    const vydana = { type: 'issued', client_name: 'Jana Testová', ...naPrelomu };
    for (const [over, den] of [[naPrelomu, '2026-12-30'], [vydana, '2026-12-30'],
      [{ ...vydana, _objednavka: { cislo: '1', dobirka: true } }, '2026-12-30'], [{ ...vydana, _objednavka: { cislo: '1', dobirka: false } }, '2027-01-04']]) {
      const xml = buildPohodaXml([faktura(over)], {});
      assert.match(xml, new RegExp(`<inv:date>2027-01-04<[\\s\\S]*<inv:dateTax>2026-12-30<[\\s\\S]*<inv:dateAccounting>${den}<`), JSON.stringify(over));
    }
  });

  test('údaje pro kontrolní hlášení: DIČ, IČO, číslo a datum dodavatele', () => {
    const xml = buildPohodaXml([faktura({ number: 'PF1', supplier_number: '5302229365', taxable_date: '2026-07-31' })], {});
    for (const x of [/<inv:originalDocument>5302229365</, /<inv:dateKHDPH>2026-07-31</, /<typ:ico>87654321</, /<typ:dic>CZ87654321</]) assert.match(xml, x);
    const nakup = { vendor_dic: 'CZ12345678', amount: 10000, vat_amount: 2100, total_amount: 12100 };
    for (const [over, ns] of [[{ payment_method: 'Karta' }, 'inv'], [{}, 'vou']]) {
      const doklad = buildPohodaXml([uctenka({ ...nakup, ...over })], {});
      for (const x of [/<typ:ico>12345678</, /<typ:dic>CZ12345678</, new RegExp(`<${ns}:dateKHDPH>2026-08-01<`)]) assert.match(doklad, x, ns);
    }
  });

  test('sazba 12 % jde do snížené, dvě sazby každá do svého pole', () => {
    const ubytovani = buildPohodaXml([faktura({ amount: 1000, vat_amount: 120, total_amount: 1120 })], {});
    assert.deepEqual(['priceLow', 'priceLowVAT', 'priceHigh', 'priceNone'].map((t) => cislo(ubytovani, t)), [1000, 120, null, null]);
    const obe = buildPohodaXml([faktura({ amount: 1100, vat_amount: 141, total_amount: 1241, _items: [{ vat_rate: 12, amount: 1000, vat_amount: 120 }, { vat_rate: 21, amount: 100, vat_amount: 21 }] })], {});
    assert.deepEqual(['priceLow', 'priceLowVAT', 'priceHigh', 'priceHighVAT', 'priceNone'].map((t) => cislo(obe, t)), [1000, 120, 100, 21, null]);
  });

  test('do kontrolního hlášení jde DUZP dodavatele, bez DPH žádné', () => {
    assert.match(buildPohodaXml([faktura({ taxable_date: '2026-07-31' })], {}), /<inv:dateKHDPH>2026-07-31</);
    assert.doesNotMatch(buildPohodaXml([faktura({ amount: 2420, vat_amount: 0 })], {}), /dateKHDPH/);
  });

  test('tuzemsko se neposílá, cizí země ano', () => {
    assert.doesNotMatch(buildPohodaXml([faktura({ supplier_country: 'Česká republika' })], {}), /typ:country/);
    assert.match(buildPohodaXml([faktura({ supplier_country: 'Slovensko' })], {}), /<typ:ids>SK<\/typ:ids>/);
  });

  test('předkontace z nastavení se použije, když ji doklad nemá', () => {
    assert.match(buildPohodaXml([faktura()], { predkontaceReceived: '1Pf' }), /<typ:ids>1Pf<\/typ:ids>/);
    assert.match(buildPohodaXml([faktura({ account_debit: '518' })], { predkontaceReceived: '1Pf' }), /<typ:ids>1Pf<\/typ:ids>/, 'číslo účtu není zkratka');
  });

  test('doklad jde bez položek, částky podle sazeb dají celkovou částku i se zbytkem mimo DPH', () => {
    const xml = buildPohodaXml([faktura()], {});
    assert.doesNotMatch(xml, /invoiceDetail|priceNone/);
    assert.equal(cislo(xml, 'priceHigh') + cislo(xml, 'priceHighVAT'), 2420);
    // O2: na faktuře jsou kromě služeb i platby mobilem, ze kterých DPH není.
    const sPlatbou = buildPohodaXml([faktura({ total_amount: 2489 })], {});
    assert.deepEqual(['priceNone', 'priceHigh', 'priceHighVAT'].map((t) => cislo(sPlatbou, t)), [69, 2000, 420]);
  });

  test('variabilní symbol: platba z banky, číslo dodavatele, jinak náhradní z interního čísla', () => {
    const d = faktura({ internal_number: 'PF26-0181' });
    assert.equal(varSymbol({ ...d, _vs_platby: '8026033108' }), '8026033108', 'WEDOS se platí pod číslem zálohy');
    assert.equal(varSymbol({ ...d, _vs_platby: '2143' }), '20260042', 'konec čísla karty symbol není');
    assert.equal(varSymbol({ ...d, supplier_number: '1260002274' }), '1260002274');
    for (const [over, proc] of [[{ number: 'B2' }, 'málo číslic'], [{ number: 'JLYTYMPZ-2026-12' }, 'rok a měsíc'],
      [{ number: 'IM69EW9T-0034', supplier_ico: '', supplier_dic: 'IE1234567AB' }, 'zahraniční platí kartou']]) {
      assert.equal(varSymbol({ ...d, ...over }), '99260181', proc);
    }
    assert.equal(varSymbol(uctenka({ internal_number: 'UC26-0014', payment_method: 'Karta' })), '98260014');
    assert.equal(parSymbol(d), '');
  });

  test('přijatý dobropis je opravný doklad se zápornou částkou', () => {
    const xml = buildPohodaXml([faktura({ amount: -2000, vat_amount: -420, total_amount: -2420 })], {});
    assert.match(xml, /<inv:invoiceType>receivedCorrectiveTax</);
    assert.deepEqual(['priceHigh', 'priceHighVAT'].map((t) => cislo(xml, t)), [-2000, -420]);
  });
});

describe('vydaná faktura', () => {
  // Cena za kus je u e-shopu s DPH a kusů víc: z položek by POHODA spočítala dvojnásobek a DPH navrch.
  const vydana = {
    id: 'x1', type: 'issued', number: '2612003', client_name: 'Klient s.r.o.', client_ico: '11112222', client_address: 'Dlouhá 1/2, 110 00 Praha 1',
    amount: 1000, vat_amount: 210, total_amount: 1210, currency: 'CZK', issue_date: '2026-08-05', due_date: '2026-08-19',
    _objednavka: { cislo: '261171127', den: '2026-08-01', eshop: 'DílnaVlněnka.cz' },
    _items: [{ name: 'Příze', quantity: 2, unit: 'ks', price_per_unit: 605, vat_rate: 21, amount: 1000, vat_amount: 210, total: 1210 }],
  };

  test('číslo z naší řady si držíme, odkaz na objednávku a adresa po částech', () => {
    const xml = buildPohodaXml([vydana], { ico: '04245610' });
    assert.match(xml, /<typ:numberRequested>2612003<\/typ:numberRequested>/);
    assert.match(xml, /<inv:invoiceType>issuedInvoice<\/inv:invoiceType>/);
    assert.match(xml, /<inv:numberOrder>261171127<\/inv:numberOrder>\s*<inv:dateOrder>2026-08-01</);
    assert.match(xml, /<typ:street>Dlouhá 1\/2<\/typ:street>\s*<typ:city>Praha 1<\/typ:city>\s*<typ:zip>110 00</);
    assert.match(xml, /<typ:ico>11112222</);
    assert.match(xml, /<inv:text>DílnaVlněnka\.cz, objednávka 261171127: Příze</);
  });

  test('částky jsou z dokladu, ne z položek; rozpis zůstane v poznámce', () => {
    const xml = buildPohodaXml([vydana], {});
    assert.doesNotMatch(xml, /invoiceDetail|unitPrice/);
    assert.equal(cislo(xml, 'priceHigh'), 1000);
    assert.equal(cislo(xml, 'priceHighVAT'), 210);
    assert.equal(poznamkaDokladu(vydana), '2 ks Příze: 1210,00 CZK včetně DPH');
  });

  test('VS je symbol platby, párový symbol číslo faktury', () => {
    const xml = buildPohodaXml([{ ...vydana, _vs_platby: '261171127' }], {});
    assert.match(xml, /<inv:symVar>261171127<\/inv:symVar>/);
    assert.match(xml, /<inv:symPar>2612003<\/inv:symPar>/);
    assert.equal(varSymbol(vydana), '2612003');
  });

  test('víc sazeb se sčítá z položek, zbytek je bez DPH', () => {
    const d = { ...vydana, amount: 300, vat_amount: 33, total_amount: 383, _items: [
      { name: 'Kniha', vat_rate: 12, amount: 100, vat_amount: 12 }, { name: 'Příze', vat_rate: 21, amount: 100, vat_amount: 21 }, { name: 'Poukaz', vat_rate: 0, amount: 100, vat_amount: 0 }] };
    assert.deepEqual(rozpad(d), { none: 150, low: 100, lowVAT: 12, high: 100, highVAT: 21 });
    assert.equal(odchylkaSazby(d), 0);
    assert.equal(odchylkaSazby({ ...vydana, _items: [], amount: 1000, vat_amount: 190, total_amount: 1190 }), 20);
  });

  test('UDA4 platí jen nad 10 000 Kč, menší doklad patří do A.5', () => {
    const lasvit = { ...vydana, client_ico: '27931161', pohoda_cleneni_dph: 'UDA4' };
    assert.equal(cleneni(lasvit), 'UD');
    assert.equal(cleneni({ ...lasvit, amount: 10000, vat_amount: 2100, total_amount: 12100 }), 'UDA4');
    assert.equal(cleneni({ ...lasvit, pohoda_cleneni_dph: 'UDA5' }), 'UD');
    assert.equal(cleneni({ ...lasvit, amount: 8264.46, vat_amount: 1735.54, total_amount: 10000 }), 'UD', 'přesně 10 000 Kč je ještě do limitu');
    assert.equal(cleneni({ ...lasvit, currency: 'EUR', _czk: 29500 }), 'UDA4', 'limit je v korunách');
    assert.equal(zkratka(buildPohodaXml([lasvit], {}), 'inv:centre'), 'LASVIT');
    assert.equal(stredisko({ type: 'received', supplier_ico: '1546449' }), '100', 'IČO bez úvodní nuly');
  });
});

describe('balíček', () => {
  test('IČO účetní jednotky jde do hlavičky', () => {
    assert.match(buildPohodaXml([], { ico: '042 456 10' }), /ico="04245610"/);
  });

  test('XML se neláme na uvozovkách a ampersandech', () => {
    const xml = buildPohodaXml([uctenka({ vendor: 'Pekař "U & U" s.r.o.', notes: '<test>' })], {});
    assert.match(xml, /Pekař &quot;U &amp; U&quot; s\.r\.o\./);
    assert.doesNotMatch(xml, /<test>/);
  });

  test('id balíčku je pořád stejné, jinak by POHODA nepoznala už nahraný doklad', () => {
    assert.match(buildPohodaXml([], { note: 'Uzávěrka 2026-12' }), /\sid="one-seil-space"/);
  });

  test('id dokladu nezávisí na pořadí ani na čísle, podle něj POHODA pozná už nahraný', () => {
    const doklady = [faktura(), uctenka(), uctenka({ id: 2, payment_method: 'Karta' })];
    const idcka = (d) => [...buildPohodaXml(d, {}).matchAll(/<dat:dataPackItem id="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(idcka(doklady), ['ab12cd', 'uctenka-1', 'zavazek-2']);
    assert.deepEqual(idcka(doklady.map((d) => ({ ...d, number: 'jiné' })).reverse()), ['zavazek-2', 'uctenka-1', 'ab12cd']);
  });

  test('řídicí znaky z PDF se do XML nedostanou, prázdné údaje taky ne', () => {
    const xml = buildPohodaXml([uctenka({ vendor_ico: '', notes: 'a\u0007b\uFFFF' })], {});
    assert.match(xml, /– ab</);
    assert.doesNotMatch(xml, /typ:ico|<(\w+:\w+)><\/\1>/);
  });

  test('zaokrouhlení paragonu jde mimo DPH, ne do základu', () => {
    const xml = buildPohodaXml([uctenka({ amount: 100, vat_amount: 21, total_amount: 121.5 })], {});
    assert.equal(cislo(xml, 'priceNone'), 0.5);
  });
});

// Listopad 2026: faktury Anthropicu v eurech přišly do POHODY s nulou. XML neslo
// částky v homeCurrency a jen značku měny, POHODA u dokladu v cizí měně bere
// částky z foreignCurrency, a ty chyběly.
describe('doklad v cizí měně', () => {
  const anthropic = (over = {}) => faktura({
    number: 'IM69EW9T-0034', supplier: 'Anthropic, PBC', supplier_ico: '', supplier_dic: '',
    amount: 12.41, vat_amount: 0, total_amount: 12.41, currency: 'EUR', issue_date: '2026-11-05', ...over,
  });
  test('částky položky jdou v cizí měně, ne jako koruny', () => {
    const xml = buildPohodaXml([anthropic()], {});
    const polozka = blok(xml, 'inv:invoiceItem');
    assert.doesNotMatch(polozka, /homeCurrency/);
    assert.equal(cislo(blok(polozka, 'inv:foreignCurrency'), 'unitPrice'), 12.41);
    assert.match(polozka, /<inv:rateVAT>none<\/inv:rateVAT>/);
  });

  // Kurz je z předchozího pracovního dne, stejný má POHODA ve svém lístku. Bez něj si ho vezme sama.
  test('souhrn nese měnu a kurz, koruny dopočítá POHODA', () => {
    const souhrn = (over) => blok(buildPohodaXml([anthropic(over)], {}), 'inv:invoiceSummary');
    assert.match(souhrn({ _kurz: 24.31 }), /<inv:foreignCurrency>\s*<typ:currency>\s*<typ:ids>EUR<\/typ:ids>\s*<\/typ:currency>\s*<typ:rate>24\.31<\/typ:rate>\s*<typ:amount>1<\/typ:amount>\s*<\/inv:foreignCurrency>/);
    assert.doesNotMatch(souhrn({ _kurz: 24.31 }), /homeCurrency/);
    assert.doesNotMatch(souhrn({ _kurz: null }), /typ:rate|typ:amount|homeCurrency/);
  });

  test('DPH v cizí měně: základ, daň a sazba na položce', () => {
    const polozka = blok(buildPohodaXml([anthropic({ amount: 100, vat_amount: 21, total_amount: 121 })], {}), 'inv:invoiceItem');
    assert.deepEqual(['unitPrice', 'price', 'priceVAT'].map((t) => cislo(polozka, t)), [100, 100, 21]);
    assert.match(polozka, /<inv:payVAT>false<\/inv:payVAT>\s*<inv:rateVAT>high</);
  });

  test('měna zapsaná znakem se převede na kód', () => {
    assert.match(buildPohodaXml([anthropic({ currency: '€' })], {}), /<typ:ids>EUR<\/typ:ids>/);
    const xml = buildPohodaXml([faktura({ currency: 'Kč' })], {});
    assert.doesNotMatch(xml, /foreignCurrency/);
    assert.equal(cislo(xml, 'priceHigh'), 2000);
  });

  test('koruny zůstávají v homeCurrency i s rekapitulací', () => {
    const xml = buildPohodaXml([faktura()], {});
    assert.doesNotMatch(xml, /foreignCurrency/);
    assert.match(blok(xml, 'inv:invoiceSummary'), /<inv:homeCurrency>/);
  });
});

describe('předkontace a členění DPH z POHODY', () => {
  test('každý sloupec nastavení firmy platí pro svůj druh dokladu', () => {
    const firma = { ico: '04245610', pohoda_cash_account: 'HP', pohoda_predkontace: '12Pv', pohoda_predkontace_prijate: '7Fp', pohoda_predkontace_vydane: '5Fv',
      pohoda_predkontace_zalohy: 'ZAL', pohoda_predkontace_uctenek: { PHM: { zavazek: 'PHM', pokladna: '10Pv' } } };
    const vydana = { id: 'v', type: 'issued', number: '1', client_name: 'Klient', amount: 100, vat_amount: 21, total_amount: 121, currency: 'CZK', issue_date: '2026-12-01' };
    const xml = (d) => buildPohodaXml([d], nastaveniPohody(firma));
    const vzorKlienta = { predkontace: 'L', cleneni: 'UD' };
    for (const [d, tag, ceka] of [[vydana, 'inv:accounting', '5Fv'], [faktura(), 'inv:accounting', '7Fp'], [uctenka(), 'vou:accounting', '12Pv'], [uctenka(), 'vou:cashAccount', 'HP'],
      [uctenka({ category: 'PHM' }), 'vou:accounting', '10Pv'], [uctenka({ category: 'PHM', payment_method: 'Karta' }), 'inv:accounting', 'PHM'],
      [{ ...vydana, doklad_k_platbe: true, _vzor: vzorKlienta }, 'inv:accounting', 'ZAL'],
      [{ ...vydana, type: 'dobropis', opravuje_platbu: true, amount: -100, vat_amount: -21, total_amount: -121, _vzor: vzorKlienta }, 'inv:accounting', 'ZAL']]) {
      assert.equal(zkratka(xml(d), tag), ceka, `${d.type ?? d.payment_method ?? 'Hotovost'} ${tag}`);
    }
    assert.deepEqual([nastaveniPohody({}).cashAccount, nastaveniPohody({}).vymereni], ['Pokladna', false]);
  });

  const vzor = { predkontace: '11Fp', cleneni: 'bez', cislo: '261100121' };
  const zkratky = (d, nastaveni = {}) => {
    const xml = buildPohodaXml([d], nastaveni);
    return [zkratka(xml, 'inv:accounting'), zkratka(xml, 'inv:classificationVAT')];
  };

  test('zkratky z dokladu mají přednost před vzorem, vzor před nastavením', () => {
    assert.deepEqual(zkratky(faktura({ pohoda_predkontace: '13Fp', pohoda_cleneni_dph: 'PD', _vzor: vzor }), { predkontaceReceived: '7Fp' }), ['13Fp', 'PD']);
    assert.deepEqual(zkratky(faktura({ _vzor: vzor }), { predkontaceReceived: '7Fp' }), ['11Fp', 'bez']);
    assert.deepEqual(zkratky(faktura(), { predkontaceReceived: '7Fp' }), ['7Fp', 'PD']);
  });

  test('bez DPH se faktura do přiznání nezahrnuje, ze zahraničí i od neplátce', () => {
    const bezDph = { amount: 20, vat_amount: 0, total_amount: 20 };
    assert.equal(zkratky(faktura({ ...bezDph, supplier_ico: '', supplier_dic: 'IE1234567AB' }))[1], 'bez');
    assert.equal(zkratky(faktura({ ...bezDph, supplier_dic: '' }))[1], 'bez');
  });

  test('vydaná faktura: UD, zkratky z předchozí faktury zákazníka, bez DPH bez členění', () => {
    const d = { id: 'v1', type: 'issued', number: '21260027', client_name: 'LASVIT s.r.o.', amount: 10000, vat_amount: 2100,
      total_amount: 12100, currency: 'CZK', issue_date: '2026-11-10' };
    assert.deepEqual(zkratky(d, { predkontaceIssued: '5Fv' }), ['5Fv', 'UD']);
    assert.deepEqual(zkratky({ ...d, _vzor: { predkontace: 'L', cleneni: 'UDA4' } }, { predkontaceIssued: '5Fv' }), ['L', 'UDA4']);
    assert.deepEqual(zkratky({ ...d, vat_amount: 0, total_amount: 10000 }), [null, null]);
    assert.deepEqual(zkratky({ ...d, doklad_k_platbe: true }, { predkontaceIssued: '5Fv', predkontaceAdvance: 'ZAL' }), ['ZAL', 'UD']);
  });
});

describe('Vyměření DPH u faktury ze zahraničí', () => {
  const irska = faktura({ number: '9BF0758D-1', supplier: 'Anthropic Ireland', supplier_ico: '', supplier_dic: 'IE1234567AB', supplier_country: 'Irsko', internal_number: 'PF26-0191',
    amount: 180, vat_amount: 0, total_amount: 180, currency: 'EUR', issue_date: '2026-11-28', taxable_date: '2026-11-25', _uplatnit: '2026-12-01', _czk: 4397.4 });
  const interni = (d, nastaveni = { vymereni: true }) => buildPohodaXml([d], nastaveni).split('<dat:dataPackItem').filter((x) => x.includes('<int:intDoc '));

  test('přiznání a odpočet v korunách, do hlášení číslo a DUZP faktury', () => {
    const [prizn, odpoc, ...dalsi] = interni(irska);
    assert.equal(dalsi.length, 0);
    assert.match(prizn, /id="prizn-ab12cd"/);
    assert.match(odpoc, /id="odpoc-ab12cd"/);
    assert.deepEqual([prizn, odpoc].map((x) => [zkratka(x, 'int:accounting'), zkratka(x, 'int:classificationVAT')]), [['aInt', 'DDslRegEU'], ['bInt', 'PDslRegEU']]);
    for (const x of [prizn, odpoc]) {
      assert.deepEqual([cislo(x, 'priceHigh'), cislo(x, 'priceHighVAT')], [4397.4, 923.45]);
      assert.match(x, /<int:dateTax>2026-12-01<[\s\S]*<int:dateKHDPH>2026-11-25<[\s\S]*<int:numberKHDPH>9BF0758D-1</);
      assert.match(buildPohodaXml([{ ...irska, supplier_number: 'DOD-7' }], { vymereni: true }), /<int:numberKHDPH>DOD-7</);
      assert.match(x, /<typ:dic>IE1234567AB</);
    }
  });

  test('neposílá se, dokud ho účetní dělá v POHODĚ, ani když mu chybí údaje', () => {
    assert.deepEqual(interni(irska, {}), []);
    for (const [over, proc] of [[{ _czk: null }, 'bez kurzu'], [{ supplier_dic: '' }, 'EU bez DIČ'], [{ vat_deductible: false }, 'bez odpočtu'],
      [{ pohoda_cleneni_dph: 'PD' }, 'vlastní členění'], [{ supplier_country: '', supplier_dic: 'CZ12345678' }, 'tuzemský']]) {
      assert.deepEqual(interni({ ...irska, ...over }), [], proc);
    }
  });
});
