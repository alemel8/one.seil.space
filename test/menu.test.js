// Levé menu z katalogu přístupů (src/menu.js): co uživatel vidí, co svítí
// a co je rozbalené. Nepotřebuje běžící server ani databázi:
//   node --test test/menu.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ACCESS_ITEMS, ACCESS_SECTIONS, accessItem, isAllowed } from '../src/access.js';
import { MENU_SEKCE, sestavMenu } from '../src/menu.js';
import { SEKCE_S_IKONOU } from '../src/ikony-sekci.js';
// currentPath detailu vydaného dokladu; modul rout se načte i bez databáze.
import { seznamVydanehoDokladu } from '../src/routes/invoices.js';

// Uživatel jako v src/server.js: řádek users s maticí `access` a zkratkou can.
function uzivatel({ is_admin = false, access = {} } = {}) {
  const user = { id: 1, is_admin, access };
  user.can = klic => isAllowed(user, klic);
  return user;
}
const spravce = (access = {}) => uzivatel({ is_admin: true, access });

const KLICE_UCETNICTVI = ACCESS_ITEMS.filter(i => i.section.key === 'ucetnictvi').map(i => i.key);

// Koordinátorka Dílny: z Účetnictví jen Přijaté poptávky a Vydané nabídky
// (migrace 067 převzala právo poptávek), ostatní klíče výslovně zakázané.
const JEJI = ['ucetnictvi.poptavky', 'ucetnictvi.vydane-nabidky'];
const koordinatorka = () => uzivatel({
  access: Object.fromEntries(KLICE_UCETNICTVI.filter(k => !JEJI.includes(k)).map(k => [k, false])),
});

// Všechny uzly menu do hloubky.
const uzly = menu => menu.polozky.flatMap(function rozbal(u) { return [u, ...(u.polozky ?? []).flatMap(rozbal)]; });
const stranky = menu => uzly(menu).filter(u => u.typ === 'stranka' || u.typ === 'samostatna');
// Klíč svítící stránky; samostatná položka nese klíč sekce, stránku v `pravo`.
const svitici = menu => stranky(menu).filter(u => u.aktivni).map(u => (u.typ === 'samostatna' ? u.pravo : u.klic));
const otevrene = menu => uzly(menu).filter(u => u.otevrena).map(u => u.klic);
const sekce = (menu, klic) => menu.polozky.find(p => p.klic === klic);
const skupina = (menu, klic) => sekce(menu, 'ucetnictvi')?.polozky.find(p => p.typ === 'skupina' && p.klic === klic);

describe('skladba menu', () => {
  test('pořadí a samostatné položky jako v dosavadním sidebaru, Trade v menu není', () => {
    const menu = sestavMenu(spravce(), '/');
    assert.deepEqual(menu.polozky.map(p => [p.typ, p.klic, p.label, p.odkaz]), [
      ['samostatna', 'home', 'Domovská stránka', '/'],
      ['samostatna', 'projekty', 'Projekty', '/projekty'],
      ['sekce', 'prace', 'Práce', '/prace/prehled'],
      ['sekce', 'monitoring', 'Monitoring', '/monitoring/prehled'],
      ['sekce', 'ucetnictvi', 'Účetnictví', '/ucetnictvi/prehled'],
      ['sekce', 'crm', 'CRM', '/crm/prehled'],
      ['sekce', 'marketing', 'Marketing', '/marketing'],
      ['sekce', 'nastaveni', 'Nastavení', '/nastaveni/firma'],
      ['sekce', 'lide', 'Lidé & Kultura', '/lide/tym'],
    ]);
  });

  test('Obchod: bez uloženého práva ho nevidí ani správce, s právem je za CRM a vede na Přehled', () => {
    assert.ok(!sestavMenu(spravce(), '/').polozky.some(p => p.klic === 'obchod'), 'defaultDeny: bez záznamu v matici není');
    const menu = sestavMenu(spravce({ 'obchod.katalog': true }), '/obchod/katalog/12');
    const klice = menu.polozky.map(p => p.klic);
    assert.equal(klice.indexOf('obchod'), klice.indexOf('crm') + 1);
    const obchod = sekce(menu, 'obchod');
    assert.deepEqual([obchod.label, obchod.odkaz, obchod.otevrena], ['Obchod', '/obchod/prehled', true]);
    assert.deepEqual(svitici(menu), ['obchod.katalog']);
    assert.ok(!sestavMenu(uzivatel({ access: { 'obchod.katalog': false } }), '/').polozky.some(p => p.klic === 'obchod'));
  });

  test('menu zná každou sekci katalogu kromě Trade, každou jednou', () => {
    const vMenu = MENU_SEKCE.map(m => m.sekce);
    assert.equal(new Set(vMenu).size, vMenu.length);
    assert.deepEqual([...vMenu].sort(), ACCESS_SECTIONS.map(s => s.key).filter(k => k !== 'trade').sort(),
      'nová sekce katalogu patří do MENU_SEKCE (src/menu.js)');
  });

  test('každá sekce katalogu má ikonu (menu i dlaždice domovské stránky)', () => {
    for (const section of ACCESS_SECTIONS) assert.ok(SEKCE_S_IKONOU.includes(section.key), `${section.key}: ikona v src/ikony-sekci.js`);
    for (const p of sestavMenu({ is_admin: true, can: () => true }, '/').polozky) assert.match(p.ikona, /^<svg [^>]+><[a-z]/, p.klic);
  });

  test('sekce jen pro správce odpovídají katalogu', () => {
    for (const m of MENU_SEKCE) {
      const section = ACCESS_SECTIONS.find(s => s.key === m.sekce);
      assert.equal(Boolean(m.jenSpravce), Boolean(section.adminOnly), m.sekce);
    }
  });

  test('Účetnictví ve třech úrovních, popisky a adresy z katalogu', () => {
    const ucetnictvi = sekce(sestavMenu(spravce(), '/'), 'ucetnictvi');
    const tvar = ucetnictvi.polozky.map(p => (p.typ === 'skupina'
      ? [p.klic, p.label, p.odkaz, p.polozky.map(s => s.klic)]
      : p.klic));
    assert.deepEqual(tvar, [
      'ucetnictvi.prehled',
      ['poptavky', 'Poptávky', '/ucetnictvi/poptavky', ['ucetnictvi.poptavky', 'ucetnictvi.vydane-poptavky']],
      ['nabidky', 'Nabídky', '/ucetnictvi/prijate-nabidky', ['ucetnictvi.prijate-nabidky', 'ucetnictvi.vydane-nabidky']],
      ['objednavky', 'Objednávky', '/ucetnictvi/objednavky', ['ucetnictvi.objednavky', 'ucetnictvi.vydane-objednavky']],
      ['faktury', 'Faktury', '/ucetnictvi/prijate-faktury',
        ['ucetnictvi.prijate-faktury', 'ucetnictvi.vydane-faktury', 'ucetnictvi.zalohove-faktury', 'ucetnictvi.dobropisy', 'ucetnictvi.upominky']],
      'ucetnictvi.uctenky',
      'ucetnictvi.banka',
      'ucetnictvi.interni-doklady',
      'ucetnictvi.uzaverka',
    ]);
    // Popisky stránek jsou plné, ne zkrácené podle skupiny: týž popisek ukazuje
    // matice Přístupů, hledání stránek i stránka 403, kde skupina chybí.
    assert.deepEqual(ucetnictvi.polozky.map(p => (p.typ === 'skupina' ? [p.label, p.polozky.map(s => s.label)] : p.label)), [
      'Finanční přehled',
      ['Poptávky', ['Přijaté poptávky', 'Vydané poptávky']],
      ['Nabídky', ['Přijaté nabídky', 'Vydané nabídky']],
      ['Objednávky', ['Přijaté objednávky', 'Vydané objednávky']],
      ['Faktury', ['Přijaté faktury', 'Vydané faktury', 'Zálohové faktury', 'Dobropisy', 'Upomínky']],
      'Účtenky',
      'Banka',
      'Interní doklady',
      'Uzávěrka pro POHODU',
    ]);
    for (const s of stranky({ polozky: [ucetnictvi] })) {
      const list = accessItem(s.klic);
      if (!list) continue;
      assert.equal(s.label, list.label, s.klic);
      assert.equal(s.odkaz, list.path, s.klic);
      assert.equal(s.pravo, s.klic, `${s.klic}: list se řídí svým klíčem`);
    }
    const zalohove = skupina({ polozky: [ucetnictvi] }, 'faktury').polozky[2];
    assert.deepEqual(zalohove, {
      typ: 'stranka', klic: 'ucetnictvi.zalohove-faktury', pravo: 'ucetnictvi.vydane-faktury',
      label: 'Zálohové faktury', odkaz: '/ucetnictvi/zalohove-faktury', aktivni: false,
    });
    // Interní doklady (migrace 097) jsou odkaz menu s právem Banky, vlastní řádek v matici nemají.
    assert.deepEqual(ucetnictvi.polozky.at(-2), {
      typ: 'stranka', klic: 'ucetnictvi.interni-doklady', pravo: 'ucetnictvi.banka',
      label: 'Interní doklady', odkaz: '/ucetnictvi/interni-doklady', aktivni: false,
    });
  });
});

describe('co svítí a co je rozbalené', () => {
  test('správce na Zálohových fakturách: svítí odkaz menu, otevřená skupina Faktury i sekce', () => {
    const menu = sestavMenu(spravce(), '/ucetnictvi/zalohove-faktury');
    assert.deepEqual(svitici(menu), ['ucetnictvi.zalohove-faktury']);
    assert.equal(menu.aktivniKlic, 'ucetnictvi.zalohove-faktury');
    assert.deepEqual(otevrene(menu), ['ucetnictvi', 'faktury'], 'otevřená je jen cesta k aktivní stránce');
    assert.equal(sekce(menu, 'ucetnictvi').aktivni, true, 'záložka Účetnictví ve spodní liště svítí');
    assert.equal(skupina(menu, 'faktury').aktivni, true);
    assert.equal(skupina(menu, 'objednavky').otevrena, false);
  });

  test('detail vydané faktury rozsvítí Vydané faktury', () => {
    const menu = sestavMenu(spravce(), '/ucetnictvi/vydane-faktury/123');
    assert.deepEqual(svitici(menu), ['ucetnictvi.vydane-faktury']);
    assert.deepEqual(otevrene(menu), ['ucetnictvi', 'faktury']);
  });

  test('detail zálohové faktury rozsvítí odkaz Zálohové faktury, ne Vydané', () => {
    // Detail zálohovky bydlí pod /ucetnictvi/vydane-faktury/:id, podle adresy by svítily
    // Vydané. Routa proto posílá currentPath seznamu podle druhu dokladu.
    const zalohova = sestavMenu(spravce(), seznamVydanehoDokladu({ type: 'proforma' }));
    assert.deepEqual(svitici(zalohova), ['ucetnictvi.zalohove-faktury']);
    assert.equal(zalohova.aktivniKlic, 'ucetnictvi.zalohove-faktury');
    assert.deepEqual(otevrene(zalohova), ['ucetnictvi', 'faktury']);
    for (const type of ['issued', undefined]) {
      assert.deepEqual(svitici(sestavMenu(spravce(), seznamVydanehoDokladu({ type }))), ['ucetnictvi.vydane-faktury'], String(type));
    }
    // Dobropis (migrace 100) bydlí na téže adrese, svítí odkaz Dobropisy.
    assert.deepEqual(svitici(sestavMenu(spravce(), seznamVydanehoDokladu({ type: 'dobropis' }))), ['ucetnictvi.dobropisy']);
  });

  test('/ rozsvítí Přehled a nic jiného', () => {
    const menu = sestavMenu(spravce(), '/');
    assert.deepEqual(svitici(menu), ['home.prehled']);
    assert.equal(sekce(menu, 'home').aktivni, true);
    assert.deepEqual(otevrene(menu), []);
  });

  test('stránky mimo menu nerozsvítí nic, ani domovskou stránku', () => {
    for (const cesta of ['/profil', '/hledat', '/hledat?q=faktura', '/prace/xyz', '/trade', '/trade/obchod/1']) {
      const menu = sestavMenu(spravce(), cesta);
      assert.deepEqual(svitici(menu), [], cesta);
      assert.equal(menu.aktivniKlic, null, cesta);
      assert.ok(menu.polozky.every(p => !p.aktivni), `${cesta}: žádná sekce nesvítí`);
    }
  });

  test('Můj čas svítí jen přesně na /prace, podstránky patří svým stránkám', () => {
    assert.deepEqual(svitici(sestavMenu(spravce(), '/prace')), ['prace.muj-cas']);
    assert.deepEqual(svitici(sestavMenu(spravce(), '/prace/ukoly/42')), ['prace.ukoly']);
    assert.deepEqual(svitici(sestavMenu(spravce(), '/marketing/naklady')), ['marketing.naklady'], 'nejdelší shoda, ne Přehled marketingu');
    assert.deepEqual(svitici(sestavMenu(spravce(), '/projekty/podprojekty/7')), ['projekty.seznam']);
  });

  test('/ucetnictvi/objednavkyX neodpovídá ničemu', () => {
    const menu = sestavMenu(spravce(), '/ucetnictvi/objednavkyX');
    assert.deepEqual(svitici(menu), []);
    assert.ok(uzly(menu).every(u => !u.aktivni));
    assert.deepEqual(svitici(sestavMenu(spravce(), '/projektyX')), []);
  });

  test('? a # v cestě nevadí', () => {
    assert.deepEqual(svitici(sestavMenu(spravce(), '/ucetnictvi/vydane-faktury?strana=2&q=x')), ['ucetnictvi.vydane-faktury']);
    assert.deepEqual(svitici(sestavMenu(spravce(), '/ucetnictvi/zalohove-faktury#seznam')), ['ucetnictvi.zalohove-faktury']);
    assert.deepEqual(svitici(sestavMenu(spravce(), '/ucetnictvi/banka?ucet=eur#pohyby')), ['ucetnictvi.banka']);
    assert.deepEqual(svitici(sestavMenu(spravce(), '/?obdobi=mesic')), ['home.prehled']);
    assert.deepEqual(svitici(sestavMenu(spravce(), '/#finance')), ['home.prehled']);
  });

  test('vedlejší adresy strážce (extraPaths) nesvítí, sekci drží rozbalenou její cesta', () => {
    // Jejich stránky posílají adresu rodiče; request.url posílají jen stránky 403, 404 a 500.
    const smlouva = sestavMenu(spravce(), '/crm/smlouvy/9');
    assert.deepEqual(svitici(smlouva), []);
    assert.deepEqual(otevrene(smlouva), ['crm'], 'rozbalená sekce, skupiny zavřené');
    assert.equal(sekce(smlouva, 'crm').aktivni, false, 'záložka ve spodní liště nesvítí');
    // Healthchecky patří Monitoringu, adresa je pod Nastavením: rozbalené obě jako dosud.
    const menu = sestavMenu(spravce(), '/nastaveni/healthchecky');
    assert.deepEqual(svitici(menu), ['monitoring.healthchecky']);
    assert.deepEqual(otevrene(menu), ['monitoring', 'nastaveni']);
  });

  test('stránka 403: nesvítí stránka, kterou uživatel nevidí, ani kratší sousední', () => {
    const bezNakladu = spravce({ 'marketing.naklady': false });
    const menu = sestavMenu(bezNakladu, '/marketing/naklady');
    assert.deepEqual(svitici(menu), []);
    assert.equal(sekce(menu, 'marketing').otevrena, true);
  });
});

describe('práva', () => {
  test('koordinátorka vidí z Účetnictví jen skupiny Poptávky a Nabídky, sekce vede na Přijaté poptávky', () => {
    const menu = sestavMenu(koordinatorka(), '/');
    const ucetnictvi = sekce(menu, 'ucetnictvi');
    assert.equal(ucetnictvi.odkaz, '/ucetnictvi/poptavky', 'odkaz sekce i záložky ve spodní liště');
    assert.deepEqual(ucetnictvi.polozky.map(p => [p.typ, p.klic, p.label, p.polozky?.map(s => [s.klic, s.label, s.odkaz])]), [
      ['skupina', 'poptavky', 'Poptávky', [['ucetnictvi.poptavky', 'Přijaté poptávky', '/ucetnictvi/poptavky']]],
      ['skupina', 'nabidky', 'Nabídky', [['ucetnictvi.vydane-nabidky', 'Vydané nabídky', '/ucetnictvi/vydane-nabidky']]],
    ]);
    assert.equal(ucetnictvi.aktivni, false);
    // Na poptávce svítí Přijaté poptávky i záložka Účetnictví.
    const naPoptavce = sestavMenu(koordinatorka(), '/ucetnictvi/poptavky/55');
    assert.deepEqual(svitici(naPoptavce), ['ucetnictvi.poptavky']);
    assert.equal(sekce(naPoptavce, 'ucetnictvi').aktivni, true);
    assert.deepEqual(otevrene(naPoptavce), ['ucetnictvi', 'poptavky']);
    // Sekce jen pro správce nevidí.
    assert.equal(sekce(menu, 'nastaveni'), undefined);
    assert.equal(sekce(menu, 'lide'), undefined);
  });

  test('bez Vydaných faktur zmizí i Zálohové', () => {
    const menu = sestavMenu(spravce({ 'ucetnictvi.vydane-faktury': false }), '/ucetnictvi/zalohove-faktury');
    assert.deepEqual(skupina(menu, 'faktury').polozky.map(s => s.klic), ['ucetnictvi.prijate-faktury', 'ucetnictvi.upominky']);
    assert.ok(!stranky(menu).some(s => s.pravo === 'ucetnictvi.vydane-faktury'));
    assert.deepEqual(svitici(menu), [], 'na stránce 403 nic nesvítí');
  });

  test('prázdná skupina ani prázdná sekce se nezobrazí', () => {
    const bezObjednavek = sestavMenu(spravce({
      'ucetnictvi.objednavky': false, 'ucetnictvi.vydane-objednavky': false, 'ucetnictvi.vydane-objednavky-zbozi': false,
    }), '/');
    assert.equal(skupina(bezObjednavek, 'objednavky'), undefined);
    assert.ok(skupina(bezObjednavek, 'faktury'));
    assert.ok(uzly(bezObjednavek).every(u => !u.polozky || u.polozky.length > 0), 'žádný prázdný seznam');

    const bezUcetnictvi = sestavMenu(spravce(Object.fromEntries(KLICE_UCETNICTVI.map(k => [k, false]))), '/ucetnictvi/prehled');
    assert.equal(sekce(bezUcetnictvi, 'ucetnictvi'), undefined);
  });

  test('odkaz sekce i skupiny vede na první stránku, kterou uživatel smí', () => {
    const menu = sestavMenu(spravce({
      'ucetnictvi.prehled': false, 'ucetnictvi.poptavky': false, 'ucetnictvi.vydane-poptavky': false,
      'ucetnictvi.prijate-nabidky': false, 'ucetnictvi.vydane-nabidky': false, 'ucetnictvi.prijate-faktury': false,
    }), '/');
    assert.equal(sekce(menu, 'ucetnictvi').odkaz, '/ucetnictvi/objednavky', 'do hloubky, první stránka první skupiny');
    assert.equal(skupina(menu, 'faktury').odkaz, '/ucetnictvi/vydane-faktury');
    const jenUpominky = sestavMenu(spravce({ 'ucetnictvi.prijate-faktury': false, 'ucetnictvi.vydane-faktury': false }), '/');
    assert.equal(skupina(jenUpominky, 'faktury').odkaz, '/ucetnictvi/upominky');
    // Přehled sekce je první, dokud uživatel smí aspoň jednu další stránku sekce.
    assert.equal(sekce(sestavMenu(spravce({ 'monitoring.vps': false }), '/'), 'monitoring').odkaz, '/monitoring/prehled');
    const bezPrehledu = sestavMenu(spravce({ 'monitoring.prehled': false, 'monitoring.vps': false }), '/');
    assert.equal(sekce(bezPrehledu, 'monitoring').odkaz, '/monitoring/domeny');
  });

  test('Vydané objednávky jednou: zboží (menuPod) pod prací, kdo práci nevidí, má zboží na jejím místě', () => {
    const ZBOZI = 'ucetnictvi.vydane-objednavky-zbozi';
    // Správce vidí obojí: v menu jen práce, na adresách zboží svítí ona.
    const naZbozi = sestavMenu(spravce(), '/ucetnictvi/vydane-objednavky/zbozi/abc');
    assert.deepEqual(skupina(naZbozi, 'objednavky').polozky.map(s => s.klic), ['ucetnictvi.objednavky', 'ucetnictvi.vydane-objednavky']);
    assert.deepEqual(svitici(naZbozi), ['ucetnictvi.vydane-objednavky']);
    assert.equal(naZbozi.aktivniKlic, 'ucetnictvi.vydane-objednavky');
    assert.ok(skupina(naZbozi, 'objednavky').otevrena);
    // Člen týmu (práce je adminOnly) má zboží s jeho popiskem a adresou.
    const clen = sestavMenu(uzivatel(), '/ucetnictvi/vydane-objednavky/zbozi');
    const zbozi = skupina(clen, 'objednavky').polozky.find(s => s.klic === ZBOZI);
    assert.deepEqual([zbozi.label, zbozi.odkaz, zbozi.aktivni], ['Vydané objednávky – zboží', '/ucetnictvi/vydane-objednavky/zbozi', true]);
    assert.deepEqual(svitici(clen), [ZBOZI]);
    // Bez práva na zboží nic; správce bez zboží má práci jako dřív.
    assert.ok(!stranky(sestavMenu(uzivatel({ access: { [ZBOZI]: false } }), '/')).some(s => s.klic === ZBOZI));
    const spravceBezZbozi = sestavMenu(spravce({ [ZBOZI]: false }), '/ucetnictvi/vydane-objednavky/zbozi');
    assert.deepEqual(skupina(spravceBezZbozi, 'objednavky').polozky.map(s => s.klic), ['ucetnictvi.objednavky', 'ucetnictvi.vydane-objednavky']);
    assert.deepEqual(svitici(spravceBezZbozi), [], 'na stránce 403 zboží nesvítí ani práce');
  });

  test('Odměny pletařkám: bez uloženého práva je nevidí ani správce, s ním jsou v Účetnictví poslední', () => {
    const ODMENY = 'ucetnictvi.odmeny-pletarek';
    assert.ok(!stranky(sestavMenu(spravce(), '/')).some(s => s.klic === ODMENY));
    const menu = sestavMenu(uzivatel({ access: { [ODMENY]: true } }), '/ucetnictvi/odmeny-pletarek/schvalit/5');
    assert.deepEqual(sekce(menu, 'ucetnictvi').polozky.slice(-3), [
      {
        typ: 'stranka', klic: 'ucetnictvi.interni-doklady', pravo: 'ucetnictvi.banka',
        label: 'Interní doklady', odkaz: '/ucetnictvi/interni-doklady', aktivni: false,
      },
      {
        typ: 'stranka', klic: 'ucetnictvi.uzaverka', pravo: 'ucetnictvi.uzaverka',
        label: 'Uzávěrka pro POHODU', odkaz: '/ucetnictvi/uzaverka', aktivni: false,
      },
      { typ: 'stranka', klic: ODMENY, pravo: ODMENY, label: 'Odměny pletařkám', odkaz: '/ucetnictvi/odmeny-pletarek', aktivni: true },
    ]);
    assert.deepEqual(otevrene(menu), ['ucetnictvi']);
  });

  test('člen týmu bez role správce: nic adminOnly', () => {
    const menu = sestavMenu(uzivatel(), '/');
    assert.ok(!stranky(menu).some(s => ['monitoring.healthchecky', 'ucetnictvi.vydane-objednavky'].includes(s.pravo)));
    assert.equal(sekce(menu, 'nastaveni'), undefined);
  });

  test('bez uživatele (stránky 404 a 500) nic pro správce ani citlivé', () => {
    for (const user of [null, undefined]) {
      const menu = sestavMenu(user, '/neexistuje');
      const klice = menu.polozky.map(p => p.klic);
      assert.ok(klice.includes('home') && klice.includes('ucetnictvi') && klice.includes('crm'), 'běžné sekce zůstávají');
      assert.ok(!klice.includes('nastaveni') && !klice.includes('lide'), 'sekce jen pro správce ne');
      for (const s of stranky(menu)) {
        const item = accessItem(s.pravo);
        assert.ok(!item.adminOnly && !item.section.adminOnly && !item.defaultDeny, `${s.klic} není jen pro správce`);
      }
      assert.ok(!stranky(menu).some(s => s.pravo === 'ucetnictvi.vydane-objednavky'));
      assert.ok(stranky(menu).some(s => s.klic === 'ucetnictvi.zalohove-faktury'), 'Zálohové s Vydanými, které nejsou jen pro správce');
    }
  });

  test('uživatel jen se zkratkou can, jak ho napodobují šablonové testy', () => {
    const jenPrace = sestavMenu({ is_admin: false, can: k => k.startsWith('prace') }, '/prace');
    assert.deepEqual(jenPrace.polozky.map(p => p.klic), ['prace']);
    // Sekce jen pro správce nepovolí ani can, které pustí všechno.
    const vse = sestavMenu({ is_admin: false, can: () => true }, '/');
    assert.ok(!vse.polozky.some(p => p.klic === 'nastaveni' || p.klic === 'lide'));
    assert.equal(sestavMenu({ is_admin: true, can: () => true }, '/').polozky.length, MENU_SEKCE.length);
  });
});

describe('nikdy nespadne', () => {
  test('currentPath undefined, číslo i jiný typ: nic nesvítí ani není rozbalené', () => {
    for (const cesta of [undefined, null, 42, NaN, {}, ['/'], '', '?q=1', '#x']) {
      let menu;
      assert.doesNotThrow(() => { menu = sestavMenu(spravce({ 'obchod.katalog': true }), cesta); }, String(cesta));
      assert.deepEqual(svitici(menu), [], String(cesta));
      assert.deepEqual(otevrene(menu), [], String(cesta));
      assert.equal(menu.polozky.length, MENU_SEKCE.length, `${String(cesta)}: menu je celé`);
    }
  });

  test('podivný uživatel nebo can, které vyhodí výjimku', () => {
    assert.doesNotThrow(() => sestavMenu({}, '/'));
    assert.doesNotThrow(() => sestavMenu('uzivatel', '/'));
    assert.doesNotThrow(() => sestavMenu({ is_admin: true, access: null }, '/'));
    const menu = sestavMenu({ is_admin: true, can: () => { throw new Error('rozbité'); } }, '/');
    assert.deepEqual(menu.polozky, [], 'bez jistoty o právech nic');
  });
});
