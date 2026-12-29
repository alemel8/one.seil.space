// Platby odměn pletařkám z banky: sparujOdmeny() v src/pletarky-odmeny.js, stažení
// z Fio (src/fio-banka.js) a ruční párování v Bance (src/routes/accounting.js).
// Hlídá se:
//
//  - po stažení z Fio se platba spáruje jen s Dokladem o odměně, kterému sedí
//    symbol i částka na haléř a žádná jiná nezaplacená odměna jí neodpovídá.
//    Co nesedí přesně, zůstane nespárované a nezmění se nic;
//  - odměna má nejvýš jednu platbu a platba nejvýš jeden doklad, i když se
//    stahuje dvakrát naráz nebo obsluha odměnu zrovna ruší, zapisuje jako
//    zaplacenou jinak či páruje ručně. Zámek drží v testu druhé spojení;
//  - ručně jde k dokladu odměny připojit jen platba, která na ni přesně sedí;
//  - zrušené párování vrátí odměnu mezi K výplatě, ať se ruší kdekoli, a po dalším
//    stažení se sama znovu nespáruje;
//  - doklad, který odměnou není, a doklad z Už vyplaceno se párují jako dřív.
//
// Jede proti běžícímu serveru a místní databázi, na Fio se nic neposílá, po sobě
// uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/pletarky-parovani.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { behem, drzet, soubeh, uvnitr } from './pomocnici/soubeh.js';
import { verejna } from './pomocnici/verejne.js';
import { DNES, ICO, NOW, S_VYUCTOVANIM, UCET, odmenyKTestu, smlouva } from './pomocnici/odmeny.js';
import { sparujNezlikvidovane } from '../src/banka.js';
import { stahniZFio } from '../src/fio-banka.js';
import { zalozInterniDoklad, zrusInterniDoklad } from '../src/interni-doklady.js';
import { priraditFakturu, sparujOdmeny, uzVyplaceno, vzitPlatbuZpet, zapsatPlatbu, zrusitOdmenu } from '../src/pletarky-odmeny.js';
import { vyplacenoSql } from '../src/pletarky-vyplata.js';

// Konec každého stažení posílá i potvrzení plateb zákazníkům, z testu nesmí odejít nic.
delete process.env.RESEND_API_KEY;
const BEZ_POSTY = { notify: async () => {}, odeslatPotvrzeni: async () => ({ subject: '', resendId: '' }) };

// Páruje se napříč celou databází a vedle běží další testy, které stahují z Fio
// se dnem z prosince 2026 a později. Platby odsud jsou proto z jara 2018: tam
// jejich 90 dnů nesahá a symboly jejich pohybů tu žádná odměna nemá.
const TEHDY = new Date('2018-05-15T10:00:00Z');
const PLATBA = '2018-05-14';

const PRAVO = 'ucetnictvi.odmeny-pletarek';
const NESEDI = 'Platba nesedí s odměnou, nespárovala se. Připojit jde jen odeslaná platba na stejnou částku, a jen dokud odměna není zaplacená. Když pletařka touhle platbou dostala celou odměnu, třeba za dvě zakázky najednou, zapište ji u odměny jako Zaplaceno jinak. Když se peníze vrátily, zrušte párování původní platby.';
const VOLNY = { receipt: null, invoice: null, interni: null, kdo: null, kdy: null };

describe('platby odměn z banky', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let spravce; let ucetni;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 5, onnotice: () => {} });
    await serverBezi();
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    spravce = await od.clovek({ is_admin: true });
    ucetni = await od.clovek({}, { 'ucetnictvi.banka': true, 'ucetnictvi.prijate-faktury': true, [PRAVO]: true });
  });
  after(async () => {
    if (!sql) return;
    try {
      await od?.uklid();
      await sql`DELETE FROM interni_rady WHERE druh = 'ID' AND rok = 18`;
    } finally {
      await sql.end();
    }
  });

  // ── Odměny a jejich doklady ───────────────────────────────────

  /** Schválená odměna: { x, id, o (řádek), receiptId, invoiceId }. `schvaleni` přepíše volby schválení. */
  async function odmena(volby, schvaleni) {
    const x = await od.zakazka(shop, volby);
    return hotova(x, await od.schval(x, schvaleni));
  }
  async function hotova(x, vysledek) {
    assert.equal(vysledek.ok, true, JSON.stringify(vysledek));
    const o = await od.odmena(vysledek.id);
    return { x, id: vysledek.id, o, receiptId: o.receipt_id, invoiceId: o.invoice_id };
  }
  const dokladOOdmene = (schvaleni) => odmena({}, schvaleni);
  const vyuctovani = () => odmena(S_VYUCTOVANIM);
  /** Vlastní faktura pletařky, u plátce DPH i s daní. */
  async function vlastniFaktura({ profil = {}, osloveni, ...sloupce } = {}) {
    const x = await od.zakazka(shop, { profil: { ico: ICO, ...profil }, udaje: { narozeni: null }, osloveni });
    const f = await od.faktura(sloupce);
    return hotova(x, await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW }));
  }
  /** Dřív zaplacené zakázky na jednom dokladu ({ receiptId } nebo { invoiceId }), každá za 800 Kč. */
  async function drive(doklad, kolik = 1) {
    const odmeny = [];
    for (let i = 0; i < kolik; i++) {
      const x = await od.zakazka(shop);
      odmeny.push(await hotova(x, await uzVyplaceno(sql, { osloveniId: x.o, ...doklad, castka: 800, kVyplate: 800, vyplacenoDne: '2018-04-01', now: NOW })));
    }
    return odmeny;
  }

  const zrus = (o, db = sql) => zrusitOdmenu(db, { id: o.id, duvod: 'Špatná částka', now: NOW, posli: async () => ({ id: 'naoko' }) });
  const jinak = (o, db = sql) => zapsatPlatbu(db, { id: o.id, dne: DNES, duvod: 'Zaplaceno v hotovosti', now: NOW });

  // ── Pohyby a co se u nich změnilo ─────────────────────────────

  /** Odchozí platba, která na odměnu přesně sedí. `sloupce` ji pokazí. Vrací id pohybu. */
  const platba = (o, sloupce = {}) => od.pohyb({ variable_symbol: o.o.vs, amount: o.o.k_vyplate, transaction_date: PLATBA, counterparty_account: UCET, ...sloupce });
  const sparuj = (volby = {}, db = sql) => sparujOdmeny(db, { now: TEHDY, ...volby });

  /** S čím je pohyb spárovaný. */
  const pohyb = async (id) => (await sql`
    SELECT matched_receipt_id AS receipt, matched_invoice_id AS invoice, matched_interni_doklad_id AS interni, matched_by AS kdo, matched_at AS kdy
      FROM accounting_bank_transactions WHERE id = ${id}`)[0];
  /** Den, kdy byla odměna zaplacená, jak ho čte celá appka. */
  const zaplaceno = async (o) => (await sql`SELECT ${vyplacenoSql(sql)}::text AS dne FROM pletarky_odmeny odm WHERE odm.id = ${o.id}`)[0].dne;
  const uctenka = async (id) => (await sql`SELECT status, bank_tx_id AS pohyb FROM receipts WHERE id = ${id}`)[0];
  const faktura = async (id) => (await sql`SELECT status, paid_date::text AS den, bank_transaction_id AS pohyb FROM accounting_invoices WHERE id = ${id}`)[0];
  /** Celé řádky odměny, jejího dokladu a pohybů. Dvě porovnání po sobě: nezměnilo se nic. */
  const vse = async (o, ...pohyby) => (await sql`
    SELECT (SELECT to_jsonb(odm) FROM pletarky_odmeny odm WHERE odm.id = ${o.id}) AS odmena,
           (SELECT to_jsonb(r) FROM receipts r WHERE r.id = ${o.receiptId ?? null}) AS uctenka,
           (SELECT to_jsonb(f) FROM accounting_invoices f WHERE f.id = ${o.invoiceId ?? null}) AS faktura,
           (SELECT jsonb_agg(t ORDER BY t.id) FROM accounting_bank_transactions t WHERE t.id = ANY(${pohyby})) AS pohyby`)[0];

  // Automat z src/banka.js zkouší i starší pohyby ostatních testů a jejich stažení zase
  // tyhle: volá se v transakci, která se vrátí, a se dnem daleko v budoucnu.
  const STAZENO = new Date('2150-05-15T10:00:00Z');
  const ZRUSIT = Symbol('zrušit');
  const naoko = (prace) => sql.begin(async (tx) => { await prace(uvnitr(tx)); throw ZRUSIT; }).catch((e) => { if (e !== ZRUSIT) throw e; });

  /** Log naoko: { log, zapsano: [[úroveň, údaje, věta]] }. */
  function zapisnik() {
    const zapsano = [];
    const uroven = (jmeno) => (...a) => zapsano.push([jmeno, ...a]);
    return { zapsano, log: { info: uroven('info'), warn: uroven('warn'), error: uroven('error') } };
  }

  // ── Po stažení z Fio ──────────────────────────────────────────

  describe('po stažení z Fio', () => {
    test('platba Dokladu o odměně: pohyb, účtenka a den platby, sama odměna se nemění', async () => {
      const o = await dokladOOdmene();
      const t = await platba(o);
      const pred = await od.uctenkaPodleId(o.receiptId);
      const { log, zapsano } = zapisnik();
      assert.equal(await zaplaceno(o), null);

      assert.equal(await sparuj({ log }), 1);
      const { kdy, ...sKym } = await pohyb(t);
      assert.deepEqual(sKym, { receipt: o.receiptId, invoice: null, interni: null, kdo: null }, 'bez značky člověka');
      assert.ok(kdy instanceof Date);
      const { bank_tx_id: naPohyb, status, updated_at: zmeneno, ...ostatni } = await od.uctenkaPodleId(o.receiptId);
      assert.deepEqual([naPohyb, status], [t, 'Zaúčtována']);
      assert.ok(zmeneno > pred.updated_at);
      const { bank_tx_id: _, status: __, updated_at: ___, ...bylo } = pred;
      assert.deepEqual(ostatni, bylo, 'na účtence nic jiného');
      assert.equal(await zaplaceno(o), PLATBA, 'den pohybu');
      assert.deepEqual(await od.odmena(o.id), o.o);
      assert.deepEqual(zapsano, [['info', { odmena: o.id, pohyb: t }, 'Odměna pletařky spárovaná s platbou']]);

      const hotovo = await vse(o, t);
      assert.equal(await sparuj(), 0, 'další stažení');
      assert.deepEqual(await vse(o, t), hotovo);
    });

    test('symbol s nulami na začátku nebo s mezerou je tentýž', async () => {
      for (const uprav of [(vs) => `0000${vs}`, (vs) => ` ${vs.slice(0, 2)} ${vs.slice(2)}`]) {
        const o = await dokladOOdmene();
        await platba(o, { variable_symbol: uprav(o.o.vs) });
        assert.equal(await sparuj(), 1);
        assert.equal(await zaplaceno(o), PLATBA);
      }
    });

    test('co na odměnu přesně nesedí, zůstane nespárované', async () => {
      const [{ id: importVypisu }] = await sql`
        INSERT INTO accounting_bank_imports (bank_account_id, filename) VALUES (${(await od.ucetVBance()).id}, ${`odm-${od.r}.csv`}) RETURNING id`;
      const nesedi = {
        'jiný symbol': (o) => ({ variable_symbol: `9${o.vs}` }),
        'symbol je jen část jejího': (o) => ({ variable_symbol: o.vs.slice(1) }),
        'bez symbolu': () => ({ variable_symbol: '' }),
        'samé nuly': () => ({ variable_symbol: '0000000000' }),
        'o haléř víc': () => ({ amount: 800.01 }),
        'o haléř míň': () => ({ amount: 799.99 }),
        'jiná měna': () => ({ currency: 'EUR' }),
        'příchozí platba': () => ({ type: 'credit' }),
        'zapsaná ručně': () => ({ external_id: null }),
        'z importu výpisu': () => ({ import_id: importVypisu }),
        'starší než 90 dnů': () => ({ transaction_date: '2018-02-13' }),
        'párování někdo zrušil': () => ({ matched_by: ucetni.id }),
      };
      const pripady = [];
      for (const [proc, pokaz] of Object.entries(nesedi)) {
        const o = await dokladOOdmene();
        const t = await platba(o, pokaz(o.o));
        pripady.push({ proc, o, t, pred: await vse(o, t) });
      }
      assert.equal(await sparuj(), 0);
      for (const { proc, o, t, pred } of pripady) assert.deepEqual(await vse(o, t), pred, proc);

      // Odměny samy v pořádku jsou: správná platba se spáruje u každé.
      for (const { o } of pripady) await platba(o);
      assert.equal(await sparuj(), pripady.length);
      for (const { proc, o } of pripady) assert.equal(await zaplaceno(o), PLATBA, proc);
    });

    test('nejvýš 90 dnů stará platba, dny jsou pražské', async () => {
      const [posledni, stara] = [await dokladOOdmene(), await dokladOOdmene()];
      await platba(posledni, { transaction_date: '2018-02-14' });
      await platba(stara, { transaction_date: '2018-02-13' });
      // V Praze je 15. května půl hodiny po půlnoci, v Londýně ještě 14.
      assert.equal(await sparuj({ now: new Date('2018-05-14T22:30:00Z') }), 1);
      assert.deepEqual([await zaplaceno(posledni), await zaplaceno(stara)], ['2018-02-14', null]);
      assert.equal(await sparuj({ now: new Date('2018-05-14T21:30:00Z') }), 1, 'o hodinu dřív je ještě v okně i ta druhá');
    });

    test('pohyb, který už je spárovaný nebo ho rozepisuje interní doklad, i zrušený, se nebere', async () => {
      const jina = await od.faktura();
      const paragon = await od.uctenka();
      const [sFakturou, sUctenkou, rozepsana, zrusena] = [await dokladOOdmene(), await dokladOOdmene(), await dokladOOdmene(), await dokladOOdmene()];
      const interni = async (o) => {
        const txId = await platba(o);
        const { id } = await zalozInterniDoklad(sql, { txId, radky: [{ druh: 'jine', popis: 'Jiná platba', castka: '-800' }] });
        return { txId, id };
      };
      const [a, b] = [await interni(rozepsana), await interni(zrusena)];
      // Bez člověka: značku matched_by pohyb nedostane, pozná se podle zrušeného dokladu.
      assert.deepEqual(await zrusInterniDoklad(sql, { id: b.id }), { zrusen: true });
      assert.deepEqual(await pohyb(b.txId), VOLNY);
      const pripady = [
        [sFakturou, await platba(sFakturou, { matched_invoice_id: jina.id })],
        [sUctenkou, await platba(sUctenkou, { matched_receipt_id: paragon.id })],
        [rozepsana, a.txId], [zrusena, b.txId],
      ];
      const pred = [];
      for (const [o, t] of pripady) pred.push(await vse(o, t));
      assert.equal(await sparuj(), 0);
      for (const [i, [o, t]] of pripady.entries()) assert.deepEqual(await vse(o, t), pred[i], String(i));
    });

    test('dvě odměny za stejnou částku: každá dostane svou platbu', async () => {
      const [a, b] = [await dokladOOdmene(), await dokladOOdmene()];
      const druhe = await platba(b, { transaction_date: '2018-05-12' });
      assert.equal(await sparuj(), 1);
      assert.deepEqual([await zaplaceno(a), await zaplaceno(b)], [null, '2018-05-12']);
      const prvni = await platba(a);
      assert.equal(await sparuj(), 1);
      assert.deepEqual([(await uctenka(a.receiptId)).pohyb, (await uctenka(b.receiptId)).pohyb], [prvni, druhe]);
    });

    test('stejný symbol i částka u dvou odměn: platba zůstane na obsluze, dokud jí neodpovídá jen jedna', async () => {
      for (const [vyrid, dne] of [[jinak, DNES], [zrus, null]]) {
        const nase = await dokladOOdmene();
        // Číslo si pletařka volí sama a symbol z něj může vyjít stejný.
        const jeji = await vlastniFaktura({ supplier_number: `F-${nase.o.vs}` });
        assert.equal(jeji.o.vs, nase.o.vs);
        const t = await platba(nase);
        const pred = [await vse(nase, t), await vse(jeji)];
        assert.equal(await sparuj(), 0);
        assert.deepEqual([await vse(nase, t), await vse(jeji)], pred);

        assert.equal((await vyrid(jeji)).ok, true);
        assert.equal(await sparuj(), 1);
        assert.deepEqual([await zaplaceno(nase), await zaplaceno(jeji)], [PLATBA, dne]);
      }
    });

    test('stejný symbol, ale jiná částka: platba patří té, které sedí', async () => {
      const nase = await dokladOOdmene();
      const jeji = await vlastniFaktura({ supplier_number: nase.o.vs, amount: 900, total_amount: 900, osloveni: { cena_prace: 900, ...smlouva({ cena: 900 }) } });
      await platba(nase);
      assert.equal(await sparuj(), 1);
      assert.deepEqual([await zaplaceno(nase), await zaplaceno(jeji)], [PLATBA, null]);
    });

    test('vyúčtování a vlastní fakturu nechá na párování přijatých faktur', async () => {
      const odmeny = [await vyuctovani(), await vlastniFaktura()];
      const platby = [];
      for (const o of odmeny) platby.push(await platba(o));
      assert.equal(await sparuj(), 0);
      for (const t of platby) assert.deepEqual(await pohyb(t), VOLNY);
    });

    test('druhá platba téže odměny zůstane nespárovaná', async () => {
      const o = await dokladOOdmene();
      const [prvni, druha] = [await platba(o), await platba(o)];
      assert.equal(await sparuj(), 1);
      assert.equal((await pohyb(prvni)).receipt, o.receiptId);
      assert.deepEqual(await pohyb(druha), VOLNY);
      assert.equal(await sparuj(), 0);
      assert.equal((await uctenka(o.receiptId)).pohyb, prvni);
    });

    test('platba, která přišla dřív než schválení, se spáruje při dalším stažení', async () => {
      // Číslo dokladu dopředu: v roce, ve kterém nikdo jiný neschvaluje, následuje hned to další.
      const now = new Date('2064-05-05T10:00:00Z');
      try {
        const prvni = await dokladOOdmene({ now });
        const t = await od.pohyb({ variable_symbol: String(Number(prvni.o.vs) + 1), amount: 800, transaction_date: PLATBA });
        assert.equal(await sparuj(), 0);
        assert.deepEqual(await pohyb(t), VOLNY);
        const o = await dokladOOdmene({ now });
        assert.equal(await sparuj(), 1);
        assert.deepEqual([(await pohyb(t)).receipt, await zaplaceno(o), await zaplaceno(prvni)], [o.receiptId, PLATBA, null]);
      } finally {
        await sql`DELETE FROM interni_rady WHERE druh = 'OD' AND rok = 64`;
      }
    });

    test('zrušená ani jinak zaplacená odměna platbu nevezme, nový doklad má nový symbol', async () => {
      const [zrusena, hotove] = [await dokladOOdmene(), await dokladOOdmene()];
      const platby = [await platba(zrusena), await platba(hotove)];
      assert.equal((await zrus(zrusena)).ok, true);
      assert.equal((await jinak(hotove)).ok, true);
      const nova = await hotova(zrusena.x, await od.schval(zrusena.x));
      const pred = [await vse(zrusena, platby[0]), await vse(hotove, platby[1])];
      assert.equal(await sparuj(), 0);
      assert.deepEqual([await vse(zrusena, platby[0]), await vse(hotove, platby[1])], pred);
      assert.equal(await zaplaceno(nova), null);

      // Zaplaceno jinak zapsané omylem: po vzetí zpět se platba spáruje sama.
      assert.equal((await vzitPlatbuZpet(sql, { id: hotove.id })).ok, true);
      assert.equal(await sparuj(), 1);
      assert.equal(await zaplaceno(hotove), PLATBA);

      // Stornovaná účtenka platbu nevezme, ani kdyby ji stornovalo něco jiného než zrušení odměny.
      const t = await platba(nova);
      await sql`UPDATE receipts SET status = 'Storno' WHERE id = ${nova.receiptId}`;
      assert.equal(await sparuj(), 0);
      assert.deepEqual([await pohyb(t), await uctenka(nova.receiptId)], [VOLNY, { status: 'Storno', pohyb: null }]);
    });

    test('chyba u jedné platby nezastaví další a v logu jsou jen id a kódy', async () => {
      const [spatna, dobra] = [await dokladOOdmene(), await dokladOOdmene()];
      const [t1, t2] = [await platba(spatna), await platba(dobra)];
      const pred = await vse(spatna, t1);
      const { log, zapsano } = zapisnik();
      // Účtenku první odměny drží někdo jiný. Spojení je obyčejné jako v provozu, čekání musí omezit krok sám.
      const drzitel = await drzet((tx) => tx`SELECT 1 FROM receipts WHERE id = ${spatna.receiptId} FOR UPDATE`);
      const beh = sparuj({ log });
      try {
        assert.equal(await Promise.race([beh, new Promise((res) => setTimeout(res, 8000, 'pořád čeká'))]), 1);
      } finally {
        await drzitel.konec();
        await beh;
      }
      assert.deepEqual(zapsano, [
        ['error', { pohyb: t1, chyba: '55P03' }, 'Platbu se nepodařilo spárovat s odměnou pletařky'],
        ['info', { odmena: dobra.id, pohyb: t2 }, 'Odměna pletařky spárovaná s platbou'],
      ]);
      assert.deepEqual(await vse(spatna, t1), pred, 'z pokusu nic nezbylo');
      assert.equal(await sparuj(), 1, 'příště se spáruje');
      assert.equal(await zaplaceno(spatna), PLATBA);
    });
  });

  // ── Celé stažení ──────────────────────────────────────────────

  describe('stažení z Fio', () => {
    /** Pohyb, jak ho posílá Fio. */
    const zFio = (id, castka, vs, dne = '2150-05-14+0200') => {
      const s = (n, value) => ({ [`column${n}`]: { value, name: `sloupec ${n}`, id: n } });
      return { ...s(22, `${od.r}${id}`), ...s(0, dne), ...s(1, castka), ...s(14, 'CZK'), ...s(2, '19-2000145399'), ...s(3, '0800'), ...s(5, vs) };
    };
    /** Stáhne tyhle pohyby na účet testu. Vrací, co stahniZFio(). */
    async function stahni(db, pohyby, log) {
      const { account_number: cislo } = await od.ucetVBance();
      const [accountId, bankId] = cislo.split('/');
      const fetchImpl = async () => ({ status: 200, ok: true, json: async () => ({ accountStatement: { info: { accountId, bankId, currency: 'CZK' }, transactionList: { transaction: pohyby } } }) });
      return stahniZFio(db, { tokeny: [crypto.randomBytes(32).toString('hex')], now: STAZENO, fetchImpl, log, poZaplaceni: BEZ_POSTY });
    }
    const spojeni = async (db, id) => (await db`SELECT id, matched_receipt_id AS receipt, matched_invoice_id AS invoice FROM accounting_bank_transactions WHERE external_id = ${`${od.r}${id}`}`)[0];
    const den_ = async (db, o) => (await db`SELECT ${vyplacenoSql(db)}::text AS dne FROM pletarky_odmeny odm WHERE odm.id = ${o.id}`)[0].dne;

    test('jedno stažení zaplatí Doklad o odměně, vyúčtování i vlastní fakturu, každé jednou', async () => {
      const [nase, vyuct, jeji, stara] = [await dokladOOdmene(), await vyuctovani(), await vlastniFaktura(), await dokladOOdmene()];
      await naoko(async (db) => {
        const { log, zapsano } = zapisnik();
        const v = await stahni(db, [zFio(1, -800, nase.o.vs), zFio(2, -800, vyuct.o.vs), zFio(3, -800, jeji.o.vs), zFio(4, -800, ''), zFio(6, -800, stara.o.vs, '2150-02-10+0100')], log);
        assert.deepEqual([v.vysledky[0].imported, v.vysledky[0].matched, v.dodatecne, v.odmeny], [5, 2, 0, 1]);
        assert.deepEqual([(await spojeni(db, 1)).receipt, (await spojeni(db, 2)).invoice, (await spojeni(db, 3)).invoice], [nase.receiptId, vyuct.invoiceId, jeji.invoiceId]);
        for (const id of [4, 6]) assert.deepEqual([(await spojeni(db, id)).receipt, (await spojeni(db, id)).invoice], [null, null], id === 4 ? 'bez symbolu' : 'starší než 90 dnů ke dni stažení');
        for (const o of [nase, vyuct, jeji]) assert.equal(await den_(db, o), '2150-05-14');
        assert.deepEqual(zapsano.filter(([, , veta]) => /dměn/.test(veta)), [['info', { odmena: nase.id, pohyb: (await spojeni(db, 1)).id }, 'Odměna pletařky spárovaná s platbou']]);

        const znovu = await stahni(db, [zFio(1, -800, nase.o.vs), zFio(2, -800, vyuct.o.vs)]);
        assert.deepEqual([znovu.vysledky[0].imported, znovu.vysledky[0].skipped, znovu.odmeny], [0, 2, 0]);
      });
      assert.equal(await zaplaceno(nase), null, 'transakce se vrátila');
    });

    test('cizí faktura s číslem z týchž číslic a se stejnou částkou platbu odměny nevezme', async () => {
      const nase = await dokladOOdmene();
      const cislo = nase.o.cislo.replace(/\D/g, '');
      const cizi = await od.faktura({ number: cislo, supplier_number: cislo });
      await naoko(async (db) => {
        const v = await stahni(db, [zFio(7, -800, nase.o.vs)]);
        assert.deepEqual([v.vysledky[0].imported, v.vysledky[0].matched, v.odmeny], [1, 0, 1]);
        const { receipt, invoice } = await spojeni(db, 7);
        assert.deepEqual([receipt, invoice, await den_(db, nase)], [nase.receiptId, null, '2150-05-14']);
        assert.deepEqual([...await db`SELECT status, bank_transaction_id AS pohyb FROM accounting_invoices WHERE id = ${cizi.id}`], [{ status: 'Nezaplacena', pohyb: null }]);
      });
    });

    test('když se odměny spárovat nepodaří, stažení doběhne a do logu jde jen kód chyby', async () => {
      const o = await dokladOOdmene();
      await naoko(async (db) => {
        const { log, zapsano } = zapisnik();
        const rozbite = new Proxy(db, {
          apply: (cil, kdo, a) => (a[0]?.raw && a[0].join('?').includes('odm.druh = \'doklad\'')
            ? Promise.reject(Object.assign(new Error(`chyba u účtu ${UCET}`), { code: '53300' })) : Reflect.apply(cil, kdo, a)),
        });
        const v = await stahni(rozbite, [zFio(5, -800, o.o.vs)], log);
        assert.deepEqual([v.vysledky[0].imported, v.odmeny], [1, 0]);
        assert.ok('faktury' in v, 'doběhlo i to, co je po odměnách');
        assert.deepEqual(zapsano.filter(([uroven]) => uroven === 'error'), [['error', { chyba: '53300' }, 'Fio: párování odměn pletařkám selhalo']]);
        assert.deepEqual([(await spojeni(db, 5)).receipt], [null]);
      });
    });
  });

  // ── Ruční párování ────────────────────────────────────────────

  const BANKA = '/ucetnictvi/banka';
  const kam = (res) => { assert.equal(res.status, 302); return res.headers.get('location'); };
  const paruj = (t, doklad, { kdo = ucetni, ...telo } = {}) => kdo.post(`${BANKA}/${t}/parovat`, {
    ...(doklad.receiptId ? { document_type: 'receipt', document_id: doklad.receiptId } : { document_type: 'invoice', document_id: doklad.invoiceId }), ...telo,
  });
  const odpoj = (t, { kdo = ucetni, ...telo } = {}) => kdo.post(`${BANKA}/${t}/zrusit-parovani`, telo);

  describe('ruční párování v Bance', () => {
    test('platba, která na odměnu přesně sedí, jde připojit ke každému dokladu odměny, i bez symbolu', async () => {
      const platce = { profil: { platce_dph: true }, amount: 800, vat_amount: 168, total_amount: 968, osloveni: smlouva({ pletarkaPlatceDph: true }) };
      for (const [proc, o, castka] of [
        ['Doklad o odměně', await dokladOOdmene(), 800], ['vyúčtování', await vyuctovani(), 800],
        ['vlastní faktura', await vlastniFaktura(), 800], ['faktura plátce DPH', await vlastniFaktura(platce), 968],
      ]) {
        assert.equal(Number(o.o.k_vyplate), castka, proc);
        const t = await platba(o, { variable_symbol: '' });
        assert.equal(kam(await paruj(t, o)), BANKA, proc);
        const { kdy, ...sKym } = await pohyb(t);
        assert.deepEqual(sKym, { receipt: o.receiptId, invoice: o.invoiceId, interni: null, kdo: ucetni.id }, proc);
        assert.ok(kdy);
        assert.equal(await zaplaceno(o), PLATBA, proc);
        if (o.receiptId) assert.deepEqual(await uctenka(o.receiptId), { status: 'Zaúčtována', pohyb: t });
        else assert.deepEqual(await faktura(o.invoiceId), { status: 'Zaplacena', den: PLATBA, pohyb: t }, proc);
      }
    });

    test('jiná částka, měna ani příchozí platba nejde a nic se nezmění', async () => {
      for (const o of [await dokladOOdmene(), await vyuctovani(), await vlastniFaktura()]) {
        const navrat = `${BANKA}?nesedi=${o.o.public_id}`;
        for (const pokazene of [{ amount: 800.01 }, { amount: 799.99 }, { amount: 1600 }, { currency: 'EUR' }, { type: 'credit' }]) {
          const t = await platba(o, pokazene);
          const pred = await vse(o, t);
          assert.equal(kam(await paruj(t, o)), navrat, JSON.stringify(pokazene));
          assert.deepEqual(await vse(o, t), pred, JSON.stringify(pokazene));
        }
        assert.equal(await zaplaceno(o), null);
      }
    });

    test('k zaplacené, jinak zaplacené ani zrušené odměně další platba nejde', async () => {
      for (const zaloz of [dokladOOdmene, vyuctovani, vlastniFaktura]) {
        const [zaplacena, hotove] = [await zaloz(), await zaloz()];
        assert.equal(kam(await paruj(await platba(zaplacena), zaplacena)), BANKA);
        assert.equal((await jinak(hotove)).ok, true);
        for (const o of [zaplacena, hotove]) {
          const t = await platba(o);
          const pred = await vse(o, t);
          assert.equal(kam(await paruj(t, o)), `${BANKA}?nesedi=${o.o.public_id}`);
          assert.deepEqual(await vse(o, t), pred);
        }
      }
      // Doklad je Storno po zrušení odměny, nebo ho stornovalo něco jiného.
      const jinudy = (o) => Promise.all([
        sql`UPDATE receipts SET status = 'Storno' WHERE id = ${o.receiptId}`, sql`UPDATE accounting_invoices SET status = 'Storno' WHERE id = ${o.invoiceId}`]);
      for (const zaloz of [dokladOOdmene, vyuctovani]) {
        for (const stornuj of [zrus, jinudy]) {
          const o = await zaloz();
          await stornuj(o);
          const t = await platba(o);
          const pred = await vse(o, t);
          assert.equal(kam(await paruj(t, o)), `${BANKA}?nesedi=${o.o.public_id}`);
          assert.deepEqual(await vse(o, t), pred, 'doklad zůstal Storno a pohyb volný');
          assert.equal((pred.uctenka ?? pred.faktura).status, 'Storno');
        }
      }
    });

    test('faktura od zrušené odměny a doklady z Už vyplaceno se párují jako každé jiné', async () => {
      const zrusena = await vlastniFaktura();
      assert.equal((await zrus(zrusena)).ok, true);
      const jinaCastka = await platba(zrusena, { amount: 500 });
      assert.equal(kam(await paruj(jinaCastka, zrusena)), BANKA);
      assert.deepEqual(await faktura(zrusena.invoiceId), { status: 'Zaplacena', den: PLATBA, pohyb: jinaCastka });

      const paragon = await od.uctenka({ amount: 1600, total_amount: 1600 });
      const dve = await drive({ receiptId: paragon.id }, 2);
      const spolecna = await od.pohyb({ amount: 1600, transaction_date: PLATBA });
      assert.equal(kam(await paruj(spolecna, { receiptId: paragon.id })), BANKA);
      for (const o of dve) assert.equal(await zaplaceno(o), PLATBA);

      const prijata = await od.faktura({ amount: 1600, total_amount: 1600, status: 'Zaplacena', paid_date: '2018-04-01' });
      await drive({ invoiceId: prijata.id });
      const cast = await od.pohyb({ amount: 1000, transaction_date: PLATBA });
      assert.equal(kam(await paruj(cast, { invoiceId: prijata.id })), BANKA);
      assert.equal((await faktura(prijata.id)).pohyb, cast);
    });

    test('doklad, který odměnou není, se spáruje s čímkoli jako dřív', async () => {
      for (const jina of [{ amount: 12.5 }, { currency: 'EUR' }, { type: 'credit' }]) {
        const [u, f] = [await od.uctenka(), await od.faktura()];
        const [t1, t2] = [await od.pohyb({ transaction_date: PLATBA, ...jina }), await od.pohyb({ transaction_date: PLATBA, ...jina })];
        assert.equal(kam(await paruj(t1, { receiptId: u.id })), BANKA);
        assert.equal(kam(await paruj(t2, { invoiceId: f.id })), BANKA);
        assert.deepEqual(await uctenka(u.id), { status: 'Zaúčtována', pohyb: t1 });
        assert.deepEqual(await faktura(f.id), { status: 'Zaplacena', den: PLATBA, pohyb: t2 });
        // Pohyb, který už někomu patří, se nepřepíše a na odměnu se kvůli němu nikdo neodkáže.
        const o = await dokladOOdmene();
        const pred = await vse(o, t1);
        assert.equal(kam(await paruj(t1, o)), BANKA);
        assert.deepEqual(await vse(o, t1), pred);
      }
      // Stornovaná účtenka bez odměny: dnešní chování, párování ji zaúčtuje.
      const u = await od.uctenka({ status: 'Storno' });
      await paruj(await od.pohyb({ transaction_date: PLATBA }), { receiptId: u.id });
      assert.equal((await uctenka(u.id)).status, 'Zaúčtována');
    });

    test('odmítnutí vrátí obsluhu, kde byla, s větou a odkazem jen pro toho, kdo smí', async () => {
      const [o, f] = [await dokladOOdmene(), await vyuctovani()];
      const { id: ucetVBance } = await od.ucetVBance();
      const odkaz = (x) => `href="/ucetnictvi/odmeny-pletarek/${x.o.public_id}"`;
      const seznam = `${BANKA}?ucet=${ucetVBance}&likvidace=ne`;
      const vSeznamu = kam(await paruj(await platba(o, { amount: 1 }), o, { redirect_to: seznam }));
      assert.equal(vSeznamu, `${seznam}&nesedi=${o.o.public_id}`);
      const detail = await verejna(sql, `/ucetnictvi/prijate-faktury/${f.invoiceId}`);
      const naDetailu = kam(await paruj(await platba(f, { amount: 1 }), f, { redirect_to: detail }));
      assert.equal(naDetailu, `${detail}?nesedi=${f.o.public_id}`);

      for (const [adresa, x] of [[vSeznamu, o], [naDetailu, f]]) {
        for (const [kdo, smi] of [[ucetni, true], [spravce, false]]) {
          const res = await kdo.get(adresa);
          const html = await res.text();
          assert.equal(res.status, 200);
          assert.ok(html.includes(NESEDI), adresa);
          assert.equal(html.includes(odkaz(x)), smi, `${adresa}: odkaz ${smi ? 'ano' : 'ne'}`);
        }
      }
      // Jen veřejné id: cokoli jiného v adrese stránka nevypíše.
      for (const stranka of [BANKA, detail]) {
        for (const cizi of ['"><script>alert(1)</script>', o.id, '../../x']) {
          const html = await (await ucetni.get(`${stranka}?nesedi=${encodeURIComponent(cizi)}`)).text();
          assert.ok(!html.includes(NESEDI) && !html.includes('<script>alert(1)'), `${stranka}: ${cizi}`);
        }
      }
      assert.ok(!(await (await ucetni.get(seznam)).text()).includes(NESEDI));
      assert.ok(!(await (await ucetni.get(detail)).text()).includes(NESEDI));
    });
  });

  // ── Zrušené párování ──────────────────────────────────────────

  describe('zrušené párování', () => {
    test('v Bance: odměna je zase k výplatě, faktura nezaplacená a sama se znovu nespáruje', async () => {
      for (const zaloz of [dokladOOdmene, vyuctovani, vlastniFaktura]) {
        const o = await zaloz();
        const t = await platba(o);
        await paruj(t, o);
        assert.equal(await zaplaceno(o), PLATBA);
        assert.equal(kam(await odpoj(t, { redirect_to: `${BANKA}?likvidace=ano` })), `${BANKA}?likvidace=ano`);
        assert.equal(await zaplaceno(o), null);
        assert.deepEqual(await pohyb(t), { ...VOLNY, kdo: ucetni.id }, 'kdo párování zrušil');
        if (o.receiptId) assert.deepEqual(await uctenka(o.receiptId), { status: 'Zaúčtována', pohyb: null });
        else assert.deepEqual(await faktura(o.invoiceId), { status: 'Nezaplacena', den: null, pohyb: null });

        const pred = await vse(o, t);
        assert.equal(await sparuj(), 0);
        await naoko(async (tx) => {
          await tx`UPDATE accounting_bank_transactions SET transaction_date = '2150-05-14' WHERE id = ${t}`;
          assert.equal(await sparujNezlikvidovane(tx, { now: STAZENO }), 0, 'faktury páruje src/banka.js');
        });
        assert.deepEqual(await vse(o, t), pred, 'automat ji nechá být');
        await odpoj(t);
        assert.deepEqual(await vse(o, t), pred, 'druhé klepnutí nic nezmění');

        // Doklad se platí znovu: ručně týmž pohybem, nebo další platbou z banky.
        assert.equal(kam(await paruj(t, o)), BANKA);
        assert.equal(await zaplaceno(o), PLATBA);
      }
    });

    test('po zrušeném párování jde odměna zrušit i zaplatit novou platbou', async () => {
      const [a, b] = [await dokladOOdmene(), await dokladOOdmene()];
      for (const o of [a, b]) {
        const t = await platba(o);
        assert.equal(await sparuj(), 1);
        assert.deepEqual(await zrus(o), { chyba: 'konflikt', duvod: 'zaplacena' });
        await odpoj(t);
      }
      assert.equal((await zrus(a)).ok, true);
      const nova = await platba(b, { transaction_date: '2018-05-15' });
      assert.equal(await sparuj(), 1);
      assert.deepEqual([(await uctenka(b.receiptId)).pohyb, await zaplaceno(b)], [nova, '2018-05-15']);
    });

    test('odměna zapsaná jako zaplacená zůstane zaplacená, i když se od faktury odpojí pohyb', async () => {
      for (const zaloz of [vyuctovani, vlastniFaktura]) {
        const o = await zaloz();
        await jinak(o);
        const t = await od.zaplat({ invoice_id: o.invoiceId }, { dne: PLATBA });
        assert.equal(await zaplaceno(o), PLATBA);
        await odpoj(t);
        assert.equal(await zaplaceno(o), DNES);
        const f = await faktura(o.invoiceId);
        assert.deepEqual([f.status, f.pohyb], ['Zaplacena', null]);
      }
    });

    test('pohyb, který fakturu odměny neplatí, ji při odpojení nezmění', async () => {
      const o = await vyuctovani();
      const [plati, navic] = [await platba(o), await platba(o)];
      await paruj(plati, o);
      await sql`UPDATE accounting_bank_transactions SET matched_invoice_id = ${o.invoiceId} WHERE id = ${navic}`;
      const pred = await vse(o, plati);
      await odpoj(navic);
      assert.deepEqual(await vse(o, plati), pred);
      assert.equal(await zaplaceno(o), PLATBA);

      // Když faktura na žádný pohyb neodkazuje, žádný jiný ji neplatí.
      await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ${o.invoiceId}`;
      await odpoj(plati);
      assert.deepEqual(await faktura(o.invoiceId), { status: 'Nezaplacena', den: null, pohyb: null });
    });

    test('zrušené vyúčtování odpojením pohybu neožije', async () => {
      const o = await vyuctovani();
      assert.equal((await zrus(o)).ok, true);
      // Platba, která přišla přesně při rušení odměny, nechá stornované vyúčtování zaplacené (zaplatDokladPohybem()).
      for (const zaplacene of [{}, { status: 'Zaplacena', paid_date: PLATBA }]) {
        const t = await platba(o, { matched_invoice_id: o.invoiceId });
        await sql`UPDATE accounting_invoices SET ${sql({ ...zaplacene, bank_transaction_id: t })} WHERE id = ${o.invoiceId}`;
        await odpoj(t);
        assert.deepEqual(await faktura(o.invoiceId), { status: 'Storno', den: null, pohyb: null });
        assert.deepEqual(await pohyb(t), { ...VOLNY, kdo: ucetni.id });
      }
    });

    test('Už vyplaceno zůstane vyplacené a jeho doklad i ostatní jen ztratí odkaz na pohyb', async () => {
      const uhrazena = { status: 'Zaplacena', paid_date: PLATBA };
      const [prijata, obycejna] = [await od.faktura(uhrazena), await od.faktura()];
      const [starsi] = await drive({ invoiceId: prijata.id });
      for (const invoiceId of [prijata.id, obycejna.id]) {
        const t = await od.pohyb({ transaction_date: PLATBA });
        await paruj(t, { invoiceId });
        await odpoj(t);
        assert.deepEqual(await faktura(invoiceId), { status: 'Zaplacena', den: PLATBA, pohyb: null });
      }
      assert.equal(await zaplaceno(starsi), '2018-04-01');
      const u = await od.uctenka();
      const t = await od.pohyb({ transaction_date: PLATBA });
      await paruj(t, { receiptId: u.id });
      await odpoj(t);
      assert.deepEqual(await uctenka(u.id), { status: 'Zaúčtována', pohyb: null });
    });

    test('Zaplaceno jinak vzaté zpět po interním dokladu: platí den pohybu a zrušený doklad fakturu vrátí k zaplacení', async () => {
      for (const o of [await vyuctovani(), await vlastniFaktura()]) {
        assert.equal((await jinak(o)).ok, true);
        const txId = await od.pohyb({ transaction_date: PLATBA });
        const doklad = await zalozInterniDoklad(sql, { txId, radky: [{ invoiceId: o.invoiceId }] });
        assert.equal((await vzitPlatbuZpet(sql, { id: o.id })).ok, true);
        assert.deepEqual([await zaplaceno(o), await faktura(o.invoiceId)], [PLATBA, { status: 'Zaplacena', den: PLATBA, pohyb: txId }]);
        await zrusInterniDoklad(sql, { id: doklad.id, uzivatelId: ucetni.id });
        assert.deepEqual([await zaplaceno(o), await faktura(o.invoiceId)], [null, { status: 'Nezaplacena', den: null, pohyb: null }]);
      }
    });

    test('faktura, ke které už v bance patří platba: přiřadit jde, jen když ji platí celou', async () => {
      const zkus = async (udelej) => {
        const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
        const f = await od.faktura();
        await udelej(f.id);
        const v = await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW });
        return v.ok ? [v.ok, await zaplaceno(v)] : v.duvod;
      };
      const zBanky = (sloupce) => async (invoiceId) => { await paruj(await od.pohyb({ transaction_date: PLATBA, ...sloupce }), { invoiceId }); };
      for (const jina of [{ amount: 300 }, { type: 'credit' }, { currency: 'EUR' }]) assert.equal(await zkus(zBanky(jina)), 'jina-platba', JSON.stringify(jina));
      assert.deepEqual(await zkus(zBanky({})), [true, PLATBA]);
      const druha = await od.faktura();
      assert.deepEqual(await zkus(async (id) => {
        const txId = await od.pohyb({ amount: 1600, transaction_date: PLATBA });
        await zalozInterniDoklad(sql, { txId, radky: [{ invoiceId: id }, { invoiceId: druha.id }] });
      }), [true, PLATBA], 'jedna platba za dvě faktury interním dokladem');
    });

    test('interní doklad na dvě vyúčtování: jedna platba je zaplatí a zrušený je zase vrátí', async () => {
      const dve = [await vyuctovani(), await vyuctovani()];
      const txId = await od.pohyb({ amount: 1600, transaction_date: PLATBA });
      const doklad = await zalozInterniDoklad(sql, { txId, radky: dve.map((o) => ({ invoiceId: o.invoiceId })) });
      for (const o of dve) assert.equal(await zaplaceno(o), PLATBA);

      // V Bance se interní doklad neodpojuje, jen se na něj odkáže.
      const pred = [await vse(dve[0], txId), await vse(dve[1])];
      assert.equal(kam(await odpoj(txId)), `/ucetnictvi/interni-doklady/${doklad.public_id}`);
      assert.deepEqual([await vse(dve[0], txId), await vse(dve[1])], pred);

      assert.equal(kam(await ucetni.post(`/ucetnictvi/interni-doklady/${doklad.public_id}/zrusit`)).startsWith('/ucetnictvi/interni-doklady/'), true);
      for (const o of dve) {
        assert.equal(await zaplaceno(o), null);
        assert.deepEqual(await faktura(o.invoiceId), { status: 'Nezaplacena', den: null, pohyb: null });
      }
      assert.deepEqual(await pohyb(txId), { ...VOLNY, kdo: ucetni.id });
    });

    test('smazaný pohyb: odměna je zase k výplatě a jiná platba se s ní spáruje', async () => {
      const [nase, vyuct] = [await dokladOOdmene(), await vyuctovani()];
      for (const o of [nase, vyuct]) {
        const t = await platba(o);
        await paruj(t, o);
        await sql`DELETE FROM accounting_bank_transactions WHERE id = ${t}`;
        assert.equal(await zaplaceno(o), null);
      }
      await platba(nase);
      assert.equal(await sparuj(), 1);
      assert.equal(kam(await paruj(await platba(vyuct), vyuct)), BANKA);
      for (const o of [nase, vyuct]) assert.equal(await zaplaceno(o), PLATBA);
    });
  });

  // ── Naráz ─────────────────────────────────────────────────────

  describe('naráz', () => {
    const zamekPohybu = (t) => (tx) => tx`SELECT 1 FROM accounting_bank_transactions WHERE id = ${t} FOR UPDATE`;
    const zamekUctenky = (o) => (tx) => tx`SELECT 1 FROM receipts WHERE id = ${o.receiptId} FOR UPDATE`;

    test('dvě stažení: platba se spáruje jednou', async () => {
      const o = await dokladOOdmene();
      const t = await platba(o);
      const pocty = await soubeh(sql, zamekPohybu(t), [(s) => sparuj({}, s), (s) => sparuj({}, s)]);
      assert.deepEqual(pocty, [1, 0]);
      assert.deepEqual([(await pohyb(t)).receipt, (await uctenka(o.receiptId)).pohyb], [o.receiptId, t]);
    });

    test('dvě stažení a dvě platby téže odměny: účtenka má jednu, druhá zůstane volná', async () => {
      const o = await dokladOOdmene();
      const [t1, t2] = [await platba(o), await platba(o)];
      const pocty = await soubeh(sql, zamekUctenky(o), [(s) => sparuj({}, s), (s) => sparuj({}, s)]);
      assert.equal(pocty[0] + pocty[1], 1);
      const [a, b] = [await pohyb(t1), await pohyb(t2)];
      const plati = (await uctenka(o.receiptId)).pohyb;
      assert.ok([t1, t2].includes(plati));
      assert.deepEqual([a.receipt, b.receipt], [plati === t1 ? o.receiptId : null, plati === t2 ? o.receiptId : null]);
    });

    test('zrušení odměny a stažení: stornovaný doklad se nezaplatí, zaplacený nestornuje', async () => {
      const [prvni, druha] = [await dokladOOdmene(), await dokladOOdmene()];
      const t1 = await platba(prvni);
      assert.deepEqual(await behem(sql, (tx) => zrus(prvni, tx), [() => sparuj()]), [0]);
      assert.deepEqual(await pohyb(t1), VOLNY);
      assert.deepEqual(await uctenka(prvni.receiptId), { status: 'Storno', pohyb: null });

      const t2 = await platba(druha);
      assert.deepEqual(await behem(sql, (tx) => sparuj({}, tx), [() => zrus(druha)]), [{ chyba: 'konflikt', duvod: 'zaplacena' }]);
      assert.deepEqual(await uctenka(druha.receiptId), { status: 'Zaúčtována', pohyb: t2 });
      assert.equal((await od.odmena(druha.id)).stav, 'schvalena');
    });

    test('Zaplaceno jinak a stažení: platba se zapíše jen jednou', async () => {
      const [prvni, druha] = [await dokladOOdmene(), await dokladOOdmene()];
      const t1 = await platba(prvni);
      assert.deepEqual(await behem(sql, (tx) => jinak(prvni, tx), [() => sparuj()]), [0]);
      assert.deepEqual([await pohyb(t1), (await uctenka(prvni.receiptId)).pohyb, await zaplaceno(prvni)], [VOLNY, null, DNES]);

      await platba(druha);
      assert.deepEqual(await behem(sql, (tx) => sparuj({}, tx), [() => jinak(druha)]), [{ chyba: 'konflikt', duvod: 'uz-zaplacena' }]);
      assert.equal((await od.odmena(druha.id)).vyplaceno_dne, null);
      assert.equal(await zaplaceno(druha), PLATBA);
    });

    test('pohyb, který mezitím někdo spáruje jinam nebo rozepíše interním dokladem, stažení nechá', async () => {
      const f = await od.faktura();
      for (const [sloupec, zapis] of [
        ['invoice', (tx, id) => tx`UPDATE accounting_bank_transactions SET matched_invoice_id = ${f.id} WHERE id = ${id}`],
        ['interni', (tx, txId) => zalozInterniDoklad(tx, { txId, radky: [{ druh: 'jine', popis: 'Jiná platba', castka: '-800' }] })],
      ]) {
        const o = await dokladOOdmene();
        const t = await platba(o);
        assert.deepEqual(await behem(sql, (tx) => zapis(tx, t), [() => sparuj()]), [0], sloupec);
        const p = await pohyb(t);
        assert.ok(p[sloupec], sloupec);
        assert.equal(p.receipt, null, sloupec);
        assert.deepEqual([(await uctenka(o.receiptId)).pohyb, await zaplaceno(o)], [null, null], sloupec);
      }
    });

    test('dvě platby ručně k témuž dokladu: projde jen první', async () => {
      for (const o of [await dokladOOdmene(), await vyuctovani()]) {
        const [t1, t2] = [await platba(o), await platba(o)];
        const zamek = o.receiptId ? zamekUctenky(o) : (tx) => tx`SELECT 1 FROM accounting_invoices WHERE id = ${o.invoiceId} FOR UPDATE`;
        const odpovedi = (await behem(sql, zamek, [() => paruj(t1, o), () => paruj(t2, o)])).map(kam);
        assert.deepEqual(odpovedi, [BANKA, `${BANKA}?nesedi=${o.o.public_id}`]);
        const d = o.receiptId ? await uctenka(o.receiptId) : await faktura(o.invoiceId);
        assert.equal(d.pohyb, t1);
        assert.deepEqual(await pohyb(t2), VOLNY);
      }
    });

    test('ruční párování počká na zrušení odměny i na Zaplaceno jinak a pak neprojde', async () => {
      for (const [zapis, stavDokladu] of [[zrus, 'Storno'], [jinak, 'Nezaúčtována']]) {
        const o = await dokladOOdmene();
        const t = await platba(o);
        const [res] = await behem(sql, (tx) => zapis(o, tx), [() => paruj(t, o)]);
        assert.equal(kam(res), `${BANKA}?nesedi=${o.o.public_id}`);
        assert.deepEqual(await pohyb(t), VOLNY);
        assert.deepEqual(await uctenka(o.receiptId), { status: stavDokladu, pohyb: null });
      }
    });

    test('odpojení pohybu počká, až se Zaplaceno jinak vezme zpět, a fakturu vrátí k zaplacení', async () => {
      const o = await vyuctovani();
      assert.equal((await jinak(o)).ok, true);
      const t = await od.zaplat({ invoice_id: o.invoiceId }, { dne: PLATBA });
      const [res] = await behem(sql, (tx) => vzitPlatbuZpet(tx, { id: o.id }), [() => odpoj(t)]);
      assert.equal(kam(res), BANKA);
      assert.equal(await zaplaceno(o), null);
      assert.deepEqual(await faktura(o.invoiceId), { status: 'Nezaplacena', den: null, pohyb: null });
    });

    test('pohyb, který mezitím někdo přepojí na odměnu, se odpojí od ní', async () => {
      const [f, o] = [await od.faktura(), await dokladOOdmene()];
      const t = await platba(o);
      await paruj(t, { invoiceId: f.id });
      const prepojit = async (tx) => {
        await tx`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ${f.id}`;
        await tx`UPDATE accounting_bank_transactions SET matched_invoice_id = NULL, matched_receipt_id = ${o.receiptId} WHERE id = ${t}`;
        await tx`UPDATE receipts SET bank_tx_id = ${t} WHERE id = ${o.receiptId}`;
      };
      const [res] = await behem(sql, prepojit, [() => odpoj(t)]);
      assert.equal(kam(res), BANKA);
      // Volný pohyb, na který odměna dál ukazuje, by zaplatil dvě.
      assert.deepEqual(await pohyb(t), { ...VOLNY, kdo: ucetni.id });
      assert.deepEqual([(await uctenka(o.receiptId)).pohyb, await zaplaceno(o)], [null, null]);
    });

    test('smazání obyčejné účtenky a zrušení jejího párování se nezablokují', async () => {
      const u = await od.uctenka();
      const t = await od.pohyb({ transaction_date: PLATBA });
      await paruj(t, { receiptId: u.id });
      const drzPohyb = (tx) => tx`SELECT 1 FROM accounting_bank_transactions WHERE id = ${t} FOR UPDATE`;
      const [odpojeni, smazani] = await behem(sql, drzPohyb, [() => odpoj(t), () => spravce.post(`/ucetnictvi/uctenky/${u.id}/smazat`)]);
      assert.deepEqual([kam(odpojeni), kam(smazani)], [BANKA, '/ucetnictvi/uctenky']);
      assert.deepEqual([await pohyb(t), await od.uctenkaPodleId(u.id)], [{ ...VOLNY, kdo: ucetni.id }, undefined]);
    });

    test('ruční párování a stažení téže platby: druhé už ji najde spárovanou', async () => {
      const o = await dokladOOdmene();
      const t = await platba(o);
      const [res] = await behem(sql, (tx) => sparuj({}, tx), [() => paruj(t, o)]);
      assert.equal(kam(res), BANKA, 'pohyb už volný není, na odměnu se neodkazuje');
      assert.deepEqual([(await pohyb(t)).receipt, (await pohyb(t)).kdo], [o.receiptId, null]);
    });
  });

  test('hlášení po Stáhnout z Fio řekne, kolik odměn se zaplatilo', async () => {
    const veta = async (odmeny) => (await (await ucetni.get(`${BANKA}?fio=ok&nove=9&sparovano=0&odmeny=${odmeny}`)).text())
      .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').match(/S odměn[^.]*\./)?.[0];
    assert.equal(await veta(0), undefined);
    assert.equal(await veta(1), 'S odměnou pletařce se spárovala 1 platba.');
    assert.equal(await veta(3), 'S odměnami pletařkám se spárovaly 3 platby.');
    assert.equal(await veta(5), 'S odměnami pletařkám se spárovalo 5 plateb.');
    assert.equal(await veta('<b>'), undefined);
  });
});
