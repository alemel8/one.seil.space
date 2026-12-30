// Vzor předkontace a členění DPH z předchozích dokladů téhož partnera
// (src/pohoda-vzor.js). Běží bez databáze:
//
//   node --test test/pohoda-vzor.test.js
//
// Data podle exportu POHODY ze 14. 11. 2026: Anthropic je v POHODĚ pod několika
// názvy a bez IČO, nová faktura z Disku ho musí najít podle názvu nebo podle
// předpony čísla ze Stripe.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { najdiVzor, stejnyPartner } from '../src/pohoda-vzor.js';

const prijata = (supplier, number, navic = {}) => ({
  id: number, type: 'received', number, supplier, supplier_ico: '', supplier_number: '', vat_amount: 0, ...navic,
});
const zPohody = (supplier, number, supplier_number, predkontace, cleneni, navic = {}) =>
  prijata(supplier, number, { supplier_number, pohoda_predkontace: predkontace, pohoda_cleneni_dph: cleneni, ...navic });

const historie = [
  zPohody('Anthropic, PBC @anthropic548 Market Street', '261100120', 'IM69EW9T-0011', '11Fp', 'bez', { internal_number: 'PF26-0121' }),
  zPohody('Anthropic, PBC @anthropic548 Market Street', '261100116', '9BF0758D-9552734', '11Fp', 'bez'),
  zPohody('Twilio Ireland Limited', '261100110', 'SID AC7d1c', '2Fp', 'bez'),
  zPohody('WEDOS Internet, a.s.', '261100114', '7526341906', '13Fp', 'PD', { supplier_ico: '28115708', vat_amount: 46.2 }),
];

test('Anthropic z Disku najde předchozí fakturu podle začátku názvu', () => {
  const vzor = najdiVzor(prijata('Anthropic, PBC', 'IM69EW9T-0034'), historie);
  assert.deepEqual(vzor, { predkontace: '11Fp', cleneni: 'bez', cislo: 'PF26-0121', ruzne: false });
});

test('jiný název, ale stejná předpona čísla ze Stripe', () => {
  const vzor = najdiVzor(prijata('Anthropic Ireland, Limited', '9BF0758D-12647992'), historie);
  assert.equal(vzor?.predkontace, '11Fp');
});

test('IČO rozhoduje samo: shodné spojí i jinak zapsaný název, různé nikdy', () => {
  assert.equal(najdiVzor(prijata('WEDOS', '1', { supplier_ico: 'CZ28115708', vat_amount: 21 }), historie)?.predkontace, '13Fp');
  assert.equal(najdiVzor(prijata('WEDOS Internet, a.s.', '2', { supplier_ico: '12345678', vat_amount: 21 }), historie), null);
});

test('krátký název nestačí jako předpona jiného', () => {
  assert.equal(stejnyPartner(prijata('Alza', '1'), prijata('Alza.cz a.s.', '2')), false);
  assert.equal(stejnyPartner(prijata('Alza.cz a.s.', '1'), prijata('ALZA.CZ, a. s.', '2')), true);
});

test('neznámý dodavatel vzor nemá', () => {
  assert.equal(najdiVzor(prijata('Meta Platforms Ireland Limited', 'FBADS-706-106668697'), historie), null);
});

test('členění se nepřevezme, když jeden doklad DPH má a druhý ne', () => {
  const sDph = najdiVzor(prijata('Twilio Ireland Limited', 'X1', { vat_amount: 2.52 }), historie);
  assert.deepEqual([sDph.predkontace, sDph.cleneni], ['2Fp', '']);
  const bezDph = najdiVzor(prijata('WEDOS Internet, a.s.', 'X2', { supplier_ico: '28115708' }), historie);
  assert.deepEqual([bezDph.predkontace, bezDph.cleneni], ['13Fp', '']);
});

test('faktura ze zahraničí bez DPH převezme jen členění, které ji nechá mimo přiznání', () => {
  const nova = prijata('Meta Platforms Ireland Limited', 'FBADS-1', { supplier_dic: 'IE1234567AB' });
  for (const [cleneni, prevezme] of [['bez', 'bez'], ['PN', 'PN'], ['PD', ''], ['PKslRegEU', '']]) {
    const vzor = najdiVzor(nova, [zPohody(nova.supplier, '261100200', 'X', '7Fp', cleneni)]);
    assert.deepEqual(vzor, { predkontace: '7Fp', cleneni: prevezme, cislo: '261100200', ruzne: false }, cleneni);
  }
});

test('vydaná faktura hledá podle odběratele a jen mezi vydanými', () => {
  const vydane = [
    { id: 'a', type: 'issued', number: '21260020', client_name: 'LASVIT s.r.o.', client_ico: '27129121', vat_amount: 0, pohoda_predkontace: 'L', pohoda_cleneni_dph: 'UDA4' },
  ];
  const nova = { id: 'b', type: 'issued', number: '21260027', client_name: 'Lasvit', client_ico: '27129121', vat_amount: 0 };
  assert.equal(najdiVzor(nova, vydane)?.predkontace, 'L');
  assert.equal(najdiVzor(nova, historie), null);
});

test('víc předkontací téhož partnera: přednost má doklad pro týž e-shop, u vydaných z téže řady', () => {
  const top = (number, shop_id, predkontace) => zPohody('TOP Distribution s.r.o.', number, number, predkontace, 'PD', { supplier_ico: '01546449', vat_amount: 21, shop_id });
  const dodavky = [top('261100160', null, 'operativni'), top('261100155', 4, '7Fp')];
  const nova = (shop_id) => prijata('TOP Distribution s.r.o.', 'N1', { supplier_ico: '01546449', vat_amount: 21, shop_id });
  assert.equal(najdiVzor(nova(4), dodavky).predkontace, '7Fp', 'zboží pro e-shop, i když je leasing novější');
  assert.equal(najdiVzor(nova(null), dodavky).predkontace, 'operativni');
  assert.equal(najdiVzor(nova(5), dodavky).predkontace, 'operativni', 'jiný e-shop: poslední doklad partnera');

  const vydana = (number, predkontace, navic = {}) => ({ id: number, type: 'issued', number, client_name: 'GrapeNet s.r.o.', client_ico: '11223344', vat_amount: 21, pohoda_predkontace: predkontace, pohoda_cleneni_dph: 'UD', ...navic });
  const vydane = [vydana('23260004', '2Fv'), vydana('21260020', 'IT')];
  assert.equal(najdiVzor(vydana('21260029', ''), vydane).predkontace, 'IT');
  assert.equal(najdiVzor(vydana('260400004', '', { opravuje_number: '21260020' }), vydane).predkontace, 'IT', 'dobropis podle opravované faktury');
  assert.equal(najdiVzor(vydana('25260001', ''), vydane).predkontace, '2Fv', 'jiná řada: poslední doklad');
  assert.equal(najdiVzor(vydana('2612003', '', { shop_id: 5 }), vydane), null, 'zákazník e-shopu patří pod výchozí předkontaci e-shopů');
});

test('různé předkontace posledních pěti dokladů: vzor je jen odhad', () => {
  const alza = (n, predkontace, shop_id = null) => zPohody('Alza.cz a.s.', `2611000${n}`, `F${n}`, predkontace, 'PD', { supplier_ico: '27082440', vat_amount: 21, shop_id });
  const nova = prijata('Alza.cz a.s.', 'N1', { supplier_ico: '27082440', vat_amount: 21 });
  const stejne = [60, 59, 58, 57, 56].map((n) => alza(n, '6Fp'));
  assert.equal(najdiVzor(nova, stejne).ruzne, false);
  assert.equal(najdiVzor(nova, [...stejne, alza(40, '501107/321101')]).ruzne, false, 'starší doklady nerozhodují');
  assert.deepEqual(najdiVzor(nova, [alza(61, '6Fp'), alza(60, '7Fp')]), { predkontace: '6Fp', cleneni: 'PD', cislo: '261100061', ruzne: true });
  assert.equal(najdiVzor({ ...nova, shop_id: 4 }, [alza(61, '6Fp'), alza(60, '7Fp', 4)]).ruzne, false, 'doklady pro jiný účel nerozhodují');
});

test('doklad sám sobě vzorem není', () => {
  const sam = zPohody('Twilio Ireland Limited', '261100110', 'SID AC7d1c', '2Fp', 'bez');
  assert.equal(najdiVzor(sam, [sam]), null);
});
