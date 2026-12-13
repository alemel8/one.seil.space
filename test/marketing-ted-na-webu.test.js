// Teď na webu (src/marketing/ted-na-webu.js): výběr e-shopů a rozsah,
// sloučení více e-shopů, minutová mezipaměť sdílená všemi a chyba GA4
// jako šedá karta – bez databáze a bez Googlu (falešné sql a nacti).

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { TTL_MS, sloucit, tedNaWebu, vyprazdniMezipamet } from '../src/marketing/ted-na-webu.js';

const ESHOPY = [
  { id: 1, slug: 'toneracek', name: 'Toneráček', url: 'https://toneracek.cz', logo_mark_url: null, color_primary: '#e30613' },
  { id: 2, slug: 'dilna', name: 'Dílna Vlněnka', url: 'https://dilnavlnenka.cz', logo_mark_url: null, color_primary: '#7c3aed' },
  { id: 3, slug: 'osami', name: 'Osami', url: 'https://osami.cz', logo_mark_url: null, color_primary: '#111111' },
];
// Osami GA4 nemá
const ZDROJE = [{ shop_id: 1, external_id: '318467224' }, { shop_id: 2, external_id: '564413361' }];

/** Falešné `sql`: e-shopy a zdroje GA4 podle textu dotazu, zdroje jen pro předané ID. */
function falesneSql() {
  const dotazy = [];
  const sql = (strings, ...hodnoty) => {
    const text = strings.join('?');
    dotazy.push(text);
    if (text.includes('FROM shops')) return Promise.resolve(ESHOPY.map(e => ({ ...e })));
    if (text.includes('FROM marketing_sources')) {
      assert.match(text, /platform = 'ga4' AND active = TRUE/);
      const ids = hodnoty.find(Array.isArray);
      return Promise.resolve(ZDROJE.filter(z => ids.includes(z.shop_id)));
    }
    throw new Error(`neznámý dotaz: ${text}`);
  };
  return { sql, dotazy };
}

/** Falešné realtime: odpověď podle ID property, zaznamená volání. */
function falesneNacti(odpovedi) {
  const volani = [];
  const nacti = async ({ source }) => {
    volani.push(source.external_id);
    const o = odpovedi[source.external_id];
    if (o instanceof Error) throw o;
    return o;
  };
  return { nacti, volani };
}

const TONERACEK = {
  celkem: 7,
  zarizeni: [{ kod: 'mobile', uzivatele: 5 }, { kod: 'desktop', uzivatele: 3 }],
  stranky: [{ nazev: 'Toner HP 85A', uzivatele: 4 }, { nazev: 'Košík', uzivatele: 1 }],
};
const DILNA = {
  celkem: 2,
  zarizeni: [{ kod: 'desktop', uzivatele: 2 }],
  stranky: [{ nazev: 'Příze Angora', uzivatele: 2 }],
};

describe('Teď na webu', () => {
  beforeEach(() => vyprazdniMezipamet());

  test('jeden e-shop: zařízení česky, stránky bez značky, čas dat', async () => {
    const { sql } = falesneSql();
    const g = falesneNacti({ 318467224: TONERACEK });
    const ted = Date.parse('2026-12-13T10:00:00Z');
    const r = await tedNaWebu(sql, { eshop: 'Toneracek ' }, { nacti: g.nacti, ted });
    assert.deepEqual(g.volani, ['318467224']);
    assert.deepEqual(r, {
      ma: true,
      celkem: 7,
      zarizeni: [{ kod: 'mobile', nazev: 'Mobil', uzivatele: 5 }, { kod: 'desktop', nazev: 'Počítač', uzivatele: 3 }],
      stranky: [
        { nazev: 'Toner HP 85A', uzivatele: 4, eshop: null, barva: null },
        { nazev: 'Košík', uzivatele: 1, eshop: null, barva: null },
      ],
      eshopy: [],
      chyby: [],
      cas: '2026-12-13T10:00:00.000Z',
    });
  });

  test('všechny e-shopy: součty sečtené, stránky se značkou e-shopu, e-shop bez GA4 se nevolá', async () => {
    const { sql } = falesneSql();
    const g = falesneNacti({ 318467224: TONERACEK, 564413361: DILNA });
    const r = await tedNaWebu(sql, {}, { nacti: g.nacti, ted: 1 });
    assert.deepEqual(g.volani.sort(), ['318467224', '564413361']);
    assert.equal(r.ma, true);
    assert.equal(r.celkem, 9);
    assert.deepEqual(r.zarizeni.map(z => [z.kod, z.uzivatele]), [['desktop', 5], ['mobile', 5]], 'shoda počtu: podle kódu');
    assert.deepEqual(r.stranky.map(s => [s.nazev, s.eshop]), [['Toner HP 85A', 'toneracek'], ['Příze Angora', 'dilna'], ['Košík', 'toneracek']]);
    assert.ok(r.stranky.every(s => s.barva), 'barva e-shopu u stránky');
    assert.deepEqual(r.eshopy.map(e => [e.slug, e.nazev, e.uzivatele]), [['toneracek', 'Toneráček', 7], ['dilna', 'Dílna Vlněnka', 2]]);
  });

  test('rozsah: omezený člověk vidí jen své e-shopy, cizí slug spadne na jeho výběr', async () => {
    const { sql } = falesneSql();
    const g = falesneNacti({ 318467224: TONERACEK, 564413361: DILNA });
    const r = await tedNaWebu(sql, { eshop: 'toneracek', rozsah: [2, 3] }, { nacti: g.nacti, ted: 1 });
    assert.deepEqual(g.volani, ['564413361'], 'Toneráček mimo rozsah se nevolá');
    assert.equal(r.celkem, 2);
    assert.deepEqual(r.eshopy.map(e => e.slug), ['dilna'], 'výběr dvou e-shopů, GA4 má jen jeden');
  });

  test('bez napojeného GA4 nebo bez e-shopu: šedá karta, žádné volání', async () => {
    const { sql } = falesneSql();
    const g = falesneNacti({});
    assert.deepEqual(await tedNaWebu(sql, { eshop: 'osami' }, { nacti: g.nacti }), { ma: false, duvod: 'GA4 není u e-shopu napojené' });
    assert.deepEqual(await tedNaWebu(sql, { rozsah: [] }, { nacti: g.nacti }), { ma: false, duvod: 'Žádný e-shop' });
    assert.equal(g.volani.length, 0);
  });

  test('minutová mezipaměť: souběžné i opakované dotazy jedno volání, po minutě nové', async () => {
    const { sql } = falesneSql();
    const g = falesneNacti({ 318467224: TONERACEK });
    const t0 = 1_000_000;
    const [a, b] = await Promise.all([
      tedNaWebu(sql, { eshop: 'toneracek' }, { nacti: g.nacti, ted: t0 }),
      tedNaWebu(sql, { eshop: 'toneracek' }, { nacti: g.nacti, ted: t0 + 10 }),
    ]);
    assert.deepEqual(a, b);
    await tedNaWebu(sql, { eshop: 'toneracek' }, { nacti: g.nacti, ted: t0 + TTL_MS - 1 });
    assert.equal(g.volani.length, 1, 'v rámci minuty z paměti');
    const c = await tedNaWebu(sql, { eshop: 'toneracek' }, { nacti: g.nacti, ted: t0 + TTL_MS });
    assert.equal(g.volani.length, 2, 'po minutě znovu');
    assert.equal(c.cas, new Date(t0 + TTL_MS).toISOString());
  });

  test('chyba GA4: jeden e-shop vypadne a je v chybách, všechny vypadnou = šedá karta; chyba se pamatuje minutu', async () => {
    const { sql } = falesneSql();
    const g = falesneNacti({ 318467224: TONERACEK, 564413361: new Error('403 bez přístupu') });
    const varovani = [];
    const log = { warn: (o, zprava) => varovani.push(zprava) };
    const r = await tedNaWebu(sql, {}, { nacti: g.nacti, ted: 5, log });
    assert.equal(r.ma, true);
    assert.equal(r.celkem, 7);
    assert.deepEqual(r.chyby, ['Dílna Vlněnka']);
    assert.equal(varovani.length, 1);

    const jen = await tedNaWebu(sql, { eshop: 'dilna' }, { nacti: g.nacti, ted: 6, log });
    assert.deepEqual(jen, { ma: false, duvod: 'GA4 teď neodpovídá', chyby: ['Dílna Vlněnka'] });
    assert.equal(g.volani.filter(v => v === '564413361').length, 1, 'chybu v rámci minuty Google znovu nedostane');
  });

  test('sloučení bez víc e-shopů nenese značky ani přehled e-shopů', () => {
    const r = sloucit([{ e: { slug: 'dilna', name: 'Dílna', barva: '#7c3aed' }, data: DILNA }]);
    assert.deepEqual(r.eshopy, []);
    assert.equal(r.stranky[0].eshop, null);
    assert.deepEqual(r.zarizeni, [{ kod: 'desktop', nazev: 'Počítač', uzivatele: 2 }]);
  });
});
