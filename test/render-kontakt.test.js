// Detail kontaktu (views/pages/crm/contact-detail.ejs) vykreslený bez serveru
// a databáze: záložky Přehled, Přijaté poptávky, Objednávky a Faktury, stránka jen ke čtení.
// Seznamy se stránkováním a součty ze SQL proti databázi: test/seznam-crm.test.js.
//
//   node --test test/render-kontakt.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vykresliStranku } from './pomocnici/render.js';
import { strankovani } from '../src/strankovani.js';
import { STAVY_POPTAVEK } from '../src/poptavky.js';
import { stavUctu } from '../src/ucty-eshopu.js';

const contact = {
  id: 'kontakttest01', first_name: 'Jana', last_name: 'Nováková <b>tučně</b>', title: 'Jednatelka',
  email: 'jana@example.invalid', phone: '+420 777 123 456', company_id: 'firma01', company_display_name: 'Vlněnka & synové',
  notes: 'Volat <i>dopoledne</i>\ndruhý řádek', source: 'eshop', is_registered: true,
  created_at: new Date('2026-03-05T23:30:00Z'), last_login: new Date('2026-10-01T10:00:00Z'),
  gdpr_consent_at: new Date('2026-01-15T10:00:00Z'), marketing_consent: true, notifications_consent: false,
};

const ZALOZKY = [
  { klic: 'prehled', popisek: 'Přehled' },
  { klic: 'objednavky', popisek: 'Objednávky', pocet: 2 },
  { klic: 'faktury', popisek: 'Faktury', pocet: 3 },
];

const orders = [
  { id: 'obj1', order_number: '1001', status: 'Přijata', total_price: '1234.50', currency: 'CZK', created_at: new Date('2026-10-10T10:00:00Z') },
  { id: 'obj2', order_number: '1002', status: 'Stornována', total_price: '99.00', currency: 'EUR', created_at: new Date('2026-10-09T10:00:00Z') },
];
const invoices = [
  { id: 'fv1', type: 'issued', number: 'FV2026', status: 'Zaplacena', issue_date: new Date('2026-10-10T00:00:00Z'), due_date: new Date('2026-10-24T00:00:00Z'), total_amount: '1234.50', currency: 'CZK' },
  { id: 'za1', type: 'proforma', number: 'ZF2026', status: 'Nezaplacena', issue_date: new Date('2026-10-09T00:00:00Z'), due_date: null, total_amount: '500.00', currency: 'CZK' },
  { id: 'fp1', type: 'received', number: 'FP2026', status: 'Po splatnosti', issue_date: new Date('2026-10-08T00:00:00Z'), due_date: null, total_amount: '20.00', currency: 'EUR' },
];
const souhrn = { objednavek: 2, faktur: 3, utraceno: 1333.5, zaplaceno: 1234.5, posledni: new Date('2026-10-10T10:00:00Z') };

// Účty po e-shopech, jak je vrací uctyKontaktu() (src/ucty-eshopu.js).
const UCET_TONERACEK = {
  shop_id: 1, eshop: 'Toneráček.cz', slug: 'toneracek', ucet: true, registrovany: true, aktivni: true,
  od: new Date('2026-03-05T23:30:00Z'), heslo: true, prihlaseni: new Date('2026-10-01T10:00:00Z'),
  souhlas_gdpr_at: new Date('2026-01-15T10:00:00Z'), newsletter: true, notifikace: false, objednavek: 1,
};
const UCET_DILNA = {
  shop_id: 3, eshop: 'Dílna <i>Vlněnka</i>', slug: 'dilnavlnenka', ucet: true, registrovany: true, aktivni: true,
  od: new Date('2026-11-01T19:55:00Z'), heslo: false, prihlaseni: null,
  souhlas_gdpr_at: null, newsletter: false, notifikace: false, objednavek: 0,
};
const ucty = [UCET_TONERACEK, UCET_DILNA];

function vykresli(tab, prepis = {}) {
  return vykresliStranku('crm/contact-detail', {
    pageTitle: 'Jana', currentPath: '/crm/kontakty', contact, souhrn, tab, zalozky: ZALOZKY, ucty, stavUctu,
    orders: tab === 'objednavky' ? orders : [], invoices: tab === 'faktury' ? invoices : [],
    strany: tab === 'prehled' ? null : strankovani({ cesta: `/crm/kontakty/${contact.id}`, celkem: tab === 'faktury' ? 3 : 2, pevne: { tab } }),
    ...prepis,
  });
}

for (const tab of ['prehled', 'objednavky', 'faktury']) {
  test(`záložka ${tab}: pruh s počty, návrat na seznam, stránka jen ke čtení`, async () => {
    const html = await vykresli(tab);
    assert.match(html, /<nav class="tabs" aria-label="Sekce kontaktu">/);
    for (const k of ['prehled', 'objednavky', 'faktury']) {
      assert.ok(html.includes(`href="/crm/kontakty/kontakttest01?tab=${k}"`), `odkaz záložky ${k}`);
    }
    assert.match(html, new RegExp(`href="/crm/kontakty/kontakttest01\\?tab=${tab}" class="tab active" aria-current="page"`), 'otevřená záložka je označená');
    assert.equal(html.match(/class="tab active"/g).length, 1);
    assert.match(html, /Objednávky <span class="tab-pocet">2<\/span>/);
    assert.match(html, /Faktury <span class="tab-pocet">3<\/span>/);
    assert.match(html, /<a href="\/crm\/kontakty"[^>]*\bdata-zpet\b/, 'odkaz zpět se přesměruje na poslední stránku seznamu');
    assert.ok(!/<form\b/.test(html), 'žádný formulář');
    assert.ok(!html.includes('upravit-otevrit') && !html.includes('data-rezim') && !html.includes('upravit=1'), 'žádná tužka ani režim úprav');
    assert.ok(!html.includes('<b>tučně</b>') && html.includes('Nováková &lt;b&gt;tučně&lt;/b&gt;'), 'jméno se escapuje');
  });
}

test('přehled: informace, účty v e-shopech, poznámky a čtyři čísla souhrnu, bez řádků dokladů', async () => {
  const html = await vykresli('prehled');
  for (const popisek of ['Objednávek', 'Objednáno za', 'Zaplaceno na dokladech', 'Poslední objednávka']) {
    assert.ok(html.includes(`<div class="kpi-label">${popisek}</div>`), popisek);
  }
  const hodnoty = [...html.matchAll(/<div class="kpi-value">([^<]*)<\/div>/g)].map(m => m[1]);
  assert.deepEqual(hodnoty, ['2', '1 334 Kč', '1 235 Kč', '10. 10. 2026'], 'souhrn z routy, zaokrouhlený jako dřív');

  assert.match(html, /<strong>Informace<\/strong>/);
  assert.match(html, /<strong>Účty v e-shopech<\/strong>/);
  assert.ok(!html.includes('<strong>Souhlasy</strong>'), 'souhlasy jsou po e-shopech v kartě účtů');
  assert.match(html, /<strong>Poznámky<\/strong>/);
  assert.ok(html.includes('Volat &lt;i&gt;dopoledne&lt;/i&gt;'), 'poznámka se escapuje');
  assert.ok(!html.includes('<i>dopoledne</i>'));
  assert.ok(html.includes('6. 3. 2026'), 'okamžik těsně před půlnocí UTC je v Praze už další den');
  assert.ok(html.includes('15. 1. 2026'), 'datum souhlasu');
  assert.ok(html.includes('Odebírá') && html.includes('>Ne<'), 'stav souhlasů');
  assert.ok(html.includes('(kde kontakt vznikl)'), 'zdroj je e-shop vzniku, ne seznam účtů');
  assert.ok(!html.includes('class="data-table"') && !html.includes('class="strankovani"'), 'přehled nemá tabulky ani patičku');
});

test('přehled bez objednávek: souhrn je vidět s nulami a pomlčkou, bez poznámky karta není', async () => {
  const html = await vykresli('prehled', {
    contact: { ...contact, notes: '' },
    souhrn: { objednavek: 0, faktur: 1, utraceno: 0, zaplaceno: 500, posledni: null },
  });
  const hodnoty = [...html.matchAll(/<div class="kpi-value">([^<]*)<\/div>/g)].map(m => m[1]);
  assert.deepEqual(hodnoty, ['0', '0 Kč', '500 Kč', '–']);
  assert.ok(!html.includes('<strong>Poznámky</strong>'));
});

test('firma: připojená je odkaz na detail, text z účtu bez odkazu, bez firmy nic', async () => {
  let html = await vykresli('prehled');
  assert.equal(html.match(/<a href="\/crm\/firmy\/firma01"[^>]*>Vlněnka &amp; synové<\/a>/g).length, 2, 'v hlavičce a v informacích');

  html = await vykresli('prehled', { contact: { ...contact, company_id: null, company_display_name: 'Text z e-shopu' } });
  assert.ok(html.includes('Text z e-shopu'));
  assert.ok(!html.includes('/crm/firmy/'), 'kontakt bez firmy nevede na neexistující detail');

  html = await vykresli('prehled', { contact: { ...contact, company_id: null, company_display_name: '' } });
  assert.ok(!html.includes('>Firma<'), 'bez firmy řádek není');
});

test('kontakt bez jména: nadpis je e-mail, bez e-mailu popis', async () => {
  let html = await vykresli('prehled', { contact: { ...contact, first_name: '', last_name: '' } });
  assert.match(html, /<h1[^>]*>jana@example\.invalid<\/h1>/);
  html = await vykresli('prehled', { contact: { ...contact, first_name: '', last_name: '', email: null } });
  assert.match(html, /<h1[^>]*>\(bez jména\)<\/h1>/);
});

test('objednávky: řádek je odkaz, částka podle měny objednávky, patička nese záložku', async () => {
  const html = await vykresli('objednavky');
  assert.ok(html.includes('<tr data-href="/ucetnictvi/objednavky/obj1">'), 'řádek bez onclick');
  assert.ok(html.includes('<a href="/ucetnictvi/objednavky/obj1" class="radek-odkaz">#1001</a>'), 'skutečný odkaz v první buňce');
  assert.ok(html.includes('1 234,50 CZK') && html.includes('99,00 EUR'), 'částka z numeric je formátovaná, ne surový text');
  assert.ok(html.includes('badge-info') && html.includes('badge-chyba'), 'tóny stavů');
  assert.equal((html.match(/<th\b/g) || []).length, 4, 'kontakt nemá sloupec Zákazník');
  assert.match(html, /<div class="strankovani" data-seznam="\/crm\/kontakty\/kontakttest01\?tab=objednavky">/);
  assert.ok(!html.includes('onclick'));
  assert.ok(!html.includes('FV2026'), 'jiná záložka řádky nemá');
});

test('faktury: záloha i vydaná vedou na vydané, přijatá na přijaté, typ odpovídá', async () => {
  const html = await vykresli('faktury');
  assert.ok(html.includes('<tr data-href="/ucetnictvi/vydane-faktury/fv1">'));
  assert.ok(html.includes('<tr data-href="/ucetnictvi/vydane-faktury/za1">'), 'záloha pod přijatými skončí 404');
  assert.ok(html.includes('<tr data-href="/ucetnictvi/prijate-faktury/fp1">'));
  assert.ok(!html.includes('/ucetnictvi/prijate-faktury/za1'));
  for (const typ of ['Faktura', 'Zálohová faktura', 'Přijatá faktura']) assert.ok(html.includes(`>${typ}</td>`), typ);
  assert.ok(html.includes('10. 10. 2026') && html.includes('24. 10. 2026'), 'datum a splatnost z DATE');
  assert.ok(html.includes('20,00 EUR'), 'měna dokladu');
  assert.match(html, /<div class="strankovani" data-seznam="\/crm\/kontakty\/kontakttest01\?tab=faktury">/);
});

test('prázdné záložky: prázdný stav přes všechny sloupce a bez patičky', async () => {
  const obj = await vykresli('objednavky', { orders: [], strany: strankovani({ cesta: '/x', celkem: 0, pevne: { tab: 'objednavky' } }) });
  assert.ok(obj.includes('<td colspan="4"><div class="prazdno"><strong>Žádné objednávky</strong>'));
  assert.ok(!obj.includes('class="strankovani"'));
  const fak = await vykresli('faktury', { invoices: [], strany: strankovani({ cesta: '/x', celkem: 0, pevne: { tab: 'faktury' } }) });
  assert.ok(fak.includes('<td colspan="6"><div class="prazdno"><strong>Žádné faktury</strong>'));
  assert.ok(!fak.includes('class="strankovani"'));
});

test('poptávky: řádek je odkaz, stav popiskem, název se escapuje, odkaz na seznam s filtrem', async () => {
  const poptavky = [
    { id: 'pop1', cislo: 'POP26-0007', prijato_at: new Date('2026-03-05T23:30:00Z'), nazev: 'Svetr <b>na míru</b>', stav: 'domlouva_se', jmeno: 'Jana', firma: '' },
    { id: 'pop 2', cislo: 'POP26-0008', prijato_at: new Date('2026-03-01T10:00:00Z'), nazev: '', stav: 'nova', jmeno: '', firma: '' },
  ];
  const html = await vykresli('poptavky', {
    zalozky: [...ZALOZKY, { klic: 'poptavky', popisek: 'Přijaté poptávky', pocet: 2 }],
    poptavky, POPISKY_STAVU_POPTAVEK: new Map(STAVY_POPTAVEK),
    strany: strankovani({ cesta: `/crm/kontakty/${contact.id}`, celkem: 2, pevne: { tab: 'poptavky' } }),
  });
  assert.ok(html.includes('<tr data-href="/ucetnictvi/poptavky/pop1">'), 'řádek bez onclick');
  assert.ok(html.includes('<a href="/ucetnictvi/poptavky/pop1" class="radek-odkaz">POP26-0007</a>'));
  assert.ok(html.includes('/ucetnictvi/poptavky/pop%202"'), 'id se v adrese kóduje');
  assert.ok(html.includes('6. 3. 2026'), 'den přijetí podle Prahy');
  assert.ok(html.includes('>Domlouvá se</span>') && html.includes('>Nová</span>'), 'popisek stavu, ne klíč');
  assert.ok(html.includes('Svetr &lt;b&gt;na míru&lt;/b&gt;') && !html.includes('<b>na míru</b>'), 'název se escapuje');
  assert.equal((html.match(/<th\b/g) || []).length, 4, 'kontakt nemá sloupec Zákazník');
  assert.ok(html.includes('href="/ucetnictvi/poptavky?tab=vse&amp;kontakt=kontakttest01" style="color:var(--link);text-decoration:none;">Otevřít v Přijatých poptávkách →</a>'),
    'odkaz na seznam s filtrem kontaktu');
  assert.match(html, /<div class="strankovani" data-seznam="\/crm\/kontakty\/kontakttest01\?tab=poptavky">/);

  const prazdna = await vykresli('poptavky', {
    poptavky: [], POPISKY_STAVU_POPTAVEK: new Map(STAVY_POPTAVEK),
    strany: strankovani({ cesta: '/x', celkem: 0, pevne: { tab: 'poptavky' } }),
  });
  assert.ok(prazdna.includes('<td colspan="4"><div class="prazdno"><strong>Žádné poptávky</strong>'));
  assert.ok(!prazdna.includes('class="strankovani"') && !prazdna.includes('Otevřít v Přijatých poptávkách'), 'bez řádků ani patička, ani odkaz');
});

// ── Záložka Pletařka a odznaky (CRM → Pletařky) ────────────────
// Routa posílá `pletarka` jen s právem crm.pletarky a jen u kontaktu s profilem;
// `registrovany` je příznak kontaktu nebo registrace v kterémkoli e-shopu.

const pletarka = {
  id: 'pletarka01', shop_id: 7, stav: 'spolupracuje', email_overen_at: new Date('2026-11-02T09:15:00Z'),
  dovednosti: ['svetry', 'amigurumi'], kapacita: '1', region: 'Vysočina <b>sever</b>',
  registrovana_at: new Date('2026-11-01T10:00:00Z'), smazat_po: new Date('2028-11-01T00:00:00Z'), profil_smazan_at: null,
  ma_heslo: false, eshop_nazev: 'Dílna Vlněnka (test)',
};
const POPISKY_PLETAREK = {
  POPISKY_DOVEDNOSTI: new Map([['svetry', 'Svetry'], ['amigurumi', 'Amigurumi']]),
  POPISKY_STAVU_PLETARKY: new Map([['spolupracuje', 'Spolupracuje'], ['nespolupracuje', 'Nespolupracuje']]),
};
const ZALOZKY_S_PLETARKOU = [ZALOZKY[0], { klic: 'pletarka', popisek: 'Pletařka' }, ...ZALOZKY.slice(1)];

test('záložka Pletařka: jen ke čtení, stav, e-mail, heslo, dovednosti, region a odkaz na detail', async () => {
  const html = await vykresli('pletarka', { zalozky: ZALOZKY_S_PLETARKOU, pletarka, ...POPISKY_PLETAREK, strany: null });
  assert.match(html, /href="\/crm\/kontakty\/kontakttest01\?tab=pletarka" class="tab active" aria-current="page">Pletařka</);
  assert.ok(!/<form\b/.test(html), 'žádný formulář');
  assert.ok(!html.includes('data-rezim') && !html.includes('upravit-otevrit') && !html.includes('upravit=1'), 'žádný režim úprav');
  assert.ok(html.includes('href="/crm/pletarky/pletarka01"'), 'odkaz na detail pletařky');
  assert.ok(html.includes('>Spolupracuje</span>'));
  assert.ok(html.includes('Ano, 2. 11. 2026'), 'e-mail potvrzen');
  assert.ok(html.includes('Nenastavené'), 'heslo podle zálohy');
  assert.ok(html.includes('Svetry, Amigurumi'));
  assert.ok(html.includes('Vysočina &lt;b&gt;sever&lt;/b&gt;') && !html.includes('<b>sever</b>'), 'region se escapuje');
  assert.ok(!html.includes('class="kpi-card"'), 'souhrn přehledu tu není');
});

test('záznam po odvolání souhlasu: záložka bez údajů profilu, bez odznaku Pletařka', async () => {
  const html = await vykresli('pletarka', {
    zalozky: ZALOZKY_S_PLETARKOU, pletarka: { ...pletarka, stav: 'nespolupracuje', profil_smazan_at: new Date('2026-12-01T10:00:00Z') },
    ...POPISKY_PLETAREK, strany: null,
  });
  assert.ok(html.includes('Profil smazán'));
  assert.ok(!html.includes('Svetry') && !html.includes('Vysočina'), 'údaje profilu se neukazují');
  assert.ok(!html.includes('title="Nespolupracuje">Pletařka</span>'), 'záznam po odvolání odznak nemá');
});

test('odznaky: Registrovaný i podle účtu e-shopu, Pletařka jen s profilem od routy', async () => {
  const host = { ...contact, is_registered: false };
  let html = await vykresli('prehled', { contact: { ...host, registrovany: true }, pletarka, ...POPISKY_PLETAREK });
  assert.match(html, /<span class="badge badge-ok">Registrovaný<\/span>/, 'registrace v e-shopu stačí');
  assert.ok(html.includes('Registrovaný zákazník'));
  assert.match(html, /<span class="badge badge-ok" title="Spolupracuje">Pletařka<\/span>/);
  assert.ok(!html.includes('tab=pletarka'), 'bez záložky v seznamu záložek ji stránka nevymyslí');

  html = await vykresli('prehled', { contact: { ...host, registrovany: false } });
  assert.match(html, /<span class="badge badge-neutral">Host<\/span>/);
  assert.ok(!html.includes('>Pletařka</span>'), 'bez profilu (nebo bez práva) odznak není');

  html = await vykresli('prehled', { contact: host });
  assert.match(html, /<span class="badge badge-neutral">Host<\/span>/, 'bez sloupce registrovany platí příznak kontaktu');
});

test('účty v e-shopech: každý e-shop zvlášť, registrace, heslo, přihlášení, souhlasy a objednávky', async () => {
  const html = await vykresli('prehled');
  const karta = html.slice(html.indexOf('<strong>Účty v e-shopech</strong>'), html.indexOf('<strong>Poznámky</strong>'));
  const sekce = karta.split('<section').slice(1);
  assert.equal(sekce.length, 2, 'Toneráček i Dílna');
  const [ton, dil] = sekce;

  assert.ok(ton.includes('<strong>Toneráček.cz</strong>') && ton.includes('<span class="badge badge-ok">Registrovaný</span>'));
  assert.ok(ton.includes('6. 3. 2026'), 'účet od (pražské datum)');
  assert.ok(ton.includes('Nastavené <span'), 'heslo podle zálohy');
  assert.ok(ton.includes('1. 10. 2026'), 'poslední přihlášení');
  assert.ok(ton.includes('Souhlasil') && ton.includes('15. 1. 2026') && ton.includes('Odebírá'));
  assert.ok(ton.includes('href="/crm/kontakty/kontakttest01?tab=objednavky"') && ton.includes('>1</a>'), 'počet objednávek vede na záložku');

  assert.ok(dil.includes('Dílna &lt;i&gt;Vlněnka&lt;/i&gt;') && !dil.includes('<i>Vlněnka</i>'), 'název e-shopu se escapuje');
  assert.ok(dil.includes('1. 11. 2026'), 'registrace 19:55 UTC je v Praze 20:55 téhož dne');
  assert.ok(dil.includes('Nenastavené'), 'Dílna heslo nemá, i když ho má Toneráček');
  assert.ok(dil.includes('bez záznamu') && dil.includes('Neodebírá'));
  assert.ok(/Objednávek<\/dt>\s*<dd style="margin:0;">0<\/dd>/.test(dil), 'bez objednávek bez odkazu');
});

test('účty v e-shopech: host jen s řádkem objednávek, neaktivní účet, bez účtů hláška', async () => {
  const host = { ...UCET_DILNA, ucet: false, registrovany: false, objednavek: 2, od: null };
  const neaktivni = { ...UCET_TONERACEK, aktivni: false };
  let html = await vykresli('prehled', { ucty: [neaktivni, host] });
  const [ton, dil] = html.slice(html.indexOf('<strong>Účty v e-shopech</strong>')).split('<section').slice(1);
  assert.ok(ton.includes('<span class="badge badge-varovani">Neaktivní</span>'));
  assert.ok(dil.includes('<span class="badge badge-neutral">Host</span>'));
  for (const popisek of ['Účet od', 'Heslo', 'Naposledy přihlášen', 'Zpracování údajů', 'Newsletter']) {
    assert.ok(!dil.split('</section>')[0].includes(popisek), `host bez účtu nemá ${popisek}`);
  }
  assert.ok(dil.includes('>2</a>'));

  html = await vykresli('prehled', { ucty: [] });
  assert.ok(html.includes('Kontakt nemá účet ani objednávku v žádném e-shopu.'));
});

test('poznámka s hashem hesla Toneráčku se neukazuje, jiná poznámka ano', async () => {
  let html = await vykresli('prehled', { contact: { ...contact, notes: 'PWDHASH:$2b$10$abcdefghijklmnopqrstuv' } });
  assert.ok(!html.includes('PWDHASH') && !html.includes('$2b$10$'), 'hash hesla v CRM není');
  assert.ok(!html.includes('<strong>Poznámky</strong>'), 'bez jiné poznámky karta není');
  html = await vykresli('prehled', { contact: { ...contact, notes: 'Heslo PWDHASH: nezná' } });
  assert.ok(html.includes('Heslo PWDHASH: nezná'), 'skrývá se jen poznámka, která hashem začíná');
});

test('objednávky: sloupec E-shop, když routa posílá název e-shopu', async () => {
  const sEshopem = orders.map((o, i) => ({ ...o, eshop: i ? 'DílnaVlněnka.cz' : 'Toneráček.cz' }));
  const html = await vykresli('objednavky', { orders: sEshopem });
  assert.ok(html.includes('<th>E-shop</th>'));
  assert.ok(html.includes('title="Toneráček.cz">Toneráček.cz</span>') && html.includes('title="DílnaVlněnka.cz">DílnaVlněnka.cz</span>'));
  const bez = await vykresli('objednavky');
  assert.ok(!bez.includes('<th>E-shop</th>'), 'bez názvu e-shopu sloupec není');
});
