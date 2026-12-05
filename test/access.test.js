// Přístupová matice – katalog, vyhodnocení práv a mapování URL.
//
// Nepotřebuje běžící server ani databázi:
//   node --test test/access.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import {
  ACCESS_SECTIONS, ACCESS_ITEMS, ACCESS_SUBITEMS, ACCESS_KEYS,
  accessItem, isAllowed, visibleItems, visibleSections, matchAccessItem,
} from '../src/access.js';

const spravce  = (access = {}) => ({ id: 1, is_admin: true,  access });
const uzivatel = (access = {}) => ({ id: 2, is_admin: false, access });

describe('katalog přístupů', () => {
  test('klíče jsou jedinečné a mají tvar sekce.polozka', () => {
    assert.equal(new Set(ACCESS_KEYS).size, ACCESS_KEYS.length);
    for (const item of ACCESS_ITEMS) {
      assert.match(item.key, /^[a-z-]+\.[a-z0-9-]+$/);
      assert.equal(item.key.split('.')[0], item.section.key);
    }
  });

  test('každá položka má popisek i cestu', () => {
    for (const item of ACCESS_ITEMS) {
      assert.ok(item.label, `${item.key} nemá popisek`);
      assert.ok(item.path?.startsWith('/'), `${item.key} nemá cestu`);
    }
  });
});

describe('vyhodnocení práv', () => {
  test('bez uloženého záznamu uživatel sekci vidí', () => {
    assert.equal(isAllowed(uzivatel(), 'ucetnictvi.banka'), true);
  });

  test('odškrtnutá sekce se skryje', () => {
    assert.equal(isAllowed(uzivatel({ 'ucetnictvi.banka': false }), 'ucetnictvi.banka'), false);
    assert.equal(isAllowed(spravce({ 'ucetnictvi.banka': false }), 'ucetnictvi.banka'), false);
  });

  test('zaškrtnutí nepovýší uživatele na správce', () => {
    assert.equal(isAllowed(uzivatel({ 'nastaveni.firma': true }), 'nastaveni.firma'), false);
    assert.equal(isAllowed(uzivatel({ 'monitoring.healthchecky': true }), 'monitoring.healthchecky'), false);
    assert.equal(isAllowed(spravce(), 'nastaveni.firma'), true);
    // Vydané objednávky jsou výdělky lidí: v Účetnictví, ale dál jen pro správce
    assert.equal(isAllowed(uzivatel(), 'ucetnictvi.vydane-objednavky'), false);
    assert.equal(isAllowed(uzivatel({ 'ucetnictvi.vydane-objednavky': true }), 'ucetnictvi.vydane-objednavky'), false);
    assert.equal(isAllowed(uzivatel(), 'ucetnictvi.objednavky'), true, 'přijaté objednávky zůstávají všem');
  });

  test('správce nepřijde o editor přístupů, ani když ho odškrtne', () => {
    assert.equal(isAllowed(spravce({ 'lide.pristupy': false }), 'lide.pristupy'), true);
    // …a Tým odebrat lze
    assert.equal(isAllowed(spravce({ 'lide.tym': false }), 'lide.tym'), false);
  });

  test('citlivé položky se musí zaškrtnout vědomě', () => {
    // Mzdy nesmí být vidět jen proto, že se někdo stal správcem. Bez
    // uloženého záznamu je defaultDeny drží zavřené.
    assert.equal(isAllowed(spravce(), 'lide.mzdy'), false);
    assert.equal(isAllowed(spravce(), 'lide.ekonomika'), false);
    assert.equal(isAllowed(spravce({ 'lide.mzdy': true }), 'lide.mzdy'), true);
    assert.equal(isAllowed(spravce({ 'lide.mzdy': false }), 'lide.mzdy'), false);

    // Zbytek katalogu se chová dál po starém – nasazení nikoho neodřízne
    assert.equal(isAllowed(spravce(), 'lide.tym'), true);
    assert.equal(isAllowed(spravce(), 'ucetnictvi.vydane-objednavky'), true);

    // A role je pořád tvrdší než matice
    assert.equal(isAllowed(uzivatel({ 'lide.mzdy': true }), 'lide.mzdy'), false);
  });

  test('podpráva platí jen se svou položkou, jen pro správce a jen vědomě zaškrtnutá', () => {
    const vse = 'ucetnictvi.poptavky-vse';
    // Všechny systémy (jednatel): bez uloženého záznamu je nemá ani správce.
    assert.equal(isAllowed(spravce(), vse), false);
    assert.equal(isAllowed(spravce({ [vse]: true }), vse), true);
    assert.equal(isAllowed(spravce({ [vse]: false }), vse), false);
    // Bez Poptávek nic nerozšiřuje.
    assert.equal(isAllowed(spravce({ [vse]: true, 'ucetnictvi.poptavky': false }), vse), false);
    // Role je tvrdší než matice: člen týmu ani zaškrtnutím.
    assert.equal(isAllowed(uzivatel({ [vse]: true }), vse), false);
    // Podpráva nebere nadřazené položce nic.
    assert.equal(isAllowed(uzivatel(), 'ucetnictvi.poptavky'), true);

    // Syrový objekt z ACCESS_SECTIONS nenese položku nad sebou ani sekci;
    // isAllowed ho dohledá podle klíče, jinak by kontrolu položky a role přeskočil.
    const surove = ACCESS_SECTIONS.find(s => s.key === 'ucetnictvi').items
      .find(i => i.key === 'ucetnictvi.poptavky').podprava[0];
    assert.equal(surove.parent, undefined);
    assert.equal(isAllowed(spravce({ [vse]: true, 'ucetnictvi.poptavky': false }), surove), false, 'bez Poptávek');
    assert.equal(isAllowed(spravce({ [vse]: true }), surove), true);
    const nastaveni = ACCESS_SECTIONS.find(s => s.key === 'nastaveni');
    const polozkaNastaveni = nastaveni.items.find(i => !i.adminOnly);
    assert.ok(nastaveni.adminOnly && polozkaNastaveni && polozkaNastaveni.section === undefined,
      'položka Nastavení bez vlastního adminOnly, sekci nese jen katalog');
    assert.equal(isAllowed(uzivatel({ [polozkaNastaveni.key]: true }), polozkaNastaveni), false, 'role sekce platí i pro syrový objekt');
  });

  test('nepřihlášený nevidí nic, neznámý klíč neomezuje', () => {
    assert.equal(isAllowed(null, 'crm.firmy'), false);
    assert.equal(isAllowed(uzivatel(), 'neexistuje.klic'), true);
  });

  test('sekce bez viditelné položky vypadne z menu', () => {
    const bezUcetnictvi = uzivatel(Object.fromEntries(
      ACCESS_SECTIONS.find(s => s.key === 'ucetnictvi').items.map(i => [i.key, false])
    ));
    const klice = visibleSections(bezUcetnictvi).map(s => s.key);
    assert.ok(!klice.includes('ucetnictvi'));
    assert.ok(!klice.includes('nastaveni'), 'Nastavení je jen pro správce');
    assert.ok(klice.includes('crm'));

    const monitoring = ACCESS_SECTIONS.find(s => s.key === 'monitoring');
    assert.deepEqual(visibleItems(uzivatel(), monitoring).map(i => i.key), ['monitoring.vps', 'monitoring.domeny']);
    assert.equal(visibleItems(spravce(), monitoring).length, 3);
  });
});

describe('katalog odpovídá skutečným routám', () => {
  // Položka v matici a v menu, ke které neexistuje routa, se projeví až
  // tím, že na ni někdo klikne a dostane 404. Přesně to se stalo
  // u /lide/mzdy, /lide/ekonomika a /lide/podklady.
  const zdroj = readdirSync(new URL('../src/routes/', import.meta.url))
    .filter(f => f.endsWith('.js'))
    .map(f => readFileSync(new URL(`../src/routes/${f}`, import.meta.url), 'utf8'))
    .join('\n');

  // Hledá se registrace routy, ne výskyt řetězce kdekoli – cesta se
  // objevuje i v currentPath předávaném do šablony, což by kontrolu
  // odbylo a test by nechytil nic.
  const registrovane = new Set(
    [...zdroj.matchAll(/fastify\.(?:get|post)\(\s*['"]([^'"]+)['"]/g)].map(m => m[1])
  );

  test('každá položka katalogu má registrovanou routu', () => {
    const chybi = ACCESS_ITEMS
      .filter(i => !registrovane.has(i.path))
      .map(i => `${i.key} → ${i.path}`);
    assert.deepEqual(chybi, [], 'katalog slibuje cesty, které nikam nevedou');
  });
});

describe('mapování URL na položku katalogu', () => {
  const key = url => matchAccessItem(url)?.key ?? null;

  test('přesná i podstromová shoda', () => {
    assert.equal(key('/'), 'home.prehled');
    assert.equal(key('/ucetnictvi/uctenky'), 'ucetnictvi.uctenky');
    assert.equal(key('/ucetnictvi/uctenky/42/upravit'), 'ucetnictvi.uctenky');
    assert.equal(key('/ucetnictvi/prijate-faktury/gdrive/import'), 'ucetnictvi.prijate-faktury');
    assert.equal(key('/projekty/podprojekty/7'), 'projekty.seznam');
  });

  test('domovská stránka nechytá všechno ostatní', () => {
    assert.equal(key('/profil'), null);
    assert.equal(key('/api/v1/orders'), null);
    assert.equal(key('/static/css/layout.css'), null);
  });

  test('při překryvu vyhrává nejdelší cesta', () => {
    assert.equal(key('/nastaveni'), null, 'stará adresa osobního nastavení mimo matici, přesměruje na profil');
    assert.equal(key('/nastaveni/firma'), 'nastaveni.firma');
    assert.equal(key('/nastaveni/healthchecky/3/toggle'), 'monitoring.healthchecky');
    assert.equal(key('/nastaveni/notifikace/kanal/vytvorit'), 'monitoring.healthchecky');
  });

  test('vedlejší cesty patří ke své sekci', () => {
    assert.equal(key('/crm/smlouvy/9/smazat'), 'crm.firmy');
    assert.equal(key('/ucetnictvi/migrace'), 'ucetnictvi.objednavky');
  });

  test('query a fragment nevadí', () => {
    assert.equal(key('/lide/tym?q=novak'), 'lide.tym');
    assert.equal(key('/lide/tym/abc123#pristupy'), 'lide.tym');
  });

  test('každá položka katalogu se najde podle vlastní cesty', () => {
    for (const item of ACCESS_ITEMS) {
      assert.equal(matchAccessItem(item.path)?.key, item.key, `${item.key} → ${item.path}`);
    }
  });

  test('accessItem vrací položku i sekci', () => {
    assert.equal(accessItem('crm.kontakty').section.label, 'CRM');
    assert.equal(accessItem('nesmysl'), null);
  });
});

describe('podpráva', () => {
  test('má klíč v matici, rodiče i sekci, ale žádnou cestu', () => {
    assert.ok(ACCESS_SUBITEMS.length >= 1);
    for (const sub of ACCESS_SUBITEMS) {
      assert.ok(ACCESS_KEYS.includes(sub.key), `${sub.key} se ukládá v matici`);
      assert.ok(!ACCESS_ITEMS.some(i => i.key === sub.key), `${sub.key} není položka menu ani strážce`);
      assert.match(sub.key, /^[a-z-]+\.[a-z0-9-]+$/);
      assert.ok(sub.key.startsWith(sub.parent.key), `${sub.key} navazuje na ${sub.parent.key}`);
      assert.equal(sub.section, sub.parent.section);
      assert.equal(sub.path, undefined, 'podpráva nerozhoduje o adrese');
      assert.ok(sub.label);
      assert.equal(accessItem(sub.key).parent.key, sub.parent.key);
      // Bez defaultDeny by ji dostal každý, kdo nemá uložený záznam.
      assert.equal(sub.defaultDeny, true, `${sub.key} se zaškrtává vědomě`);
    }
  });

  test('adresa poptávky dál patří Poptávkám, ne podprávu', () => {
    assert.equal(matchAccessItem('/ucetnictvi/poptavky/abc')?.key, 'ucetnictvi.poptavky');
  });

  test('podpráva není v menu ani mezi viditelnými položkami', () => {
    const vse = { 'ucetnictvi.poptavky-vse': true };
    const klice = visibleSections(spravce(vse)).flatMap(s => s.items.map(i => i.key));
    assert.ok(!klice.includes('ucetnictvi.poptavky-vse'));
  });
});
