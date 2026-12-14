// Kdo smí stáhnout přílohu záznamu (/doklady/priloha/:id): tabulka pravidel
// podle sloupce vlastníka a rozhodniStazeniPrilohy() v src/attachments.js.
//
// Nepotřebuje běžící server ani databázi:
//   node --test test/prilohy-vlastnik.test.js
//
// Stažení proti serveru zkouší test/prilohy.test.js. Řádek bez známého
// vlastníka tam založit nejde, CHECK attachments_jeden_vlastnik ho do
// databáze nepustí; přesně ten ale přinese nový vlastník bez pravidla.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ATTACHMENT_OWNERS, PRAVIDLA_STAZENI_PRILOHY, PRAVA_PRILOH_NAKUPU, rozhodniStazeniPrilohy } from '../src/attachments.js';
import { DRUHY_NAKUPU } from '../src/nakupni-doklady.js';
import { accessItem } from '../src/access.js';

const VLASTNIK = 7;
const CIZI = 8;
const SPRAVCE = 9;
const clen    = (id, access = {}) => ({ id, is_admin: false, access });
const spravce = (id, access = {}) => ({ id, is_admin: true, access });

// Řádek jako ze SELECTu v src/routes/documents.js: všechny sloupce vlastníka
// (NULL), k tomu vyplněné a owner_id.
const radek = (vyplnene = {}, ownerId = null) => ({
  path: 'soubor.pdf', mime: 'application/pdf', original_name: 'soubor.pdf',
  ...Object.fromEntries(Object.values(ATTACHMENT_OWNERS).map(sloupec => [sloupec, null])),
  ...vyplnene,
  owner_id: ownerId,
});

const povoleno = (user, row, zprava) => assert.deepEqual(rozhodniStazeniPrilohy(user, row), { stav: 'povolit' }, zprava);
const odepreno = (user, row, kod, duvod, zprava) => {
  const r = rozhodniStazeniPrilohy(user, row);
  assert.equal(r.stav, 'odeprit', zprava);
  assert.equal(r.kod, kod, zprava);
  if (duvod) assert.equal(r.duvod, duvod, zprava);
};

describe('tabulka pravidel stažení', () => {
  test('pravidlo má každý vlastník z ATTACHMENT_OWNERS a žádné navíc', () => {
    // Pojistka proti novému vlastníkovi bez pravidla: za běhu by jeho
    // přílohy dostaly 404, tady to spadne už při testech.
    assert.deepEqual(
      Object.keys(PRAVIDLA_STAZENI_PRILOHY).sort(),
      Object.values(ATTACHMENT_OWNERS).sort(),
      'nový vlastník v ATTACHMENT_OWNERS potřebuje pravidlo v PRAVIDLA_STAZENI_PRILOHY (src/attachments.js)',
    );
  });

  test('druh pravidla je známý a právo je položka katalogu', () => {
    for (const [sloupec, { kdo, pravo }] of Object.entries(PRAVIDLA_STAZENI_PRILOHY)) {
      assert.ok(['prihlaseny', 'ukol', 'osobni', 'poptavka', 'pravo', 'nakup'].includes(kdo), `${sloupec}: neznámý druh ${kdo}`);
      // isAllowed neznámý klíč pouští: překlep by cizí výplatní pásku otevřel
      // každému správci, u poptávky každému přihlášenému.
      if (pravo !== null) assert.ok(accessItem(pravo), `${sloupec}: právo ${pravo} není v katalogu`);
      if (kdo === 'poptavka') assert.ok(pravo, `${sloupec}: poptávka bez práva by byla pro každého`);
      if (kdo === 'pravo') assert.ok(pravo, `${sloupec}: druh „pravo“ bez práva by byl pro každého`);
    }
    assert.ok(Object.isFrozen(PRAVIDLA_STAZENI_PRILOHY));
    assert.ok(Object.values(PRAVIDLA_STAZENI_PRILOHY).every(Object.isFrozen));
  });

  test('SELECT routy vrací všechny sloupce z tabulky pravidel', () => {
    // Bez svého sloupce by příloha v routě neměla známého vlastníka (404 všem).
    // Jen seznam sloupců před FROM: a.document_id v JOINu stál i dřív, když
    // ho SELECT nevracel.
    const routa = readFileSync(new URL('../src/routes/documents.js', import.meta.url), 'utf8');
    const seznam = routa.match(/SELECT([\s\S]*?)FROM attachments a\b/)?.[1];
    assert.ok(seznam, 'v src/routes/documents.js chybí SELECT … FROM attachments a');
    for (const sloupec of Object.keys(PRAVIDLA_STAZENI_PRILOHY)) {
      assert.match(seznam, new RegExp(`\\ba\\.${sloupec}\\b`), `SELECT v src/routes/documents.js nevrací a.${sloupec}`);
    }
    // Nákupní doklad rozhoduje podle druhu dokladu, ne jen podle sloupce.
    assert.match(seznam, /\bnd\.druh AS nakupni_druh\b/, 'SELECT nevrací druh nákupního dokladu');
    assert.match(routa, /LEFT JOIN nakupni_doklady\s+nd ON nd\.id = a\.nakupni_doklad_id/);
  });
});

describe('osobní přílohy jako dnes: vlastník, jinak správce s právem', () => {
  const OSOBNI = [
    // Mzdy a Ekonomika mají defaultDeny, správci bez uloženého práva se neotevřou.
    { sloupec: 'payroll_run_id',  pravo: 'lide.mzdy',                    spravceBezZaznamu: false },
    { sloupec: 'payroll_item_id', pravo: 'lide.ekonomika',               spravceBezZaznamu: false },
    { sloupec: 'work_report_id',  pravo: 'ucetnictvi.vydane-objednavky', spravceBezZaznamu: true },
  ];

  for (const { sloupec, pravo, spravceBezZaznamu } of OSOBNI) {
    test(`${sloupec}: vlastník, cizí a správce podle ${pravo}`, () => {
      const row = radek({ [sloupec]: 'z1' }, VLASTNIK);
      povoleno(clen(VLASTNIK), row, 'vlastník bez jakéhokoli práva');
      povoleno(clen(VLASTNIK, { [pravo]: false }), row, 'vlastníkovi zákaz práva nevadí');
      povoleno(spravce(VLASTNIK, { [pravo]: false }), row, 'správce na svou přílohu dosáhne i se zákazem');
      odepreno(clen(CIZI), row, 403, 'pokus o cizí osobní přílohu', 'cizí člen týmu');
      odepreno(clen(CIZI, { [pravo]: true }), row, 403, 'pokus o cizí osobní přílohu', 'právo bez role správce nestačí');
      povoleno(spravce(SPRAVCE, { [pravo]: true }), row, 'správce s právem');
      odepreno(spravce(SPRAVCE, { [pravo]: false }), row, 403, 'pokus o cizí osobní přílohu', 'správce s výslovným zákazem');
      assert.equal(rozhodniStazeniPrilohy(spravce(SPRAVCE), row).stav, spravceBezZaznamu ? 'povolit' : 'odeprit',
        'správce bez uloženého práva');
    });
  }

  test('document_id: vlastník a kterýkoli správce, dokument žádné právo nechce', () => {
    const row = radek({ document_id: 'd1' }, VLASTNIK);
    povoleno(clen(VLASTNIK), row, 'vlastník');
    odepreno(clen(CIZI), row, 403, 'pokus o cizí osobní přílohu', 'cizí člen týmu');
    odepreno(clen(CIZI, { 'lide.tym': true, 'lide.mzdy': true, 'lide.ekonomika': true }), row, 403,
      'pokus o cizí osobní přílohu', 'práva bez role správce nestačí');
    povoleno(spravce(SPRAVCE), row, 'správce');
    povoleno(spravce(SPRAVCE, { 'lide.tym': false, 'lide.mzdy': false, 'lide.ekonomika': false }), row,
      'správci výslovné zákazy v Lidech dokument nezavřou');
  });

  test('bez owner_id není vlastníkem nikdo, zbývá správce s právem', () => {
    // Dnes nenastane (user_id je NOT NULL a JOIN ho najde); kdyby SELECT
    // owner_id nevrátil, příloha nesmí zůstat otevřená všem.
    for (const ownerId of [null, undefined]) {
      const row = radek({ payroll_run_id: 'm1' }, ownerId);
      odepreno(clen(VLASTNIK), row, 403);
      odepreno({ is_admin: false, access: {} }, row, 403, null, 'uživatel bez id není vlastník bez id');
      povoleno(spravce(SPRAVCE, { 'lide.mzdy': true }), row);
      odepreno(spravce(SPRAVCE), row, 403);
    }
  });
});

describe('ukázky práce pletařek', () => {
  test('pletarka_id: jen s právem na Pletařky, i u správce, bez dalšího rozsahu', () => {
    const row = radek({ pletarka_id: 'p1' });
    const duvod = 'pokus o přílohu bez práva crm.pletarky';
    odepreno(spravce(SPRAVCE, { 'crm.pletarky': false }), row, 403, duvod, 'správce, kterému Pletařky vzali');
    odepreno(clen(CIZI, { 'crm.pletarky': false }), row, 403, duvod, 'člen bez práva');
    odepreno(clen(CIZI, { 'crm.pletarky': false, 'crm.kontakty': true }), row, 403, duvod, 'Kontakty nestačí');
    povoleno(clen(CIZI, { 'crm.pletarky': true }), row, 'člen s právem');
    povoleno(spravce(SPRAVCE), row, 'správce bez uloženého záznamu (výchozí „vidí“)');
    povoleno(clen(CIZI), row, 'člen bez uloženého záznamu: výchozí práva převzala migrace 065 z Kontaktů');
  });
});

describe('přílohy nákupních dokladů', () => {
  test('práva podle druhu jsou práva agend nákupu a jsou v katalogu', () => {
    assert.deepEqual({ ...PRAVA_PRILOH_NAKUPU },
      Object.fromEntries(Object.values(DRUHY_NAKUPU).map(cfg => [cfg.druh, cfg.pravo])));
    for (const pravo of Object.values(PRAVA_PRILOH_NAKUPU)) assert.ok(accessItem(pravo), pravo);
    assert.ok(Object.isFrozen(PRAVA_PRILOH_NAKUPU));
  });

  test('nakupni_doklad_id: právo podle druhu dokladu, i pro správce', () => {
    const poptavka = radek({ nakupni_doklad_id: 'nd1', nakupni_druh: 'vydana_poptavka' });
    const nabidka = radek({ nakupni_doklad_id: 'nd2', nakupni_druh: 'prijata_nabidka' });
    odepreno(spravce(SPRAVCE, { 'ucetnictvi.vydane-poptavky': false }), poptavka, 403,
      'pokus o přílohu nákupního dokladu bez práva ucetnictvi.vydane-poptavky', 'správce bez Vydaných poptávek');
    povoleno(spravce(SPRAVCE, { 'ucetnictvi.vydane-poptavky': false }), nabidka, 'nabídku hlídá jiné právo');
    odepreno(clen(CIZI, { 'ucetnictvi.prijate-nabidky': false }), nabidka, 403,
      'pokus o přílohu nákupního dokladu bez práva ucetnictvi.prijate-nabidky');
    odepreno(clen(CIZI, { 'ucetnictvi.prijate-faktury': true, 'ucetnictvi.prijate-nabidky': false }), nabidka, 403,
      undefined, 'Přijaté faktury nestačí, práva převzala jen migrace');
    povoleno(clen(CIZI), poptavka, 'člen bez uloženého záznamu (výchozí „vidí“)');
    povoleno(spravce(SPRAVCE), nabidka);
    // Objednávka zboží (migrace 080): vlastní právo, právo práce nestačí.
    const objednavka = radek({ nakupni_doklad_id: 'nd4', nakupni_druh: 'vydana_objednavka' });
    odepreno(spravce(SPRAVCE, { 'ucetnictvi.vydane-objednavky-zbozi': false }), objednavka, 403,
      'pokus o přílohu nákupního dokladu bez práva ucetnictvi.vydane-objednavky-zbozi', 'správce bez zboží');
    odepreno(clen(CIZI, { 'ucetnictvi.vydane-objednavky-zbozi': false, 'ucetnictvi.prijate-nabidky': true }), objednavka, 403,
      undefined, 'Přijaté nabídky nestačí');
    povoleno(clen(CIZI), objednavka, 'člen bez uloženého záznamu (výchozí „vidí“)');
  });

  test('nákupní doklad neznámého druhu (chybí JOIN): 404 a varování', () => {
    for (const druh of [undefined, null, 'jiny', '__proto__', 'toString']) {
      const r = rozhodniStazeniPrilohy(spravce(SPRAVCE), radek({ nakupni_doklad_id: 'nd3', nakupni_druh: druh }));
      assert.equal(r.stav, 'odeprit', String(druh));
      assert.equal(r.kod, 404, String(druh));
      assert.equal(r.uroven, 'warn', String(druh));
    }
  });
});

describe('přílohy úkolů a poptávek', () => {
  test('task_id: kdo úkol vidí, rozsah úkolu ověří routa', () => {
    // Rozhodnutí majitele 14. 12. 2026: úkol vidí jen ten, komu patří
    // (src/ukoly.js), správce a podprávo Všechny úkoly všechny.
    const row = radek({ task_id: 't1' });
    povoleno(spravce(SPRAVCE), row);
    povoleno(clen(CIZI, { 'prace.ukoly-vse': true }), row);
    const rozsah = { stav: 'rozsah-ukolu', ukolId: 't1' };
    assert.deepEqual(rozhodniStazeniPrilohy(clen(CIZI), row), rozsah);
    assert.deepEqual(rozhodniStazeniPrilohy(clen(CIZI, { 'prace.ukoly': false }), row), rozsah, 'bez práva na Úkoly jako dřív jen podle úkolu');
  });

  test('poptavka_id: právo na Poptávky i pro správce, rozsah poptávky ověří routa', () => {
    const row = radek({ poptavka_id: 'pop1' });
    odepreno(spravce(SPRAVCE, { 'ucetnictvi.poptavky': false }), row, 403, 'pokus o přílohu poptávky bez práva');
    odepreno(clen(CIZI, { 'ucetnictvi.poptavky': false }), row, 403, 'pokus o přílohu poptávky bez práva');
    const rozsah = { stav: 'rozsah-poptavky', poptavkaId: 'pop1' };
    assert.deepEqual(rozhodniStazeniPrilohy(spravce(SPRAVCE), row), rozsah);
    assert.deepEqual(rozhodniStazeniPrilohy(clen(CIZI), row), rozsah);
    // Všechny systémy vyhodnocuje routa spolu s rozsahem (vidiVsechnyPoptavky).
    assert.deepEqual(rozhodniStazeniPrilohy(spravce(SPRAVCE, { 'ucetnictvi.poptavky-vse': true }), row), rozsah);
  });
});

describe('neznámý vlastník se nevydá', () => {
  const vsechnaPrava = spravce(SPRAVCE, {
    'lide.mzdy': true, 'lide.ekonomika': true, 'ucetnictvi.vydane-objednavky': true, 'ucetnictvi.poptavky': true,
  });

  test('řádek bez žádného známého vlastníka: 404 a varování do logu, i pro správce se vším', () => {
    const radky = {
      'nic nevyplněno': radek(),
      'jen owner_id': radek({}, VLASTNIK),
      'nový vlastník, o kterém kód neví': { ...radek(), zakazka_id: 'z1' },
      'nový osobní vlastník s owner_id': { ...radek({}, VLASTNIK), smlouva_id: 's1' },
      'řádek bez sloupců vlastníka': { path: 'x.pdf' },
      'žádný řádek': undefined,
    };
    for (const [nazev, row] of Object.entries(radky)) {
      for (const user of [clen(VLASTNIK), vsechnaPrava]) {
        const r = rozhodniStazeniPrilohy(user, row);
        assert.equal(r.stav, 'odeprit', nazev);
        assert.equal(r.kod, 404, `${nazev}: 404 jako neexistující příloha, 403 by prozradilo, že tu je`);
        assert.equal(r.uroven, 'warn', `${nazev}: chybí pravidlo, ne právo uživatele`);
        assert.equal(r.duvod, 'příloha bez známého vlastníka', nazev);
      }
    }
  });

  test('dva vlastníci najednou (CHECK je nedovolí) taky 404', () => {
    const r = rozhodniStazeniPrilohy(vsechnaPrava, radek({ task_id: 't1', payroll_run_id: 'm1' }, VLASTNIK));
    assert.equal(r.stav, 'odeprit');
    assert.equal(r.kod, 404);
    assert.equal(r.uroven, 'warn');
  });

  test('bez uživatele nic, ani příloha úkolu', () => {
    for (const user of [null, undefined]) {
      odepreno(user, radek({ task_id: 't1' }), 401);
      odepreno(user, radek({ document_id: 'd1' }, VLASTNIK), 401);
    }
  });
});
