// Rozložení aplikace (views/layouts/base.ejs) bez serveru i databáze:
// šablona se vykreslí přímo přes EJS s napodobeným uživatelem. Hlídá jen
// to, co by se v prohlížeči projevilo – pořadí inline skriptu proti stylům,
// levé menu ve třech úrovních podle přístupové matice (strom ze sestavMenu,
// src/menu.js) a spodní lištu na mobilu.
//
//   node --test test/layout-sidebar.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { ACCESS_ITEMS, isAllowed } from '../src/access.js';
import { MENU_SEKCE, sestavMenu } from '../src/menu.js';

const base = fileURLToPath(new URL('../views/layouts/base.ejs', import.meta.url));

function uzivatel(prepis = {}) {
  return {
    id: 1, is_admin: true, first_name: 'Test', last_name: 'Správce', email: 't@example.invalid',
    photo: null, bezici_mereni: null, can: () => true, ...prepis,
  };
}

// Člen týmu s maticí jako v src/server.js: can vyhodnocuje isAllowed.
function clen(access = {}) {
  const user = uzivatel({ is_admin: false, last_name: 'Člen', access });
  user.can = klic => isAllowed(user, klic);
  return user;
}

// Koordinátorka Dílny: z Účetnictví jen Přijaté poptávky a Vydané nabídky
// (migrace 067 převzala právo poptávek), ostatní klíče sekce výslovně zakázané.
const KLICE_UCETNICTVI = ACCESS_ITEMS.filter(i => i.section.key === 'ucetnictvi').map(i => i.key);
const JEJI = ['ucetnictvi.poptavky', 'ucetnictvi.vydane-nabidky'];
const koordinatorka = () => Object.assign(
  clen(Object.fromEntries(KLICE_UCETNICTVI.filter(k => !JEJI.includes(k)).map(k => [k, false]))),
  { last_name: 'Koordinátorka' },
);

// sestavMenu dodává server.js přes defaultContext, tady se předává stejně
// jako ostatní pomocníci v test/pomocnici/render.js.
const vykresli = (user, currentPath = '/') =>
  ejs.renderFile(base, { body: '<p>obsah</p>', pageTitle: 'Test', currentPath, user, sestavMenu });

// ── Rozbor HTML ─────────────────────────────────────────────────
// Menu má vnořené skupiny, regulární výraz nad textem by úrovně nerozlišil.
// Šablona je dobře formovaná, stačí jednoduchý tokenizér; zároveň hlídá, že
// každá značka je zavřená ve správném pořadí.

const PRAZDNE = new Set(['img', 'br', 'hr', 'input', 'meta', 'link']);
const dekoduj = s => s.replace(/&(amp|lt|gt|#34|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', '#34': '"', '#39': "'" })[e]);

function rozeber(html) {
  const koren = { tag: '#koren', attrs: {}, deti: [] };
  const otevrene = [koren];
  const znacky = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  for (const [, zaviraci, tag, atributy, samouzaviraci, text] of html.matchAll(znacky)) {
    if (text !== undefined) { otevrene.at(-1).deti.push({ text: dekoduj(text) }); continue; }
    if (!tag) continue;   // komentář
    if (zaviraci) {
      assert.equal(otevrene.at(-1).tag, tag, `</${tag}> zavírá <${otevrene.at(-1).tag}>`);
      otevrene.pop();
      continue;
    }
    const attrs = Object.fromEntries([...atributy.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)].map(a => [a[1], dekoduj(a[2] ?? '')]));
    const prvek = { tag, attrs, deti: [] };
    otevrene.at(-1).deti.push(prvek);
    if (!samouzaviraci && !PRAZDNE.has(tag)) otevrene.push(prvek);
  }
  assert.equal(otevrene.length, 1, `neuzavřené značky: ${otevrene.slice(1).map(e => e.tag).join(', ')}`);
  return koren;
}

const prvky = el => el.deti.filter(d => d.tag);
const ma = (el, trida) => (el.attrs.class ?? '').split(/\s+/).includes(trida);
const text = el => (el.text ?? el.deti.map(text).join('')).replace(/\s+/g, ' ').trim();
const najdi = (el, trida) => prvky(el).reduce((nalez, d) => nalez ?? (ma(d, trida) ? d : najdi(d, trida)), null);

/** Prvek <nav class="…"> ze stránky, rozebraný. */
function navigace(html, trida) {
  const zacatek = html.indexOf(`<nav class="${trida}"`);
  assert.ok(zacatek > 0, `${trida} je na stránce`);
  return prvky(rozeber(html.slice(zacatek, html.indexOf('</nav>', zacatek) + '</nav>'.length)))[0];
}

/** Odkaz svítí: aria-current="page" a třída active pro styl vždy spolu. */
function svitici(a) {
  const aktivni = a.attrs['aria-current'] === 'page';
  assert.equal(ma(a, 'active'), aktivni, `${a.attrs.href}: třída active odpovídá aria-current`);
  return aktivni;
}

/**
 * Levé menu tak, jak ho šablona nakreslila, ve tvaru výstupu sestavMenu.
 * Cestou hlídá tvar: sekce i skupina mají hlavičku s obyčejným odkazem
 * a tlačítkem se šipkou, které ovládá obal podstránek (aria-controls)
 * a hlásí jeho stav (aria-expanded); v seznamech jsou jen <li>.
 */
function menuZHtml(html) {
  return prvky(navigace(html, 'sidebar-nav')).map(blok => {
    assert.ok(ma(blok, 'nav-section'), 'první úroveň menu jsou bloky nav-section');
    const item = prvky(blok).find(e => ma(e, 'nav-item'));
    const uzel = uzelMenu(item, null);
    const nadpis = prvky(blok).find(e => ma(e, 'nav-section-label'));
    if (uzel.typ === 'sekce') assert.equal(text(nadpis), uzel.label, 'nadpis sekce');
    return uzel;
  });
}

function uzelMenu(item, sekce) {
  const hlavicka = prvky(item).find(e => ma(e, 'nav-skupina'));
  if (!hlavicka) {
    const [a] = prvky(item);
    assert.ok(!sekce && ma(a, 'nav-link'), 'samostatná položka je odkaz první úrovně');
    return { typ: 'samostatna', label: text(najdi(a, 'nav-label')), odkaz: a.attrs.href, aktivni: svitici(a) };
  }
  assert.equal(ma(item, 'nav-podskupina'), Boolean(sekce), 'skupina je jen ve třetí úrovni');
  const [a, sipka, ...navic] = prvky(hlavicka);
  assert.deepEqual(navic, []);
  const obal = prvky(item).find(e => ma(e, 'nav-obal'));
  const klic = obal.attrs.id.replace(sekce ? `nav-${sekce}-` : 'nav-', '');
  assert.equal(a.tag, 'a', 'název je odkaz');
  assert.ok(!('data-toggle' in a.attrs) && !svitici(a), 'název nic nerozbaluje ani nesvítí');
  assert.deepEqual([sipka.tag, sipka.attrs.type, sipka.attrs['data-toggle']], ['button', 'button', 'sub']);
  assert.equal(sipka.attrs['aria-controls'], obal.attrs.id, 'šipka ovládá obal podstránek');
  assert.equal(sipka.attrs['aria-expanded'], String(ma(item, 'open')), 'aria-expanded odpovídá třídě open');
  const [ul, ...vic] = prvky(obal);
  assert.ok(ul.tag === 'ul' && ma(ul, 'nav-sub') && !vic.length, 'v obalu je jediný seznam');
  return {
    typ: sekce ? 'skupina' : 'sekce', klic,
    label: sekce ? text(a) : text(najdi(a, 'nav-label')),
    odkaz: a.attrs.href, otevrena: ma(item, 'open'),
    polozky: prvky(ul).map(li => {
      assert.equal(li.tag, 'li', 'v seznamu jsou jen <li>');
      if (ma(li, 'nav-item')) return uzelMenu(li, klic);
      const [odkaz] = prvky(li);
      assert.ok(ma(odkaz, 'nav-sub-link'), 'podstránka je nav-sub-link');
      return { typ: 'stranka', label: text(odkaz), odkaz: odkaz.attrs.href, aktivni: svitici(odkaz) };
    }),
  };
}

/** Výstup sestavMenu ve tvaru, který jde vyčíst z HTML (bez klíčů práv). */
function ocekavane(menu) {
  const uzel = p => (p.polozky
    ? { typ: p.typ, klic: p.klic, label: p.label, odkaz: p.odkaz, otevrena: p.otevrena, polozky: p.polozky.map(uzel) }
    : { typ: p.typ, label: p.label, odkaz: p.odkaz, aktivni: p.aktivni });
  return menu.polozky.map(uzel);
}

// Uzly menu do hloubky.
const uzly = menu => menu.flatMap(function rozbal(u) { return [u, ...(u.polozky ?? []).flatMap(rozbal)]; });
const otevrene = menu => uzly(menu).filter(u => u.otevrena).map(u => u.klic);
const aktivni = menu => uzly(menu).filter(u => u.aktivni).map(u => u.label);

/** Záložky spodní lišty: popisek, odkaz a jestli svítí. */
const spodniLista = html => prvky(prvky(navigace(html, 'bottom-nav'))[0])
  .map(a => ({ label: text(a), odkaz: a.attrs.href, aktivni: ma(a, 'active') }));

// ── Testy ───────────────────────────────────────────────────────

test('téma i stav menu se nastaví dřív, než se načte první stylesheet', async () => {
  const html = await vykresli(uzivatel());
  const tema = html.indexOf("getItem('seil-theme')");
  const menu = html.indexOf("getItem('seil-sidebar')");
  const styl = html.indexOf('rel="stylesheet"');
  assert.ok(tema > 0 && menu > 0 && styl > 0, 'skript i stylesheet jsou v hlavičce');
  assert.ok(tema < styl && menu < styl, 'inline skript stojí před prvním <link rel="stylesheet">');
});

test('přepínač menu je v liště vždy a sidebar nese obě značky', async () => {
  const html = await vykresli(uzivatel());
  const tlacitko = html.match(/<button class="topbar-hamburger"[^>]*>/)?.[0];
  assert.ok(tlacitko, 'tlačítko #sidebarToggle existuje');
  assert.match(tlacitko, /aria-controls="sidebar"/);
  assert.doesNotMatch(tlacitko, /aria-expanded/, 'aria-expanded nastaví až JS podle skutečného stavu');
  assert.ok(html.includes('/static/img/logo-white.png'), 'wordmark pro rozbalené menu');
  assert.ok(html.includes('/static/img/znak.png'), 'znak pro sbalený pruh');
});

test('pod jménem v patičce menu je pozice ve firmě (users.position), ne role', async () => {
  const radek = html => html.match(/<div class="sidebar-user-role">([^<]*)<\/div>/)?.[1];

  const jednatel = await vykresli(uzivatel({ position: '  Jednatel <b> ' }));
  assert.equal(radek(jednatel), 'Jednatel &lt;b&gt;', 'pozice escapovaná, bez okrajových mezer');

  const clenTymu = await vykresli(uzivatel({ is_admin: false, position: 'Koordinátorka' }));
  assert.equal(radek(clenTymu), 'Koordinátorka');

  for (const position of [undefined, null, '', '   ']) {
    const html = await vykresli(uzivatel({ position }));
    assert.ok(html.includes('class="sidebar-user-name"'), 'patička se jménem zůstává');
    assert.ok(!html.includes('sidebar-user-role'), `bez pozice (${JSON.stringify(position)}) řádek pod jménem není, role se neukazuje`);
  }
  assert.ok(!(await vykresli(null)).includes('sidebar-user-role'), 'stránka bez uživatele');
});

describe('levé menu', () => {
  test('ukazuje jen sekce, které uživatel smí', async () => {
    const html = await vykresli(uzivatel({ is_admin: false, can: k => k.startsWith('prace') }), '/prace');
    assert.ok(html.includes('Můj čas'), 'povolená sekce je vidět');
    assert.ok(html.includes('<span class="nav-label">Práce</span>'), 'značka nav-label má očekávaný tvar – jinak by negativní kontroly níž prošly naprázdno');
    for (const text of ['Domovská stránka', 'Projekty', 'Monitoring', 'Účetnictví', 'CRM', 'Marketing', 'Nastavení', 'Lidé &amp; Kultura']) {
      assert.ok(!html.includes(`<span class="nav-label">${text}</span>`), `${text} v menu není`);
    }
  });

  test('šablona nakreslí přesně menu ze sestavMenu: správce, člen týmu, koordinátorka i stránka bez uživatele', async () => {
    const pripady = [
      [uzivatel(), '/'],
      [uzivatel(), '/ucetnictvi/upominky'],
      [uzivatel(), '/nastaveni/healthchecky'],
      [clen(), '/prace/ukoly/3'],
      [koordinatorka(), '/ucetnictvi/poptavky/5'],
      [null, '/neexistuje?x=1'],
    ];
    for (const [user, cesta] of pripady) {
      const menu = menuZHtml(await vykresli(user, cesta));
      assert.deepEqual(menu, ocekavane(sestavMenu(user, cesta)), `${user?.last_name ?? 'bez uživatele'} na ${cesta}`);
    }
  });

  test('správce: pořadí sekcí, Účetnictví ve třech úrovních, odkaz sekce i skupiny na první podstránku', async () => {
    const menu = menuZHtml(await vykresli(uzivatel()));
    assert.deepEqual(menu.map(p => [p.label, p.odkaz]), [
      ['Domovská stránka', '/'],
      ['Projekty', '/projekty'],
      ['Práce', '/prace/prehled'],
      ['Monitoring', '/monitoring/prehled'],
      ['Účetnictví', '/ucetnictvi/prehled'],
      ['CRM', '/crm/prehled'],
      ['Obchod', '/obchod/prehled'],
      ['Marketing', '/marketing'],
      ['Nastavení', '/nastaveni/firma'],
      ['Lidé & Kultura', '/lide/tym'],
    ]);
    const ucetnictvi = menu.find(p => p.klic === 'ucetnictvi');
    assert.deepEqual(ucetnictvi.polozky.map(p => (p.typ === 'skupina' ? [p.label, p.odkaz, p.polozky.map(s => s.label)] : p.label)), [
      'Finanční přehled',
      ['Poptávky', '/ucetnictvi/poptavky', ['Přijaté poptávky', 'Vydané poptávky']],
      ['Nabídky', '/ucetnictvi/prijate-nabidky', ['Přijaté nabídky', 'Vydané nabídky']],
      ['Objednávky', '/ucetnictvi/objednavky', ['Přijaté objednávky', 'Vydané objednávky']],
      ['Faktury', '/ucetnictvi/prijate-faktury', ['Přijaté faktury', 'Vydané faktury', 'Zálohové faktury', 'Dobropisy', 'Upomínky']],
      'Účtenky',
      'Banka',
      'Interní doklady',
      'Uzávěrka pro POHODU',
      'Odměny pletařkám',
    ]);
    // Do hloubky: odkaz sekce je první stránka, i když první položkou je skupina.
    const prvni = polozky => (polozky[0].polozky ? prvni(polozky[0].polozky) : polozky[0].odkaz);
    for (const u of uzly(menu).filter(u => u.polozky)) assert.equal(u.odkaz, prvni(u.polozky), `${u.label}: odkaz je první podstránka`);
  });

  test('bez práva na první podstránku vede sekce i skupina na další, kterou uživatel smí', async () => {
    const zakazane = ['ucetnictvi.prehled', 'monitoring.prehled', 'monitoring.vps', 'ucetnictvi.prijate-faktury'];
    const menu = menuZHtml(await vykresli(uzivatel({ can: k => !zakazane.includes(k) })));
    const ucetnictvi = menu.find(p => p.klic === 'ucetnictvi');
    assert.equal(ucetnictvi.odkaz, '/ucetnictvi/poptavky', 'první je skupina Poptávky');
    assert.ok(!uzly([ucetnictvi]).some(u => u.odkaz === '/ucetnictvi/prehled'), 'nepovolená podstránka v menu není');
    assert.equal(ucetnictvi.polozky.find(p => p.klic === 'faktury').odkaz, '/ucetnictvi/vydane-faktury');
    assert.equal(menu.find(p => p.klic === 'monitoring').odkaz, '/monitoring/domeny');
  });

  test('rozbaluje jen šipka: u správce 12 šipek, osm sekcí s podstránkami a čtyři skupiny Účetnictví', async () => {
    const html = await vykresli(uzivatel(), '/ucetnictvi/objednavky/12');
    assert.doesNotMatch(html, /class="nav-link"[^>]*data-toggle/, 'odkaz sekce nic nerozbaluje');
    assert.doesNotMatch(html, /<button[^>]*class="nav-(?:sub-)?link"/, 'sekce ani skupina není tlačítko');
    // Šipku má každá sekce s podstránkami (Práce, Monitoring, Účetnictví, CRM,
    // Obchod, Marketing, Nastavení, Lidé & Kultura) a každá skupina Účetnictví
    // (Poptávky, Nabídky, Objednávky, Faktury); Domovská stránka a Projekty jsou jediná
    // stránka bez šipky. Skupina s jedinou položkou zůstává skupinou.
    const sipky = html.match(/<button type="button" class="nav-rozbalit" data-toggle="sub"/g) ?? [];
    assert.equal(sipky.length, 12);
    const menu = menuZHtml(html);
    assert.equal(uzly(menu).filter(u => u.polozky).length, sipky.length, 'šipka patří každé sekci a skupině');
    assert.deepEqual(otevrene(menu), ['ucetnictvi', 'objednavky'], 'rozbalená je cesta k otevřené stránce');
    assert.deepEqual(aktivni(menu), ['Přijaté objednávky']);
    assert.match(html, /<a href="\/ucetnictvi\/objednavky" class="nav-sub-link active" aria-current="page">Přijaté objednávky<\/a>/);
    // Člen týmu nevidí Vydané objednávky práce (jen pro správce), zboží ano
    // (vlastní právo, výchozí „vidí“): v menu je pod svým názvem.
    const objednavky = uzly(menuZHtml(await vykresli(clen(), '/'))).find(u => u.klic === 'objednavky');
    assert.deepEqual([objednavky.typ, objednavky.polozky.map(s => s.label)], ['skupina', ['Přijaté objednávky', 'Vydané objednávky – zboží']]);
    // Bez práva na zboží mu zůstane skupina se šipkou a jedinou položkou.
    const bezZbozi = clen({ 'ucetnictvi.vydane-objednavky-zbozi': false });
    const jedina = uzly(menuZHtml(await vykresli(bezZbozi, '/'))).find(u => u.klic === 'objednavky');
    assert.deepEqual([jedina.typ, jedina.polozky.map(s => s.label)], ['skupina', ['Přijaté objednávky']]);
  });

  test('vnořené seznamy: skupina je <li> seznamu sekce a nese vlastní obal se seznamem', async () => {
    const html = await vykresli(uzivatel(), '/ucetnictvi/upominky');
    const [ucetnictvi] = prvky(navigace(html, 'sidebar-nav')).filter(b => najdi(b, 'nav-obal')?.attrs.id === 'nav-ucetnictvi');
    const seznamSekce = prvky(najdi(ucetnictvi, 'nav-obal'))[0];
    const skupiny = prvky(seznamSekce).filter(li => ma(li, 'nav-podskupina'));
    assert.deepEqual(skupiny.map(li => najdi(li, 'nav-obal').attrs.id), ['nav-ucetnictvi-poptavky', 'nav-ucetnictvi-nabidky', 'nav-ucetnictvi-objednavky', 'nav-ucetnictvi-faktury']);
    for (const li of skupiny) {
      assert.equal(li.tag, 'li');
      assert.ok(ma(li, 'nav-item'), 'skupina je položka s vlastním stavem open');
      const seznam = prvky(najdi(li, 'nav-obal'))[0];
      assert.ok(seznam.tag === 'ul' && prvky(seznam).every(p => p.tag === 'li' && !ma(p, 'nav-item')), 'třetí úroveň je poslední');
    }
    // Každý obal má jedinečné id, šipky na ně odkazují.
    const idcka = [...html.matchAll(/<div class="nav-obal" id="([^"]+)"/g)].map(m => m[1]);
    assert.equal(new Set(idcka).size, idcka.length);
    assert.deepEqual([...html.matchAll(/aria-controls="(nav-[^"]+)"/g)].map(m => m[1]), idcka);
  });

  test('otevřená je jen cesta k aktivní stránce, aktivní odkaz má aria-current', async () => {
    const pripady = [
      ['/ucetnictvi/upominky', ['ucetnictvi', 'faktury'], ['Upomínky']],
      ['/ucetnictvi/vydane-faktury/abc123', ['ucetnictvi', 'faktury'], ['Vydané faktury']],
      ['/ucetnictvi/poptavky', ['ucetnictvi', 'poptavky'], ['Přijaté poptávky']],
      ['/ucetnictvi/banka', ['ucetnictvi'], ['Banka']],
      ['/crm/kontakty/5', ['crm'], ['Kontakty']],
      ['/', [], ['Domovská stránka']],
      ['/profil', [], []],
    ];
    for (const [cesta, otevreno, svitici] of pripady) {
      const html = await vykresli(uzivatel(), cesta);
      const menu = menuZHtml(html);
      assert.deepEqual(otevrene(menu), otevreno, `${cesta}: rozbaleno`);
      assert.deepEqual(aktivni(menu), svitici, `${cesta}: svítí`);
      assert.equal((html.match(/aria-current="page"/g) ?? []).length, svitici.length, `${cesta}: aria-current jen u aktivního odkazu`);
      assert.equal((html.match(/aria-expanded="true"/g) ?? []).length, otevreno.length, `${cesta}: aria-expanded jen na otevřené cestě`);
    }
  });

  test('každá sekce menu má ikonu', async () => {
    const nav = navigace(await vykresli(uzivatel()), 'sidebar-nav');
    const ikony = prvky(nav).map(blok => najdi(blok, 'nav-icon'));
    assert.equal(ikony.length, MENU_SEKCE.length);
    for (const ikona of ikony) {
      const svg = prvky(ikona)[0];
      assert.equal(svg?.tag, 'svg', 'ikona sekce z menu (src/ikony-sekci.js)');
      assert.ok(prvky(svg).length, 'ikona sekce není prázdná (klíč sekce v OBRYSY v src/ikony-sekci.js)');
    }
  });

  test('bez uživatele (stránky 404 a 500) menu nespadne a nic pro správce neukáže', async () => {
    for (const user of [null, undefined]) {
      const menu = menuZHtml(await vykresli(user, '/neexistuje?x=1#y'));
      const sekce = menu.map(p => p.klic ?? p.label);
      assert.ok(sekce.includes('ucetnictvi') && sekce.includes('crm'), 'běžné sekce zůstávají');
      assert.ok(!sekce.includes('nastaveni') && !sekce.includes('lide'), 'sekce jen pro správce ne');
      assert.deepEqual(aktivni(menu), []);
    }
  });

  test('koordinátorka: v Účetnictví jen skupiny Poptávky a Nabídky, na poptávce svítí Přijaté poptávky', async () => {
    const html = await vykresli(koordinatorka(), '/ucetnictvi/poptavky/5');
    const ucetnictvi = menuZHtml(html).find(p => p.klic === 'ucetnictvi');
    assert.deepEqual(ucetnictvi.polozky.map(p => [p.typ, p.label, p.odkaz, p.otevrena, p.polozky.map(s => [s.label, s.odkaz, s.aktivni])]), [
      ['skupina', 'Poptávky', '/ucetnictvi/poptavky', true, [['Přijaté poptávky', '/ucetnictvi/poptavky', true]]],
      ['skupina', 'Nabídky', '/ucetnictvi/vydane-nabidky', false, [['Vydané nabídky', '/ucetnictvi/vydane-nabidky', false]]],
    ]);
    assert.match(html, /<a href="\/ucetnictvi\/poptavky" class="nav-sub-link active" aria-current="page">Přijaté poptávky<\/a>/);
  });
});

describe('spodní lišta na mobilu', () => {
  const ucetnictvi = lista => lista.find(z => z.label === 'Účetnictví');

  test('koordinátorka s poptávkami vidí Účetnictví, záložka vede na Přijaté poptávky a svítí na poptávce', async () => {
    const lista = spodniLista(await vykresli(koordinatorka(), '/'));
    assert.deepEqual(lista.map(z => z.label), ['Přehled', 'Účetnictví', 'CRM', 'Marketing', 'Monitoring', 'Profil'], 'ostatní záložky beze změny');
    assert.deepEqual(ucetnictvi(lista), { label: 'Účetnictví', odkaz: '/ucetnictvi/poptavky', aktivni: false });
    assert.equal(lista.find(z => z.label === 'Přehled').aktivni, true, 'Přehled svítí na / jako dosud');
    const naPoptavce = spodniLista(await vykresli(koordinatorka(), '/ucetnictvi/poptavky/5'));
    assert.equal(ucetnictvi(naPoptavce).aktivni, true);
    assert.deepEqual(naPoptavce.filter(z => z.aktivni).map(z => z.label), ['Účetnictví']);
  });

  test('správce: Účetnictví vede na Finanční přehled a svítí se stránkou sekce i ve skupině', async () => {
    assert.deepEqual(ucetnictvi(spodniLista(await vykresli(uzivatel(), '/'))), { label: 'Účetnictví', odkaz: '/ucetnictvi/prehled', aktivni: false });
    for (const cesta of ['/ucetnictvi/prehled', '/ucetnictvi/upominky', '/ucetnictvi/vydane-faktury/abc123?strana=2']) {
      assert.equal(ucetnictvi(spodniLista(await vykresli(uzivatel(), cesta))).aktivni, true, cesta);
    }
    for (const cesta of ['/crm/firmy', '/ucetnictviX', '/']) {
      assert.equal(ucetnictvi(spodniLista(await vykresli(uzivatel(), cesta))).aktivni, false, cesta);
    }
  });

  test('pod /ucetnictvi bez stránky (403, 404) záložka svítí jako rozbalená sekce menu', async () => {
    for (const cesta of ['/ucetnictvi/objednavkyX', '/ucetnictvi/neexistuje?x=1']) {
      const html = await vykresli(uzivatel(), cesta);
      assert.equal(ucetnictvi(spodniLista(html)).aktivni, true, cesta);
      const zacatek = html.indexOf('<nav class="sidebar-nav"');
      const menuHtml = html.slice(zacatek, html.indexOf('</nav>', zacatek));
      assert.ok(zacatek > 0 && menuHtml.includes('nav-ucetnictvi'), `${cesta}: menu je na stránce`);
      assert.doesNotMatch(menuHtml, /aria-current="page"/, `${cesta}: v menu nesvítí žádná stránka`);
    }
  });

  test('bez jediné položky Účetnictví záložka není, ostatní zůstávají', async () => {
    const bez = clen(Object.fromEntries(KLICE_UCETNICTVI.map(k => [k, false])));
    const lista = spodniLista(await vykresli(bez, '/'));
    assert.equal(ucetnictvi(lista), undefined);
    assert.deepEqual(lista.map(z => z.label), ['Přehled', 'CRM', 'Marketing', 'Monitoring', 'Profil']);
  });
});
