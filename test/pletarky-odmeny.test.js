// Odměny pletařkám: zápisy (src/pletarky-odmeny.js). Jde o skutečné peníze,
// proto se hlídá hlavně:
//
//  - doklad vznikne celý, nebo vůbec, a na zakázku nejvýš jeden. Spadlý zápis
//    nespotřebuje číslo a obsazené číslo se přeskočí;
//  - částka, splatnost, číslo a symbol na dokladu, v účetnictví a v odměně;
//  - schválí se jen to, co ukázala stránka: jiný účet, IČO nebo souhlas mezitím
//    znamená znovu potvrdit;
//  - přiřazená faktura a Už vyplaceno: cizí, zaplacený ani dvakrát použitý
//    doklad neprojde;
//  - Zaplaceno jinak, jeho vzetí zpět a zrušení, a co z toho dostane doklad;
//  - souběhy: dvě obsluhy, dvojklik, smazání profilu, změna účtu, výměna
//    pletařky, platba z banky. Zámek drží v testu druhé spojení;
//  - do historie ani do logu nejde jméno, účet, částka ani důvod.
//
// Potřebuje místní databázi, nic neodesílá a smyšlené údaje po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-odmeny.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { drzet, soubeh } from './pomocnici/soubeh.js';
import {
  DNES, IBAN, ICO, JINY_IBAN, JINY_UCET, NOW, S_VYUCTOVANIM, UCET, UDAJE, aresNaoko, den, kdy, odmenyKTestu, smlouva,
} from './pomocnici/odmeny.js';
import {
  bezOdmeny, keSchvaleni, nabidkaDokladu, podkladySchvaleni, priraditFakturu, procOdmenaNejde, schvalitOdmenu, ulozNesouhlas, ulozUdaje,
  ulozVyuctovani, upravitFakturu, uzVyplaceno, vyriditNesouhlas, vzitPlatbuZpet, zapsatPlatbu, zrusitOdmenu,
} from '../src/pletarky-odmeny.js';
import { smazatPletarku, ulozPletarku } from '../src/pletarky.js';
import { vratitZakazku } from '../src/pletarky-vraceni.js';
import { zrusitOsloveni } from '../src/pletarky-zakazky.js';
import { zapisUdalost } from '../src/poptavky.js';
import { NEJISTE, nactiZakazky } from '../src/pletarky-postup.js';
import { zapomenOvereni } from '../src/ares.js';
import { pridejDny } from '../src/prazsky-cas.js';

const konflikt = (duvod, navic = {}) => ({ chyba: 'konflikt', duvod, ...navic });
const DUVOD = 'Sleva za chybu v okraji, domluveno po telefonu';

// ── Věty ───────────────────────────────────────────────────────

describe('proč to nejde', () => {
  test('věty pro obsluhu, doslova', () => {
    for (const [vysledek, veta] of [
      [konflikt('faktura-obsazena', { zakazka: 'POP27-0012' }), 'Faktura už patří k zakázce POP27-0012. Požádejte pletařku o zvláštní fakturu na každý kus.'],
      [konflikt('uhrazena'), 'Faktura už je zaplacená. Zapište ji přes Už vyplaceno.'],
      [konflikt('platce-dph'), 'Podle ARES je plátce DPH. Zaškrtněte to na její kartě, fakturu vystaví sama.'],
      [konflikt('zaplacena'), 'Odměna je zaplacená, doklad už zrušit nejde. Jen když je k ní omylem přiřazená cizí platba, zrušte párování v Bance.'],
      [konflikt('zaplacena-jinak'), 'Nejdřív vezměte zpět Zaplaceno jinak.'],
      [konflikt('brzy', { schvalitOd: '2027-04-01' }), 'Půjde schválit 1. 4. 2027, nebo hned, jak zákazník balík převezme.'],
      [konflikt('chybi', { chybi: ['jmeno', 'adresa', 'narozeni', 'ucet'] }), 'Chybí, kam odměnu poslat: jméno, adresa, datum narození, číslo účtu.'],
      [konflikt('chybi', { chybi: ['ucet', 'predani'] }), 'Zapište na kartě zakázky, kdy pletařka kus předala, nebo kdy ho zákazník převzal.'],
      [{ chyba: 'bezi' }, 'Doklad se právě posílá. Zkuste to za chvíli.'],
    ]) assert.equal(procOdmenaNejde(vysledek), veta);
  });

  test('každý důvod, který zápisy vracejí, má větu bez dlouhé pomlčky', async () => {
    const { readFile } = await import('node:fs/promises');
    const zdroj = await readFile(new URL('../src/pletarky-odmeny.js', import.meta.url), 'utf8');
    const duvody = new Set([...zdroj.matchAll(/duvod: '([a-z-]+)'/g), ...zdroj.matchAll(/konflikt\('([a-z-]+)'\)/g)].map((m) => m[1]));
    assert.ok(duvody.size >= 18, `našlo se ${duvody.size}`);
    for (const duvod of duvody) {
      if (duvod === 'povinne') continue;
      const veta = procOdmenaNejde(konflikt(duvod, { chybi: ['ucet'], schvalitOd: DNES, zakazka: 'POP27-0001' }));
      assert.match(veta ?? '', /^\p{Lu}.*\.$/u, duvod);
      assert.ok(!veta.includes('—'), duvod);
    }
    for (const chyba of ['nenalezeno', 'neplatna-data']) assert.match(procOdmenaNejde({ chyba }), /\.$/);
  });
});

describe('odměny', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let kdo;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    od = odmenyKTestu(sql);
    shop = await od.eshop({ odmeny_predkontace: '3Fp', odmeny_cleneni_dph: 'PN' });
    kdo = await od.uzivatel();
  });
  after(async () => {
    await od?.uklid();
    await sql?.end();
  });

  /** Falešná pošta: { zpravy, posli }. */
  const posta = () => { const zpravy = []; return { zpravy, posli: async (z) => { zpravy.push(z); return { id: 'x' }; } }; };
  const znacka = async () => ({ brand: { ...shop, id: shop.id } });
  const zrus = (id, volby = {}, db = sql) => zrusitOdmenu(db, { id, duvod: 'Špatná částka', uzivatelId: kdo, now: NOW, znacka, ...posta(), ...volby });
  const zamekPoptavky = (x) => (tx) => tx`SELECT 1 FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`;
  /** Zrušení poptávky jako v uložení záznamu: stav, historie a oslovení v jedné transakci. Potom se posune na předvčerejšek testu. */
  const zrusPoptavku = (x) => sql.begin(async (tx) => {
    const [{ stav }] = await tx`SELECT stav FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`;
    await tx`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${x.p.id}`;
    await zapisUdalost(tx, x.p.id, 'stav', 'Stav: zrušena', { z: stav, na: 'zrusena' }, kdo);
    await zrusitOsloveni(tx, x.p.id, { uzivatelId: kdo });
    await tx`UPDATE poptavky_udalosti SET created_at = ${kdy(-2)} WHERE poptavka_id = ${x.p.id} AND created_at = NOW()`;
    await tx`UPDATE poptavky_pletarky SET rozhodnuto_at = ${kdy(-2)} WHERE poptavka_id = ${x.p.id} AND rozhodnuto_at = NOW()`;
  });
  /** Na odmítnutý zápis nesmí přibýt nic. */
  async function nicNepribylo(popis, zapis, ceka) {
    const pred = await od.pocty();
    const vysledek = await zapis();
    assert.deepEqual(vysledek, ceka, popis);
    assert.deepEqual(await od.pocty(), pred, `${popis}: nic se nezapsalo`);
  }
  /**
   * Doklady o odměně mají jednu řadu na rok a vedle běží další testy. Kde záleží na
   * tom, které číslo je další, vystaví se v roce, který nikdo jiný nepoužívá:
   * `now` = den v tom roce, `cislo(n)` = n-té číslo a `posledni()` = kolik jich je pryč.
   */
  async function vlastniRok(rok, prace) {
    const cislo = (n) => `OD${rok % 100}-${String(n).padStart(4, '0')}`;
    const posledni = async () => (await sql`SELECT posledni FROM interni_rady WHERE druh = 'OD' AND rok = ${rok % 100}`)[0]?.posledni ?? 0;
    try {
      await prace({ now: new Date(`${rok}-05-05T10:00:00Z`), cislo, posledni });
    } finally {
      await sql`DELETE FROM interni_rady WHERE druh = 'OD' AND rok = ${rok % 100}`;
    }
  }

  // ── Schválení ────────────────────────────────────────────────

  describe('schválení', () => {
    test('Doklad o odměně: účtenka, odměna, snímek a událost, všechno sedí', async () => {
      const x = await od.zakazka(shop);
      const zaznamy = [];
      const zapis = (...co) => zaznamy.push(co);
      const vysledek = await od.schval(x, { uzivatelId: kdo, log: { info: zapis, warn: zapis, error: zapis } });
      const { cislo } = vysledek;
      assert.match(cislo, /^OD27-\d{4,}$/);
      const o = await od.odmena(vysledek.id);
      assert.deepEqual(vysledek, { ok: true, id: Number(o.id), publicId: o.public_id, cislo });

      const vs = `99${cislo.replace(/\D/g, '')}`;
      const { id, public_id: _, created_at: __, receipt_id: uctenkaId, ...radek } = o;
      assert.deepEqual(radek, {
        shop_id: shop.id, contact_id: x.pl.contact_id, pletarka_id: x.pl.id, osloveni_id: String(x.o), poptavka_id: x.p.id, poptavka_cislo: x.p.cislo,
        nazev: 'Čepice', stav: 'schvalena', druh: 'doklad', cislo, vs, castka: '800.00', k_vyplate: '800.00', duvod: '',
        predmet: 'Upletení kusu z příze objednatele: čepice, 1 kus', predano: den(-20), vystaveno: DNES, splatnost: DNES,
        prijemce: {
          ...UDAJE, ico: '', platceDph: false, zivnost: null, ujednano: null, smlouva: { potvrzena: den(-40) }, dohoda: { cena: 800, termin: den(-10), verze: null },
        },
        invoice_id: null, vyplaceno_dne: null, vyplaceno_duvod: '', nesouhlas_text: '', nesouhlas_at: null, schvalil: kdo, schvaleno_at: NOW,
        zrusil: null, zruseno_at: null, duvod_zruseni: '', odeslano_at: null, pokus_at: null, pokusu: 0, chyba: '',
      }, 'splatnost podle převzetí uplynula, na dokladu je dnešek');

      const u = await od.uctenkaPodleId(uctenkaId);
      assert.deepEqual({
        number: u.number, vendor: u.vendor, vendor_ico: u.vendor_ico, amount: u.amount, vat_amount: u.vat_amount, total_amount: u.total_amount, currency: u.currency,
        receipt_date: u.receipt_date, category: u.category, notes: u.notes, status: u.status, payment_method: u.payment_method, vat_deductible: u.vat_deductible,
        account_debit: u.account_debit, account_credit: u.account_credit, pohoda_cleneni_dph: u.pohoda_cleneni_dph, bank_tx_id: u.bank_tx_id, attachment_path: u.attachment_path,
      }, {
        number: cislo, vendor: 'Drahomíra Smyšlená', vendor_ico: null, amount: '800.00', vat_amount: '0.00', total_amount: '800.00', currency: 'CZK',
        receipt_date: DNES, category: 'Odměny pletařkám', notes: `Odměna za zakázku ${x.p.cislo}`, status: 'Nezaúčtována', payment_method: 'Převodem', vat_deductible: true,
        account_debit: '3Fp', account_credit: '', pohoda_cleneni_dph: 'PN', bank_tx_id: null, attachment_path: null,
      });
      assert.match(u.internal_number, /^UC27-\d{4}$/, 'interní číslo doplní trigger');

      assert.deepEqual(await od.udalosti(x), [{
        text: `Odměna schválená, doklad ${cislo}`, detail: { akce: 'odmena', krok: 'schvalena', pletarka_ids: [x.pl.id], odmena: Number(id) }, created_by: kdo,
      }]);
      assert.deepEqual(zaznamy, [[{ odmena: Number(id), osloveni: x.o, druh: 'doklad', userId: kdo }, 'Odměna pletařky schválená']]);
      assert.equal((await nactiZakazky(sql, { osloveniIds: [x.o] }))[0].odmena.id, Number(id));
    });

    test('vyúčtování: přijatá faktura z vlastní řady pletařky', async () => {
      const x = await od.zakazka(shop, S_VYUCTOVANIM);
      const vysledek = await od.schval(x, { uzivatelId: kdo });
      const [{ rada }] = await sql`SELECT rada FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${x.pl.id}`;
      const cislo = `2027-${String(rada).padStart(3, '0')}-001`;
      assert.deepEqual([vysledek.ok, vysledek.cislo], [true, cislo]);
      const o = await od.odmena(vysledek.id);
      assert.deepEqual([o.druh, o.cislo, o.vs, o.castka, o.k_vyplate, o.receipt_id, o.vystaveno, o.splatnost], ['vyuctovani', cislo, cislo.replace(/\D/g, ''), '800.00', '800.00', null, DNES, DNES]);
      assert.equal(o.vs.length, 10, 'symbol má nejvýš 10 číslic');
      assert.deepEqual(o.prijemce, {
        ...UDAJE, narozeni: null, ico: ICO, platceDph: false, zivnost: 'plati', ujednano: { kdy: kdy(-50).toISOString(), zneni: '2026-12-28' },
        smlouva: { potvrzena: den(-40) }, dohoda: { cena: 800, termin: den(-10), verze: null },
      });
      const f = await od.fakturaPodleId(o.invoice_id);
      assert.deepEqual({
        type: f.type, number: f.number, supplier_number: f.supplier_number, supplier: f.supplier, supplier_ico: f.supplier_ico, supplier_address: f.supplier_address,
        supplier_city: f.supplier_city, supplier_zip: f.supplier_zip, amount: f.amount, vat_amount: f.vat_amount, total_amount: f.total_amount, currency: f.currency,
        issue_date: f.issue_date, due_date: f.due_date, paid_date: f.paid_date, status: f.status, shop_id: f.shop_id, notes: f.notes,
        pohoda_predkontace: f.pohoda_predkontace, pohoda_cleneni_dph: f.pohoda_cleneni_dph, crm_company_id: f.crm_company_id, source: f.source,
        bank_transaction_id: f.bank_transaction_id, project_id: f.project_id,
      }, {
        type: 'received', number: cislo, supplier_number: cislo, supplier: 'Drahomíra Smyšlená', supplier_ico: ICO, supplier_address: 'Vymyšlená 12',
        supplier_city: 'Tajnov', supplier_zip: '19876', amount: '800.00', vat_amount: '0.00', total_amount: '800.00', currency: 'CZK',
        issue_date: DNES, due_date: DNES, paid_date: null, status: 'Nezaplacena', shop_id: shop.id, notes: `Odměna za zakázku ${x.p.cislo}`,
        pohoda_predkontace: '3Fp', pohoda_cleneni_dph: 'PN', crm_company_id: null, source: 'rucne', bank_transaction_id: null, project_id: null,
      });
      assert.match(f.internal_number, /^PF27-\d{4}$/);
      // Druhá zakázka téže pletařky: stejná řada, další pořadí. Splatnost je na faktuře stejná jako u odměny.
      const druha = await od.schval(await od.zakazka(shop, { pl: x.pl, osloveni: { predano_at: kdy(-5), doruceno_at: kdy(-3) } }));
      assert.equal(druha.cislo, `2027-${String(rada).padStart(3, '0')}-002`);
      const o2 = await od.odmena(druha.id);
      const f2 = await od.fakturaPodleId(o2.invoice_id);
      assert.deepEqual([o2.splatnost, f2.due_date, f2.issue_date], [den(11), den(11), DNES]);
    });

    test('snímek nese jen to, co k dokladu patří: narození bez IČO, ujednání k vyúčtování', async () => {
      // IČO přibylo až po vyplnění údajů, datum narození v nich zatím zůstalo.
      const nove = await od.zakazka(shop, { ...S_VYUCTOVANIM, udaje: { ...S_VYUCTOVANIM.udaje, narozeni: UDAJE.narozeni } });
      const vyuctovani = await od.odmena((await od.schval(nove)).id);
      assert.deepEqual([vyuctovani.prijemce.narozeni, vyuctovani.prijemce.ujednano.zneni], [null, '2026-12-28']);
      const f = await od.faktura();
      const vlastni = await priraditFakturu(sql, { osloveniId: (await od.zakazka(shop, { pl: nove.pl })).o, invoiceId: f.id, now: NOW });
      const { prijemce } = await od.odmena(vlastni.id);
      assert.deepEqual([prijemce.narozeni, prijemce.ujednano], [null, null]);
      // Souhlas s vyúčtováním zůstal zapsaný, ale IČO už nemá.
      const bez = await od.odmena((await od.schval(await od.zakazka(shop, { udaje: { vyuctovani_at: kdy(-50), vyuctovani_zneni: '2026-12-28' } }))).id);
      assert.deepEqual([bez.druh, bez.prijemce.narozeni, bez.prijemce.ujednano], ['doklad', UDAJE.narozeni, null]);
    });

    test('bez zkratek z nastavení zůstanou předkontace i členění DPH prázdné', async () => {
      const jiny = await od.eshop();
      const { id } = await od.schval(await od.zakazka(jiny));
      const u = await od.uctenkaPodleId((await od.odmena(id)).receipt_id);
      assert.deepEqual([u.account_debit, u.pohoda_cleneni_dph, u.vat_deductible], ['', '', true]);
      const v = await od.schval(await od.zakazka(jiny, S_VYUCTOVANIM));
      const f = await od.fakturaPodleId((await od.odmena(v.id)).invoice_id);
      assert.deepEqual([f.pohoda_predkontace, f.pohoda_cleneni_dph], ['', '']);
    });

    test('domluvená cena jde schválit bez důvodu, jiná jen s ním', async () => {
      const x = await od.zakazka(shop);
      await nicNepribylo('sleva bez důvodu', () => od.schval(x, { castka: 700 }), { chyba: 'neplatna-data', chyby: { duvod: 'povinne' } });
      await nicNepribylo('víc bez důvodu', () => od.schval(x, { castka: 900, duvod: '  ' }), { chyba: 'neplatna-data', chyby: { duvod: 'povinne' } });
      const { id } = await od.schval(x, { castka: ' 1 700 ', duvod: ` ${DUVOD} ` });
      const o = await od.odmena(id);
      assert.deepEqual([o.castka, o.k_vyplate, o.duvod], ['1700.00', '1700.00', DUVOD]);
      const u = await od.uctenkaPodleId(o.receipt_id);
      assert.deepEqual([u.amount, u.total_amount, u.notes], ['1700.00', '1700.00', `Odměna za zakázku ${x.p.cislo}`], 'důvod do účetnictví nejde');
      const vHistorii = JSON.stringify(await od.udalosti(x));
      for (const tajne of [DUVOD, '1700', '1 700', UDAJE.jmeno, UCET, IBAN]) assert.ok(!vHistorii.includes(tajne), tajne);
    });

    test('částka: celé koruny od jedné, jinak nic', async () => {
      const x = await od.zakazka(shop);
      for (const [castka, chyba] of [
        ['', 'povinne'], [null, 'povinne'], [undefined, 'povinne'], ['  ', 'neplatne'], ['abc', 'neplatne'], ['12,5', 'neplatne'], ['12.5', 'neplatne'], [12.5, 'neplatne'],
        ['1e3', 'neplatne'], [0, 'mimo-rozsah'], ['0', 'mimo-rozsah'], [-5, 'mimo-rozsah'], [NaN, 'neplatne'], [100001, 'mimo-rozsah'], [{}, 'neplatne'],
      ]) {
        await nicNepribylo(`částka ${JSON.stringify(castka)}`, async () => {
          const v = await od.schval(x, { castka, duvod: DUVOD });
          return v.chyby?.castka ? { ...v, chyby: { castka: v.chyby.castka === chyba ? 'čekaná' : v.chyby.castka } } : v;
        }, { chyba: 'neplatna-data', chyby: { castka: 'čekaná' } });
      }
      for (const [duvod, chyba] of [['x'.repeat(501), 'dlouhe'], [{}, 'neplatne'], [['a'], 'neplatne']]) {
        await nicNepribylo('důvod', () => od.schval(x, { castka: 700, duvod }), { chyba: 'neplatna-data', chyby: { duvod: chyba } });
      }
      assert.equal((await od.odmena((await od.schval(x, { castka: 1, duvod: 'x'.repeat(500) })).id)).castka, '1.00');
    });

    test('část odměny, dohoda a zakázka bez domluvené ceny: částka i důvod vždycky, i když je to domluvená cena', async () => {
      const cast = { stav: 'zrusena', osloveni: { stav: 'zrusena', rozhodnuto_at: kdy(-2), predano_at: null, doruceno_at: null } };
      const zrusena = await od.zakazka(shop, cast);
      const vratila = await od.zakazka(shop, { stav: 'objednana', osloveni: { ...cast.osloveni, duvod_zruseni: 'vratila' } });
      const bezCeny = await od.zakazka(shop, { osloveni: { cena_prace: null, potvrzeno_at: null, potvrzeni: null } });
      for (const [popis, x, narok] of [['cast', zrusena, 'cast'], ['dohoda', vratila, 'dohoda'], ['bez ceny', bezCeny, 'cela']]) {
        const r = await podkladySchvaleni(sql, x.o, { now: NOW });
        assert.deepEqual([r.narok, r.kVyplate], [narok, null], `${popis}: stránka nic nepředvyplní`);
        await nicNepribylo(popis, () => od.schval(x), { chyba: 'neplatna-data', chyby: { duvod: 'povinne' } });
        await nicNepribylo(`${popis}, prázdno`, () => od.schval(x, { castka: '' }), { chyba: 'neplatna-data', chyby: { castka: 'povinne' } });
        const { id } = await od.schval(x, { castka: 300, duvod: 'Hotová polovina' });
        const o = await od.odmena(id);
        assert.deepEqual([o.castka, o.k_vyplate, o.duvod], ['300.00', '300.00', 'Hotová polovina'], popis);
        assert.equal(o.predmet, narok === 'cela' ? 'Upletení kusu z příze objednatele: čepice, 1 kus' : 'Část zakázky zrušené 8. 3. 2027: čepice', popis);
      }
    });

    test('předmět: co uplést doprostřed věty, bez něj číslo zakázky', async () => {
      const zrusena = { stav: 'zrusena', osloveni: { stav: 'zrusena', rozhodnuto_at: new Date('2027-03-08T23:30:00Z'), predano_at: null, doruceno_at: null } };
      for (const [co, cely, cast] of [
        ['Svetr  s\nkapucí', 'svetr s kapucí, 1 kus', 'svetr s kapucí'], ['XL svetr', 'XL svetr, 1 kus', 'XL svetr'], ['Šála', 'šála, 1 kus', 'šála'], ['', null, null],
      ]) {
        const x = await od.zakazka(shop, { co });
        assert.equal((await od.odmena((await od.schval(x)).id)).predmet, `Upletení kusu z příze objednatele: ${cely ?? `kus podle zakázky ${x.p.cislo}`}`);
        const y = await od.zakazka(shop, { co, ...zrusena });
        assert.equal((await od.odmena((await od.schval(y, { castka: 100, duvod: DUVOD })).id)).predmet, `Část zakázky zrušené 9. 3. 2027: ${cast ?? `kus podle zakázky ${y.p.cislo}`}`, 'den zrušení je pražský');
      }
    });

    test('splatnost: převzetí + 14, předání + 30, zrušená schválení + 14 a po předání nejvýš do 30 dnů od něj, po lhůtě dnešek', async () => {
      const zrusena = { stav: 'zrusena', osloveni: { stav: 'zrusena', rozhodnuto_at: kdy(-2), predano_at: null, doruceno_at: null } };
      for (const [popis, volby, splatnost, now = NOW] of [
        ['převzetí', { osloveni: { predano_at: kdy(-5), doruceno_at: kdy(-3) } }, den(11)],
        ['předání, zákazník mlčí', { osloveni: { predano_at: kdy(-16), doruceno_at: null } }, den(14)],
        ['po lhůtě', { osloveni: { predano_at: kdy(-40), doruceno_at: kdy(-38) } }, DNES],
        ['poslední den lhůty', { osloveni: { predano_at: kdy(-20), doruceno_at: kdy(-14) } }, DNES],
        ['zrušená bez předání', zrusena, den(14)],
        // Převzetí po zrušení už nikdo nesleduje.
        ['zrušená po předání', { ...zrusena, osloveni: { ...zrusena.osloveni, predano_at: kdy(-10) } }, den(14)],
        ['zrušená, 30 dnů od předání je dřív', { ...zrusena, osloveni: { ...zrusena.osloveni, predano_at: kdy(-20) } }, den(10)],
        ['zrušená, 30 dnů od předání uplynulo', { ...zrusena, osloveni: { ...zrusena.osloveni, predano_at: kdy(-40) } }, DNES],
        ['zrušená po převzetí', { ...zrusena, osloveni: { ...zrusena.osloveni, predano_at: kdy(-3), doruceno_at: kdy(-1) } }, den(13)],
        // Ve 23:30 UTC je v Praze další den.
        ['po půlnoci', zrusena, '2027-03-25', new Date('2027-03-10T23:30:00Z')],
        // Od neděle 28. 3. platí letní čas, 29. 3. v Praze začíná už ve 22:00 UTC.
        ['první noc letního času', zrusena, '2027-04-12', new Date('2027-03-28T22:30:00Z')],
      ]) {
        const x = await od.zakazka(shop, volby);
        const { id } = await od.schval(x, { now, castka: 300, duvod: DUVOD });
        const o = await od.odmena(id);
        assert.equal(o.splatnost, splatnost, popis);
        if (popis === 'po půlnoci') assert.equal(o.vystaveno, '2027-03-11');
        if (popis === 'zrušená bez předání') assert.equal(o.predano, null);
      }
      const prevzata = await od.odmena((await od.schval(await od.zakazka(shop, { osloveni: { predano_at: null, doruceno_at: kdy(-3) } }))).id);
      assert.deepEqual([prevzata.predano, prevzata.splatnost], [den(-3), den(11)], 'bez zapsaného předání je na dokladu den převzetí');
    });

    test('schválit jde od 16. dne po předání, ne dřív; bez předání ani převzetí vůbec', async () => {
      const x = await od.zakazka(shop, { osloveni: { predano_at: kdy(-15), doruceno_at: null } });
      await nicNepribylo('15. den', () => od.schval(x), konflikt('brzy', { schvalitOd: den(1) }));
      assert.equal((await od.schval(x, { now: new Date('2027-03-10T23:30:00Z') })).ok, true, '16. den v Praze');

      const bez = await od.zakazka(shop, { stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } });
      await nicNepribylo('nezapsané předání', () => od.schval(bez), konflikt('chybi', { chybi: ['predani'] }));
    });

    test('chybějící údaje schválení zastaví a řekne se které', async () => {
      const nic = await od.zakazka(shop, { udaje: null });
      await nicNepribylo('nic', () => od.schval(nic), konflikt('chybi', { chybi: ['jmeno', 'adresa', 'narozeni', 'ucet'] }));
      const cast = await od.zakazka(shop, { udaje: { ucet: '', iban: '', psc: '' } });
      await nicNepribylo('část', () => od.schval(cast), konflikt('chybi', { chybi: ['adresa', 'ucet'] }));
      const sidlo = await od.zakazka(shop, { ...S_VYUCTOVANIM, udaje: { ...S_VYUCTOVANIM.udaje, jmeno: '' } });
      await nicNepribylo('vyúčtování bez jména', () => od.schval(sidlo), konflikt('chybi', { chybi: ['jmeno'] }));
    });

    test('kdo nárok nemá, odměnu nedostane; neznámá zakázka není', async () => {
      const plete = await od.zakazka(shop, { stav: 'prize_odeslana', osloveni: { predano_at: null, doruceno_at: null } });
      await nicNepribylo('plete', () => od.schval(plete, { duvod: DUVOD }), konflikt('narok'));
      const odstoupeno = await od.zakazka(shop, {
        stav: 'objednana', osloveni: { stav: 'zrusena', duvod_zruseni: 'neozyva', rozhodnuto_at: kdy(0), predano_at: null, doruceno_at: null, ...smlouva({ termin: den(-30) }) },
      });
      await nicNepribylo('odstoupení pro prodlení', () => od.schval(odstoupeno, { duvod: DUVOD }), konflikt('narok'));
      const bezKroku = await od.eshop({ vyrobni_kroky: false });
      const cizi = await od.zakazka(bezKroku);
      for (const osloveniId of [cizi.o, 999999999, '0', 'abc', null, undefined, '1; DROP TABLE x']) {
        await nicNepribylo(String(osloveniId), () => schvalitOdmenu(sql, { osloveniId, castka: 800, druh: 'doklad', zmeneno: null, now: NOW }), { chyba: 'nenalezeno' });
      }
    });

    test('co se od zobrazení stránky změnilo, chce potvrdit znovu', async () => {
      const x = await od.zakazka(shop);
      const { doklad, zmeneno } = await od.stranka(x);
      const zapis = (volby = {}) => () => schvalitOdmenu(sql, { osloveniId: x.o, castka: 800, druh: doklad, zmeneno, now: NOW, ares: aresNaoko(), ...volby });
      assert.equal((await ulozUdaje(sql, x.pl.id, { ucet: JINY_UCET }, { now: NOW })).ucetZmenen, true);
      await nicNepribylo('jiný účet', zapis(), konflikt('zmeneno'));
      const { zmeneno: nove } = await od.stranka(x);
      await nicNepribylo('stránka bez verze údajů', zapis({ zmeneno: undefined }), konflikt('zmeneno'));
      await nicNepribylo('jiný druh', zapis({ zmeneno: nove, druh: 'vyuctovani' }), konflikt('zmeneno'));
      await nicNepribylo('bez druhu', zapis({ zmeneno: nove, druh: undefined }), konflikt('zmeneno'));
      await sql`UPDATE pletarky SET ico = ${ICO} WHERE id = ${x.pl.id}`;
      await nicNepribylo('mezitím přibylo IČO', zapis({ zmeneno: nove }), konflikt('zmeneno'));
      await nicNepribylo('vlastní fakturu systém nevystaví', zapis({ zmeneno: nove, druh: 'faktura' }), konflikt('faktura'));
      await sql`UPDATE pletarky SET ico = '' WHERE id = ${x.pl.id}`;
      const o = await od.odmena((await zapis({ zmeneno: nove, ico: '' })()).id);
      assert.deepEqual([o.prijemce.ucet, o.prijemce.iban], [JINY_UCET, JINY_IBAN]);
    });

    test('jiné IČO mezi zobrazením a potvrzením vyúčtování', async () => {
      const x = await od.zakazka(shop, S_VYUCTOVANIM);
      const { doklad, zmeneno } = await od.stranka(x);
      const zapis = (ico) => schvalitOdmenu(sql, { osloveniId: x.o, castka: 800, druh: doklad, zmeneno, ico, now: NOW, ares: aresNaoko() });
      const nove = '25596641';
      assert.equal((await ulozPletarku(sql, x.pl.id, { ico: nove })).ok, true);
      assert.deepEqual(await od.stranka(x), { doklad, zmeneno }, 'druh ani verze údajů to nepoznají');
      await nicNepribylo('IČO ze stránky', () => zapis(ICO), konflikt('zmeneno'));
      await nicNepribylo('stránka IČO neukázala', () => zapis(''), konflikt('zmeneno'));
      const o = await od.odmena((await zapis(nove)).id);
      assert.deepEqual([o.prijemce.ico, (await od.fakturaPodleId(o.invoice_id)).supplier_ico], [nove, nove]);
    });

    test('odvolaný souhlas s vyúčtováním mezi zobrazením a potvrzením', async () => {
      const x = await od.zakazka(shop, S_VYUCTOVANIM);
      const { doklad, zmeneno } = await od.stranka(x);
      await ulozVyuctovani(sql, x.pl.id, { souhlas: false }, { now: NOW });
      await nicNepribylo('odvolaný souhlas', () => schvalitOdmenu(sql, { osloveniId: x.o, castka: 800, druh: doklad, zmeneno, now: NOW, ares: aresNaoko() }), konflikt('zmeneno'));
    });

    test('ARES: plátce DPH neprojde, jiná živnost ano a zapíše se, výpadek nebrání, bez IČO se neptá', async () => {
      const platce = await od.zakazka(shop, S_VYUCTOVANIM);
      zapomenOvereni();
      await nicNepribylo('plátce', async () => {
        const { zmeneno } = await od.stranka(platce);
        zapomenOvereni();
        return schvalitOdmenu(sql, { osloveniId: platce.o, castka: 800, druh: 'vyuctovani', zmeneno, now: NOW, ares: aresNaoko({ platce: true }) });
      }, konflikt('platce-dph'));
      for (const stavZivnosti of ['zanikla', 'neni', 'nezjisteno', 'plati']) {
        const x = await od.zakazka(shop, S_VYUCTOVANIM);
        zapomenOvereni();
        const { zmeneno } = await od.stranka(x);
        zapomenOvereni();
        const { id } = await schvalitOdmenu(sql, { osloveniId: x.o, castka: 800, druh: 'vyuctovani', zmeneno, now: NOW, ares: aresNaoko({ stav: stavZivnosti }) });
        assert.equal((await od.odmena(id)).prijemce.zivnost, stavZivnosti);
      }
      const ares = aresNaoko();
      assert.equal((await od.schval(await od.zakazka(shop), { ares })).ok, true);
      assert.deepEqual(ares.dotazy, []);
    });

    test('druhé klepnutí nic nezaloží a řekne, která odměna už je', async () => {
      const x = await od.zakazka(shop);
      const { id, publicId } = await od.schval(x);
      const jina = await od.faktura();
      const uct = await od.uctenka();
      const uz = konflikt('odmena', { odmena: { id, publicId } });
      await nicNepribylo('schválení', () => od.schval(x), uz);
      await nicNepribylo('přiřazení', () => priraditFakturu(sql, { osloveniId: x.o, invoiceId: jina.id, now: NOW }), uz);
      await nicNepribylo('už vyplaceno', () => uzVyplaceno(sql, { osloveniId: x.o, receiptId: uct.id, castka: 800, kVyplate: 800, vyplacenoDne: DNES, now: NOW }), uz);
      await nicNepribylo('bez odměny', () => bezOdmeny(sql, { osloveniId: x.o, duvod: DUVOD, now: NOW }), uz);
    });
  });

  // ── Čísla ────────────────────────────────────────────────────

  describe('číselné řady', () => {
    test('rok čísla i dokladu je pražský', async () => {
      const silvestr = new Date('2027-12-31T22:59:00Z');
      const novyRok = new Date('2027-12-31T23:00:00Z');
      const stary = await od.schval(await od.zakazka(shop), { now: silvestr });
      const novy = await od.schval(await od.zakazka(shop), { now: novyRok });
      assert.match(stary.cislo, /^OD27-/);
      assert.match(novy.cislo, /^OD28-/);
      const o = await od.odmena(novy.id);
      assert.deepEqual([o.vystaveno, (await od.uctenkaPodleId(o.receipt_id)).receipt_date], ['2028-01-01', '2028-01-01']);
      const pl = await od.pletarka(shop, S_VYUCTOVANIM);
      const cisla = [];
      for (const now of [silvestr, novyRok]) cisla.push((await od.schval(await od.zakazka(shop, { pl }), { now })).cislo);
      const [{ rada }] = await sql`SELECT rada FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${pl.id}`;
      assert.deepEqual(cisla, ['2027', '2028'].map((rok) => `${rok}-${String(rada).padStart(3, '0')}-001`), 'nový rok začíná od jedné');
    });

    test('číslo, které už nese ručně psaný doklad, se přeskočí', async () => {
      await vlastniRok(2051, async ({ now, cislo }) => {
        await od.uctenka({ number: cislo(1) });
        await od.uctenka({ number: ` ${cislo(2).toLowerCase()} ` });
        assert.equal((await od.schval(await od.zakazka(shop), { now })).cislo, cislo(3));
      });

      const pl = await od.pletarka(shop, S_VYUCTOVANIM);
      const prvni = (await od.schval(await od.zakazka(shop, { pl }))).cislo;
      const vyuctovani = (n) => prvni.replace(/001$/, String(n).padStart(3, '0'));
      await od.faktura({ number: vyuctovani(2), supplier_number: '' });
      await od.faktura({ number: 'jiné', supplier_number: vyuctovani(3), supplier_ico: `CZ${ICO}` });
      await od.faktura({ number: vyuctovani(4), supplier_number: '', supplier_ico: '25596641' });
      assert.equal((await od.schval(await od.zakazka(shop, { pl }))).cislo, vyuctovani(4), 'stejné číslo od někoho jiného nevadí');
    });

    test('tisící doklad roku má další číslo a jedinečný symbol', async () => {
      await vlastniRok(2052, async ({ now }) => {
        await sql`INSERT INTO interni_rady (druh, rok, posledni) VALUES ('OD', 52, 998)`;
        const cisla = [];
        for (let i = 0; i < 3; i++) cisla.push(await od.odmena((await od.schval(await od.zakazka(shop), { now })).id));
        assert.deepEqual(cisla.map((o) => [o.cislo, o.vs]), [['OD52-0999', '99520999'], ['OD52-1000', '99521000'], ['OD52-1001', '99521001']]);
      });
    });

    test('spadlý ani odmítnutý zápis nenechá nic a číslo nespotřebuje', async () => {
      await vlastniRok(2053, async ({ now, cislo, posledni }) => {
        for (const volby of [{}, S_VYUCTOVANIM]) {
          const x = await od.zakazka(shop, volby);
          const pred = await od.pocty();
          // Neexistující uživatel: spadne až poslední zápis, událost do historie.
          await assert.rejects(od.schval(x, { now, uzivatelId: 2147483000 }), /foreign key/);
          for (const spatne of [{ castka: 700 }, { castka: 'x' }, { zmeneno: null }, { druh: 'faktura' }]) assert.ok((await od.schval(x, { now, ...spatne })).chyba);
          assert.deepEqual(await od.pocty(), pred);
        }
        assert.equal(await posledni(), 0);
        const x = await od.zakazka(shop);
        assert.equal((await od.schval(x, { now })).cislo, cislo(1), 'první číslo roku');
        assert.equal((await od.schval(x, { now })).duvod, 'odmena');
        assert.equal(await posledni(), 1, 'druhé klepnutí číslo nespotřebuje');
      });
    });

    test('dvě schválení různých zakázek naráz: každé má svoje číslo, i to úplně první v roce', async () => {
      await vlastniRok(2054, async ({ now, cislo }) => {
        const dve = async (zamek) => {
          const [x, y] = [await od.zakazka(shop), await od.zakazka(shop)];
          return (await soubeh(sql, zamek, [x, y].map((z) => (s) => od.schval(z, { now }, s)))).map((v) => v.cislo).sort();
        };
        assert.deepEqual(await dve((tx) => tx`INSERT INTO interni_rady (druh, rok, posledni) VALUES ('OD', 54, 0)`), [cislo(1), cislo(2)], 'řadu roku právě někdo zakládá');
        assert.deepEqual(await dve((tx) => tx`SELECT 1 FROM interni_rady WHERE druh = 'OD' AND rok = 54 FOR UPDATE`), [cislo(3), cislo(4)]);
      });
    });

    test('dvě pletařky s prvním vyúčtováním naráz mají každá svou řadu, jedna se dvěma zakázkami jednu', async () => {
      const [a, b] = [await od.zakazka(shop, S_VYUCTOVANIM), await od.zakazka(shop, S_VYUCTOVANIM)];
      const c = await od.zakazka(shop, { pl: a.pl });
      const zamek = (tx) => tx`LOCK TABLE pletarky_vyplatni_udaje IN EXCLUSIVE MODE`;
      const vysledky = await soubeh(sql, zamek, [a, b, c].map((x) => (s) => od.schval(x, {}, s)));
      assert.deepEqual(vysledky.map((v) => v.ok), [true, true, true]);
      const rady = new Map((await sql`SELECT pletarka_id, rada FROM pletarky_vyplatni_udaje WHERE pletarka_id = ANY(${[a.pl.id, b.pl.id]})`).map((v) => [v.pletarka_id, String(v.rada).padStart(3, '0')]));
      assert.notEqual(rady.get(a.pl.id), rady.get(b.pl.id));
      assert.equal(vysledky[1].cislo, `2027-${rady.get(b.pl.id)}-001`);
      assert.deepEqual([vysledky[0].cislo, vysledky[2].cislo].sort(), [`2027-${rady.get(a.pl.id)}-001`, `2027-${rady.get(a.pl.id)}-002`]);
    });

    test('kdo se zaregistruje podruhé, dostane novou řadu a staré odměny zůstanou', async () => {
      const x = await od.zakazka(shop, { ...S_VYUCTOVANIM, stav: 'hotova' });
      const { id, cislo } = await od.schval(x);
      await od.vyrid(id);
      assert.equal((await smazatPletarku(sql, x.pl.id, { uplne: true })).ok, true);
      const o = await od.odmena(id);
      assert.deepEqual([o.cislo, o.prijemce.jmeno, o.contact_id], [cislo, UDAJE.jmeno, x.pl.contact_id], 'odměna profil přežije');
      const znovu = await od.schval(await od.zakazka(shop, S_VYUCTOVANIM));
      assert.notEqual(znovu.cislo.split('-')[1], cislo.split('-')[1]);
    });
  });

  // ── Vlastní faktura ──────────────────────────────────────────

  describe('přiřazení faktury', () => {
    const S_ICO = Object.freeze({ profil: { ico: ICO }, udaje: { jmeno: '', ulice: '', mesto: '', psc: '', narozeni: null } });
    const prirad = (x, f, volby = {}, db = sql) => priraditFakturu(db, { osloveniId: x.o, invoiceId: f?.id, uzivatelId: kdo, now: NOW, ...volby });

    test('faktura se změní na náklad odměny, sama zůstane, jak byla, jen dostane e-shop', async () => {
      const x = await od.zakazka(shop, S_ICO);
      const f = await od.faktura({ due_date: den(60), notes: 'Poznámka' });
      const pred = await od.fakturaPodleId(f.id);
      const vysledek = await prirad(x, f);
      const o = await od.odmena(vysledek.id);
      assert.deepEqual(vysledek, { ok: true, id: Number(o.id), publicId: o.public_id, cislo: f.supplier_number });
      assert.deepEqual([o.stav, o.druh, o.cislo, o.vs, o.castka, o.k_vyplate, o.invoice_id, o.receipt_id, o.vystaveno, o.splatnost, o.duvod],
        ['schvalena', 'faktura', f.supplier_number, f.supplier_number, '800.00', '800.00', f.id, null, den(-10), DNES, ''], 'splatnost není z faktury');
      const [{ jmeno }] = await sql`SELECT first_name || ' ' || last_name AS jmeno FROM crm_contacts WHERE id = ${x.pl.contact_id}`;
      assert.deepEqual(o.prijemce, {
        ...UDAJE, jmeno, ulice: '', mesto: '', psc: '', narozeni: null, ico: ICO, platceDph: false, zivnost: null, ujednano: null,
        dohoda: { cena: 800, termin: den(-10), verze: null },
      }, 'jméno z účtu na webu');
      const { modified_at: _, shop_id: shopId, ...po } = await od.fakturaPodleId(f.id);
      const { modified_at: __, shop_id: ___, ...predtim } = pred;
      assert.equal(shopId, shop.id);
      assert.deepEqual(po, predtim);
      assert.deepEqual((await od.udalosti(x)).map((u) => u.text), [`Odměna schválená, přiřazená faktura ${f.supplier_number}`]);
    });

    test('plátce DPH: na účet celá faktura, do nákladů bez DPH; číslo bez číslic symbol nemá', async () => {
      const x = await od.zakazka(shop, { profil: { ico: ICO, platce_dph: true }, udaje: {}, osloveni: smlouva({ pletarkaPlatceDph: true }) });
      const jiny = await od.eshop();
      const f = await od.faktura({ amount: 800, vat_amount: 168, total_amount: 968, supplier_number: '', number: 'FAKTURA', shop_id: jiny.id });
      const { id } = await prirad(x, f);
      const o = await od.odmena(id);
      assert.deepEqual([o.castka, o.k_vyplate, o.cislo, o.vs], ['800.00', '968.00', 'FAKTURA', '']);
      assert.equal((await od.fakturaPodleId(f.id)).shop_id, jiny.id, 'vyplněný e-shop se nemění');
    });

    test('co nesedí, chce potvrzení i důvod', async () => {
      const jinak = konflikt('nesedi');
      for (const [popis, volby, sloupce, rozdily] of [
        ['jiná částka', S_ICO, { total_amount: 800.01, amount: 800.01 }, ['castka']],
        ['cizí IČO', S_ICO, { supplier_ico: '25596641' }, ['ico']],
        ['bez IČO', S_ICO, { supplier_ico: '' }, ['ico']],
        ['obojí', S_ICO, { supplier_ico: null, total_amount: 968, amount: 800, vat_amount: 168 }, ['ico', 'castka']],
        ['část odměny', { ...S_ICO, stav: 'zrusena', osloveni: { stav: 'zrusena', rozhodnuto_at: kdy(-2), predano_at: null, doruceno_at: null } }, {}, ['castka']],
        ['bez domluvené ceny', { ...S_ICO, osloveni: { cena_prace: null, potvrzeno_at: null, potvrzeni: null } }, {}, ['castka']],
      ]) {
        const x = await od.zakazka(shop, volby);
        const f = await od.faktura(sloupce);
        const { total_amount: celkem } = await od.fakturaPodleId(f.id);
        await nicNepribylo(popis, () => prirad(x, f), { ...jinak, rozdily });
        await nicNepribylo(`${popis}, jiné potvrzení`, () => prirad(x, f, { potvrzeno: 'on', duvod: DUVOD, celkem, rozdily }), { ...jinak, rozdily });
        await nicNepribylo(`${popis} bez důvodu`, () => prirad(x, f, { potvrzeno: true, celkem, rozdily }), { chyba: 'neplatna-data', chyby: { duvod: 'povinne' } });
        for (const [proc, videno] of [
          ['částka chybí', { rozdily }], ['prázdná částka', { celkem: '', rozdily }], ['jiná částka', { celkem: '1.00', rozdily }],
          ['částka o haléř jiná', { celkem: (Number(celkem) + 0.01).toFixed(2), rozdily }], ['bez rozdílů', { celkem }], ['jeden rozdíl navíc', { celkem, rozdily: rozdily.slice(1) }],
        ]) await nicNepribylo(`${popis}, ${proc}`, () => prirad(x, f, { potvrzeno: true, duvod: DUVOD, ...videno }), konflikt('zmeneno'));
        const { id } = await prirad(x, f, { potvrzeno: true, duvod: DUVOD, celkem, rozdily: rozdily.length > 1 ? rozdily : rozdily[0] });
        const o = await od.odmena(id);
        assert.deepEqual([o.duvod, o.k_vyplate], [DUVOD, celkem], popis);
      }
      const x = await od.zakazka(shop, S_ICO);
      const f = await od.faktura({ supplier_ico: `CZ ${ICO}` });
      assert.equal((await prirad(x, f)).ok, true, 'IČO se zapisuje různě');
    });

    test('faktura se mezi zobrazením a potvrzením změnila: jinou částku nikdo nepotvrdil', async () => {
      const x = await od.zakazka(shop, S_ICO);
      const f = await od.faktura({ amount: 850, total_amount: 850 });
      const videno = { potvrzeno: true, duvod: DUVOD, celkem: (await od.fakturaPodleId(f.id)).total_amount, rozdily: ['castka'] };
      const zmen = (sloupce) => sql`UPDATE accounting_invoices SET ${sql(sloupce)} WHERE id = ${f.id}`;
      await zmen({ amount: 8500, total_amount: 8500 });
      await nicNepribylo('jiná částka', () => prirad(x, f, videno), konflikt('zmeneno'));
      await zmen({ amount: 850, total_amount: 850, supplier_ico: '25596641' });
      await nicNepribylo('přestalo sedět IČO', () => prirad(x, f, videno), konflikt('zmeneno'));
      // Domluvenou cenu není proč potvrzovat, ani když stránka ukázala jinou.
      await zmen({ amount: 800, total_amount: 800, supplier_ico: ICO });
      const o = await od.odmena((await prirad(x, f, videno)).id);
      assert.deepEqual([o.k_vyplate, o.stav], ['800.00', 'schvalena']);
    });

    test('nepoužitelná faktura: cizí měna, stornovaná, vydaná, dobropis, zaplacená bez pohybu, u jiné odměny', async () => {
      const x = await od.zakazka(shop, S_ICO);
      for (const [popis, sloupce, duvod] of [
        ['eura', { currency: 'EUR' }, 'mena'], ['storno', { status: 'Storno' }, 'storno'], ['vydaná', { type: 'issued' }, 'neni-prijata'],
        ['záloha', { type: 'proforma' }, 'neni-prijata'], ['dobropis', { total_amount: -800, amount: -800 }, 'neni-prijata'], ['nula', { total_amount: 0, amount: 0 }, 'neni-prijata'],
        ['DPH větší než částka', { total_amount: 100, amount: 100, vat_amount: 200 }, 'neni-prijata'], ['zaplacená bez pohybu', { status: 'Zaplacena', paid_date: den(-2) }, 'uhrazena'],
      ]) {
        const f = await od.faktura(sloupce);
        await nicNepribylo(popis, () => prirad(x, f, { potvrzeno: true, duvod: DUVOD }), konflikt(duvod));
      }
      for (const id of [undefined, null, '', 'neni', 5]) await nicNepribylo(`faktura ${id}`, () => prirad(x, { id }), konflikt('neni-prijata'));
      const f = await od.faktura();
      const prvni = await od.zakazka(shop, S_ICO);
      await prirad(prvni, f);
      await nicNepribylo('už u jiné', () => prirad(x, f), konflikt('faktura-obsazena', { zakazka: prvni.p.cislo }));
      const vyuctovani = await od.odmena((await od.schval(await od.zakazka(shop, S_VYUCTOVANIM))).id);
      await nicNepribylo('naše vyúčtování', async () => ({ ...await prirad(x, { id: vyuctovani.invoice_id }), zakazka: null }), konflikt('faktura-obsazena', { zakazka: null }));
    });

    test('faktura zaplacená přes banku jde přiřadit a odměna je hned vyplacená', async () => {
      const x = await od.zakazka(shop, S_ICO);
      const f = await od.faktura();
      await od.zaplat({ invoice_id: f.id }, { dne: den(-1) });
      const { id } = await prirad(x, f);
      assert.deepEqual([(await nactiZakazky(sql, { osloveniIds: [x.o] }))[0].odmena.zaplaceno, (await od.odmena(id)).vyplaceno_dne], [den(-1), null]);
    });

    test('jen s IČO, s účtem a až když jde schválit; souhlas s vyúčtováním nevadí', async () => {
      const f = await od.faktura();
      const bezIco = await od.zakazka(shop);
      await nicNepribylo('bez IČO', () => prirad(bezIco, f), konflikt('bez-ico'));
      const bezUctu = await od.zakazka(shop, { profil: { ico: ICO }, udaje: null });
      await nicNepribylo('bez účtu', () => prirad(bezUctu, f), konflikt('chybi', { chybi: ['ucet'] }));
      const brzy = await od.zakazka(shop, { ...S_ICO, osloveni: { predano_at: kdy(-2), doruceno_at: null } });
      await nicNepribylo('brzy', () => prirad(brzy, f), konflikt('brzy', { schvalitOd: den(14) }));
      const bezPredani = await od.zakazka(shop, { ...S_ICO, stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } });
      await nicNepribylo('bez předání', () => prirad(bezPredani, f), konflikt('chybi', { chybi: ['predani'] }));
      const x = await od.zakazka(shop, S_VYUCTOVANIM);
      const { zmeneno } = await od.stranka(x);
      await ulozUdaje(sql, x.pl.id, { ucet: JINY_UCET }, { now: NOW });
      await nicNepribylo('jiný účet než na stránce', () => prirad(x, f, { zmeneno }), konflikt('zmeneno'));
      assert.equal((await prirad(x, f, { zmeneno: (await od.stranka(x)).zmeneno })).ok, true);
    });
  });

  // ── Už vyplaceno a bez odměny ────────────────────────────────

  describe('už vyplaceno a bez odměny', () => {
    const uz = (x, volby = {}, db = sql) => uzVyplaceno(db, { osloveniId: x.o, castka: 800, kVyplate: 800, vyplacenoDne: den(-3), uzivatelId: kdo, now: NOW, ...volby });

    test('odkaz na účtenku: žádný nový náklad, doklad ani e-mail, den platby se uloží', async () => {
      // Co jinak brání schválení, tady nevadí: nevyplněné údaje ani nezapsané předání.
      const x = await od.zakazka(shop, { udaje: null, stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } });
      const u = await od.uctenka();
      const pred = [await od.uctenkaPodleId(u.id), await od.pocty()];
      const { ok, id, cislo } = await uz(x, { receiptId: u.id });
      assert.deepEqual([ok, cislo], [true, u.number]);
      const o = await od.odmena(id);
      assert.deepEqual([o.stav, o.druh, o.cislo, o.vs, o.castka, o.k_vyplate, o.receipt_id, o.invoice_id, o.vystaveno, o.splatnost, o.vyplaceno_dne, o.predmet, o.nazev],
        ['schvalena', 'drive', u.number, '', '800.00', '800.00', u.id, null, den(-5), null, den(-3), '', 'Čepice']);
      assert.deepEqual(Object.keys(o.prijemce), ['jmeno']);
      assert.ok(o.prijemce.jmeno);
      assert.deepEqual(await od.uctenkaPodleId(u.id), pred[0], 'účtenka se nemění');
      assert.deepEqual(await od.pocty(), { ...pred[1], odmeny: pred[1].odmeny + 1, udalosti: pred[1].udalosti + 1 }, 'jen odměna a událost');
      assert.deepEqual((await od.udalosti(x)).map((e) => e.text), [`Odměna zapsaná jako vyplacená, doklad ${u.number}`]);
      assert.equal((await nactiZakazky(sql, { osloveniIds: [x.o] }))[0].odmena.zaplaceno, den(-3));
    });

    test('den platby je z banky, i když přijde jiný, a zrušené párování ho nesmaže', async () => {
      const x = await od.zakazka(shop);
      const f = await od.faktura({ supplier_ico: '' });
      await od.zaplat({ invoice_id: f.id }, { dne: den(-8) });
      const { id } = await uz(x, { invoiceId: f.id, vyplacenoDne: '' });
      assert.equal((await od.odmena(id)).vyplaceno_dne, den(-8));
      await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ${f.id}`;
      assert.equal((await nactiZakazky(sql, { osloveniIds: [x.o] }))[0].odmena.zaplaceno, den(-8));
    });

    test('nezaplacená faktura se nezapíše, dokud u ní není úhrada, a sama se nemění', async () => {
      for (const status of ['Nezaplacena', 'Po splatnosti']) {
        const x = await od.zakazka(shop);
        const f = await od.faktura({ status });
        const pred = await od.fakturaPodleId(f.id);
        await nicNepribylo(status, () => uz(x, { invoiceId: f.id }), konflikt('neuhrazena'));
        assert.deepEqual(await od.fakturaPodleId(f.id), pred);
        await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${den(-2)} WHERE id = ${f.id}`;
        const o = await od.odmena((await uz(x, { invoiceId: f.id })).id);
        assert.deepEqual([o.druh, o.vyplaceno_dne], ['drive', den(-3)], 'den platby je u odměny');
      }
    });

    test('jeden doklad na víc zakázek, dohromady nejvýš na celou částku', async () => {
      const f = await od.faktura({ amount: 1000, vat_amount: 210, total_amount: 1210, status: 'Zaplacena', paid_date: den(-9) });
      const [x, y, w] = [await od.zakazka(shop), await od.zakazka(shop), await od.zakazka(shop)];
      const o = await od.odmena((await uz(x, { invoiceId: f.id, castka: '500,50', kVyplate: '605,61' })).id);
      assert.deepEqual([o.castka, o.k_vyplate], ['500.50', '605.61']);
      await nicNepribylo('víc, než zbývá', () => uz(y, { invoiceId: f.id, castka: 500, kVyplate: 604.40 }), konflikt('nad-doklad'));
      assert.equal((await uz(y, { invoiceId: f.id, castka: 499.5, kVyplate: 604.39 })).ok, true, 'přesně zbytek');
      await nicNepribylo('nic nezbývá', () => uz(w, { invoiceId: f.id, castka: 0.01, kVyplate: 0.01 }), konflikt('nad-doklad'));
      const nabidka = await nabidkaDokladu(sql, w.o, { uctenky: true, hledat: f.supplier_number, now: NOW });
      assert.deepEqual(nabidka, [], 'vyčerpaný doklad se nenabízí');
    });

    test('nepoužitelný doklad a neúplná pole', async () => {
      const x = await od.zakazka(shop);
      const u = await od.uctenka();
      const nase = await od.odmena((await od.schval(await od.zakazka(shop))).id);
      const prirazena = await od.faktura();
      await priraditFakturu(sql, { osloveniId: (await od.zakazka(shop, S_VYUCTOVANIM)).o, invoiceId: prirazena.id, now: NOW });
      const drivejsi = await od.uctenka();
      await uz(await od.zakazka(shop), { receiptId: drivejsi.id, castka: 100, kVyplate: 100 });
      for (const [popis, volby, ceka] of [
        ['žádný doklad', {}, konflikt('neni-prijata')], ['oba', { receiptId: u.id, invoiceId: prirazena.id }, konflikt('neni-prijata')],
        ['prázdné', { receiptId: '', invoiceId: '' }, konflikt('neni-prijata')], ['účtenka není', { receiptId: 999999999 }, konflikt('neni-prijata')], ['nesmysl', { receiptId: 'abc' }, konflikt('neni-prijata')],
        ['eura', { receiptId: (await od.uctenka({ currency: 'EUR' })).id }, konflikt('mena')], ['storno', { receiptId: (await od.uctenka({ status: 'Storno' })).id }, konflikt('storno')],
        ['náš doklad', { receiptId: nase.receipt_id }, konflikt('doklad-obsazeny')], ['přiřazená faktura', { invoiceId: prirazena.id }, konflikt('doklad-obsazeny')],
        ['prázdná pole', { receiptId: u.id, castka: '', kVyplate: ' ', vyplacenoDne: '' }, { chyba: 'neplatna-data', chyby: { castka: 'povinne', kVyplate: 'povinne', vyplacenoDne: 'povinne' } }],
        ['nesmysly', { receiptId: u.id, castka: '1.234', kVyplate: 0, vyplacenoDne: '2027-02-30' }, { chyba: 'neplatna-data', chyby: { castka: 'neplatne', kVyplate: 'neplatne', vyplacenoDne: 'neplatne' } }],
        ['zítra', { receiptId: u.id, vyplacenoDne: den(1) }, { chyba: 'neplatna-data', chyby: { vyplacenoDne: 'neplatne' } }],
        ['bez DPH víc než na účet', { receiptId: u.id, castka: 700, kVyplate: 600 }, { chyba: 'neplatna-data', chyby: { castka: 'neplatne' } }],
      ]) await nicNepribylo(popis, () => uz(x, volby), ceka);
      const plete = await od.zakazka(shop, { stav: 'prize_odeslana', osloveni: { predano_at: null, doruceno_at: null } });
      await nicNepribylo('bez nároku', () => uz(plete, { receiptId: u.id }), konflikt('narok'));
    });

    test('bez odměny: důvod povinný, jde i u předaného kusu, u rozpracované zakázky ne', async () => {
      const x = await od.zakazka(shop);
      const nic = (volby) => bezOdmeny(sql, { osloveniId: x.o, uzivatelId: kdo, now: NOW, ...volby });
      await nicNepribylo('bez důvodu', () => nic({ duvod: ' ' }), { chyba: 'neplatna-data', chyby: { duvod: 'povinne' } });
      const { ok, id, cislo } = await nic({ duvod: DUVOD });
      const o = await od.odmena(id);
      assert.deepEqual([ok, cislo, o.stav, o.druh, o.castka, o.k_vyplate, o.duvod, o.receipt_id, o.invoice_id, o.vystaveno, o.splatnost, o.schvalil],
        [true, null, 'neni', null, '0.00', '0.00', DUVOD, null, null, null, null, kdo]);
      assert.deepEqual((await od.udalosti(x)).map((e) => e.text), ['Zakázka je bez odměny']);
      const plete = await od.zakazka(shop, { stav: 'prize_odeslana', osloveni: { predano_at: null, doruceno_at: null } });
      await nicNepribylo('rozpracovaná', () => bezOdmeny(sql, { osloveniId: plete.o, duvod: DUVOD, now: NOW }), konflikt('narok'));
    });
  });

  // ── Platba, kterou spárovat nejde ────────────────────────────

  describe('zaplaceno jinak', () => {
    const zaplaceno = (id, volby = {}, db = sql) => zapsatPlatbu(db, { id, dne: den(-1), duvod: 'Dvě odměny jednou platbou', uzivatelId: kdo, now: NOW, ...volby });
    const zpet = (id, db = sql) => vzitPlatbuZpet(db, { id, uzivatelId: kdo });

    test('Doklad o odměně: den a důvod u odměny, účtenky se to netýká, zpátky zase nezaplacená', async () => {
      const x = await od.zakazka(shop);
      const { id } = await od.schval(x);
      const { receipt_id: uctenkaId } = await od.odmena(id);
      const uctenkaPred = await od.uctenkaPodleId(uctenkaId);
      assert.deepEqual(await zaplaceno(id), { ok: true, id, bezeZmeny: false });
      let o = await od.odmena(id);
      assert.deepEqual([o.stav, o.vyplaceno_dne, o.vyplaceno_duvod], ['schvalena', den(-1), 'Dvě odměny jednou platbou']);
      assert.deepEqual(await od.uctenkaPodleId(uctenkaId), uctenkaPred);
      assert.deepEqual(await zaplaceno(id), { ok: true, id, bezeZmeny: true }, 'dvojklik');
      assert.deepEqual(await zaplaceno(id, { dne: den(-2) }), konflikt('uz-zaplacena'));
      assert.deepEqual(await zpet(id), { ok: true, id, bezeZmeny: false });
      assert.deepEqual(await zpet(id), { ok: true, id, bezeZmeny: true });
      o = await od.odmena(id);
      assert.deepEqual([o.vyplaceno_dne, o.vyplaceno_duvod], [null, '']);
      const texty = (await od.udalosti(x)).map((e) => e.text);
      assert.deepEqual(texty.slice(1), [`Odměna zaplacená jinak, doklad ${o.cislo}`, `Zaplaceno jinak vzaté zpět, doklad ${o.cislo}`]);
      assert.ok(!JSON.stringify(await od.udalosti(x)).includes('Dvě odměny'));
    });

    test('vyúčtování i vlastní faktura přestane svítit mezi nezaplacenými a zpátky zase svítí', async () => {
      const f = await od.faktura();
      const prirazena = await priraditFakturu(sql, { osloveniId: (await od.zakazka(shop, S_VYUCTOVANIM)).o, invoiceId: f.id, now: NOW });
      const vyuctovani = await od.schval(await od.zakazka(shop, S_VYUCTOVANIM));
      for (const { id } of [prirazena, vyuctovani]) {
        const { invoice_id: fakturaId } = await od.odmena(id);
        const stavFaktury = async () => { const { status, paid_date: dne } = await od.fakturaPodleId(fakturaId); return [status, dne]; };
        await zaplaceno(id);
        assert.deepEqual(await stavFaktury(), ['Zaplacena', den(-1)]);
        await zpet(id);
        assert.deepEqual(await stavFaktury(), ['Nezaplacena', null]);
        // Mezitím se našla v bance: den z odměny zmizí, faktura zaplacená zůstane.
        await zaplaceno(id);
        await od.zaplat({ invoice_id: fakturaId }, { dne: den(-2) });
        await zpet(id);
        assert.deepEqual(await stavFaktury(), ['Zaplacena', den(-2)]);
        assert.deepEqual(await zaplaceno(id), konflikt('uz-zaplacena'), 'zaplacená z banky');
      }
    });

    test('den a důvod povinné, den ne v budoucnu; jen u platné nezaplacené odměny', async () => {
      const { id } = await od.schval(await od.zakazka(shop));
      for (const [volby, chyby] of [
        [{ dne: '', duvod: '' }, { dne: 'povinne', duvod: 'povinne' }], [{ dne: den(1) }, { dne: 'neplatne' }], [{ dne: '31. 2. 2027' }, { dne: 'neplatne' }], [{ duvod: 'x'.repeat(501) }, { duvod: 'dlouhe' }],
      ]) await nicNepribylo(JSON.stringify(volby).slice(0, 40), () => zaplaceno(id, volby), { chyba: 'neplatna-data', chyby });
      assert.equal((await zaplaceno(id, { dne: DNES })).ok, true);

      const neni = await bezOdmeny(sql, { osloveniId: (await od.zakazka(shop)).o, duvod: DUVOD, now: NOW });
      const drive = await uzVyplaceno(sql, { osloveniId: (await od.zakazka(shop)).o, receiptId: (await od.uctenka()).id, castka: 1, kVyplate: 1, vyplacenoDne: DNES, now: NOW });
      const storno = await od.schval(await od.zakazka(shop));
      await zrus(storno.id);
      await nicNepribylo('bez odměny', () => zaplaceno(neni.id), konflikt('stav'));
      await nicNepribylo('už vyplaceno', () => zaplaceno(drive.id), konflikt('uz-zaplacena'));
      await nicNepribylo('zrušená', () => zaplaceno(storno.id), konflikt('stav'));
      await nicNepribylo('zpět u Už vyplaceno', () => zpet(drive.id), konflikt('drive'));
      await nicNepribylo('zpět u zrušené', () => zpet(storno.id), konflikt('stav'));
      for (const spatne of [0, 999999999, 'x', null, undefined]) {
        await nicNepribylo(`odměna ${spatne}`, () => zaplaceno(spatne), { chyba: 'nenalezeno' });
        await nicNepribylo(`odměna ${spatne}`, () => zpet(spatne), { chyba: 'nenalezeno' });
      }
      assert.equal((await od.odmena(drive.id)).vyplaceno_dne, DNES);
    });
  });

  // ── Zrušení ──────────────────────────────────────────────────

  describe('zrušení', () => {
    test('náš doklad dostane Storno a zůstane u odměny, zakázka se vrátí a nový doklad má nové číslo', async () => {
      for (const volby of [{}, S_VYUCTOVANIM]) {
        const x = await od.zakazka(shop, volby);
        const { id, cislo, publicId } = await od.schval(x);
        const post = posta();
        assert.deepEqual(await zrus(id, post), { ok: true, id, bezeZmeny: false, email: null }, 'doklad jí ještě neodešel');
        const o = await od.odmena(id);
        assert.deepEqual([o.stav, o.zrusil, o.zruseno_at, o.duvod_zruseni, o.cislo], ['storno', kdo, NOW, 'Špatná částka', cislo]);
        const doklad = o.receipt_id ? await od.uctenkaPodleId(o.receipt_id) : await od.fakturaPodleId(o.invoice_id);
        assert.deepEqual([doklad.status, doklad.number, doklad.total_amount], ['Storno', cislo, '800.00']);
        assert.equal(post.zpravy.length, 0);
        assert.ok((await keSchvaleni(sql)).some((r) => r.z.osloveni_id === x.o), 'zase čeká');
        const nova = await od.schval(x, { castka: 750, duvod: DUVOD });
        assert.notEqual(nova.cislo, cislo);
        assert.notEqual(nova.publicId, publicId);
        assert.deepEqual((await od.odmeny(x)).map((a) => [a.stav, a.cislo]), [['storno', cislo], ['schvalena', nova.cislo]]);
        assert.equal((await od.odmena(nova.id)).nesouhlas_at, null);
        assert.deepEqual((await od.udalosti(x)).map((e) => e.text), [`Odměna schválená, doklad ${cislo}`, `Odměna zrušená, doklad ${cislo}`, `Odměna schválená, doklad ${nova.cislo}`]);
        assert.ok(!JSON.stringify(await od.udalosti(x)).includes('Špatná částka'));
      }
    });

    test('e-mail jen o dokladu, který jí odešel nebo odejít mohl', async () => {
      for (const [popis, sloupce, ceka] of [
        ['odešel', { odeslano_at: kdy(0), pokusu: 1 }, true], ['pošta neodpověděla', { pokusu: 3, chyba: NEJISTE }, true],
        ['pokus skončil bez výsledku', { pokusu: 1, pokus_at: new Date(Date.now() - 11 * 60_000) }, true], ['neodešel', { pokusu: 3, chyba: 'pletařka nemá e-mail' }, null], ['ještě se neposílal', {}, null],
      ]) {
        const { id, cislo } = await od.schval(await od.zakazka(shop));
        if (Object.keys(sloupce).length) await sql`UPDATE pletarky_odmeny SET ${sql(sloupce)} WHERE id = ${id}`;
        const post = posta();
        const { email } = await zrus(id, post);
        assert.equal(email, ceka, popis);
        assert.deepEqual(post.zpravy.map((m) => m.subject), ceka ? [`Doklad ${cislo} jsme zrušili`] : [], popis);
        // Druhé klepnutí nic nezmění a druhý e-mail nepošle.
        assert.deepEqual(await zrus(id, { ...post, duvod: '' }), { ok: true, id, bezeZmeny: true, email: null });
        assert.equal(post.zpravy.length, ceka ? 1 : 0);
      }
      const x = await od.zakazka(shop);
      const { id } = await od.schval(x);
      await sql`UPDATE pletarky_odmeny SET odeslano_at = NOW() WHERE id = ${id}`;
      const zaznamy = [];
      const log = { info: () => {}, warn: (...co) => zaznamy.push(co) };
      assert.deepEqual(await zrus(id, { posli: async () => { throw new Error('výpadek'); }, log }), { ok: true, id, bezeZmeny: false, email: false }, 'zrušení platí i bez e-mailu');
      assert.deepEqual(zaznamy, [[{ odmena: id, chyba: 'výpadek' }, 'E-mail o zrušeném dokladu pletařce neodešel']]);
    });

    test('zaplacenou zrušit nejde a věta poradí proč', async () => {
      for (const volby of [{}, S_VYUCTOVANIM]) {
        const { id } = await od.schval(await od.zakazka(shop, volby));
        const o = await od.odmena(id);
        await zapsatPlatbu(sql, { id, dne: DNES, duvod: 'Z jiného účtu', now: NOW });
        await nicNepribylo('ručně', () => zrus(id), konflikt('zaplacena-jinak'));
        await vzitPlatbuZpet(sql, { id });
        await od.zaplat(o);
        await nicNepribylo('z banky', () => zrus(id), konflikt('zaplacena'));
        assert.equal((await od.odmena(id)).stav, 'schvalena');
      }
      const f = await od.faktura();
      const { id } = await priraditFakturu(sql, { osloveniId: (await od.zakazka(shop, S_VYUCTOVANIM)).o, invoiceId: f.id, now: NOW });
      await od.zaplat({ invoice_id: f.id });
      await nicNepribylo('vlastní faktura', () => zrus(id), konflikt('zaplacena'));
    });

    test('vlastní faktura, Už vyplaceno a bez odměny: doklad se odpojí a nemění, e-mail nejde', async () => {
      const f = await od.faktura();
      const u = await od.uctenka();
      const x = await od.zakazka(shop, S_VYUCTOVANIM);
      const y = await od.zakazka(shop);
      const w = await od.zakazka(shop);
      const odmeny = [
        [x, await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW })],
        [y, await uzVyplaceno(sql, { osloveniId: y.o, receiptId: u.id, castka: 800, kVyplate: 800, vyplacenoDne: DNES, now: NOW })],
        [w, await bezOdmeny(sql, { osloveniId: w.o, duvod: DUVOD, now: NOW })],
      ];
      await od.zaplat({ receipt_id: u.id });
      const pred = [await od.fakturaPodleId(f.id), await od.uctenkaPodleId(u.id)];
      const post = posta();
      for (const [z, { id }] of odmeny) {
        await nicNepribylo('bez důvodu', () => zrus(id, { duvod: '' }), { chyba: 'neplatna-data', chyby: { duvod: 'povinne' } });
        assert.deepEqual(await zrus(id, post), { ok: true, id, bezeZmeny: false, email: null });
        const o = await od.odmena(id);
        assert.deepEqual([o.stav, o.receipt_id, o.invoice_id], ['storno', null, null]);
        assert.equal((await nactiZakazky(sql, { osloveniIds: [z.o] }))[0].odmena, null);
      }
      assert.equal(post.zpravy.length, 0);
      assert.deepEqual([await od.fakturaPodleId(f.id), await od.uctenkaPodleId(u.id)], pred);
      assert.deepEqual((await od.udalosti(w)).map((e) => e.text), ['Zakázka je bez odměny', 'Zakázka zase čeká na odměnu']);
      assert.equal((await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW })).ok, true, 'odpojená faktura jde přiřadit znovu');
    });

    test('odměna bez profilu a bez poptávky: zapsat i zrušit jde, jen bez události', async () => {
      const x = await od.zakazka(shop, { stav: 'hotova' });
      const { id } = await od.schval(x);
      const platba = await od.vyrid(id);
      assert.equal((await smazatPletarku(sql, x.pl.id, { uplne: true })).ok, true);
      await sql`DELETE FROM poptavky WHERE id = ${x.p.id}`;
      // Platbu někdo odpojí, až když profil ani poptávka nejsou.
      await od.odpojPlatbu(platba);
      assert.equal((await zapsatPlatbu(sql, { id, dne: DNES, duvod: DUVOD, now: NOW })).ok, true);
      assert.equal((await vzitPlatbuZpet(sql, { id })).ok, true);
      assert.equal((await zrus(id)).ok, true);
      assert.equal((await od.odmena(id)).stav, 'storno');
    });

    test('po zrušené registraci zrušení řekne, že nový doklad už vystavit nejde', async () => {
      const bezRegistrace = { bezRegistrace: true };
      // Z pletařky ve stavu Nespolupracuje zbude po odvolání souhlasu záznam i se zakázkami, údaje k výplatě ne.
      for (const [popis, stav, zbude] of [['profil smazaný', 'spolupracuje', false], ['zbyl záznam', 'nespolupracuje', true]]) {
        const x = await od.zakazka(shop, { stav: 'hotova' });
        const { id } = await od.schval(x);
        const platba = await od.vyrid(id);
        const neni = await bezOdmeny(sql, { osloveniId: (await od.zakazka(shop, { pl: x.pl, stav: 'hotova' })).o, duvod: DUVOD, now: NOW });
        await sql`UPDATE pletarky SET stav = ${stav} WHERE id = ${x.pl.id}`;
        const { ok, zachovanZaznam } = await smazatPletarku(sql, x.pl.id);
        assert.deepEqual([ok, zachovanZaznam], [true, zbude], popis);
        await od.odpojPlatbu(platba);
        assert.deepEqual(await zrus(id), { ok: true, id, bezeZmeny: false, email: null, ...bezRegistrace }, popis);
        assert.deepEqual(await zrus(id), { ok: true, id, bezeZmeny: true, email: null, ...bezRegistrace }, `${popis}, druhé klepnutí`);
        assert.deepEqual(await zrus(neni.id), { ok: true, id: neni.id, bezeZmeny: false, email: null, ...bezRegistrace }, `${popis}, bez odměny`);
        const { zmeneno } = await od.stranka(x);
        assert.ok((await schvalitOdmenu(sql, { osloveniId: x.o, castka: 800, druh: 'doklad', zmeneno, now: NOW })).chyba, `${popis}: nový doklad opravdu nejde`);
      }
    });

    test('dokud se doklad posílá, zrušit nejde; po deseti minutách bez výsledku ano', async () => {
      const { id } = await od.schval(await od.zakazka(shop));
      await sql`UPDATE pletarky_odmeny SET pokus_at = NOW() - INTERVAL '9 minutes', pokusu = 1 WHERE id = ${id}`;
      await nicNepribylo('posílá se', () => zrus(id), { chyba: 'bezi' });
      await sql`UPDATE pletarky_odmeny SET pokus_at = NOW() - INTERVAL '11 minutes' WHERE id = ${id}`;
      assert.equal((await zrus(id)).ok, true);
    });
  });

  // ── Čtení pro obrazovku schválení ────────────────────────────

  describe('ke schválení', () => {
    const ZRUSENA = Object.freeze({ stav: 'zrusena', osloveni: { stav: 'zrusena', rozhodnuto_at: kdy(-2), predano_at: null, doruceno_at: null } });

    test('každá zakázka s nárokem a bez odměny, jiná ne', async () => {
      const shopTestu = await od.eshop();
      const { osloveni: zrusena } = ZRUSENA;
      const bezKroku = await od.eshop({ vyrobni_kroky: false });
      const patri = {
        'převzatá': [{}, 'cela'], 'na cestě': [{ stav: 'poslat_zakaznikovi', osloveni: { predano_at: kdy(-1), doruceno_at: null } }, 'cela'],
        'hotová bez zapsaného předání': [{ stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } }, 'cela'], 'zrušená se smlouvou': [ZRUSENA, 'cast'],
        'zrušená po předání, bez smlouvy': [{ ...ZRUSENA, osloveni: { ...zrusena, predano_at: kdy(-9), potvrzeno_at: null, potvrzeni: null } }, 'cela'],
        'vyměněná': [{ stav: 'prize_odeslana', osloveni: { ...zrusena, duvod_zruseni: 'dohoda' } }, 'dohoda'],
      };
      const nepatri = {
        'plete': { stav: 'prize_odeslana', osloveni: { predano_at: null, doruceno_at: null } },
        'zrušená bez smlouvy': { ...ZRUSENA, osloveni: { ...zrusena, potvrzeno_at: null, potvrzeni: null } },
        'nevybraná': { osloveni: { stav: 'nevybrana' } },
        'odstoupení pro prodlení': { stav: 'objednana', osloveni: { ...zrusena, duvod_zruseni: 'neozyva', rozhodnuto_at: kdy(0), ...smlouva({ termin: den(-30) }) } },
      };
      const ceka = new Map();
      for (const [popis, [volby, narok]] of Object.entries(patri)) ceka.set((await od.zakazka(shopTestu, volby)).o, [popis, narok]);
      for (const volby of Object.values(nepatri)) await od.zakazka(shopTestu, volby);
      await od.zakazka(bezKroku);
      const vyrizena = await od.zakazka(shopTestu);
      const { id } = await od.schval(vyrizena);
      await bezOdmeny(sql, { osloveniId: (await od.zakazka(shopTestu)).o, duvod: DUVOD, now: NOW });
      const vEshopu = async () => (await keSchvaleni(sql, { now: NOW })).filter((r) => [shopTestu.id, bezKroku.id].includes(r.z.shop_id));
      assert.deepEqual((await vEshopu()).map((r) => [ceka.get(r.z.osloveni_id)?.[0], r.narok]).sort(), [...ceka.values()].sort());
      await zrus(id);
      assert.ok((await vEshopu()).some((r) => r.z.osloveni_id === vyrizena.o), 'zrušená odměna ji vrátí');
    });

    test('zrušená poptávka: kdo kus předal, v seznamu zůstane i bez smlouvy a bez zapsaných dnů; kdo pletl nebo jen nabízel, ne', async () => {
      const shopTestu = await od.eshop();
      const bezDnu = { potvrzeno_at: null, potvrzeni: null, predano_at: null, doruceno_at: null };
      for (const [stav, narok] of [['hotova', 'cela'], ['odeslana_zakaznikovi', 'cela'], ['prize_odeslana', null]]) {
        const x = await od.zakazka(shopTestu, { stav, osloveni: bezDnu });
        const druha = await od.dalsi(x, { osloveni: { stav: 'nabidla', rozhodnuto_at: null } });
        await zrusPoptavku(x);
        const vSeznamu = (await keSchvaleni(sql)).filter((r) => r.z.poptavka_id === x.p.id);
        assert.deepEqual(vSeznamu.map((r) => [r.z.osloveni_id, r.narok, r.schvalitOd]), narok ? [[x.o, narok, den(-2)]] : [], stav);
        assert.deepEqual(await od.schval(druha), konflikt('narok'), `${stav}: vybraná nikdy nebyla`);
        const schvaleno = await od.schval(x);
        assert.deepEqual([schvaleno.ok, schvaleno.duvod], narok ? [true, undefined] : [undefined, 'narok'], stav);
      }
    });

    test('převzetí, které zná jen objednávka, platí i po zrušení poptávky', async () => {
      const x = await od.zakazka(shop, { osloveni: { predano_at: null, doruceno_at: null } });
      const c = `odm-${od.r}`;
      await sql`INSERT INTO shop_orders ${sql({
        id: c, shop_id: shop.id, order_number: c, status: 'Doručena', payment_method: 'Bankovní převod', email: 'zakaznice@na-miru-test.cz', total_price: 4600, doruceno_at: kdy(-10),
      })}`;
      await sql`INSERT INTO nabidky ${sql({ id: c, cislo: c, poptavka_id: x.p.id, stav: 'schvalena', shop_order_id: c, na_miru: true, rozhodnuto_at: kdy(-45), zaplaceno_at: kdy(-44) })}`;
      await zrusPoptavku(x);
      const o = await od.odmena((await od.schval(x)).id);
      assert.deepEqual([o.predano, o.splatnost], [den(-10), den(4)], 'na dokladu je den převzetí a lhůta od něj');
    });

    test('řádek: částka jen u celé odměny, splatnost i po lhůtě, co chybí', async () => {
      const radek = async (x) => { const { z, ...r } = (await keSchvaleni(sql)).find((v) => v.z.osloveni_id === x.o); return r; };
      assert.deepEqual(await radek(await od.zakazka(shop)), { narok: 'cela', doklad: 'doklad', cena: 800, kVyplate: 800, splatnost: den(-2), schvalitOd: den(-16), chybi: [] });
      const platce = { profil: { ico: ICO, platce_dph: true }, udaje: null, osloveni: { ...smlouva({ pletarkaPlatceDph: true }), doruceno_at: null, predano_at: kdy(-3) } };
      assert.deepEqual(await radek(await od.zakazka(shop, platce)), { narok: 'cela', doklad: 'faktura', cena: 800, kVyplate: 968, splatnost: den(27), schvalitOd: den(13), chybi: ['ucet', 'faktura'] });
      assert.deepEqual(await radek(await od.zakazka(shop, { ...ZRUSENA, ...S_VYUCTOVANIM })), { narok: 'cast', doklad: 'vyuctovani', cena: 800, kVyplate: null, splatnost: null, schvalitOd: den(-2), chybi: [] });
      assert.deepEqual(await radek(await od.zakazka(shop, { stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } })),
        { narok: 'cela', doklad: 'doklad', cena: 800, kVyplate: 800, splatnost: null, schvalitOd: null, chybi: ['predani'] });
    });

    test('kolik letos dostala: podle dne platby, jen zaplacené a jen v tomhle e-shopu', async () => {
      const x = await od.zakazka(shop);
      const letos = async (now = NOW) => (await podkladySchvaleni(sql, x.o, { now })).letos;
      assert.equal(await letos(), 0);
      const dalsi = async (volby = {}) => od.odmena((await od.schval(await od.zakazka(shop, { pl: x.pl }), { duvod: DUVOD, ...volby })).id);
      await od.zaplat(await dalsi({ castka: 500 }), { dne: '2027-01-01' });
      await zapsatPlatbu(sql, { id: (await dalsi({ castka: 70 })).id, dne: '2026-12-31', duvod: DUVOD, now: NOW });
      const drive = await od.uctenka({ amount: 100.1, total_amount: 121.12, vat_amount: 21.02 });
      await uzVyplaceno(sql, { osloveniId: (await od.zakazka(shop, { pl: x.pl })).o, receiptId: drive.id, castka: '100,10', kVyplate: '121,12', vyplacenoDne: '2027-03-01', now: NOW });
      await dalsi({ castka: 9000 });
      await zrus((await dalsi({ castka: 9000 })).id);
      await od.zaplat(await od.odmena((await od.schval(await od.zakazka(shop))).id), { dne: DNES });
      const vJinem = await dalsi({ castka: 9000 });
      await od.zaplat(vJinem, { dne: DNES });
      await sql`UPDATE pletarky_odmeny SET shop_id = ${(await od.eshop()).id} WHERE id = ${vJinem.id}`;
      assert.equal(await letos(), 621.12);
      assert.equal(await letos(new Date('2026-12-31T22:59:00Z')), 70, 'rok je pražský');
      assert.equal(await letos(new Date('2026-12-31T23:00:00Z')), 621.12);
    });

    test('jiný účet než posledně, a u první odměny kdy se účet změnil', async () => {
      const x = await od.zakazka(shop);
      const ucty = async () => { const { ucetPosledne, ucetZmenen } = await podkladySchvaleni(sql, x.o, { now: NOW }); return [ucetPosledne, ucetZmenen]; };
      assert.deepEqual(await ucty(), [null, null]);
      await ulozUdaje(sql, x.pl.id, { ucet: JINY_UCET }, { now: kdy(-1) });
      assert.deepEqual(await ucty(), [null, den(-1)], 'na ten první ještě nic nešlo');
      const jina = await od.zakazka(shop, { pl: x.pl });
      await od.schval(jina);
      assert.deepEqual(await ucty(), [null, null], 'stejný jako posledně');
      await ulozUdaje(sql, x.pl.id, { ucet: UCET }, { now: NOW });
      assert.deepEqual(await ucty(), ['5399/0800', null]);
      await sql`UPDATE pletarky_vyplatni_udaje SET ucet = '', iban = '' WHERE pletarka_id = ${x.pl.id}`;
      assert.deepEqual(await ucty(), [null, null], 'nevyplněný není jiný');
    });

    test('ARES u vyúčtování: věta o živnosti a plátce DPH; jinde se neptá', async () => {
      const x = await od.zakazka(shop, S_VYUCTOVANIM);
      for (const [volby, ceka] of [
        [{}, { platce: false, veta: null }], [{ platce: true }, { platce: true, veta: null }], [{ stav: 'zanikla' }, { platce: false, veta: 'Volná živnost podle ARES skončila.' }],
        [{ stav: 'nezjisteno' }, { platce: false, veta: 'Živnost se teď nepodařilo ověřit.' }],
      ]) {
        zapomenOvereni();
        assert.deepEqual((await podkladySchvaleni(sql, x.o, { now: NOW, ares: aresNaoko(volby) })).ares, ceka);
      }
      zapomenOvereni();
      const ares = aresNaoko();
      assert.equal((await podkladySchvaleni(sql, (await od.zakazka(shop)).o, { now: NOW, ares })).ares, null);
      assert.deepEqual(ares.dotazy, []);
    });

    test('doklad, který už k zakázce existuje: podle IČO od předání a podle čísla v poznámce', async () => {
      const ico = '00006947';
      const x = await od.zakazka(shop, { profil: { ico }, udaje: { narozeni: null } });
      const ostatni = await od.zakazka(shop);
      const nese = (cislo) => ({ notes: `Odměna za zakázku ${cislo}`, supplier_ico: '' });
      const patri = [
        await od.faktura({ supplier_ico: `CZ${ico}`, issue_date: den(-20) }), await od.faktura({ supplier_ico: ico, issue_date: den(-1), total_amount: 500, amount: 500 }),
        await od.faktura({ ...nese(x.p.cislo.toLowerCase()), issue_date: '2025-01-01' }),
      ];
      const uctenka = await od.uctenka({ notes: `${x.p.cislo}, hotově` });
      await od.faktura({ supplier_ico: ico, issue_date: den(-21) });
      await od.faktura({ supplier_ico: ico, issue_date: den(-1), status: 'Storno' });
      await od.faktura({ supplier_ico: ico, issue_date: den(-1), currency: 'EUR' });
      await od.faktura(nese(`${x.p.cislo}9`));
      await od.uctenka({ notes: null });
      const pouzita = await od.faktura({ supplier_ico: ico, issue_date: den(-1), status: 'Zaplacena', paid_date: DNES });
      await uzVyplaceno(sql, { osloveniId: ostatni.o, invoiceId: pouzita.id, castka: 1, kVyplate: 1, vyplacenoDne: DNES, now: NOW });
      const { doklady } = await podkladySchvaleni(sql, x.o, { now: NOW });
      assert.deepEqual(doklady.map((d) => String(d.id)).sort(), [...patri, uctenka].map((d) => String(d.id)).sort());
      const prvni = doklady.find((d) => d.id === patri[0].id);
      assert.deepEqual(prvni, {
        typ: 'faktura', id: patri[0].id, cesta: `/ucetnictvi/prijate-faktury/${patri[0].id}`, cislo: patri[0].supplier_number, dodavatel: 'Drahomíra Smyšlená', den: den(-20),
        castka: 800, kVyplate: 800, uhrazena: false, vyplacenoDne: null, vBance: false, sedi: { ico: true, jmeno: true, castka: true },
      });
      assert.equal(doklady.find((d) => d.typ === 'uctenka').cesta, `/ucetnictvi/uctenky/${uctenka.id}`);
    });

    test('nabídka dokladů: 90 dnů, napřed co sedí; hledání podle čísla i staré a rozdělené', async () => {
      const x = await od.zakazka(shop, S_VYUCTOVANIM);
      // Nabízí se nejvýš 50 dokladů ze všech: v roce, kde žádné jiné nejsou.
      const dnes = '2060-06-10';
      const pred = (dnu) => pridejDny(dnes, -dnu);
      const nabidka = (volby = {}) => nabidkaDokladu(sql, x.o, { now: new Date(`${dnes}T10:00:00Z`), ...volby });
      const idcka = async (volby) => (await nabidka(volby)).map((d) => String(d.id));
      const sedi = await od.faktura({ issue_date: pred(90) });
      const castka = await od.faktura({ supplier: 'Jiný', supplier_ico: '25596641', issue_date: pred(1) });
      const nic = await od.faktura({ supplier: 'Jiný', supplier_ico: '', total_amount: 5, amount: 5, issue_date: pred(0), supplier_number: `50%_sleva-${od.r}`, status: 'Zaplacena', paid_date: den(-2) });
      const stara = await od.faktura({ issue_date: pred(91) });
      const uctenka = await od.uctenka({ vendor: 'drahomíra smyšlená ', status: 'Zaúčtována', receipt_date: pred(5) });
      const nepouzitelne = [
        await od.faktura({ issue_date: pred(3), currency: 'EUR' }), await od.faktura({ issue_date: pred(3), status: 'Storno' }), await od.faktura({ issue_date: pred(3), type: 'issued' }),
        await od.uctenka({ receipt_date: pred(3), currency: 'EUR' }), await od.uctenka({ receipt_date: pred(3), status: 'Storno' }),
      ].map((d) => String(d.id));
      const faktury = await idcka();
      assert.deepEqual([sedi, castka, nic].map((f) => faktury.indexOf(f.id)).map((i, n, pole) => i >= 0 && (n === 0 || i > pole[n - 1])), [true, true, true], 'pořadí podle shody');
      assert.ok(!faktury.includes(stara.id));
      assert.ok(!faktury.includes(String(uctenka.id)), 'účtenky jen u Už vyplaceno');
      const vse = await idcka({ uctenky: true });
      assert.ok(vse.includes(String(uctenka.id)));
      assert.deepEqual(nepouzitelne.filter((id) => vse.includes(id)), [], 'cizí měna, Storno ani vydaná faktura');
      assert.deepEqual(await idcka({ hledat: stara.supplier_number }), [stara.id]);
      await od.faktura({ supplier_number: `500-sleva-${od.r}` });
      assert.deepEqual(await idcka({ hledat: `0%_SLEVA-${od.r}` }), [nic.id], 'procento a podtržítko jsou znaky, ne zástupci');
      const [{ internal_number: interni }] = await sql`SELECT internal_number FROM accounting_invoices WHERE id = ${castka.id}`;
      assert.deepEqual(await idcka({ hledat: ` ${interni.toLowerCase()} ` }), [castka.id]);
      const radek = (await nabidka({ hledat: nic.supplier_number }))[0];
      assert.deepEqual([radek.uhrazena, radek.vyplacenoDne, radek.vBance, radek.sedi], [true, den(-2), false, { ico: false, jmeno: false, castka: false }]);
      await od.zaplat({ invoice_id: nic.id }, { dne: den(-4) });
      const zBanky = (await nabidka({ hledat: nic.supplier_number }))[0];
      assert.deepEqual([zBanky.vyplacenoDne, zBanky.vBance], [den(-4), true]);

      // Doklad, který už nese jinou zakázku: jen u Už vyplaceno a jen zbytek.
      await uzVyplaceno(sql, { osloveniId: (await od.zakazka(shop)).o, receiptId: uctenka.id, castka: 300, kVyplate: 300, vyplacenoDne: DNES, now: NOW });
      assert.ok(!(await idcka({ uctenky: true })).includes(String(uctenka.id)));
      assert.deepEqual((await nabidka({ uctenky: true, hledat: uctenka.number })).map((d) => [d.castka, d.kVyplate]), [[500, 500]]);
      await priraditFakturu(sql, { osloveniId: x.o, invoiceId: sedi.id, now: NOW });
      assert.deepEqual(await idcka({ uctenky: true, hledat: sedi.supplier_number }), [], 'faktura přiřazená odměně se nenabízí');
      assert.deepEqual(await nabidkaDokladu(sql, 999999999, { now: NOW }), []);
    });

    test('zakázka s odměnou, bez nároku a neznámá', async () => {
      const x = await od.zakazka(shop);
      const { id } = await od.schval(x);
      assert.equal((await podkladySchvaleni(sql, x.o, { now: NOW })).z.odmena.id, id);
      const plete = await od.zakazka(shop, { stav: 'prize_odeslana', osloveni: { predano_at: null, doruceno_at: null } });
      assert.equal((await podkladySchvaleni(sql, plete.o, { now: NOW })).narok, null);
      for (const nic of [999999999, 'x', null]) assert.equal(await podkladySchvaleni(sql, nic, { now: NOW }), null);
    });
  });

  // ── Nesedí to ────────────────────────────────────────────────

  describe('nesouhlas pletařky', () => {
    const napis = (x, publicId, text, volby = {}, db = sql) => ulozNesouhlas(db, { shopId: shop.id, contactId: x.pl.contact_id, publicId, text, now: NOW, ...volby });

    test('uloží se, nový text přepíše starý, vyřízení nechá text a další je zase nevyřízený', async () => {
      const x = await od.zakazka(shop);
      const { id, publicId, cislo } = await od.schval(x);
      assert.deepEqual(await napis(x, publicId, ' Částka  nesedí.\r\nMělo být 900. '), { ok: true, id, bezeZmeny: false });
      let o = await od.odmena(id);
      assert.deepEqual([o.nesouhlas_text, o.nesouhlas_at], ['Částka  nesedí.\nMělo být 900.', NOW]);
      assert.deepEqual(await napis(x, publicId, 'Částka  nesedí.\nMělo být 900.', { now: kdy(1) }), { ok: true, id, bezeZmeny: true }, 'dvojklik');
      assert.deepEqual((await od.odmena(id)).nesouhlas_at, NOW);
      assert.deepEqual(await napis(x, publicId, 'Ještě jméno.', { now: kdy(1) }), { ok: true, id, bezeZmeny: false });

      const videno = async () => (await sql`SELECT to_char(nesouhlas_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t FROM pletarky_odmeny WHERE id = ${id}`)[0].t;
      assert.deepEqual(await vyriditNesouhlas(sql, { id, videno: '2027-03-10T10:00:00.000000Z', uzivatelId: kdo }), konflikt('nesouhlas'), 'mezitím napsala znovu');
      assert.deepEqual(await vyriditNesouhlas(sql, { id, videno: await videno(), uzivatelId: kdo }), { ok: true, id, bezeZmeny: false });
      o = await od.odmena(id);
      assert.deepEqual([o.nesouhlas_text, o.nesouhlas_at, o.stav], ['Ještě jméno.', null, 'schvalena']);
      assert.deepEqual(await vyriditNesouhlas(sql, { id }), { ok: true, id, bezeZmeny: true });
      assert.deepEqual(await napis(x, publicId, 'Ještě jméno.', { now: kdy(2) }), { ok: true, id, bezeZmeny: false }, 'po vyřízení i stejný text platí znovu');
      assert.deepEqual((await od.odmena(id)).nesouhlas_at, kdy(2));
      const udalosti = await od.udalosti(x);
      assert.deepEqual(udalosti.slice(1).map((e) => [e.text, e.created_by]), [
        [`Pletařka píše, že v dokladu ${cislo} něco nesedí`, null], [`Pletařka píše, že v dokladu ${cislo} něco nesedí`, null],
        [`Vyřízeno s pletařkou, doklad ${cislo} platí`, kdo], [`Pletařka píše, že v dokladu ${cislo} něco nesedí`, null],
      ]);
      assert.ok(!JSON.stringify(udalosti).includes('jméno'), 'co napsala, v historii není');
    });

    test('jen vlastní odměna u našeho dokladu, který ještě není zaplacený', async () => {
      const x = await od.zakazka(shop);
      const { id, publicId } = await od.schval(x);
      const cizi = await od.zakazka(shop);
      const neni = { chyba: 'odmena-nenalezena' };
      await nicNepribylo('cizí pletařka', () => napis(cizi, publicId, 'Text'), neni);
      await nicNepribylo('jiný e-shop', () => napis(x, publicId, 'Text', { shopId: shop.id + 1 }), neni);
      for (const nic of ['neexistuje', '', undefined, null]) await nicNepribylo('neznámá', () => napis(x, nic, 'Text'), neni);
      for (const [text, chyba] of [['', 'povinne'], [' \n ', 'povinne'], [undefined, 'povinne'], [{}, 'neplatne'], ['x'.repeat(1001), 'dlouhe']]) {
        await nicNepribylo(`text ${chyba}`, () => napis(x, publicId, text), { chyba: 'neplatna-data', chyby: { text: chyba } });
      }
      assert.equal((await napis(x, publicId, 'x'.repeat(1000))).ok, true);
      await od.zaplat(await od.odmena(id));
      await nicNepribylo('zaplacená', () => napis(x, publicId, 'Text'), { chyba: 'odmena-vyplacena' });

      const zrusena = await od.schval(cizi);
      await zrus(zrusena.id);
      await nicNepribylo('zrušená', () => napis(cizi, zrusena.publicId, 'Text'), neni);
      const y = await od.zakazka(shop, S_VYUCTOVANIM);
      const vlastni = await priraditFakturu(sql, { osloveniId: y.o, invoiceId: (await od.faktura()).id, now: NOW });
      await nicNepribylo('vlastní faktura', () => napis(y, vlastni.publicId, 'Text'), neni);
      const w = await od.zakazka(shop, S_VYUCTOVANIM);
      assert.equal((await napis(w, (await od.schval(w)).publicId, 'Text')).ok, true, 'vyúčtování');
      assert.deepEqual(await vyriditNesouhlas(sql, { id: 999999999 }), { chyba: 'nenalezeno' });
    });
  });

  // ── Souběhy ──────────────────────────────────────────────────

  describe('souběhy', () => {
    /** Počká, až někdo stojí na zámku, který drží drzet(). */
    async function cekaNaZamek({ tx }) {
      const [{ pid: drzitel }] = await tx`SELECT pg_backend_pid() AS pid`;
      for (let i = 0; i < 200; i++) {
        if ((await sql`SELECT 1 FROM pg_stat_activity WHERE ${drzitel}::int = ANY(pg_blocking_pids(pid))`).length) return;
        await new Promise((res) => setTimeout(res, 25));
      }
      assert.fail('nic na zámek nečeká');
    }

    test('dvě obsluhy schválí tutéž zakázku: jeden doklad, druhá se dozví který', async () => {
      await vlastniRok(2055, async ({ now, posledni }) => {
        const x = await od.zakazka(shop);
        const pred = await od.pocty();
        const [a, b] = await soubeh(sql, zamekPoptavky(x), [(s) => od.schval(x, { now }, s), (s) => od.schval(x, { now }, s)]);
        const [prvni, druha] = a.ok ? [a, b] : [b, a];
        assert.equal(prvni.ok, true);
        assert.deepEqual(druha, konflikt('odmena', { odmena: { id: prvni.id, publicId: prvni.publicId } }));
        assert.deepEqual(await od.pocty(), { ...pred, odmeny: pred.odmeny + 1, uctenky: pred.uctenky + 1, udalosti: pred.udalosti + 1 });
        assert.equal(await posledni(), 1);
      });
    });

    test('schválení proti přiřazení, Už vyplaceno a Bez odměny: vyhraje vždycky jen jedno', async () => {
      const f = await od.faktura();
      const u = await od.uctenka();
      const zapisy = {
        'přiřazení': (x) => (s) => priraditFakturu(s, { osloveniId: x.o, invoiceId: f.id, now: NOW }),
        'už vyplaceno': (x) => (s) => uzVyplaceno(s, { osloveniId: x.o, receiptId: u.id, castka: 1, kVyplate: 1, vyplacenoDne: DNES, now: NOW }),
        'bez odměny': (x) => (s) => bezOdmeny(s, { osloveniId: x.o, duvod: DUVOD, now: NOW }),
      };
      for (const [popis, zapis] of Object.entries(zapisy)) {
        for (const poradi of [0, 1]) {
          const x = await od.zakazka(shop, S_VYUCTOVANIM);
          const prace = [(s) => od.schval(x, {}, s), zapis(x)];
          const vysledky = await soubeh(sql, zamekPoptavky(x), poradi ? prace.reverse() : prace);
          assert.deepEqual(vysledky.map((v) => v.ok ?? v.duvod).sort(), ['odmena', true].sort(), popis);
          assert.equal((await od.odmeny(x)).length, 1, popis);
          for (const o of await od.odmeny(x)) if (o.druh !== 'vyuctovani') await zrus(o.id);
        }
      }
    });

    test('tatáž faktura ke dvěma zakázkám naráz: patří jen jedné', async () => {
      const f = await od.faktura();
      const [x, y] = [await od.zakazka(shop, S_VYUCTOVANIM), await od.zakazka(shop, S_VYUCTOVANIM)];
      const [a, b] = await soubeh(sql, (tx) => tx`SELECT 1 FROM accounting_invoices WHERE id = ${f.id} FOR UPDATE`,
        [x, y].map((z) => (s) => priraditFakturu(s, { osloveniId: z.o, invoiceId: f.id, now: NOW })));
      assert.deepEqual([a.ok, b], [true, konflikt('faktura-obsazena', { zakazka: x.p.cislo })]);
    });

    test('dvě zakázky z jednoho staršího dokladu naráz nepřesáhnou jeho částku', async () => {
      const u = await od.uctenka({ amount: 1000, total_amount: 1000 });
      const [x, y] = [await od.zakazka(shop), await od.zakazka(shop)];
      const vysledky = await soubeh(sql, (tx) => tx`SELECT 1 FROM receipts WHERE id = ${u.id} FOR UPDATE`,
        [x, y].map((z) => (s) => uzVyplaceno(s, { osloveniId: z.o, receiptId: u.id, castka: 600, kVyplate: 600, vyplacenoDne: DNES, now: NOW })));
      assert.deepEqual(vysledky.map((v) => v.ok ?? v.duvod), [true, 'nad-doklad']);
    });

    test('schválení a mazání profilu na sebe počkají, ať přijde dřív cokoli: odměna vznikne celá a profil zůstane', async () => {
      const zamekProfilu = (x) => (tx) => tx`SELECT 1 FROM pletarky WHERE id = ${x.pl.id} FOR UPDATE`;
      for (const driv of ['schvaleni', 'smazani']) {
        const x = await od.zakazka(shop, { stav: 'hotova' });
        const { zmeneno } = await od.stranka(x);
        const prace = {
          schvaleni: (s) => schvalitOdmenu(s, { osloveniId: x.o, castka: 800, druh: 'doklad', zmeneno, now: NOW }),
          smazani: (s) => smazatPletarku(s, x.pl.id, { uplne: true }),
        };
        const poradi = driv === 'schvaleni' ? ['schvaleni', 'smazani'] : ['smazani', 'schvaleni'];
        const vysledky = await soubeh(sql, zamekProfilu(x), poradi.map((co) => prace[co]));
        const { schvaleni, smazani } = Object.fromEntries(poradi.map((co, i) => [co, vysledky[i]]));
        assert.deepEqual([schvaleni.ok, smazani], [true, { chyba: 'aktivni-zakazka' }], driv);
        assert.equal((await od.odmena(schvaleni.id)).prijemce.ucet, UCET, driv);
        assert.equal((await sql`SELECT ucet FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${x.pl.id}`)[0].ucet, UCET, driv);
      }
    });

    test('schválení a změna účtu: zaplatí se podle toho, co obsluha viděla, nebo se zeptá znovu', async () => {
      const zamekUdaju = (x) => (tx) => tx`SELECT 1 FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${x.pl.id} FOR UPDATE`;
      const x = await od.zakazka(shop);
      const [schvaleno, zmena] = await soubeh(sql, zamekUdaju(x), [(s) => od.schval(x, {}, s), (s) => ulozUdaje(s, x.pl.id, { ucet: JINY_UCET }, { now: NOW })]);
      assert.deepEqual([schvaleno.ok, zmena.ucetZmenen], [true, true]);
      assert.equal((await od.odmena(schvaleno.id)).prijemce.ucet, UCET, 'pozdější změna doklad nemění');

      const y = await od.zakazka(shop);
      const { zmeneno } = await od.stranka(y);
      const [drive, potom] = await soubeh(sql, zamekUdaju(y), [
        (s) => ulozUdaje(s, y.pl.id, { ucet: JINY_UCET }, { now: NOW }), (s) => schvalitOdmenu(s, { osloveniId: y.o, castka: 800, druh: 'doklad', zmeneno, now: NOW }),
      ]);
      assert.deepEqual([drive.ucetZmenen, potom], [true, konflikt('zmeneno')]);
      assert.deepEqual(await od.odmeny(y), []);
    });

    test('ARES odpověděl na jiné IČO, nebo se ho nikdo neptal: potvrdit znovu', async () => {
      const x = await od.zakazka(shop, S_VYUCTOVANIM);
      const { zmeneno } = await od.stranka(x);
      const zapis = (ares) => schvalitOdmenu(sql, { osloveniId: x.o, castka: 800, druh: 'vyuctovani', zmeneno, now: NOW, ares });
      const naoko = aresNaoko();
      zapomenOvereni();
      await nicNepribylo('IČO změněné během dotazu', () => zapis({
        fetchImpl: async (url) => { await sql`UPDATE pletarky SET ico = '25596641' WHERE id = ${x.pl.id}`; return naoko.fetchImpl(url); },
      }), konflikt('zmeneno'));
      assert.notDeepEqual(naoko.dotazy, []);

      // Při dotazu byla plátce DPH, vyúčtování se nevystavuje a ARES se neptal. Pod zámkem už plátce není.
      await sql`UPDATE pletarky SET ico = ${ICO}, platce_dph = TRUE WHERE id = ${x.pl.id}`;
      const pred = await od.pocty();
      const zamek = await drzet(zamekPoptavky(x));
      try {
        const schvaleni = zapis(aresNaoko());
        await cekaNaZamek(zamek);
        await sql`UPDATE pletarky SET platce_dph = FALSE WHERE id = ${x.pl.id}`;
        await zamek.pustit();
        assert.deepEqual(await schvaleni, konflikt('zmeneno'));
      } finally { await zamek.konec(); }
      assert.deepEqual(await od.pocty(), pred);
      assert.equal((await zapis(aresNaoko())).ok, true, 'beze změny projde');
    });

    test('zakázka zrušená mezi zobrazením a potvrzením: jedním klepnutím se celá cena nezaplatí', async () => {
      const x = await od.zakazka(shop, { stav: 'poslat_zakaznikovi', osloveni: { doruceno_at: null } });
      const { zmeneno } = await od.stranka(x);
      assert.equal((await podkladySchvaleni(sql, x.o, { now: NOW })).narok, 'cela');
      // Kus nikam nejel, předání se vezme zpátky a zakázku dostane někdo jiný.
      const vymena = await drzet(async (tx) => {
        await zamekPoptavky(x)(tx);
        await tx`UPDATE poptavky_pletarky SET stav = 'zrusena', duvod_zruseni = 'chyba', predano_at = NULL, rozhodnuto_at = NOW() WHERE id = ${x.o}`;
        await tx`UPDATE poptavky SET stav = 'objednana' WHERE id = ${x.p.id}`;
      });
      try {
        const pred = await od.pocty();
        const schvaleni = schvalitOdmenu(sql, { osloveniId: x.o, castka: 800, druh: 'doklad', zmeneno, now: NOW });
        await cekaNaZamek(vymena);
        await vymena.pustit();
        assert.deepEqual(await schvaleni, { chyba: 'neplatna-data', chyby: { duvod: 'povinne' } });
        assert.deepEqual(await od.pocty(), pred);
      } finally { await vymena.konec(); }
      assert.equal((await podkladySchvaleni(sql, x.o, { now: NOW })).narok, 'cast');
    });

    test('zakázka vrácená téže pletařce mezi zobrazením a potvrzením: nárok zatím nemá', async () => {
      const x = await od.zakazka(shop, { stav: 'objednana', osloveni: { stav: 'zrusena', duvod_zruseni: 'chyba', rozhodnuto_at: kdy(-2), predano_at: null, doruceno_at: null } });
      const { zmeneno } = await od.stranka(x);
      const [vraceno, schvaleno] = await soubeh(sql, zamekPoptavky(x), [
        (s) => vratitZakazku(s, { osloveniId: x.o, uzivatelId: kdo, znacka, ...posta(), odstupMs: 0 }),
        (s) => schvalitOdmenu(s, { osloveniId: x.o, castka: 300, duvod: DUVOD, druh: 'doklad', zmeneno, now: NOW }),
      ]);
      assert.deepEqual([vraceno.vybrana, schvaleno], [true, konflikt('narok')]);
      assert.deepEqual(await od.odmeny(x), []);
    });

    test('dvojí zrušení naráz: jedno Storno a jeden e-mail', async () => {
      const x = await od.zakazka(shop);
      const { id, cislo } = await od.schval(x);
      await sql`UPDATE pletarky_odmeny SET odeslano_at = NOW() WHERE id = ${id}`;
      const post = posta();
      const vysledky = await soubeh(sql, zamekPoptavky(x), [(s) => zrus(id, post, s), (s) => zrus(id, post, s)]);
      assert.deepEqual(vysledky, [{ ok: true, id, bezeZmeny: false, email: true }, { ok: true, id, bezeZmeny: true, email: null }]);
      assert.deepEqual(post.zpravy.map((m) => m.subject), [`Doklad ${cislo} jsme zrušili`]);
      assert.equal((await od.udalosti(x)).length, 2);
    });

    test('zrušení a platba naráz: zaplacený doklad se nestornuje a stornovaný nezaplatí', async () => {
      const zamekOdmeny = (id) => (tx) => tx`SELECT 1 FROM pletarky_odmeny WHERE id = ${id} FOR UPDATE`;
      const plati = (id) => (s) => zapsatPlatbu(s, { id, dne: DNES, duvod: DUVOD, now: NOW });
      const a = await od.schval(await od.zakazka(shop));
      assert.deepEqual(await soubeh(sql, zamekOdmeny(a.id), [plati(a.id), (s) => zrus(a.id, {}, s)]), [{ ok: true, id: a.id, bezeZmeny: false }, konflikt('zaplacena-jinak')]);
      const b = await od.schval(await od.zakazka(shop));
      const [zruseno, zaplaceno] = await soubeh(sql, zamekOdmeny(b.id), [(s) => zrus(b.id, {}, s), plati(b.id)]);
      assert.deepEqual([zruseno.ok, zaplaceno], [true, konflikt('stav')]);
      assert.equal((await od.odmena(b.id)).vyplaceno_dne, null);
    });

    test('oprava čísla faktury a zapsaná platba naráz: obojí projde a zaplacená odměna číslo nezmění', async () => {
      for (const platbaNapred of [false, true]) {
        const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
        const f = await od.faktura({ supplier_number: '' });
        const { id, cislo } = await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW });
        const prace = [
          (s) => upravitFakturu(s, f.id, async (tx) => { await tx`UPDATE accounting_invoices SET number = ${`${cislo}-2`} WHERE id = ${f.id}`; return 'upraveno'; }),
          (s) => zapsatPlatbu(s, { id, dne: DNES, duvod: DUVOD, now: NOW }),
        ];
        const vysledky = await soubeh(sql, (tx) => tx`SELECT 1 FROM accounting_invoices WHERE id = ${f.id} FOR UPDATE`, platbaNapred ? prace.reverse() : prace);
        assert.deepEqual(platbaNapred ? vysledky.reverse() : vysledky, ['upraveno', { ok: true, id, bezeZmeny: false }]);
        const o = await od.odmena(id);
        assert.deepEqual([o.cislo, o.vyplaceno_dne], [platbaNapred ? cislo : `${cislo}-2`, DNES]);
        assert.equal((await od.fakturaPodleId(f.id)).number, `${cislo}-2`);
      }
    });

    test('banka páruje platbu a obsluha mezitím ruší: počká na doklad a uvidí, že je zaplacený', async () => {
      for (const volby of [{}, S_VYUCTOVANIM]) {
        const { id } = await od.schval(await od.zakazka(shop, volby));
        const o = await od.odmena(id);
        const banka = await drzet((tx) => od.zaplat(o, { db: tx }));
        let ruseni;
        try {
          ruseni = zrus(id);
          await cekaNaZamek(banka);
          await banka.pustit();
          assert.deepEqual(await ruseni, konflikt('zaplacena'));
        } finally { await banka.konec(); }
        assert.equal((await od.odmena(id)).stav, 'schvalena');
        const doklad = o.receipt_id ? await od.uctenkaPodleId(o.receipt_id) : await od.fakturaPodleId(o.invoice_id);
        assert.notEqual(doklad.status, 'Storno');
      }
    });

    test('zrušení a nové schválení na sebe počkají: zakázka má nejvýš jednu platnou odměnu', async () => {
      const x = await od.zakazka(shop);
      const { id } = await od.schval(x);
      const [zruseno, nova] = await soubeh(sql, zamekPoptavky(x), [(s) => zrus(id, {}, s), (s) => od.schval(x, {}, s)]);
      assert.deepEqual([zruseno.ok, nova.ok], [true, true]);
      assert.deepEqual((await od.odmeny(x)).map((o) => o.stav), ['storno', 'schvalena']);
    });

    test('nesouhlas během platby: zaplacená odměna už námitku nepřijme', async () => {
      const x = await od.zakazka(shop);
      const { id, publicId } = await od.schval(x);
      const [platba, namitka] = await soubeh(sql, zamekPoptavky(x), [
        (s) => zapsatPlatbu(s, { id, dne: DNES, duvod: DUVOD, now: NOW }),
        (s) => ulozNesouhlas(s, { shopId: shop.id, contactId: x.pl.contact_id, publicId, text: 'Nesedí', now: NOW }),
      ]);
      assert.deepEqual([platba.ok, namitka], [true, { chyba: 'odmena-vyplacena' }]);
    });
  });
});
