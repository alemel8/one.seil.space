// Šablona záložky Ekonomika (views/includes/ekonomika-objednavky.ejs) bez
// serveru a databáze: vykreslí se uvnitř obalu s data-rezim tak, jak ji vloží
// detail objednávky (order-detail.ejs), s daty z čistého výpočtu.
//
//  - zobrazení i úpravy: tužka a Uložit míří na formEkonomika, pole
//    doprava_nakup patří formuláři, šablona nemá vlastní data-rezim;
//  - NULL ručního nákupu: prázdný vstup s placeholderem (ne vychozi), takže
//    Uložit beze změny nechá „stejně jako prodej“; ruční hodnota ve vstupu;
//  - texty zdrojů ceny, upozornění, chyba, stornovaná objednávka, nelze
//    spočítat; žádná dlouhá pomlčka a žádné confirm().
//
//   node --test test/ekonomika-objednavky-sablona.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { jenDatum, ceskeDatum, prazskeDatum } from '../src/prazsky-cas.js';
import { spoctiEkonomikuObjednavky } from '../src/ekonomika-objednavky.js';
import { zkontrolujDetail, hodnotyFormulare } from './pomocnici/render.js';

const views = fileURLToPath(new URL('../views/', import.meta.url));
const SABLONA = readFileSync(`${views}includes/ekonomika-objednavky.ejs`, 'utf8');
// Obal jako na detailu objednávky (vzor company-detail.ejs): data-rezim drží stránka.
const OBAL = `<div class="detail" data-rezim="<%= rezim %>"><%- include('../../includes/ekonomika-objednavky', { order, ekonomika, chyba }) %></div>`;

function vykresli({ order = { id: 'obj-ek-1', status: 'Přijata' }, ekonomika, chyba = null, rezim = 'zobrazeni' }) {
  return ejs.render(OBAL, { order, ekonomika, chyba, rezim, jenDatum, ceskeDatum, prazskeDatum }, { filename: `${views}pages/toneracek/_ekonomika-test.ejs` });
}

const polozka = (over = {}) => ({ id: 1, sku: 'T1', supplier_code: '', name: 'Toner', quantity: 1, price: '121.00', cost_price: null, cost_price_vat_included: null, ...over });
const POLOZKY = [
  polozka({ id: 1, sku: 'S1', supplier_code: '11208', name: 'Canon CRG-737', quantity: 2, price: '242.00' }),
  polozka({ id: 2, sku: 'MERINO-01', supplier_code: '5501', name: 'Merino', price: '189.00' }),
  polozka({ id: 3, sku: 'BAL-CEPICE+ODST-1', supplier_code: '5501 + 5502', name: 'Balíček Čepice', price: '590.00' }),
  polozka({ id: 4, sku: 'DOPRAVA', name: 'Doprava', price: '79.00' }),
];
const celkem = (p) => String(p.reduce((s, x) => s + Number(x.price) * x.quantity, 0));

function ekonomika({ polozky = POLOZKY, dopravaNakup = null, uprava = null, ...volby } = {}) {
  return {
    ...spoctiEkonomikuObjednavky({
      totalPrice: celkem(polozky), mena: 'CZK', polozky, dopravaNakup,
      cenyVo: [{ dokladId: 'vo1', cislo: 'VO26-0012', url: '/ucetnictvi/vydane-objednavky/zbozi/vo1', kod: '11208', jednotka: 'ks', cena: 140, sDph: false, mena: 'CZK' }],
      cenyKatalogu: new Map([['MERINO-01', { cena: 99.17, sDph: false }]]),
      ...volby,
    }),
    uprava,
  };
}

describe('šablona záložky Ekonomika', () => {
  test('zobrazení: tužka na formEkonomika, pole patří formuláři, vlastní data-rezim šablona nemá', () => {
    const html = vykresli({ ekonomika: ekonomika() });
    zkontrolujDetail(html, { formular: 'formEkonomika', sloupce: ['doprava_nakup'], rezim: 'zobrazeni' });
    assert.equal(html.match(/data-rezim=/g).length, 1, 'jediný obal s režimem je stránka');
    assert.match(html, /<form method="post" action="\/ucetnictvi\/objednavky\/obj-ek-1\/ekonomika" id="formEkonomika" class="upravitelne" autocomplete="off"><\/form>/);
    assert.match(html, /href="\?tab=ekonomika&amp;upravit=1"|href="\?tab=ekonomika&upravit=1"/, 'tužka nese záložku');
    assert.ok(!/data-rezim=/.test(SABLONA), 'šablona atribut data-rezim nenastavuje');
  });

  test('NULL ručního nákupu: prázdný vstup s placeholderem, text „stejně jako prodej“', () => {
    const html = vykresli({ ekonomika: ekonomika() });
    assert.deepEqual(hodnotyFormulare(html, 'formEkonomika'), { doprava_nakup: '' }, 'Uložit beze změny pošle prázdno, tedy zase NULL');
    assert.match(html, /<input type="number" class="form-control" value="" id="pole-doprava_nakup" name="doprava_nakup" form="formEkonomika" placeholder="65,29" min="0" max="999999.99" step="0.01">/);
    assert.ok(html.includes('65,29 Kč (stejně jako prodej)'));
    assert.ok(!html.includes('data-eko-upravil'), 'bez ručního zápisu nikdo neupravoval');
  });

  test('ruční hodnota ve vstupu, kdo a kdy ji zadal', () => {
    const html = vykresli({ ekonomika: ekonomika({ dopravaNakup: '58.50', uprava: { upravil: 'Jana Nováková', upravenoAt: new Date(), upravenoDne: '16. 12. 2026' } }) });
    assert.deepEqual(hodnotyFormulare(html, 'formEkonomika'), { doprava_nakup: '58.5' });
    assert.ok(html.includes('58,50 Kč (zadáno ručně)'));
    assert.ok(html.includes('Upravil(a) Jana Nováková 16. 12. 2026'));
    assert.ok(html.includes('prodej 65,29 Kč − nákup 58,50 Kč (zadáno ručně)'));
  });

  test('úpravy: obal v režimu úprav, nápověda pole, chyba z adresy', () => {
    const html = vykresli({ ekonomika: ekonomika(), rezim: 'upravy', chyba: 'doprava-nakup' });
    zkontrolujDetail(html, { formular: 'formEkonomika', sloupce: ['doprava_nakup'], rezim: 'upravy' });
    assert.ok(html.includes('Prázdné pole = stejně jako prodej dopravy. Skutečnou cenu ze Zásilkovny zadejte v Kč bez DPH.'));
    assert.match(html, /<div class="hlaska hlaska-chyba" role="alert" data-hlaska>Nákup dopravy musí být částka v Kč bez DPH \(0 nebo víc\), například 65,29\. Prázdné pole znamená stejně jako prodej\.<\/div>/);
    assert.ok(!vykresli({ ekonomika: ekonomika(), chyba: 'jina' }).includes('hlaska-chyba'), 'cizí kód chyby text nemá');
  });

  test('karty Zboží, Doprava a Výsledek s texty zdrojů a výsledku', () => {
    const html = vykresli({ ekonomika: ekonomika() });
    const karty = ['ekonomika-zbozi', 'ekonomika-doprava', 'ekonomika-vysledek'].map((id) => html.indexOf(`id="${id}"`));
    assert.ok(karty.every((i, k) => i > 0 && (k === 0 || i > karty[k - 1])), 'karty pod sebou v pořadí Zboží, Doprava, Výsledek');
    for (const text of ['Položka', 'Prodej / ks', 'Nákup / ks', 'Marže %', 'Zboží celkem']) assert.ok(html.includes(text), text);
    assert.ok(html.includes('nákup z <a href="/ucetnictvi/vydane-objednavky/zbozi/vo1">VO26-0012</a>'), 'odkaz na VO u zdroje ceny');
    assert.ok(html.includes('nákup z katalogu (dnešní cena)'));
    assert.ok(html.includes('nákupní cena chybí'));
    assert.ok(html.includes('Nákupní cenu balíčku zatím One SEIL ze složení nespočítá.'));
    assert.ok(html.includes('U 1 položky chybí nákupní cena. Do nákupu, marže ani čistého zisku se nepočítá.'));
    assert.ok(html.includes('Výsledek je neúplný: chybí nákupní cena u 1 položky.'));
    assert.ok(html.includes('Částky jsou bez DPH. Čistý zisk nezahrnuje reklamu, platební poplatky, obaly ani režii.'));
    for (const text of ['Tržby bez DPH', 'Nákup zboží', 'Marže zboží', 'Doprava (prodej − nákup)', 'Čistý zisk', 'Čistý zisk %']) assert.ok(html.includes(text), text);
    assert.ok(!html.includes('<td>Sleva</td>'), 'sleva jen když není 0');
    assert.ok(!html.includes('data-eko-prace'), 'práce jen u zakázky s prací');
    assert.ok(!html.includes('stornovaná'));
    assert.ok(!html.includes('data-eko-zdarma'), 'doprava placená');
  });

  test('doprava zdarma, sleva, skrytá práce a stornovaná objednávka', () => {
    const polozky = [
      polozka({ id: 1, sku: 'MERINO-01', price: '189.00', quantity: 3 }),
      polozka({ id: 2, sku: 'DOPRAVA', price: '0.00' }),
      polozka({ id: 3, sku: 'DOBIRKA', price: '49.00' }),
      polozka({ id: 4, sku: 'SLEVA-REG', price: '-50.00' }),
      polozka({ id: 5, sku: 'PRACE', price: '1210.00' }),
    ];
    const html = vykresli({ order: { id: 'obj-ek-2', status: 'Stornována' }, ekonomika: ekonomika({ polozky, nakupPrace: 'skryto' }) });
    assert.ok(html.includes('Objednávka je stornovaná, čísla jsou jen pro kontrolu.'));
    assert.ok(html.includes('Doprava byla pro zákazníka zdarma, nákup dopravy je proto jen dobírka 40,50 Kč. Skutečnou cenu zadejte ručně.'));
    assert.ok(html.includes('doprava zdarma, dobírka 40,50 Kč'), 'rozpis prodeje dopravy');
    assert.ok(html.includes('<td>Sleva</td><td class="num">-41,32 Kč</td>'));
    assert.match(html, /data-eko-prace>[\s\S]*?cenu pletařky vidí jen ten, kdo vidí poptávku zakázky v Přijatých poptávkách[\s\S]*?<td class="num">skryto<\/td>/);
    assert.ok(html.includes('cena práce pletařky je skrytá'));
  });

  test('nelze spočítat: jen důvod, bez formuláře a tužky', () => {
    const nelze = spoctiEkonomikuObjednavky({ totalPrice: '100', mena: 'EUR', polozky: [polozka()] });
    const html = vykresli({ ekonomika: { ...nelze, uprava: null } });
    zkontrolujDetail(html, { formular: null, rezim: 'zobrazeni' });
    assert.ok(html.includes('Ekonomika se počítá jen u objednávek v korunách.'));
    assert.ok(!html.includes('formEkonomika'));
    assert.ok(vykresli({ ekonomika: null }).includes('Ekonomiku nelze spočítat.'), 'bez výpočtu nespadne');
  });

  test('neplátce: částky s DPH', () => {
    const html = vykresli({ ekonomika: ekonomika({ platce: false }) });
    assert.ok(html.includes('Tržby s DPH'));
    assert.ok(html.includes('Částky jsou s DPH, firma není plátce DPH.'));
  });

  test('bez dlouhé pomlčky a bez systémového confirm()', () => {
    assert.ok(!SABLONA.includes('\u2014'), 'šablona');
    assert.ok(!/confirm\(/.test(SABLONA), 'potvrzení jen přes okno One SEIL');
    for (const html of [vykresli({ ekonomika: ekonomika() }), vykresli({ ekonomika: ekonomika({ dopravaNakup: '0' }), rezim: 'upravy', chyba: 'doprava-nakup' })]) {
      assert.ok(!html.includes('\u2014'), 'vykreslená stránka');
    }
  });
});
