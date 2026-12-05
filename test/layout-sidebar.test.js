// Rozložení aplikace (views/layouts/base.ejs) bez serveru i databáze:
// šablona se vykreslí přímo přes EJS s napodobeným uživatelem. Hlídá jen
// to, co by se v prohlížeči projevilo – pořadí inline skriptu proti stylům
// a filtrování menu podle přístupové matice.
//
//   node --test test/layout-sidebar.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';

const base = fileURLToPath(new URL('../views/layouts/base.ejs', import.meta.url));

function uzivatel(prepis = {}) {
  return {
    id: 1, is_admin: true, first_name: 'Test', last_name: 'Správce', email: 't@example.invalid',
    photo: null, bezici_mereni: null, can: () => true, canSection: () => true, ...prepis,
  };
}

const vykresli = (user, currentPath = '/') =>
  ejs.renderFile(base, { body: '<p>obsah</p>', pageTitle: 'Test', currentPath, user });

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

test('menu ukazuje jen sekce, které uživatel smí', async () => {
  const html = await vykresli(uzivatel({
    is_admin: false,
    can: k => k.startsWith('prace'),
    canSection: k => k === 'prace',
  }), '/prace');
  assert.ok(html.includes('Můj čas'), 'povolená sekce je vidět');
  assert.ok(html.includes('<span class="nav-label">Práce</span>'), 'značka nav-label má očekávaný tvar – jinak by negativní kontroly níž prošly naprázdno');
  for (const text of ['Domovská stránka', 'Projekty', 'Monitoring', 'Účetnictví', 'CRM', 'Marketing', 'Nastavení', 'Lidé &amp; Kultura']) {
    assert.ok(!html.includes(`<span class="nav-label">${text}</span>`), `${text} v menu není`);
  }
});

// Skupiny menu: název, odkaz skupiny a podpoložky v pořadí, jak je menu ukazuje.
function skupiny(html) {
  return html.split('<div class="nav-skupina">').slice(1).map(kus => ({
    nazev: kus.match(/<span class="nav-label">([^<]*)<\/span>/)?.[1],
    odkaz: kus.match(/<a href="([^"]*)" class="nav-link"/)?.[1],
    podstranky: [...kus.split('</ul>')[0].matchAll(/<a href="([^"]*)" class="nav-sub-link/g)].map(m => m[1]),
  }));
}

test('název skupiny vede na její první podstránku', async () => {
  const seznam = skupiny(await vykresli(uzivatel()));
  assert.deepEqual(seznam.map(s => [s.nazev, s.odkaz]), [
    ['Práce', '/prace'],
    ['Monitoring', '/monitoring'],
    ['Účetnictví', '/ucetnictvi/prehled'],
    ['CRM', '/crm/firmy'],
    ['Marketing', '/marketing'],
    ['Nastavení', '/nastaveni/firma'],
    ['Lidé &amp; Kultura', '/lide/tym'],
  ]);
  for (const s of seznam) assert.equal(s.odkaz, s.podstranky[0], `${s.nazev}: odkaz skupiny je první podpoložka`);
});

test('bez práva na první podstránku vede skupina na další, kterou uživatel smí', async () => {
  const seznam = skupiny(await vykresli(uzivatel({ can: k => k !== 'ucetnictvi.prehled' && k !== 'monitoring.vps' })));
  const ucetnictvi = seznam.find(s => s.nazev === 'Účetnictví');
  assert.equal(ucetnictvi.odkaz, '/ucetnictvi/poptavky');
  assert.ok(!ucetnictvi.podstranky.includes('/ucetnictvi/prehled'), 'nepovolená podstránka v menu není');
  assert.equal(seznam.find(s => s.nazev === 'Monitoring').odkaz, '/monitoring/domeny');
});

test('rozbaluje jen šipka, odkaz skupiny je obyčejný odkaz', async () => {
  const html = await vykresli(uzivatel(), '/ucetnictvi/objednavky/12');
  assert.doesNotMatch(html, /class="nav-link"[^>]*data-toggle/, 'odkaz skupiny nic nerozbaluje');
  assert.doesNotMatch(html, /<button[^>]*class="nav-link"/, 'skupina už není tlačítko');
  const sipky = html.match(/<button type="button" class="nav-rozbalit" data-toggle="sub"/g) ?? [];
  assert.equal(sipky.length, 7, 'každá skupina má svou šipku');
  const otevrena = html.match(/<div class="nav-item open">[\s\S]*?<span class="nav-label">([^<]*)<\/span>/)?.[1];
  assert.equal(otevrena, 'Účetnictví', 'skupina s otevřenou stránkou je rozbalená');
  assert.match(html, /<a href="\/ucetnictvi\/objednavky" class="nav-sub-link active">Přijaté objednávky<\/a>/);
});
