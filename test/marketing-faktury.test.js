// Náklady na reklamu z přijatých faktur (src/marketing/faktury.js): kdo je
// reklamní dodavatel, komu faktura patří (víc e-shopům podle nákladů z API),
// kdy se počítá a kdy je jen ke kontrole (přednost má API a ruční náklad)
// a jak se rozpočítá po dnech.
// Čisté funkce, bez databáze; SQL část hlídá test/marketing-route.test.js.
//
//   node --test test/marketing-faktury.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  icoKlic, dodavatelReklamy, vyhodnotFaktury, nakladFakturyPoDnech, nakladFakturyVObdobi, fakturaProVyber,
} from '../src/marketing/faktury.js';

describe('icoKlic', () => {
  test('stejně jako SQL ico_klic(): bez mezer, velkými, bez CZ a úvodních nul', () => {
    assert.equal(icoKlic('CZ 07822774'), '7822774');
    assert.equal(icoKlic('07822774'), '7822774');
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
    assert.equal(platforma({ supplier: 'Heureka Group a.s.', supplier_ico: '07822774', supplier_dic: 'CZ07822774' }), 'heureka');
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
  const HEUREKA = dodavatelReklamy({ supplier_ico: '07822774' });
  const faktura = (dodavatel, prepis = {}) => ({ id: 'f1', duzp: '2026-11-30', zaklad: 3000, dodavatel, ...prepis });

  test('platformu používá jeden aktivní e-shop: faktura patří jemu a počítá se', () => {
    const [f] = vyhodnotFaktury([faktura(HEUREKA)], { pouziti: [{ shop_id: 1, platform: 'heureka' }] }, [1, 2]);
    assert.equal(f.eshopId, 1);
    assert.deepEqual(f.podily, [{ eshopId: 1, podil: 1 }]);
    assert.equal(f.rozpocet, null);
    assert.equal(f.stav, 'zapocteno');
    assert.equal(f.platform, 'heureka');
    assert.deepEqual([f.mesic, f.od, f.do], ['2026-11', '2026-11-01', '2026-11-30']);
  });

  const DVA_GOOGLE = [{ shop_id: 1, platform: 'google_ads' }, { shop_id: 2, platform: 'google_ads' }];

  test('víc e-shopů bez nákladů z API, nebo žádný: nepřiřazená, jen v součtu', () => {
    const [dva] = vyhodnotFaktury([faktura(GOOGLE)], { pouziti: DVA_GOOGLE }, [1, 2]);
    assert.equal(dva.eshopId, null);
    assert.deepEqual(dva.podily, []);
    assert.equal(dva.rozpocet, null);
    assert.equal(dva.stav, 'zapocteno');
    const [zadny] = vyhodnotFaktury([faktura(GOOGLE)], { pouziti: [], apiCelkem: [{ shop_id: 1, platform: 'google_ads', cost: 100 }] }, [1, 2]);
    assert.deepEqual(zadny.podily, [], 'platformu nikdo nepoužívá, není komu rozpočítat');
  });

  test('víc e-shopů: rozpočítá se podle nákladů z API v měsíci DUZP', () => {
    const apiMesice = [
      { shop_id: 1, platform: 'google_ads', mesic: '2026-11', cost: 300 },
      { shop_id: 2, platform: 'google_ads', mesic: '2026-11', cost: 100 },
      { shop_id: 2, platform: 'google_ads', mesic: '2026-10', cost: 9999 },
    ];
    const [f] = vyhodnotFaktury([faktura(GOOGLE)], { pouziti: DVA_GOOGLE, apiMesice, apiCelkem: [{ shop_id: 2, platform: 'google_ads', cost: 1 }] }, [1, 2]);
    assert.equal(f.eshopId, null);
    assert.deepEqual(f.podily, [{ eshopId: 1, podil: 0.75 }, { eshopId: 2, podil: 0.25 }]);
    assert.equal(f.rozpocet, 'mesic');
    assert.equal(f.stav, 'api', 'měsíc má data z API: faktura je jen ke kontrole');
  });

  test('víc e-shopů, měsíc bez API: podle nákladů z API za celou dobu, faktura se počítá', () => {
    const apiCelkem = [
      { shop_id: 1, platform: 'google_ads', cost: 200 },
      { shop_id: 2, platform: 'google_ads', cost: 600 },
      { shop_id: 2, platform: 'meta', cost: 5000 },
      { shop_id: 3, platform: 'google_ads', cost: 5000 },
    ];
    const [f] = vyhodnotFaktury([faktura(GOOGLE)], { pouziti: DVA_GOOGLE, apiCelkem }, [1, 2]);
    assert.deepEqual(f.podily, [{ eshopId: 1, podil: 0.25 }, { eshopId: 2, podil: 0.75 }], 'jiná platforma ani neaktivní e-shop se nepočítá');
    assert.equal(f.rozpocet, 'historie');
    assert.equal(f.stav, 'zapocteno');
  });

  test('e-shop bez nákladu z API dostane nulu a v podílech není', () => {
    const [f] = vyhodnotFaktury([faktura(GOOGLE)], { pouziti: DVA_GOOGLE, apiCelkem: [{ shop_id: 2, platform: 'google_ads', cost: 50 }] }, [1, 2]);
    assert.deepEqual(f.podily, [{ eshopId: 2, podil: 1 }]);
    assert.equal(f.eshopId, null, 'používají ji dva, faktura jen připadne celá jednomu');
  });

  test('Seznam: podíl ze Skliku i Zboží dohromady', () => {
    const [f] = vyhodnotFaktury([faktura(SEZNAM, { duzp: '2026-01-31' })], {
      pouziti: [{ shop_id: 1, platform: 'sklik' }, { shop_id: 2, platform: 'zbozi' }],
      apiCelkem: [{ shop_id: 1, platform: 'sklik', cost: 100 }, { shop_id: 1, platform: 'zbozi', cost: 100 }, { shop_id: 2, platform: 'zbozi', cost: 200 }],
    }, [1, 2]);
    assert.deepEqual(f.podily, [{ eshopId: 1, podil: 0.5 }, { eshopId: 2, podil: 0.5 }]);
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
    assert.deepEqual(f.podily, [{ eshopId: 2, podil: 1 }]);
  });

  test('cizí měna bez kurzu ČNB se nepočítá', () => {
    const [f] = vyhodnotFaktury([faktura(GOOGLE, { zaklad: null, currency: 'EUR' })], { pouziti: [] }, [1]);
    assert.equal(f.stav, 'bez-kurzu');
  });
});

describe('fakturaProVyber', () => {
  const f = { id: 'x', zaklad: 1000, zaklad_mena: 40, podily: [{ eshopId: 1, podil: 0.25 }, { eshopId: 2, podil: 0.75 }] };

  test('všechny e-shopy: celá faktura, i nerozpočtená', () => {
    assert.equal(fakturaProVyber(f, [1, 2], true).zaklad, 1000);
    assert.equal(fakturaProVyber({ ...f, podily: [] }, [1, 2], true).zaklad, 1000);
  });

  test('jeden e-shop: jeho podíl, celá částka zůstává vedle', () => {
    const v = fakturaProVyber(f, [2], false);
    assert.deepEqual([v.podil, v.zaklad, v.zaklad_mena, v.zakladCely], [0.75, 750, 30, 1000]);
    assert.equal(fakturaProVyber({ ...f, zaklad: null }, [2], false).zaklad, null, 'bez kurzu zůstane bez částky');
  });

  test('e-shop bez podílu fakturu nevidí', () => {
    assert.equal(fakturaProVyber(f, [3], false), null);
    assert.equal(fakturaProVyber({ ...f, podily: [] }, [1], false), null);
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
