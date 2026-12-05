// Náklady na reklamu z přijatých faktur (src/marketing/faktury.js): kdo je
// reklamní dodavatel, komu faktura patří, kdy se počítá a kdy je jen ke
// kontrole (přednost má API a ruční náklad) a jak se rozpočítá po dnech.
// Čisté funkce, bez databáze; SQL část hlídá test/marketing-route.test.js.
//
//   node --test test/marketing-faktury.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  icoKlic, dodavatelReklamy, vyhodnotFaktury, nakladFakturyPoDnech, nakladFakturyVObdobi,
} from '../src/marketing/faktury.js';

describe('icoKlic', () => {
  test('stejně jako SQL ico_klic(): bez mezer, velkými, bez CZ a úvodních nul', () => {
    assert.equal(icoKlic('CZ 02387727'), '2387727');
    assert.equal(icoKlic('02387727'), '2387727');
    assert.equal(icoKlic('ie 6388047 v'), 'IE6388047V');
    assert.equal(icoKlic(''), null);
    assert.equal(icoKlic(null), null);
  });
});

describe('dodavatelReklamy', () => {
  const platforma = (f) => dodavatelReklamy(f)?.platform ?? null;

  test('podle DIČ a IČO', () => {
    assert.equal(platforma({ supplier: 'Google Ireland Limited', supplier_dic: 'IE 6388047 V' }), 'google_ads');
    assert.equal(platforma({ supplier: 'Seznam.cz, a.s.', supplier_ico: '26168685' }), 'sklik');
    assert.equal(platforma({ supplier: 'Heureka Group a.s.', supplier_ico: '02387727', supplier_dic: 'CZ02387727' }), 'heureka');
    assert.equal(platforma({ supplier: 'Meta Platforms Ireland Ltd.', supplier_dic: 'IE9692928F' }), 'meta');
  });

  test('bez IČO a DIČ podle názvu', () => {
    assert.equal(platforma({ supplier: 'Google Ireland Ltd' }), 'google_ads');
    assert.equal(platforma({ supplier: 'Seznam.cz, a.s.' }), 'sklik');
    assert.equal(platforma({ supplier: 'Facebook Ireland Limited' }), 'meta');
  });

  test('jiná firma není reklama, i když se jmenuje podobně', () => {
    // Google Cloud má jiné DIČ: podobný název nestačí.
    assert.equal(platforma({ supplier: 'Google Ireland Cloud', supplier_dic: 'IE3668997OH' }), null);
    assert.equal(platforma({ supplier: 'Google Cloud EMEA Limited', supplier_dic: 'IE3668997OH' }), null);
    assert.equal(platforma({ supplier: 'Seznamka s.r.o.' }), null);
    assert.equal(platforma({ supplier: 'Alza.cz a.s.', supplier_ico: '27082440' }), null);
  });
});

describe('vyhodnotFaktury', () => {
  const GOOGLE = dodavatelReklamy({ supplier_dic: 'IE6388047V' });
  const SEZNAM = dodavatelReklamy({ supplier_ico: '26168685' });
  const HEUREKA = dodavatelReklamy({ supplier_ico: '02387727' });
  const faktura = (dodavatel, prepis = {}) => ({ id: 'f1', duzp: '2026-11-30', zaklad: 3000, dodavatel, ...prepis });

  test('platformu používá jeden aktivní e-shop: faktura patří jemu a počítá se', () => {
    const [f] = vyhodnotFaktury([faktura(HEUREKA)], { pouziti: [{ shop_id: 1, platform: 'heureka' }] }, [1, 2]);
    assert.equal(f.eshopId, 1);
    assert.equal(f.stav, 'zapocteno');
    assert.equal(f.platform, 'heureka');
    assert.deepEqual([f.mesic, f.od, f.do], ['2026-11', '2026-11-01', '2026-11-30']);
  });

  test('víc e-shopů nebo žádný: nepřiřazená, počítá se jen do součtu', () => {
    const dva = vyhodnotFaktury([faktura(GOOGLE)], { pouziti: [{ shop_id: 1, platform: 'google_ads' }, { shop_id: 2, platform: 'google_ads' }] }, [1, 2]);
    assert.equal(dva[0].eshopId, null);
    assert.equal(dva[0].stav, 'zapocteno');
    const zadny = vyhodnotFaktury([faktura(GOOGLE)], { pouziti: [] }, [1, 2]);
    assert.equal(zadny[0].eshopId, null);
  });

  test('neaktivní e-shop se do přiřazení nepočítá', () => {
    const [f] = vyhodnotFaktury([faktura(GOOGLE)], { pouziti: [{ shop_id: 1, platform: 'google_ads' }, { shop_id: 3, platform: 'google_ads' }] }, [1, 2]);
    assert.equal(f.eshopId, 1);
  });

  test('náklad z API ve stejném měsíci má přednost, jiný měsíc ne', () => {
    const pouziti = [{ shop_id: 1, platform: 'google_ads' }];
    const [api] = vyhodnotFaktury([faktura(GOOGLE)], { pouziti, apiMesice: [{ shop_id: 1, platform: 'google_ads', mesic: '2026-11' }] }, [1]);
    assert.equal(api.stav, 'api');
    const [jiny] = vyhodnotFaktury([faktura(GOOGLE)], { pouziti, apiMesice: [{ shop_id: 1, platform: 'google_ads', mesic: '2026-10' }] }, [1]);
    assert.equal(jiny.stav, 'zapocteno');
  });

  test('Seznam fakturuje Sklik i Zboží: data Zboží z API stačí ke kontrole', () => {
    const [f] = vyhodnotFaktury([faktura(SEZNAM)], {
      pouziti: [{ shop_id: 1, platform: 'zbozi' }], apiMesice: [{ shop_id: 1, platform: 'zbozi', mesic: '2026-11' }],
    }, [1]);
    assert.equal(f.eshopId, 1);
    assert.equal(f.stav, 'api');
  });

  test('ruční náklad zasahující do měsíce má přednost, jen u e-shopu faktury', () => {
    const pouziti = [{ shop_id: 1, platform: 'heureka' }];
    const rucni = [{ shop_id: 1, platform: 'heureka', date_from: '2026-11-20', date_to: '2026-12-05', invoice_id: null }];
    assert.equal(vyhodnotFaktury([faktura(HEUREKA)], { pouziti, rucni }, [1])[0].stav, 'rucne');
    // Faktura patří e-shopu 1, ruční náklad má e-shop 2: faktura se počítá.
    const cizi = [{ shop_id: 2, platform: 'heureka', date_from: '2026-11-01', date_to: '2026-11-30', invoice_id: null }];
    assert.equal(vyhodnotFaktury([faktura(HEUREKA)], { pouziti, rucni: cizi }, [1, 2])[0].stav, 'zapocteno');
    // Ruční náklad mimo měsíc nevadí.
    const mimo = [{ shop_id: 1, platform: 'heureka', date_from: '2026-10-01', date_to: '2026-10-31', invoice_id: null }];
    assert.equal(vyhodnotFaktury([faktura(HEUREKA)], { pouziti, rucni: mimo }, [1])[0].stav, 'zapocteno');
  });

  test('faktura navázaná na ruční náklad je započtená přes něj a patří jeho e-shopu', () => {
    const [f] = vyhodnotFaktury([faktura(HEUREKA, { id: 'navazana' })], {
      pouziti: [{ shop_id: 1, platform: 'heureka' }, { shop_id: 2, platform: 'heureka' }],
      rucni: [{ shop_id: 2, platform: 'heureka', date_from: '2026-09-01', date_to: '2026-09-30', invoice_id: 'navazana' }],
    }, [1, 2]);
    assert.equal(f.stav, 'rucne');
    assert.equal(f.eshopId, 2);
  });

  test('cizí měna bez kurzu ČNB se nepočítá', () => {
    const [f] = vyhodnotFaktury([faktura(GOOGLE, { zaklad: null, currency: 'EUR' })], { pouziti: [] }, [1]);
    assert.equal(f.stav, 'bez-kurzu');
  });
});

describe('nakladFakturyPoDnech', () => {
  const listopad = { stav: 'zapocteno', zaklad: 3000, od: '2026-11-01', do: '2026-11-30' };

  test('rovnoměrně po dnech měsíce DUZP, jen dny v období', () => {
    const dny = nakladFakturyPoDnech(listopad, '2026-11-10', '2026-12-31');
    assert.equal(Object.keys(dny).length, 21);
    assert.equal(dny['2026-11-10'], 100);
    assert.equal(dny['2026-12-01'], undefined);
    assert.equal(nakladFakturyVObdobi(listopad, '2026-11-10', '2026-11-19'), 1000);
    assert.equal(nakladFakturyVObdobi(listopad, '2026-10-01', '2026-12-31'), 3000);
  });

  test('období mimo měsíc nebo faktura jen ke kontrole: nic', () => {
    assert.deepEqual(nakladFakturyPoDnech(listopad, '2026-12-01', '2026-12-31'), {});
    for (const stav of ['api', 'rucne', 'bez-kurzu']) assert.deepEqual(nakladFakturyPoDnech({ ...listopad, stav }, '2026-11-01', '2026-11-30'), {});
  });

  test('haléře: třetina se zaokrouhlí jednou za období', () => {
    assert.equal(nakladFakturyVObdobi({ stav: 'zapocteno', zaklad: 1000, od: '2026-11-01', do: '2026-11-30' }, '2026-11-01', '2026-11-10'), 333.33);
  });
});
