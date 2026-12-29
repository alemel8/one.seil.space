// Přístupová matice – katalog, vyhodnocení práv a mapování URL.
//
// Nepotřebuje běžící server ani databázi:
//   node --test test/access.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import {
  ACCESS_SECTIONS, ACCESS_ITEMS, ACCESS_SUBITEMS, ACCESS_KEYS, VERZE_KATALOGU, FINANCNI_KLICE,
  accessItem, isAllowed, visibleItems, visibleSections, matchAccessItem, matchesPath,
  druhUzlu, overKatalog,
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

describe('strom Účetnictví', () => {
  const ucetnictvi = ACCESS_SECTIONS.find(s => s.key === 'ucetnictvi');

  // Listy stromu do hloubky, v pořadí, jak je menu ukazuje.
  const listyStromu = strom => strom.flatMap(u => (druhUzlu(u) === 'skupina' ? u.items : [u]))
    .filter(u => druhUzlu(u) === 'list');

  test('menu má tři úrovně: Finanční přehled, Poptávky, Nabídky, Objednávky, Faktury, Účtenky, Banka, Interní doklady, Uzávěrka, Odměny pletařkám', () => {
    const tvar = ucetnictvi.strom.map(u => (druhUzlu(u) === 'skupina'
      ? [u.skupina, u.label, u.items.map(v => v.key ?? v.odkaz)]
      : u.key ?? u.odkaz));
    assert.deepEqual(tvar, [
      'ucetnictvi.prehled',
      ['poptavky', 'Poptávky', ['ucetnictvi.poptavky', 'ucetnictvi.vydane-poptavky']],
      ['nabidky', 'Nabídky', ['ucetnictvi.prijate-nabidky', 'ucetnictvi.vydane-nabidky']],
      ['objednavky', 'Objednávky', ['ucetnictvi.objednavky', 'ucetnictvi.vydane-objednavky', 'ucetnictvi.vydane-objednavky-zbozi']],
      ['faktury', 'Faktury', ['ucetnictvi.prijate-faktury', 'ucetnictvi.vydane-faktury', 'ucetnictvi.zalohove-faktury', 'ucetnictvi.dobropisy', 'ucetnictvi.upominky']],
      'ucetnictvi.uctenky',
      'ucetnictvi.banka',
      'ucetnictvi.interni-doklady',
      'ucetnictvi.uzaverka',
      'ucetnictvi.odmeny-pletarek',
    ]);
  });

  test('ploché položky jsou listy stromu ve stejném pořadí, pořadí klíčů se nemění', () => {
    for (const section of ACCESS_SECTIONS.filter(s => s.strom)) {
      const listy = listyStromu(section.strom);
      assert.equal(section.items.length, listy.length, section.key);
      listy.forEach((list, i) => assert.equal(section.items[i], list, `${section.key}: ${list.key} je týž objekt na téže pozici`));
    }
    // Pořadí je pořadí řádků v matici i otisk katalogu.
    assert.deepEqual(ucetnictvi.items.map(i => i.key), [
      'ucetnictvi.prehled', 'ucetnictvi.poptavky', 'ucetnictvi.vydane-poptavky', 'ucetnictvi.prijate-nabidky', 'ucetnictvi.vydane-nabidky',
      'ucetnictvi.objednavky', 'ucetnictvi.vydane-objednavky', 'ucetnictvi.vydane-objednavky-zbozi',
      'ucetnictvi.prijate-faktury', 'ucetnictvi.vydane-faktury', 'ucetnictvi.upominky',
      'ucetnictvi.uctenky', 'ucetnictvi.banka', 'ucetnictvi.uzaverka', 'ucetnictvi.odmeny-pletarek',
    ]);
  });

  test('otisk katalogu se mění jen s klíči', () => {
    // Strom (etapa 1) otisk neměnil: '1cdf3874ba46' jako ploché Účetnictví.
    // Otevřený formulář Přístupů s jiným otiskem se neuloží. Nový klíč otisk
    // změní záměrně a test se pak přepíše vědomě: crm.pletarky (migrace 065)
    // a ucetnictvi.vydane-nabidky (migrace 067), ucetnictvi.vydane-poptavky
    // a ucetnictvi.prijate-nabidky (migrace 068), obchod.katalog (migrace 070),
    // obchod.sklad (migrace 071), obchod.nastaveni (jen správce, bez migrace),
    // marketing.feedy (práva ze Synchronizace, migrace 073), obchod.slevy
    // (migrace 074 ho zkopírovala z obchod.nastaveni), marketing.produkty
    // (práva z Přehledu, migrace 076), marketing.rozpocet (práva z Přehledu,
    // migrace 077), řádky rozsahu e-shopů ve formuláři (migrace 078, bez
    // nového klíče: starý formulář by omezení potichu vypnul), řádky
    // podprojektů místo e-shopů (migrace 079, bez nového klíče: starý
    // formulář by výběr e-shopů neuložil a omezení by potichu vypnul),
    // Přehled jako první stránka Práce, Monitoringu, CRM a Obchodu
    // (prace.prehled, monitoring.prehled, crm.prehled, obchod.prehled, bez migrace),
    // marketing.rozesilky (práva z Přehledu, migrace 088),
    // ucetnictvi.vydane-objednavky-zbozi (práva z Přijatých faktur, migrace 080),
    // prace.ukoly-vse (podprávo Všechny úkoly, defaultDeny, bez migrace),
    // ucetnictvi.uzaverka (zavřená, kdo nevidí faktury nebo účtenky, migrace 120),
    // ucetnictvi.odmeny-pletarek (defaultDeny, bez migrace).
    assert.equal(VERZE_KATALOGU, '0b589ab74edb');
  });

  test('žádné zpětné odkazy: list ve skupině nese jen její klíč a popisek', () => {
    assert.doesNotThrow(() => JSON.stringify(ACCESS_SECTIONS), 'katalog nemá cykly');
    const vsechnyUzly = ACCESS_SECTIONS.flatMap(s => [...(s.strom ?? []), ...s.items])
      .flatMap(u => (druhUzlu(u) === 'skupina' ? [u, ...u.items] : [u]))
      .flatMap(u => [u, ...(u.podprava ?? [])]);
    for (const uzel of vsechnyUzly) {
      assert.equal(uzel.section, undefined, `${uzel.key ?? uzel.odkaz ?? uzel.skupina} nenese sekci`);
      assert.equal(uzel.parent, undefined, `${uzel.key ?? uzel.odkaz ?? uzel.skupina} nenese rodiče`);
    }
    for (const list of ucetnictvi.items) {
      const skupina = ucetnictvi.strom.find(u => druhUzlu(u) === 'skupina' && u.items.includes(list));
      if (skupina) assert.deepEqual(list.skupina, { klic: skupina.skupina, label: skupina.label }, list.key);
      else assert.equal(list.skupina, undefined, `${list.key} je na druhé úrovni`);
    }
    // Skupina je jen popis, ne položka matice: kopie v ACCESS_ITEMS ji nese taky.
    assert.deepEqual(accessItem('ucetnictvi.upominky').skupina, { klic: 'faktury', label: 'Faktury' });
  });

  test('odkaz menu Zálohové faktury není položka matice, strážce ho hlídá právem Vydaných faktur', () => {
    const faktury = ucetnictvi.strom.find(u => u.skupina === 'faktury');
    const odkaz = faktury.items.find(u => druhUzlu(u) === 'odkaz');
    assert.deepEqual(odkaz, {
      odkaz: 'ucetnictvi.zalohove-faktury', label: 'Zálohové faktury',
      path: '/ucetnictvi/zalohove-faktury', pravo: 'ucetnictvi.vydane-faktury',
    });
    // V items by ho matice kreslila jako acc__<id>__undefined.
    assert.ok(ACCESS_SECTIONS.every(s => s.items.every(i => druhUzlu(i) === 'list')), 'items jsou jen listy');
    assert.ok(!ACCESS_KEYS.includes('ucetnictvi.zalohove-faktury'), 'odkaz menu nemá řádek v matici');
    assert.ok(ACCESS_KEYS.every(k => typeof k === 'string'));
    assert.equal(accessItem('ucetnictvi.zalohove-faktury'), null);

    assert.equal(matchAccessItem('/ucetnictvi/zalohove-faktury')?.key, 'ucetnictvi.vydane-faktury');
    assert.equal(matchAccessItem('/ucetnictvi/zalohove-faktury?strana=2&q=x')?.key, 'ucetnictvi.vydane-faktury');
    assert.equal(matchAccessItem('/ucetnictvi/zalohove-faktury/export.csv')?.key, 'ucetnictvi.vydane-faktury');
    assert.equal(isAllowed(uzivatel({ 'ucetnictvi.vydane-faktury': false }), matchAccessItem('/ucetnictvi/zalohove-faktury')), false,
      'bez Vydaných faktur strážce Zálohové nepustí');
  });

  test('každý list Účetnictví říká, jestli otevírá Finance; Přijaté poptávky ne', () => {
    for (const list of ucetnictvi.items) {
      assert.equal(typeof list.finance, 'boolean', `${list.key} nemá finance: true/false`);
    }
    assert.deepEqual(FINANCNI_KLICE, [
      'ucetnictvi.prehled', 'ucetnictvi.objednavky', 'ucetnictvi.vydane-objednavky',
      'ucetnictvi.prijate-faktury', 'ucetnictvi.vydane-faktury', 'ucetnictvi.upominky',
      'ucetnictvi.uctenky', 'ucetnictvi.banka', 'ucetnictvi.uzaverka',
    ]);
    assert.ok(!FINANCNI_KLICE.includes('ucetnictvi.poptavky'));
    assert.ok(!FINANCNI_KLICE.includes('ucetnictvi.vydane-nabidky'), 'nabídky Finanční přehled neotevřou');
    assert.ok(!FINANCNI_KLICE.includes('ucetnictvi.vydane-poptavky'), 'nákup Finanční přehled neotevře');
    assert.ok(!FINANCNI_KLICE.includes('ucetnictvi.prijate-nabidky'), 'nákup Finanční přehled neotevře');
    assert.ok(!FINANCNI_KLICE.includes('ucetnictvi.odmeny-pletarek'), 'odměny Finanční přehled neotevřou');
  });

  test('seznam poptávek se jmenuje Přijaté poptávky ve skupině Poptávky, klíč i adresa zůstaly', () => {
    const list = accessItem('ucetnictvi.poptavky');
    assert.deepEqual([list.label, list.path, list.skupina],
      ['Přijaté poptávky', '/ucetnictvi/poptavky', { klic: 'poptavky', label: 'Poptávky' }]);
    // Stránka 403 i matice Přístupů ukazují popisek bez skupiny, musí obstát sám.
    assert.equal(matchAccessItem('/ucetnictvi/poptavky/abc')?.label, 'Přijaté poptávky');
  });

  test('matchesPath porovnává po segmentech a umí exact', () => {
    assert.equal(matchesPath('/ucetnictvi/objednavky', '/ucetnictvi/objednavky'), true);
    assert.equal(matchesPath('/ucetnictvi/objednavky/12', '/ucetnictvi/objednavky'), true);
    assert.equal(matchesPath('/ucetnictvi/objednavkyX', '/ucetnictvi/objednavky'), false);
    assert.equal(matchesPath('/prace/ukoly', '/prace', true), false);
    assert.equal(matchesPath('/prace', '/prace', true), true);
    assert.equal(matchesPath('/profil', '/', true), false);
  });
});

describe('kontrola katalogu při startu (overKatalog)', () => {
  // Zkouší se na kopiích, živý katalog zůstává, jak je.
  const kopie = () => structuredClone(ACCESS_SECTIONS);
  const sekce = (k, klic) => k.find(s => s.key === klic);
  const skupina = (k, klic) => sekce(k, 'ucetnictvi').strom.find(u => u.skupina === klic);
  const list = (k, klic) => sekce(k, klic.split('.')[0]).strom?.flatMap(u => (druhUzlu(u) === 'skupina' ? u.items : [u]))
    .find(u => u.key === klic) ?? sekce(k, klic.split('.')[0]).items.find(u => u.key === klic);
  const odkaz = k => skupina(k, 'faktury').items.find(u => druhUzlu(u) === 'odkaz');
  const spadne = (uprava, chyba) => {
    const k = kopie();
    uprava(k);
    assert.throws(() => overKatalog(k), chyba);
  };

  test('živý katalog i jeho nezměněná kopie projdou', () => {
    assert.doesNotThrow(() => overKatalog());
    assert.doesNotThrow(() => overKatalog(kopie()));
  });

  test('prázdná a vnořená skupina', () => {
    spadne(k => { skupina(k, 'poptavky').items = []; }, /skupina poptavky je prázdná/);
    spadne(k => { delete skupina(k, 'poptavky').items; }, /skupina poptavky je prázdná/);
    spadne(k => {
      const faktury = skupina(k, 'faktury');
      const upominky = faktury.items.pop();
      faktury.items.push({ skupina: 'upominky', label: 'Upomínky', items: [upominky] });
    }, /skupina upominky je vnořená ve skupině faktury/);
    // Skupina bez názvu: neprojde sama ani jako obal vnořené skupiny.
    spadne(k => { skupina(k, 'poptavky').skupina = ''; }, /skupina bez názvu/);
    spadne(k => {
      const faktury = skupina(k, 'faktury');
      faktury.skupina = '  ';
      const upominky = faktury.items.pop();
      faktury.items.push({ skupina: 'upominky', label: 'Upomínky', items: [upominky] });
    }, /skupina bez názvu/);
  });

  test('skupina a odkaz menu jen ve stromu', () => {
    spadne(k => { sekce(k, 'crm').items.push({ skupina: 'x', label: 'X', items: [{ key: 'crm.x', label: 'X', path: '/crm/x' }] }); },
      /crm: skupina nebo odkaz menu patří do stromu/);
    spadne(k => { sekce(k, 'ucetnictvi').strom.push({ label: 'Bez druhu', path: '/ucetnictvi/nic' }); }, /uzel bez key, odkaz i skupina/);
  });

  test('stejná adresa dvakrát: cesta, extraPaths i odkaz menu', () => {
    spadne(k => { list(k, 'ucetnictvi.uctenky').path = '/ucetnictvi/banka'; }, /adresa \/ucetnictvi\/banka je v katalogu víckrát/);
    spadne(k => { list(k, 'ucetnictvi.banka').extraPaths.push('/crm/smlouvy'); }, /adresa \/crm\/smlouvy je v katalogu víckrát/);
    spadne(k => { odkaz(k).path = '/ucetnictvi/upominky'; }, /adresa \/ucetnictvi\/upominky je v katalogu víckrát/);
    // Adresa odkazu v extraPaths jiného listu, než kterým se odkaz řídí.
    spadne(k => {
      list(k, 'ucetnictvi.vydane-faktury').extraPaths = [];
      list(k, 'ucetnictvi.prijate-faktury').extraPaths = ['/ucetnictvi/zalohove-faktury'];
    }, /adresa \/ucetnictvi\/zalohove-faktury je v katalogu víckrát/);
    // Druhý odkaz menu na téže adrese.
    spadne(k => { skupina(k, 'faktury').items.push({ ...odkaz(k), odkaz: 'ucetnictvi.zalohy-2' }); },
      /adresa \/ucetnictvi\/zalohove-faktury je v katalogu víckrát/);
  });

  test('vadná adresa nebo extraPaths', () => {
    spadne(k => { delete list(k, 'crm.kontakty').path; }, /crm\.kontakty: adresa undefined musí být řetězec/);
    spadne(k => { list(k, 'ucetnictvi.banka').extraPaths = '/api/banka'; }, /extraPaths musí být pole/);
  });

  test('odkaz menu s cizím právem, s překlepem nebo bez mapování ve strážci', () => {
    spadne(k => { odkaz(k).pravo = 'crm.firmy'; }, /právo crm\.firmy není list sekce ucetnictvi/);
    spadne(k => { odkaz(k).pravo = 'ucetnictvi.vydane-faktur'; }, /právo ucetnictvi\.vydane-faktur není list sekce ucetnictvi/);
    spadne(k => { list(k, 'ucetnictvi.vydane-faktury').extraPaths = []; },
      /strážce mapuje \/ucetnictvi\/zalohove-faktury jinam než na ucetnictvi\.vydane-faktury/);
    spadne(k => { odkaz(k).pravo = 'ucetnictvi.prijate-faktury'; },
      /strážce mapuje \/ucetnictvi\/zalohove-faktury jinam než na ucetnictvi\.prijate-faktury/);
  });

  test('menuPod jen na jiný list téže sekce, který sám pod nikým není', () => {
    spadne(k => { list(k, 'ucetnictvi.vydane-objednavky-zbozi').menuPod = 'ucetnictvi.vydane-objednavk'; },
      /ucetnictvi\.vydane-objednavky-zbozi: menuPod "ucetnictvi\.vydane-objednavk" není jiný list sekce ucetnictvi/);
    spadne(k => { list(k, 'ucetnictvi.vydane-objednavky-zbozi').menuPod = 'crm.firmy'; }, /menuPod "crm\.firmy" není jiný list sekce ucetnictvi/);
    spadne(k => { list(k, 'ucetnictvi.vydane-objednavky-zbozi').menuPod = 'ucetnictvi.vydane-objednavky-zbozi'; }, /není jiný list/);
    spadne(k => { list(k, 'ucetnictvi.vydane-objednavky').menuPod = 'ucetnictvi.objednavky'; },
      /ucetnictvi\.vydane-objednavky-zbozi: menuPod ucetnictvi\.vydane-objednavky je sám pod jiným listem/);
  });

  test('list Účetnictví bez finance: true/false', () => {
    spadne(k => { delete list(k, 'ucetnictvi.banka').finance; }, /ucetnictvi\.banka: chybí finance/);
    spadne(k => { list(k, 'ucetnictvi.poptavky').finance = 'ne'; }, /ucetnictvi\.poptavky: chybí finance/);
    // Jinde příznak povinný není.
    assert.equal(list(kopie(), 'crm.firmy').finance, undefined);
  });

  test('přehled sekce: nejvýš jeden a nikdy sám', () => {
    spadne(k => { sekce(k, 'crm').items.push({ key: 'crm.prehled-2', label: 'Druhý', path: '/crm/prehled-2', prehledSekce: true }); },
      /crm: víc přehledů sekce \(crm\.prehled, crm\.prehled-2\)/);
    spadne(k => { sekce(k, 'monitoring').items = sekce(k, 'monitoring').items.filter(i => i.prehledSekce); },
      /monitoring: přehled sekce bez další stránky/);
  });

  test('ohlásí všechny chyby najednou', () => {
    const k = kopie();
    skupina(k, 'poptavky').items = [];
    delete list(k, 'ucetnictvi.banka').finance;
    assert.throws(() => overKatalog(k), (err) => /prázdná/.test(err.message) && /ucetnictvi\.banka: chybí finance/.test(err.message));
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

  test('Odměny pletařkám vidí jen člověk s uloženým právem, omezený na podprojekty ani s ním', () => {
    const odmeny = 'ucetnictvi.odmeny-pletarek';
    // Výdělky, účty a data narození: ani správce je nevidí jen proto, že je správce.
    for (const kdo of [spravce(), uzivatel(), uzivatel({ 'ucetnictvi.uctenky': true }), null]) assert.equal(isAllowed(kdo, odmeny), false);
    for (const kdo of [spravce, uzivatel]) {
      assert.equal(isAllowed(kdo({ [odmeny]: true }), odmeny), true);
      assert.equal(isAllowed(kdo({ [odmeny]: false }), odmeny), false);
    }
    assert.equal(isAllowed({ ...uzivatel({ [odmeny]: true }), jen_vybrane_eshopy: true }, odmeny), false);
    // Strážce rout hlídá tímtéž právem i všechno pod seznamem.
    for (const cesta of ['/ucetnictvi/odmeny-pletarek', '/ucetnictvi/odmeny-pletarek/abc/soubor', '/ucetnictvi/odmeny-pletarek/schvalit/5']) {
      assert.equal(matchAccessItem(cesta)?.key, odmeny, cesta);
    }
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

  test('přehled sekce platí jen s další stránkou téže sekce', () => {
    // Bez záznamu v matici: vidí přehled, protože vidí i ostatní stránky.
    for (const k of ['prace.prehled', 'monitoring.prehled', 'crm.prehled']) assert.equal(isAllowed(uzivatel(), k), true, k);
    // Obchod má stránky jen s uloženým právem (defaultDeny), přehled je nemá, a přesto bez nich neotevře.
    assert.equal(isAllowed(spravce(), 'obchod.prehled'), false);
    assert.equal(isAllowed(spravce({ 'obchod.slevy': true }), 'obchod.prehled'), true);
    assert.equal(isAllowed(spravce({ 'obchod.slevy': true, 'obchod.prehled': false }), 'obchod.prehled'), false, 'vypnutý v matici');
    // Zaškrtnutý přehled bez další stránky nic neotevře.
    const jenPrehled = uzivatel({ 'crm.prehled': true, 'crm.firmy': false, 'crm.kontakty': false, 'crm.pletarky': false });
    assert.equal(isAllowed(jenPrehled, 'crm.prehled'), false);
    assert.ok(!visibleSections(jenPrehled).some(s => s.key === 'crm'), 'sekce s jediným přehledem z menu vypadne');
    // Omezený na podprojekty nevidí přehled CRM ani Obchodu (součty celé firmy), i když stránky sekce smí.
    const omezeny = { id: 3, is_admin: false, jen_vybrane_eshopy: true, access: { 'obchod.katalog': true } };
    assert.equal(isAllowed(omezeny, 'crm.prehled'), false);
    assert.equal(isAllowed(omezeny, 'obchod.prehled'), false);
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
    assert.deepEqual(visibleItems(uzivatel(), monitoring).map(i => i.key), ['monitoring.prehled', 'monitoring.vps', 'monitoring.domeny']);
    assert.equal(visibleItems(spravce(), monitoring).length, 4);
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
    // Právo na odměny už potřebuje PDF Dokladu o odměně v Účtenkách, stránka zatím
    // nestojí. S její routou patří sem zase prázdný seznam.
    assert.deepEqual(chybi, ['ucetnictvi.odmeny-pletarek → /ucetnictvi/odmeny-pletarek'], 'katalog slibuje cesty, které nikam nevedou');
  });

  test('každý odkaz menu má registrovanou routu', () => {
    // Odkaz menu v ACCESS_ITEMS není (nemá řádek v matici), menu na něj ale vede.
    const odkazy = ACCESS_SECTIONS.flatMap(s => (s.strom ?? []).flatMap(u => (druhUzlu(u) === 'skupina' ? u.items : [u])))
      .filter(u => druhUzlu(u) === 'odkaz');
    assert.deepEqual(odkazy.map(o => o.path), ['/ucetnictvi/zalohove-faktury', '/ucetnictvi/dobropisy', '/ucetnictvi/interni-doklady']);
    const chybi = odkazy.filter(o => !registrovane.has(o.path)).map(o => `${o.odkaz} → ${o.path}`);
    assert.deepEqual(chybi, [], 'menu slibuje cesty, které nikam nevedou');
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
    // Fotky a práce pletařky hlídá právo na Pletařky, i když je odkazuje karta poptávky.
    assert.equal(key('/crm/pletarky/9/prilohy/7/nahled'), 'crm.pletarky');
    assert.equal(key(`/crm/pletarky/9/reference/${'0'.repeat(32)}/smazat`), 'crm.pletarky');
    assert.equal(key('/crm/pletarky/9/podminky'), 'crm.pletarky');
    for (const cesta of ['', '?q=novak', `/${'0'.repeat(32)}/smazat`]) assert.equal(key(`/crm/pletarky/archiv${cesta}`), 'crm.pletarky', cesta);
    // Zakázku pletařky mění ten, kdo má Přijaté poptávky.
    for (const cesta of ['pletarky/zivnost', 'pletarky/zrusit', 'pletarky/prize-odeslana', 'pletarky/3/vymenit', 'pletarky/3/potvrzeni', 'prilohy/7/nahled', 'stitek-vyrobku']) {
      assert.equal(key(`/ucetnictvi/poptavky/9/${cesta}`), 'ucetnictvi.poptavky', cesta);
    }
    // Seznam zálohových faktur hlídá právo Vydaných faktur, detail bydlí pod nimi.
    assert.equal(key('/ucetnictvi/zalohove-faktury'), 'ucetnictvi.vydane-faktury');
    assert.equal(key('/ucetnictvi/zalohove-faktury?q=ZF&page=2'), 'ucetnictvi.vydane-faktury');
    assert.equal(key('/ucetnictvi/zalohove-fakturyX'), null);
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

  test('adresa poptávky dál patří Přijatým poptávkám, ne podprávu', () => {
    assert.equal(matchAccessItem('/ucetnictvi/poptavky/abc')?.key, 'ucetnictvi.poptavky');
  });

  test('podpráva není v menu ani mezi viditelnými položkami', () => {
    const vse = { 'ucetnictvi.poptavky-vse': true };
    const klice = visibleSections(spravce(vse)).flatMap(s => s.items.map(i => i.key));
    assert.ok(!klice.includes('ucetnictvi.poptavky-vse'));
  });
});
