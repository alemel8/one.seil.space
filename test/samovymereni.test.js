// Samovyměření DPH u přijatých faktur ze zahraničí (src/samovymereni.js), bez databáze:
//   node --test test/samovymereni.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kSamovymereni, zahranicniDodavatel } from '../src/pohoda-uctovani.js';
import { chybiUdaje, prehledSamovymereni, vymereni, zarazeni } from '../src/samovymereni.js';

test('zahraniční dodavatel: stát, pak DIČ, pak české IČO, nakonec neznámý stát a měna', () => {
  for (const [d, ceka] of [
    [{ supplier_dic: 'IE1234567AB' }, true],
    [{ supplier_country: 'Irsko', supplier_dic: 'CZ12345678' }, true],
    [{ supplier_country: 'Slovensko', supplier_ico: '12345678' }, true],
    [{ supplier_dic: 'EU372000063', currency: 'CZK' }, true],
    [{ supplier_dic: 'eu 372 000 063', currency: 'CZK' }, true],
    [{ supplier_dic: 'CZ12345678', currency: 'EUR' }, false],
    [{ supplier_ico: '12345678', currency: 'USD' }, false],
    [{ supplier_ico: '12345678', supplier_country: 'Ceska rep.' }, false],
    [{ supplier_dic: 'neplátce', supplier_country: 'Česká republika', currency: 'CZK' }, false],
    // Překlep v DIČ a švýcarské číslo: stát neurčí, ale česká firma to není.
    [{ supplier_dic: 'IE969292SF', supplier_country: 'Česká republika', currency: 'CZK' }, true],
    [{ supplier_dic: 'CHE-123.456.789', currency: 'CZK' }, true],
    [{ supplier_dic: 'FV20240012', supplier_ico: '12345678', currency: 'CZK' }, false],
    [{ supplier_dic: 'CZ1234567', currency: 'CZK' }, false],
    [{ supplier_country: 'Česká republika', currency: 'USD' }, true],
    [{ supplier_country: 'Narnie', currency: 'CZK' }, true],
  ]) assert.equal(zahranicniDodavatel(d), ceka, JSON.stringify(d));
});

test('k samovyměření jen přijatá faktura ze zahraničí bez DPH', () => {
  const d = { type: 'received', vat_amount: '0.00', supplier_dic: 'IE1234567AB' };
  assert.equal(kSamovymereni(d), true);
  assert.equal(kSamovymereni({ ...d, vat_amount: '21.00' }), false);
  assert.equal(kSamovymereni({ ...d, type: 'issued' }), false);
  assert.equal(kSamovymereni({ ...d, supplier_dic: '', supplier_ico: '12345678' }), false, 'tuzemský neplátce');
  assert.equal(kSamovymereni({ _type: 'receipt', vat_amount: 0, currency: 'EUR' }), false);
});

test('řádky přiznání a členění podle státu a registrace v EU, co chybí doplnit', () => {
  const eu = { radky: 'ř. 5 a 43', cleneni: ['DDslRegEU', 'PDslRegEU'] };
  const treti = { radky: 'ř. 12 a 43', cleneni: ['DDosDan', 'PDosDan'] };
  const bezDic = { radky: 'ř. 12 a 43', cleneni: ['DDostEU', 'PDostEU'] };
  const nevi = { radky: '', cleneni: [] };
  // Číslo OSS (EU…) stát neurčí a DIČ to není. Severní Irsko je v EU jen pro zboží.
  for (const [d, ceka, chybi] of [
    [{ supplier_dic: 'IE1234567AB' }, eu, false],
    [{ supplier_dic: 'EL123456789' }, eu, false],
    [{ supplier_country: 'USA' }, treti, false],
    [{ supplier_country: 'USA', supplier_dic: 'EU372000063' }, treti, false],
    [{ supplier_dic: 'GB123456789' }, treti, false],
    [{ supplier_dic: 'XI123456789' }, treti, false],
    [{ supplier_country: 'Irsko' }, bezDic, true],
    [{ supplier_country: 'Irsko', supplier_dic: 'CZ12345678' }, bezDic, true],
    [{ supplier_country: 'Česká republika', currency: 'USD' }, nevi, true],
    [{ supplier_dic: 'EU372000063' }, nevi, true],
    [{ supplier_dic: 'IE969292SF' }, nevi, true],
  ]) {
    assert.deepEqual(zarazeni(d), ceka, JSON.stringify(d));
    assert.equal(chybiUdaje(d), chybi, JSON.stringify(d));
  }
  assert.deepEqual(zarazeni({ supplier_dic: 'IE1234567AB', vat_deductible: false }), { radky: 'ř. 5, bez odpočtu', cleneni: ['DDslRegEU'] });
});

test('přehled připomene členění na faktuře, jen když s ním do přiznání vstupuje sama', () => {
  const d = { type: 'received', vat_amount: 0, supplier_dic: 'IE1234567AB', _den: '2026-12-01', _czk: 1000 };
  const { doklady, zaklad, dan } = prehledSamovymereni([null, '', 'bez', 'pn', 'PD'].map((pohoda_cleneni_dph) => ({ ...d, pohoda_cleneni_dph })));
  assert.deepEqual(doklady.map((r) => r.vlastni), ['', '', '', '', 'PD']);
  assert.deepEqual([zaklad, dan], [5000, 1050]);
  assert.deepEqual(doklady.map((r) => r.kVymereni), [true, true, true, true, false], 'Vyměření DPH k ní by základ počítalo dvakrát');
});

test('Vyměření DPH: základ a daň v korunách, jen k faktuře s úplnými údaji a odpočtem', () => {
  const d = { type: 'received', vat_amount: 0, supplier_dic: 'IE1234567AB', _czk: 8000.59 };
  assert.deepEqual(vymereni(d), { zaklad: 8000.59, dan: 1680.12, cleneni: ['DDslRegEU', 'PDslRegEU'] });
  assert.deepEqual(vymereni({ ...d, supplier_dic: '', supplier_country: 'USA' }).cleneni, ['DDosDan', 'PDosDan']);
  for (const prepis of [{ _czk: null }, { supplier_dic: '', supplier_country: 'Irsko' }, { vat_deductible: false }, { pohoda_cleneni_dph: 'PD' },
    { vat_amount: 21 }, { type: 'issued' }]) assert.equal(vymereni({ ...d, ...prepis }), null, JSON.stringify(prepis));
});
