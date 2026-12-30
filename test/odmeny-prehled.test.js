// Co čtou obrazovky Odměny pletařkám a jaké z toho skládají věty (src/odmeny-prehled.js).
// Obrazovky samotné hlídá test/odmeny-obrazovky.test.js. Hlídá se:
//
//  - každá věta o penězích doslova: co je v přehledu potřeba, platba navíc,
//    platba za zrušenou odměnu, platba na jiný účet;
//  - platba navíc u všech tří druhů dokladu: jediná správná platba nic nehlásí,
//    druhá, vrácená a ta, která přišla až po zrušení nebo po Zaplaceno jinak, ano;
//  - kdy se odměna zaplatit nesmí, a že se to v přehledu pozná dřív, než se otevře;
//  - číslo účtu, adresa ani datum narození z přehledu ven nejdou.
//
// Část nad databází potřebuje místní databázi, údaje jsou smyšlené a po sobě je
// uklidí. Pohyby jsou z jara 2018: tam nesahá žádné stahování z Fio, takže si je
// testy běžící vedle nespárují.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/odmeny-prehled.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { DNES, IBAN, ICO, JINY_IBAN, JINY_UCET, NOW, S_VYUCTOVANIM, UCET, UDAJE, den, kdy, odmenyKTestu } from './pomocnici/odmeny.js';
import {
  coSOdmenou, datum, kc, nactiOdmenu, odkazDoBanky, odmenyKVyplate, pevne, platbyNavic, platbyZaZrusene, ukonceneOdmeny,
  vetaJinehoUctu, vetaPlateb, vetaPlatebZaZrusene, vetaPrehledu, vyplaceneOdmeny, zakazkyKeSchvaleni, zaplaceneSNesouhlasem, zpravaPlatby,
} from '../src/odmeny-prehled.js';
import { bezOdmeny, dokoncitDoklad, priraditFakturu, ulozNesouhlas, uzVyplaceno, vyriditNesouhlas, zapsatPlatbu, zrusitOdmenu } from '../src/pletarky-odmeny.js';
import { NEJISTE } from '../src/pletarky-postup.js';
import { VETY_NEPLATIT, procNeplatit } from '../src/pletarky-vyplata.js';

/** Mezera v částkách je nezlomitelná; v testu na ní nezáleží. */
const mezery = (text) => text?.replace(/\u00a0/g, ' ') ?? null;

// ── Věty ───────────────────────────────────────────────────────

describe('věty o penězích', () => {
  const platba = (castka, dne, dalsi = {}) => ({ castka, den: dne, vs: '97270001', ucet: null, ...dalsi });

  test('částka v korunách, s haléři jen když nějaké jsou', () => {
    assert.deepEqual(['1500.00', 800, '968.50', '0.05', '1234567'].map((n) => mezery(kc(n))), ['1 500 Kč', '800 Kč', '968,50 Kč', '0,05 Kč', '1 234 567 Kč']);
  });

  test('den a částka se na telefonu nerozdělí na dva řádky', () => {
    assert.deepEqual([kc('1500'), datum('2027-04-01'), datum(null)], ['1\u00a0500\u00a0Kč', '1.\u00a04.\u00a02027', '']);
    assert.equal(pevne('Půjde schválit 12. 1. 2027, nebo hned. Bylo to 800 Kč.'), 'Půjde schválit 12.\u00a01.\u00a02027, nebo hned. Bylo to 800\u00a0Kč.');
  });

  test('platba navíc: u zaplacené, nezaplacené a zrušené jiná věta, bez platby žádná', () => {
    for (const stav of ['zaplacena', 'nezaplacena', 'zrusena']) assert.equal(vetaPlateb([], stav), null);
    assert.equal(mezery(vetaPlateb([platba('1500.00', '2027-04-01')], 'zaplacena')),
      'V bance je k téhle odměně ještě jiná platba: 1 500 Kč z 1. 4. 2027. Nešly peníze dvakrát, nebo se nevrátily?');
    assert.equal(mezery(vetaPlateb([platba('800', '2027-04-01'), platba('800', '2027-04-02')], 'zaplacena')),
      'V bance jsou k téhle odměně ještě jiné platby: 800 Kč z 1. 4. 2027, 800 Kč z 2. 4. 2027. Nešly peníze dvakrát, nebo se nevrátily?');
    assert.equal(mezery(vetaPlateb([platba('800', '2027-04-01')], 'nezaplacena')),
      'V bance je platba se stejným variabilním symbolem a částkou: 800 Kč z 1. 4. 2027. K téhle odměně ale přiřazená není.');
    assert.equal(mezery(vetaPlateb([platba('800', '2027-04-01'), platba('800', '2027-04-02')], 'nezaplacena')),
      'V bance jsou platby se stejným variabilním symbolem a částkou: 800 Kč z 1. 4. 2027, 800 Kč z 2. 4. 2027. K téhle odměně ale přiřazené nejsou.');
    assert.equal(mezery(vetaPlateb([platba('1500.00', '2027-04-01')], 'zrusena')),
      'Odměna je zrušená, ale v bance je za ni platba 1 500 Kč z 1. 4. 2027. Než pošlete novou, ověřte, jestli peníze už neodešly.');
    assert.equal(mezery(vetaPlateb([platba('800', '2027-04-01'), platba('800', '2027-04-02')], 'zrusena')),
      'Odměna je zrušená, ale v bance jsou za ni platby 800 Kč z 1. 4. 2027, 800 Kč z 2. 4. 2027. Než pošlete novou, ověřte, jestli peníze už neodešly.');
  });

  test('platba za zrušenou odměnu téže zakázky', () => {
    assert.equal(vetaPlatebZaZrusene([]), null);
    assert.equal(mezery(vetaPlatebZaZrusene([platba('800', '2027-04-01')])),
      'V bance je platba za zrušenou odměnu téhle zakázky: 800 Kč z 1. 4. 2027. Než pošlete novou, ověřte, jestli peníze už neodešly.');
  });

  test('odkaz do Banky hledá symbol, účet přidá, jen když není výchozí', () => {
    assert.equal(odkazDoBanky([platba('800', '2027-04-01')]), '/ucetnictvi/banka?q=97270001');
    assert.equal(odkazDoBanky([platba('800', '2027-04-01', { ucet: 7 })]), '/ucetnictvi/banka?q=97270001&ucet=7');
  });

  test('platba na jiný účet: konce, a když se shodují, celá čísla', () => {
    assert.equal(vetaJinehoUctu('2800828200/2010', UCET), 'Platba odešla na účet končící 8200/2010, na dokladu je 5399/0800. Ověřte to.');
    assert.equal(vetaJinehoUctu(JINY_UCET, UCET), `Platba odešla na účet ${JINY_UCET}, na dokladu je ${UCET}. Ověřte to.`);
    assert.equal(vetaJinehoUctu(UCET, JINY_UCET), `Platba odešla na účet ${UCET}, na dokladu je ${JINY_UCET}. Ověřte to.`);
  });

  test('týž účet zapsaný jinak ani prázdný protiúčet nic nehlásí', () => {
    for (const protiucet of [UCET, '000019-2000145399/0800', ' 19-2000145399 / 0800 ', IBAN, '', null, undefined, 'poštovní poukázka']) {
      assert.equal(vetaJinehoUctu(protiucet, UCET), null, String(protiucet));
    }
  });

  test('zpráva pro příjemce: číslo dokladu, bez hvězdičky a nejvýš 60 znaků', () => {
    assert.equal(zpravaPlatby({ cislo: 'OD27-0001', poptavka_cislo: 'POP27-0001' }), 'Odměna OD27-0001');
    assert.equal(zpravaPlatby({ cislo: 'FV*2027*18', poptavka_cislo: 'POP27-0001' }), 'Odměna FV202718');
    assert.equal(zpravaPlatby({ cislo: null, poptavka_cislo: 'POP27-0001' }), 'Odměna POP27-0001');
    assert.equal(zpravaPlatby({ cislo: 'F'.repeat(90) }).length, 60);
  });

  test('kdy neplatit: napřed jiný účet, potom zaplacená faktura, platba v bance a nesouhlas', () => {
    assert.deepEqual(procNeplatit({ jiny_ucet: false, vedena_zaplacena: false, platba_v_bance: false, nesouhlas_at: null }), []);
    assert.deepEqual(procNeplatit({ jiny_ucet: true, vedena_zaplacena: true, platba_v_bance: true, nesouhlas_at: new Date() }), ['ucet', 'zaplacena', 'platba', 'nesouhlas']);
    assert.deepEqual(VETY_NEPLATIT, {
      ucet: 'Pletařka mezitím změnila číslo účtu. Ověřte ho s ní, zrušte doklad a schvalte odměnu znovu.',
      zaplacena: 'Faktura je vedená jako zaplacená, platba v bance ale chybí. Než zaplatíte, ověřte, jestli peníze už neodešly.',
      platba: 'V bance už je za tuhle zakázku platba. Než zaplatíte, podívejte se na ni.',
      nesouhlas: 'Pletařka píše, že v dokladu něco nesedí. Než zaplatíte, domluvte se s ní.',
    });
  });

  test('žádná věta nemá dlouhou pomlčku', () => {
    const vety = [...Object.values(VETY_NEPLATIT), ...['zaplacena', 'nezaplacena', 'zrusena'].map((stav) => vetaPlateb([platba('1', '2027-04-01')], stav)), vetaJinehoUctu(JINY_UCET, UCET)];
    assert.ok(vety.every((v) => !v.includes('\u2014')));
  });
});

describe('co se zakázkou bez odměny', () => {
  const radek = (prepis = {}) => ({ narok: 'cela', schvalitOd: '2027-03-01', chybi: [], doklad: 'doklad', ...prepis });
  const PRIPADY = [
    ['schvalit', {}],
    ['schvalit', { narok: 'cast' }],
    ['schvalit', { schvalitOd: DNES }],
    ['faktura', { doklad: 'faktura', chybi: ['faktura'] }],
    ['udaje', { chybi: ['ucet'] }],
    ['udaje', { doklad: 'faktura', chybi: ['ucet', 'faktura'] }],
    ['platce', { doklad: 'vyuctovani', ares: { platce: true, veta: null } }],
    ['ceka', { schvalitOd: den(1), chybi: ['ucet'] }],
    ['predani', { schvalitOd: null, chybi: ['predani', 'ucet'] }],
    ['narok', { narok: null, schvalitOd: null }],
  ];
  for (const [co, prepis] of PRIPADY) test(`${co}: ${JSON.stringify(prepis)}`, () => assert.equal(coSOdmenou(radek(prepis), DNES), co));
});

describe('věta nad přehledem', () => {
  const zakazky = (...co) => co.map((k) => ({ co: k, schvalitOd: den(5) }));
  const odmena = (splatnost, neplatit = []) => ({ splatnost, neplatit });
  const poLhute = (...co) => co.map((k) => ({ co: k, schvalitOd: den(-20), splatnost: den(-1) }));
  const veta = (kSchvaleni, kVyplate) => mezery(vetaPrehledu({ kSchvaleni, kVyplate, dnes: DNES }));

  test('nic: řekne to, a co se čeká', () => {
    assert.equal(veta([], []), 'Teď není co schvalovat ani platit.');
    assert.equal(veta(zakazky('ceka'), []), 'Teď není co schvalovat ani platit. Nejbližší odměna půjde schválit 15. 3. 2027.');
    assert.equal(veta(zakazky('faktura', 'ceka'), []), 'Teď není co schvalovat ani platit. Čekáme na 1 fakturu od pletařek.');
    assert.equal(veta(zakazky('faktura', 'faktura'), []), 'Teď není co schvalovat ani platit. Čekáme na 2 faktury od pletařek.');
  });

  test('schválit a zaplatit', () => {
    assert.equal(veta(zakazky('schvalit', 'schvalit'), [odmena('2027-04-01')]), '2 odměny ke schválení, 1 k zaplacení do 1. 4. 2027.');
    assert.equal(veta(zakazky('schvalit'), []), '1 odměna ke schválení.');
    assert.equal(veta([], [odmena('2027-04-01'), odmena('2027-04-03')]), '2 odměny k zaplacení, nejbližší do 1. 4. 2027.');
    assert.equal(veta(zakazky(...Array(5).fill('schvalit')), []), '5 odměn ke schválení.');
    assert.equal(veta([], [odmena(DNES)]), '1 odměna k zaplacení do 10. 3. 2027.', 'dnešní lhůta ještě neuplynula');
  });

  test('po lhůtě: zaplatit hned', () => {
    assert.equal(veta([], [odmena(den(-1))]), '1 odměna k zaplacení. Lhůta byla do 9. 3. 2027, zaplaťte ji hned.');
    assert.equal(veta([], [odmena(den(-1)), odmena(den(3))]), '2 odměny k zaplacení. U 1 už lhůta uplynula, zaplaťte ji hned.');
    assert.equal(veta([], [odmena(den(-2)), odmena(den(-1)), odmena(den(3))]), '3 odměny k zaplacení. U 2 už lhůta uplynula, zaplaťte je hned.');
  });

  test('po lhůtě je i to, co ještě nikdo neschválil nebo co je potřeba vyřešit', () => {
    assert.equal(veta(poLhute('schvalit'), []), '1 odměna ke schválení. Lhůta byla do 9. 3. 2027, vyřiďte ji hned.');
    assert.equal(veta(poLhute('udaje'), []), 'U 1 odměny je potřeba něco doplnit nebo vyřešit. Lhůta byla do 9. 3. 2027, vyřiďte ji hned.');
    assert.equal(veta(poLhute('schvalit'), [odmena('2027-04-01')]), '1 odměna ke schválení, 1 k zaplacení do 1. 4. 2027. U 1 už lhůta uplynula, vyřiďte ji hned.');
    assert.equal(veta(poLhute('schvalit'), [odmena(den(-2)), odmena(den(3))]), '1 odměna ke schválení, 2 k zaplacení. U 2 už lhůta uplynula, vyřiďte je hned.');
    assert.equal(veta(poLhute('schvalit', 'faktura'), []), '1 odměna ke schválení. U 2 už lhůta uplynula, vyřiďte je hned.');
  });

  test('faktura od pletařky, která nepřišla včas: napsat si o ni', () => {
    assert.equal(veta(poLhute('faktura'), []), 'Teď není co schvalovat ani platit. Čekáme na 1 fakturu od pletařek. U 1 už lhůta k zaplacení uplynula, napište si o ni.');
    assert.equal(veta([...poLhute('faktura', 'faktura'), ...zakazky('faktura')], []),
      'Teď není co schvalovat ani platit. Čekáme na 3 faktury od pletařek. U 2 už lhůta k zaplacení uplynula, napište si o ně.');
  });

  test('co se platit nesmí, se mezi zaplacení nepočítá, ani když je po lhůtě', () => {
    assert.equal(veta([], [odmena(den(-1), ['platba'])]), 'U 1 odměny je potřeba něco doplnit nebo vyřešit. Lhůta byla do 9. 3. 2027, vyřiďte ji hned.');
    assert.equal(veta(zakazky('udaje', 'predani'), [odmena(den(2), ['ucet'])]), 'U 3 odměn je potřeba něco doplnit nebo vyřešit.');
    assert.equal(veta(zakazky('schvalit', 'udaje'), [odmena(den(2), ['ucet']), odmena(den(3))]),
      '1 odměna ke schválení, 1 k zaplacení do 13. 3. 2027, u 2 dalších je potřeba něco doplnit nebo vyřešit.');
  });
});

// ── Nad databází ───────────────────────────────────────────────

describe('čtení pro obrazovky', { skip: PRESKOCIT }, () => {
  const PLATBA = '2018-05-14';
  const VLASTNI = { profil: { ico: ICO }, udaje: { narozeni: null } };
  let sql; let od; let shop;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 5, onnotice: () => {} });
    od = odmenyKTestu(sql);
    shop = await od.eshop();
  });
  after(async () => {
    if (!sql) return;
    try { await od?.uklid(); } finally { await sql.end(); }
  });

  /** Schválená odměna podle druhu dokladu: { x, id, o (řádek) }. */
  async function odmena(druh = 'doklad', volby = {}) {
    if (druh !== 'faktura') {
      const x = await od.zakazka(shop, { ...(druh === 'vyuctovani' ? S_VYUCTOVANIM : {}), ...volby });
      return hotova(x, await od.schval(x));
    }
    const { faktura = {}, ...zakazka } = volby;
    const x = await od.zakazka(shop, { ...VLASTNI, ...zakazka });
    const f = await od.faktura(faktura);
    return hotova(x, await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW }));
  }
  async function hotova(x, v) {
    assert.equal(v.ok, true, JSON.stringify(v));
    return { x, id: v.id, o: await od.odmena(v.id) };
  }

  /** Pohyb se symbolem a částkou odměny. `sparovat` = platí ji, jako po stažení z banky. */
  async function plat({ o }, { sparovat = false, ...sloupce } = {}) {
    const id = await od.pohyb({ variable_symbol: o.vs, amount: o.k_vyplate, transaction_date: PLATBA, counterparty_account: UCET, ...sloupce });
    if (!sparovat) return id;
    await sql`UPDATE accounting_bank_transactions SET matched_receipt_id = ${o.receipt_id}, matched_invoice_id = ${o.invoice_id} WHERE id = ${id}`;
    if (o.receipt_id) await sql`UPDATE receipts SET bank_tx_id = ${id} WHERE id = ${o.receipt_id}`;
    if (o.invoice_id) await sql`UPDATE accounting_invoices SET bank_transaction_id = ${id}, status = 'Zaplacena', paid_date = ${PLATBA} WHERE id = ${o.invoice_id}`;
    return id;
  }
  const zrus = (o) => zrusitOdmenu(sql, { id: o.id, duvod: 'Špatná částka', now: NOW, posli: async () => ({ id: 'naoko' }) });
  const jinak = (o) => zapsatPlatbu(sql, { id: o.id, dne: den(-1), duvod: 'v hotovosti', now: NOW });
  const vRadku = async (o) => (await odmenyKVyplate(sql)).find((r) => Number(r.id) === Number(o.id));

  describe('platby, o kterých odměna neví', () => {
    /** Kolik plateb navíc se má ukázat. */
    const PRIPADY = {
      'žádná platba': [0, async () => {}],
      'jediná platba, která ji zaplatila': [0, (o) => plat(o, { sparovat: true })],
      'platba, která se s ní nespárovala': [1, (o) => plat(o)],
      'zaplacená dvakrát': [1, async (o) => { await plat(o, { sparovat: true }); await plat(o); }],
      'zaplacená a peníze se vrátily': [1, async (o) => { await plat(o, { sparovat: true }); await plat(o, { type: 'credit' }); }],
      'Zaplaceno jinak a potom platba z banky': [1, async (o) => { await jinak(o); await plat(o); }],
      'Zaplaceno jinak a platba k ní i přiřazená': [1, async (o) => { await jinak(o); await plat(o, { sparovat: true }); }],
      'zrušená a platba přišla potom': [1, async (o) => { await zrus(o); await plat(o); }],
      'zrušená bez platby': [0, zrus],
      'jiná částka se stejným symbolem': [0, (o) => plat(o, { amount: 799 })],
      'jiná měna': [0, (o) => plat(o, { currency: 'EUR' })],
      'jiný symbol': [0, (o) => plat(o, { variable_symbol: '4455667788' })],
      'symbol s nulami a mezerami': [1, (o) => plat(o, { variable_symbol: ` 00${o.o.vs} ` })],
    };
    for (const druh of ['doklad', 'vyuctovani', 'faktura']) {
      for (const [popis, [kolik, udelej]] of Object.entries(PRIPADY)) {
        test(`${druh}, ${popis}: ${kolik ? 'upozorní' : 'nic'}`, async () => {
          const o = await odmena(druh);
          await udelej(o);
          const platby = await platbyNavic(sql, o.id);
          assert.equal(platby.length, kolik);
          if (kolik) assert.deepEqual([Number(platby[0].castka), platby[0].den, platby[0].vs], [800, PLATBA, o.o.vs]);
        });
      }
    }

    test('faktura bez číslic v čísle nemá symbol: cizí platba bez symbolu se k ní nepřipíše', async () => {
      const o = await odmena('faktura', { faktura: { supplier_number: 'FAKTURA' } });
      assert.equal(o.o.vs, '');
      for (const vs of ['', '0', '000']) await plat(o, { variable_symbol: vs });
      assert.equal((await platbyNavic(sql, o.id)).length, 0);
    });

    test('Už vyplaceno: platba je u dokladu, u odměny nic navíc není', async () => {
      const x = await od.zakazka(shop);
      const u = await od.uctenka();
      await od.zaplat({ receipt_id: u.id }, { dne: PLATBA });
      const o = await hotova(x, await uzVyplaceno(sql, { osloveniId: x.o, receiptId: u.id, castka: 800, kVyplate: 800, now: NOW }));
      assert.equal((await platbyNavic(sql, o.id)).length, 0);
      assert.equal((await nactiOdmenu(sql, o.id)).zaplaceno, PLATBA);
    });

    test('nová odměna po zrušené, za kterou peníze už odešly: ví o tom i přehled', async () => {
      const prvni = await odmena();
      await zrus(prvni);
      assert.equal((await platbyZaZrusene(sql, prvni.x.o)).length, 0);
      await plat(prvni);
      assert.equal((await platbyZaZrusene(sql, prvni.x.o)).length, 1, 'už při schvalování');
      const druha = await hotova(prvni.x, await od.schval(prvni.x));
      assert.notEqual(druha.o.vs, prvni.o.vs);
      assert.equal((await platbyNavic(sql, druha.id)).length, 0, 'k jejímu symbolu nic není');
      assert.equal((await platbyZaZrusene(sql, druha.x.o)).length, 1);
      assert.deepEqual((await vRadku(druha)).neplatit, ['platba']);
    });

    test('účet v odkazu do Banky: jen když není ten, který stránka ukáže sama', async () => {
      const o = await odmena();
      await plat(o);
      const [{ vychozi }] = await sql`SELECT MIN(id) AS vychozi FROM accounting_bank_accounts WHERE active`;
      const { id: ucet } = await od.ucetVBance();
      const [p] = await platbyNavic(sql, o.id);
      assert.equal(p.ucet, ucet === vychozi ? null : ucet);
    });
  });

  describe('K výplatě', () => {
    test('schválená nezaplacená odměna: bez překážky, a bez čehokoli z údajů k výplatě', async () => {
      const o = await odmena();
      const r = await vRadku(o);
      assert.deepEqual([r.neplatit, r.cislo, Number(r.k_vyplate), r.splatnost, r.jmeno, r.odeslani], [[], o.o.cislo, 800, o.o.splatnost, UDAJE.jmeno, 'neodesel']);
      const vse = JSON.stringify(r);
      for (const tajne of [UCET, '2000145399', IBAN, UDAJE.narozeni, UDAJE.ulice, UDAJE.psc]) assert.ok(!vse.includes(tajne), tajne);
    });

    test('nejbližší lhůta první; zaplacená, zrušená a „bez odměny“ v ní nejsou', async () => {
      const [a, b, zaplacena, zapsana, zrusena] = [await odmena(), await odmena(), await odmena(), await odmena(), await odmena()];
      await sql`UPDATE pletarky_odmeny SET splatnost = ${den(9)} WHERE id = ${a.id}`;
      await sql`UPDATE pletarky_odmeny SET splatnost = ${den(-9)} WHERE id = ${b.id}`;
      await plat(zaplacena, { sparovat: true });
      await jinak(zapsana);
      await zrus(zrusena);
      const x = await od.zakazka(shop);
      const neni = await bezOdmeny(sql, { osloveniId: x.o, duvod: 'vzorek', now: NOW });
      const moje = [a, b, zaplacena, zapsana, zrusena, neni].map((o) => Number(o.id));
      assert.deepEqual((await odmenyKVyplate(sql)).map((r) => Number(r.id)).filter((id) => moje.includes(id)), [b.id, a.id]);
    });

    test('jiný účet, faktura vedená jako zaplacená, platba v bance a nesouhlas', async () => {
      const [ucet, faktura, platba, nesouhlas] = [await odmena(), await odmena('faktura'), await odmena(), await odmena('vyuctovani')];
      await sql`UPDATE pletarky_vyplatni_udaje SET ucet = ${JINY_UCET}, iban = ${JINY_IBAN} WHERE pletarka_id = ${ucet.x.pl.id}`;
      await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${DNES} WHERE id = ${faktura.o.invoice_id}`;
      await plat(platba);
      await ulozNesouhlas(sql, { shopId: shop.id, contactId: nesouhlas.x.pl.contact_id, publicId: nesouhlas.o.public_id, text: 'Nesedí částka.', now: NOW });
      for (const [o, kod] of [[ucet, 'ucet'], [faktura, 'zaplacena'], [platba, 'platba'], [nesouhlas, 'nesouhlas']]) {
        assert.deepEqual((await vRadku(o)).neplatit, [kod]);
      }
      // Vyřízený nesouhlas a účet vymazaný z údajů už nebrání.
      const { nesouhlas: videno } = await nactiOdmenu(sql, nesouhlas.id);
      assert.equal((await vyriditNesouhlas(sql, { id: nesouhlas.id, videno })).ok, true);
      assert.deepEqual((await vRadku(nesouhlas)).neplatit, []);
      await sql`DELETE FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${ucet.x.pl.id}`;
      assert.deepEqual((await vRadku(ucet)).neplatit, [], 'platí účet z dokladu');
    });

    test('nevyřízená zpráva pletařky k zaplacené odměně nezapadne; u nezaplacené, zrušené a vyřízené se nehlásí', async () => {
      const [zBanky, jinakZaplacena, nezaplacena, zrusena, vyrizena, bezZpravy] = [await odmena(), await odmena('vyuctovani'), await odmena(), await odmena(), await odmena(), await odmena()];
      const vsechny = [zBanky, jinakZaplacena, nezaplacena, zrusena, vyrizena];
      for (const o of vsechny) {
        const v = await ulozNesouhlas(sql, { shopId: shop.id, contactId: o.x.pl.contact_id, publicId: o.o.public_id, text: 'Nesedí částka.', now: NOW });
        assert.equal(v.ok, true);
      }
      for (const o of [zBanky, vyrizena, bezZpravy]) await plat(o, { sparovat: true });
      await jinak(jinakZaplacena);
      await zrus(zrusena);
      assert.equal((await vyriditNesouhlas(sql, { id: vyrizena.id })).ok, true);
      const moje = new Set([...vsechny, bezZpravy].map((o) => Number(o.id)));
      const radky = (await zaplaceneSNesouhlasem(sql)).filter((r) => moje.has(Number(r.id)));
      assert.deepEqual(radky.map((r) => [Number(r.id), r.public_id, r.cislo, r.jmeno]), [zBanky, jinakZaplacena].map((o) => [Number(o.id), o.o.public_id, o.o.cislo, UDAJE.jmeno]));
    });

    test('jestli pletařka doklad dostala', async () => {
      const pdf = async () => Buffer.from('%PDF-1.4 zkouška');
      const PRIPADY = [
        ['odesel', async () => {}], ['neodesel', async () => { throw new Error('Výpadek pošty'); }],
        ['mozna', async () => { throw Object.assign(new Error('timeout'), { resendName: 'application_error', statusCode: null }); }],
      ];
      for (const [stav, posli] of PRIPADY) {
        const o = await odmena();
        await dokoncitDoklad(sql, o.id, { pdf, posli, znacka: async () => ({ brand: { name: 'Dílna' } }) });
        const r = await vRadku(o);
        assert.equal(r.odeslani, stav, `${stav}: ${r.chyba}`);
        assert.equal((await nactiOdmenu(sql, o.id)).odeslani, stav);
      }
      const bezi = await odmena();
      await sql`UPDATE pletarky_odmeny SET pokus_at = NOW(), pokusu = 1 WHERE id = ${bezi.id}`;
      assert.equal((await vRadku(bezi)).odeslani, 'posila');
      await sql`UPDATE pletarky_odmeny SET pokus_at = NOW() - INTERVAL '1 hour' WHERE id = ${bezi.id}`;
      assert.equal((await vRadku(bezi)).odeslani, 'mozna', 'pokus skončil bez výsledku');
      await sql`UPDATE pletarky_odmeny SET chyba = ${NEJISTE} WHERE id = ${bezi.id}`;
      assert.equal((await vRadku(bezi)).odeslani, 'mozna');
      assert.equal((await vRadku(await odmena('faktura'))).odeslani, null, 'k vlastní faktuře se nic neposílá');
    });
  });

  describe('Vyplacené', () => {
    test('po letech podle dne platby, součet za pletařku i s haléři a po změně jména pořád jedna', async () => {
      const vlastni = await od.eshop();
      const pl = await od.pletarka(vlastni);
      const jedna = await hotovaZaplacena(vlastni, pl, '2019-12-31', '100.10');
      await sql`UPDATE pletarky_vyplatni_udaje SET jmeno = 'Drahomíra Provdaná' WHERE pletarka_id = ${pl.id}`;
      const druha = await hotovaZaplacena(vlastni, pl, '2019-06-01', '200.20');
      const novy = await hotovaZaplacena(vlastni, pl, '2020-01-01', '50');
      const moje = (v) => v.pletarky.filter((p) => p.odmeny.some((r) => [jedna, druha, novy].includes(Number(r.id))));

      const v2019 = await vyplaceneOdmeny(sql, { rok: 2019 });
      assert.ok(v2019.roky.includes(2019) && v2019.roky.includes(2020));
      assert.deepEqual([...v2019.roky].sort((a, b) => b - a), v2019.roky, 'nejnovější rok první');
      assert.equal(moje(v2019).length, 1);
      assert.deepEqual([moje(v2019)[0].celkem, moje(v2019)[0].odmeny.map((r) => Number(r.id)), moje(v2019)[0].jmeno], [300.3, [jedna, druha], UDAJE.jmeno]);
      assert.equal(moje(await vyplaceneOdmeny(sql, { rok: 2020 }))[0].celkem, 50);
      // Rok, ve kterém nic není, ukáže poslední.
      for (const rok of [1999, NaN, null, 0]) {
        const v = await vyplaceneOdmeny(sql, { rok });
        assert.equal(v.rok, v.roky[0], String(rok));
      }
      assert.ok(!JSON.stringify(v2019).includes('2000145399'), 'číslo účtu ven nejde');
    });

    /** Odměna zapsaná přes Už vyplaceno s daným dnem a částkou. Vrací id. */
    async function hotovaZaplacena(kde, pl, dne, castka) {
      const x = await od.zakazka(kde, { pl });
      const u = await od.uctenka({ amount: 1000, total_amount: 1000, receipt_date: dne });
      const v = await uzVyplaceno(sql, { osloveniId: x.o, receiptId: u.id, castka, kVyplate: castka, vyplacenoDne: dne, now: NOW });
      assert.equal(v.ok, true, JSON.stringify(v));
      return v.id;
    }
  });

  test('Bez odměny a zrušené: vrácené „bez odměny“ chybí, zbytek zůstane k nalezení', async () => {
    const [x, y] = [await od.zakazka(shop), await od.zakazka(shop)];
    const neni = await bezOdmeny(sql, { osloveniId: x.o, duvod: 'vzorek', now: NOW });
    const vracena = await bezOdmeny(sql, { osloveniId: y.o, duvod: 'omyl', now: NOW });
    assert.equal((await zrus(vracena)).ok, true);
    const zrusena = await odmena();
    await zrus(zrusena);
    const platna = await odmena();
    const id = (await ukonceneOdmeny(sql)).map((r) => Number(r.id));
    assert.deepEqual([neni, vracena, zrusena, platna].map((o) => id.includes(Number(o.id))), [true, false, true, false]);
  });

  test('Ke schválení: nahoře, co jde schválit, podle lhůty; dole, co ještě nejde', async () => {
    const x = {
      pozdeji: await od.zakazka(shop, { osloveni: { predano_at: kdy(-5), doruceno_at: kdy(-2) } }),
      driv: await od.zakazka(shop),
      faktura: await od.zakazka(shop, VLASTNI),
      udaje: await od.zakazka(shop, { udaje: null }),
      predani: await od.zakazka(shop, { stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } }),
      ceka: await od.zakazka(shop, { osloveni: { predano_at: kdy(-1), doruceno_at: null } }),
      cast: await od.zakazka(shop, { stav: 'zrusena', osloveni: { stav: 'zrusena', predano_at: null, doruceno_at: null, rozhodnuto_at: kdy(-2) } }),
    };
    const poradi = Object.entries(x);
    const radky = (await zakazkyKeSchvaleni(sql, DNES)).filter((r) => poradi.some(([, z]) => z.o === Number(r.z.osloveni_id)));
    const klic = (r) => poradi.find(([, z]) => z.o === Number(r.z.osloveni_id))[0];
    assert.deepEqual(radky.map(klic), ['driv', 'pozdeji', 'cast', 'faktura', 'udaje', 'predani', 'ceka']);
    assert.deepEqual(radky.map((r) => r.co), ['schvalit', 'schvalit', 'schvalit', 'faktura', 'udaje', 'predani', 'ceka']);
    assert.ok(radky.every((r) => r.jmeno === 'Marie Smyšlená'), 'jméno z účtu na webu');
  });

  test('detail: kdo schválil a zrušil, nová místo zrušené, zrušená registrace, neznámá', async () => {
    const kdo = await od.uzivatel({ first_name: 'Jana', last_name: 'Účetní' });
    const x = await od.zakazka(shop);
    const prvni = await hotova(x, await od.schval(x, { uzivatelId: kdo }));
    let d = await nactiOdmenu(sql, prvni.id);
    assert.deepEqual([d.schvalil_jmeno, d.zrusil_jmeno, d.nova, d.zaplaceno, d.vBance, d.bezRegistrace, d.doPohody], ['Jana Účetní', null, null, null, false, false, null]);
    await zrusitOdmenu(sql, { id: prvni.id, duvod: 'Špatná částka', uzivatelId: kdo, now: NOW, posli: async () => {} });
    const druha = await hotova(x, await od.schval(x));
    d = await nactiOdmenu(sql, prvni.id);
    assert.deepEqual([d.stav, d.zrusil_jmeno, d.nova, d.duvod_zruseni], ['storno', 'Jana Účetní', druha.o.public_id, 'Špatná částka']);
    assert.equal((await nactiOdmenu(sql, druha.id)).nova, null);
    await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${x.pl.id}`;
    assert.equal((await nactiOdmenu(sql, druha.id)).bezRegistrace, true);
    for (const id of [999999999, 'nesmysl', '', null, undefined, '1; DROP']) assert.equal(await nactiOdmenu(sql, id), null, String(id));
  });
});
