// Interní doklady (src/interni-doklady.js): výběr dobírek do výplaty
// Zásilkovny, automat po stažení z Fio, ruční doklad, zrušení, doručení
// dobírek ve sledování zásilek a stránky proti běžícímu serveru. Zrušení
// zapíše značku matched_by (kdo zrušil) a dodatečné párování po stažení
// z Fio uvolněný pohyb podle VS nespáruje, ani po zrušení skriptem bez
// uživatele (sparujNezlikvidovane v src/banka.js).
//
// Scénář výplat je přesně ten z produkce (30. 11. – 16. 12. 2026), jen
// posunutý do roku 2041, ať se nepotká s jinými daty v testovací databázi.
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test --test-concurrency=1 test/interni-doklady.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  ChybaDokladu, castkaPohybu, druhPohybu, navrhVyplatyZasilkovny, vyberDobirky,
  zalozInterniDoklad, zpracujVyplatyZasilkovny, zrusInterniDoklad,
} from '../src/interni-doklady.js';
import { navrhLikvidace, pohybyKDokladu } from '../src/zpetna-likvidace.js';
import { sparujNezlikvidovane } from '../src/banka.js';
import { najdiDobirkyKDoruceni, tikSledovaniZasilek } from '../src/sledovani-zasilek.js';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

const OD = '2041-01-01';
const ZASILKOVNA = { counterparty_name: 'ZASILKOVNA S.R.O.', counterparty_account: '2534330118/2600' };

describe('bez databáze', () => {
  test('dobírky do výplaty: nejkratší začátek seznamu, který dá přesně cíl', () => {
    const k = [589, 660, 499, 628, 598, 1273].map((castka, i) => ({ id: i, castka }));
    assert.deepEqual(vyberDobirky(k, 589).map(x => x.id), [0]);
    assert.deepEqual(vyberDobirky(k.slice(2), 2998).map(x => x.id), [2, 3, 4, 5]);
    assert.equal(vyberDobirky(k, 600), null, 'cíl se přeskočí');
    assert.equal(vyberDobirky(k, 1088), null, 'dobírky se nepřeskakují (589 + 499 by sedělo)');
    assert.equal(vyberDobirky(k, 99999), null, 'seznam dojde');
    assert.equal(vyberDobirky([], 100), null);
    assert.equal(vyberDobirky(k, 0), null);
    assert.deepEqual(vyberDobirky([{ castka: 0.1 }, { castka: 0.2 }], 0.3).length, 2, 'haléře bez chyby plovoucí čárky');
  });

  test('druh pohybu podle protistrany a znaménko částky', () => {
    assert.equal(druhPohybu(ZASILKOVNA), 'zasilkovna');
    assert.equal(druhPohybu({ counterparty_name: 'Zásilkovna s.r.o.' }), 'zasilkovna');
    assert.equal(druhPohybu({ counterparty_account: '2534330118/2600' }), 'zasilkovna');
    assert.equal(druhPohybu({ counterparty_name: 'STRIPE TECHNOLOGY EU' }), 'stripe');
    assert.equal(druhPohybu({ counterparty_name: '', message: 'STRIPE' }), 'stripe');
    assert.equal(druhPohybu({ counterparty_name: 'Firma s.r.o.' }), 'jine');
    assert.equal(castkaPohybu({ type: 'credit', amount: '10.50' }), 10.5);
    assert.equal(castkaPohybu({ type: 'debit', amount: '10.50' }), -10.5);
  });
});

describe('v databázi', { skip: PRESKOCIT }, () => {
  let sql;
  const r = crypto.randomBytes(4).toString('hex');
  const cislo = () => String(6_000_000_000 + crypto.randomInt(0, 999_999_999));
  let shopId, ucetId;
  const ids = { faktury: [], objednavky: [] };

  const objednavkaSFakturou = async ({ castka, doruceno, platba = 'Dobírka', stav = 'Nezaplacena', typ = 'issued', status = 'Vyřízena', tracking = '' }) => {
    const oid = `idk-o-${r}-${ids.objednavky.length}`;
    await sql`INSERT INTO shop_orders ${sql({
      id: oid, shop_id: shopId, order_number: `41${crypto.randomInt(1e6, 9e6)}`, status, payment_method: platba,
      total_price: castka, doruceno_at: doruceno ? `${doruceno}T12:00:00+01:00` : null, tracking_number: tracking,
    })}`;
    ids.objednavky.push(oid);
    const fid = `idk-${r}-${ids.faktury.length}`;
    await sql`INSERT INTO accounting_invoices ${sql({
      id: fid, type: typ, status: stav, number: `9941${crypto.randomInt(1e5, 9e5)}`, order_id: oid, shop_id: shopId,
      issue_date: '2041-11-01', due_date: '2041-11-15', amount: castka, vat_amount: 0, total_amount: castka,
      currency: 'CZK', client_name: `Zákazník ${r}`,
    })}`;
    ids.faktury.push(fid);
    return { oid, fid };
  };
  const fakturaZasilkovny = async (castka, prepis = {}) => {
    const fid = `idk-z-${r}-${ids.faktury.length}`;
    const c = cislo();
    await sql`INSERT INTO accounting_invoices ${sql({
      id: fid, type: 'received', status: 'Nezaplacena', number: c, supplier_number: c, supplier: 'Zásilkovna s.r.o.',
      supplier_ico: '28408306', issue_date: '2041-11-22', due_date: '2041-11-30',
      amount: castka, vat_amount: 0, total_amount: castka, currency: 'CZK', ...prepis,
    })}`;
    ids.faktury.push(fid);
    return { fid, vs: c };
  };
  const faktura = async (prepis) => {
    const fid = `idk-f-${r}-${ids.faktury.length}`;
    await sql`INSERT INTO accounting_invoices ${sql({
      id: fid, type: 'issued', status: 'Nezaplacena', number: `9942${crypto.randomInt(1e5, 9e5)}`, issue_date: '2041-11-01',
      due_date: '2041-11-15', amount: 100, vat_amount: 0, total_amount: 100, currency: 'CZK', client_name: `Klient ${r}`, ...prepis,
    })}`;
    ids.faktury.push(fid);
    return fid;
  };
  const pohyb = async (prepis) => (await sql`INSERT INTO accounting_bank_transactions ${sql({
    bank_account_id: ucetId, type: 'credit', currency: 'CZK', message: `idk ${r}`, ...prepis,
  })} RETURNING id`)[0].id;
  const stav = async (fid) => (await sql`
    SELECT status, paid_date::text AS paid_date, bank_transaction_id FROM accounting_invoices WHERE id = ${fid}`)[0];
  const dokladPohybu = async (txId) => (await sql`
    SELECT d.* FROM interni_doklady d JOIN accounting_bank_transactions t ON t.matched_interni_doklad_id = d.id
     WHERE t.id = ${txId}`)[0];
  const radky = async (dokladId) => sql`
    SELECT druh, invoice_id, castka::text AS castka, zaplatil, platny FROM interni_doklady_radky WHERE doklad_id = ${dokladId} ORDER BY poradi`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [{ id: shopId }] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`idk-${r}`}, 'Test IDK', 'https://example.invalid', TRUE) RETURNING id`;
    [{ id: ucetId }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Test IDK ${r}`}, 'Fio banka', ${`8${cislo().slice(1)}/2010`}, 'CZK') RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`UPDATE accounting_bank_transactions SET matched_interni_doklad_id = NULL WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM interni_doklady WHERE bank_transaction_id IN (SELECT id FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId})`;
    await sql`DELETE FROM interni_rady WHERE rok = 41`;
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM invoice_reminders WHERE invoice_id = ANY(${ids.faktury})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM notification_log WHERE event_key = ANY(${ids.objednavky})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${ids.objednavky})`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetId}`;
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    await sql.end();
  });

  test('výplaty Zásilkovny z produkce: pět dokladů, zápočet jen v první výplatě s číslem faktury', async () => {
    const d = {};
    for (const [k, castka, den] of [
      ['A', 589, '2041-11-20'], ['B', 660, '2041-11-26'], ['C', 499, '2041-12-02'], ['D', 628, '2041-12-05'],
      ['E', 598, '2041-12-05'], ['F', 1273, '2041-12-06'], ['G', 3019, '2041-12-07'], ['H', 2049, '2041-12-08'],
      ['I', 2969, '2041-12-11'], ['J', 528, '2041-12-11'],
    ]) d[k] = await objednavkaSFakturou({ castka, doruceno: den });
    // Faktura A už byla ručně zaplacená: dostane jen pohyb.
    await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = '2041-11-30' WHERE id = ${d.A.fid}`;
    const z1 = await fakturaZasilkovny(236.29);
    const z2 = await fakturaZasilkovny(130.85);
    const z3 = await fakturaZasilkovny(1112.75);
    const z4 = await fakturaZasilkovny(1163.90);
    const tx = {};
    tx[1] = await pohyb({ ...ZASILKOVNA, amount: 352.71, transaction_date: '2041-11-30', variable_symbol: z1.vs, specific_symbol: '5' });
    tx[2] = await pohyb({ ...ZASILKOVNA, amount: 529.15, transaction_date: '2041-12-04', variable_symbol: z2.vs, specific_symbol: '4' });
    tx[3] = await pohyb({ ...ZASILKOVNA, amount: 1885.25, transaction_date: '2041-12-14', variable_symbol: z3.vs, specific_symbol: '5' });
    tx[4] = await pohyb({ ...ZASILKOVNA, amount: 1855.10, transaction_date: '2041-12-15', variable_symbol: z4.vs, specific_symbol: '1' });
    tx[5] = await pohyb({ ...ZASILKOVNA, amount: 2049.00, transaction_date: '2041-12-16', variable_symbol: z4.vs, specific_symbol: '2' });

    const v = await zpracujVyplatyZasilkovny(sql, { od: OD });
    assert.equal(v.zalozeno.length, 5, JSON.stringify(v));
    assert.equal(v.ceka, null);
    for (const c of v.zalozeno) assert.match(c, /^ID41-\d{4}$/);

    const ocekavane = {
      1: [[d.A.fid, '589.00'], [z1.fid, '-236.29']],
      2: [[d.B.fid, '660.00'], [z2.fid, '-130.85']],
      3: [[d.C.fid, '499.00'], [d.D.fid, '628.00'], [d.E.fid, '598.00'], [d.F.fid, '1273.00'], [z3.fid, '-1112.75']],
      4: [[d.G.fid, '3019.00'], [z4.fid, '-1163.90']],
      5: [[d.H.fid, '2049.00']],
    };
    for (const [i, cekane] of Object.entries(ocekavane)) {
      const doklad = await dokladPohybu(tx[i]);
      assert.ok(doklad, `pohyb ${i} má doklad`);
      assert.equal(doklad.druh, 'zasilkovna');
      assert.equal(doklad.automaticky, true);
      assert.deepEqual((await radky(doklad.id)).map(x => [x.invoice_id, x.castka]), cekane, `výplata ${i}`);
    }
    // Nezaplacené se zaplatí ke dni výplaty, zaplacená A jen dostane pohyb.
    assert.deepEqual(await stav(d.C.fid), { status: 'Zaplacena', paid_date: '2041-12-14', bank_transaction_id: tx[3] });
    assert.deepEqual(await stav(z3.fid), { status: 'Zaplacena', paid_date: '2041-12-14', bank_transaction_id: tx[3] });
    assert.deepEqual(await stav(d.A.fid), { status: 'Zaplacena', paid_date: '2041-11-30', bank_transaction_id: tx[1] });
    assert.equal((await radky((await dokladPohybu(tx[1])).id))[0].zaplatil, false);
    // I a J čekají na výplatu 18. 12.
    assert.equal((await stav(d.I.fid)).status, 'Nezaplacena');
    // Druhé kolo nic nového.
    assert.deepEqual(await zpracujVyplatyZasilkovny(sql, { od: OD }), { zalozeno: [], ceka: null });

    // Zpětná likvidace pohyb s interním dokladem nenabízí.
    const { pary, nejasne } = await navrhLikvidace(sql, { od: OD });
    const moje = new Set(Object.values(tx));
    assert.ok(![...pary, ...nejasne].some(p => moje.has(p.pohyb.id)));

    // Výplata, která nesedí, zastaví pozdější; ruční doklad ji uvolní.
    const tx100 = await pohyb({ ...ZASILKOVNA, amount: 100, transaction_date: '2041-12-17', variable_symbol: z4.vs });
    const tx3497 = await pohyb({ ...ZASILKOVNA, amount: 3497, transaction_date: '2041-12-21', variable_symbol: z4.vs, specific_symbol: '5' });
    const blok = await zpracujVyplatyZasilkovny(sql, { od: OD });
    assert.deepEqual(blok, { zalozeno: [], ceka: { txId: tx100, duvod: 'nesedi' } });
    const navrh = await navrhVyplatyZasilkovny(sql, { ...ZASILKOVNA, id: tx3497, type: 'credit', amount: 3497, currency: 'CZK', variable_symbol: z4.vs, datum: '2041-12-21' }, { od: OD });
    assert.equal(navrh.zapocet, 0, 'faktura 4 už je odečtená');
    assert.deepEqual(navrh.radky, [{ invoiceId: d.I.fid }, { invoiceId: d.J.fid }]);

    await zalozInterniDoklad(sql, { txId: tx100, radky: [{ druh: 'jine', popis: 'Náhrada za poškozenou zásilku', castka: '100' }] });
    const dal = await zpracujVyplatyZasilkovny(sql, { od: OD });
    assert.equal(dal.zalozeno.length, 1);
    assert.deepEqual((await stav(d.J.fid)).paid_date, '2041-12-21');

    // Zrušení vrátí faktury, které doklad zaplatil, a automat ho znovu nezaloží.
    const zruseny = await dokladPohybu(tx3497);
    assert.deepEqual(await zrusInterniDoklad(sql, { id: zruseny.id }), { zrusen: true });
    assert.deepEqual(await stav(d.I.fid), { status: 'Nezaplacena', paid_date: null, bank_transaction_id: null });
    const [t3497] = await sql`SELECT matched_interni_doklad_id FROM accounting_bank_transactions WHERE id = ${tx3497}`;
    assert.equal(t3497.matched_interni_doklad_id, null);
    assert.ok((await radky(zruseny.id)).every(x => !x.platny));
    assert.deepEqual(await zpracujVyplatyZasilkovny(sql, { od: OD }), { zalozeno: [], ceka: { txId: tx3497, duvod: 'zruseny' } });
    assert.deepEqual(await zrusInterniDoklad(sql, { id: zruseny.id }), { zrusen: false }, 'podruhé nic');
    // Ručně ho založit jde znovu.
    await zalozInterniDoklad(sql, { txId: tx3497, radky: navrh.radky });
    assert.equal((await stav(d.I.fid)).status, 'Zaplacena');
  });

  test('výplata bez faktury Zásilkovny v One SEIL čeká', async () => {
    // Samostatný den po všech ostatních, ať ho předchozí test neblokuje.
    const v = await navrhVyplatyZasilkovny(sql, { ...ZASILKOVNA, type: 'credit', amount: 500, currency: 'CZK', variable_symbol: cislo(), datum: '2041-12-30' }, { od: OD });
    assert.equal(v.duvod, 'chybi-faktura');
    const bezVs = await navrhVyplatyZasilkovny(sql, { ...ZASILKOVNA, type: 'credit', amount: 500, currency: 'CZK', variable_symbol: '', datum: '2041-12-30' }, { od: OD });
    assert.equal(bezVs.duvod, 'bez-vs');
    const cizi = await navrhVyplatyZasilkovny(sql, { counterparty_name: 'Firma', type: 'credit', amount: 500, datum: '2041-12-30' }, { od: OD });
    assert.equal(cizi.duvod, 'neni-zasilkovna');
  });

  test('ruční doklad Stripe: faktury, poplatek, kontroly', async () => {
    const s1 = await faktura({ total_amount: 200 });
    const s2 = await faktura({ total_amount: 190, status: 'Po splatnosti' });
    const tx = await pohyb({ counterparty_name: 'STRIPE TECHNOLOGY EU', counterparty_account: '2533960302/2600', amount: 381.5, transaction_date: '2041-12-04', variable_symbol: '0' });

    // Součet nesedí: chyba s rozdílem, nic se nezapíše.
    await assert.rejects(
      zalozInterniDoklad(sql, { txId: tx, radky: [{ invoiceId: s1 }, { invoiceId: s2 }] }),
      (e) => e instanceof ChybaDokladu && e.kod === 'nesedi' && e.data.rozdil === '-8.50');
    assert.equal((await stav(s1)).status, 'Nezaplacena');

    // Částku řádku s fakturou určuje faktura, ne formulář.
    const d = await zalozInterniDoklad(sql, {
      txId: tx, popis: 'Výplata Stripe', uzivatelId: null,
      radky: [{ invoiceId: s1, castka: '999' }, { invoiceId: s2 }, { druh: 'poplatek', popis: 'Poplatky Stripe', castka: '-8,50' }],
    });
    assert.match(d.cislo, /^ID41-\d{4}$/);
    const [doklad] = await sql`SELECT druh, castka::text AS castka, automaticky FROM interni_doklady WHERE id = ${d.id}`;
    assert.deepEqual(doklad, { druh: 'stripe', castka: '381.50', automaticky: false });
    assert.deepEqual((await radky(d.id)).map(x => [x.druh, x.castka]), [['vydana', '200.00'], ['vydana', '190.00'], ['poplatek', '-8.50']]);
    assert.deepEqual(await stav(s2), { status: 'Zaplacena', paid_date: '2041-12-04', bank_transaction_id: tx });

    // Pohyb už je zlikvidovaný, faktura už je v dokladu.
    await assert.rejects(zalozInterniDoklad(sql, { txId: tx, radky: [{ druh: 'jine', popis: 'x', castka: '381.5' }] }), (e) => e.kod === 'zlikvidovany');
    const tx2 = await pohyb({ counterparty_name: 'STRIPE TECHNOLOGY EU', amount: 200, transaction_date: '2041-12-05' });
    await assert.rejects(zalozInterniDoklad(sql, { txId: tx2, radky: [{ invoiceId: s1 }] }), (e) => e.kod === 'faktura-zlikvidovana');
    // Zálohovka ne, prázdný a nesmyslný řádek ne, stejná faktura dvakrát ne.
    const zf = await faktura({ type: 'proforma', total_amount: 200 });
    await assert.rejects(zalozInterniDoklad(sql, { txId: tx2, radky: [{ invoiceId: zf }] }), (e) => e.kod === 'druh-faktury');
    await assert.rejects(zalozInterniDoklad(sql, { txId: tx2, radky: [] }), (e) => e.kod === 'prazdny');
    await assert.rejects(zalozInterniDoklad(sql, { txId: tx2, radky: [{ druh: 'poplatek', popis: '', castka: '5' }] }), (e) => e.kod === 'radek');
    const s3 = await faktura({ total_amount: 100 });
    await assert.rejects(zalozInterniDoklad(sql, { txId: tx2, radky: [{ invoiceId: s3 }, { invoiceId: s3 }] }), (e) => e.kod === 'dvakrat');
    // Výdaj: součet řádků je záporný.
    const vydaj = await pohyb({ type: 'debit', counterparty_name: 'Firma', amount: 50, transaction_date: '2041-12-06' });
    const dv = await zalozInterniDoklad(sql, { txId: vydaj, radky: [{ druh: 'jine', popis: 'Vratka', castka: '-50' }] });
    const [{ castka }] = await sql`SELECT castka::text FROM interni_doklady WHERE id = ${dv.id}`;
    assert.equal(castka, '-50.00');
  });

  test('zrušení zapíše značku: dodatečné párování pohyb podle VS nespáruje, ani bez uživatele; ručně zlikvidovat jde', async () => {
    const [u] = await sql`INSERT INTO users (email, password_hash, is_active) VALUES (${`idk-${r}@example.invalid`}, 'x', TRUE) RETURNING id`;
    try {
      // Platby zákazníků s VS vydaných faktur, které někdo omylem zlikvidoval
      // interním dokladem; pohyby jako ze stažení z Fio (external_id, bez importu).
      const platba = async (i, castka) => {
        const f = await faktura({ total_amount: castka });
        const [{ number }] = await sql`SELECT number FROM accounting_invoices WHERE id = ${f}`;
        const tx = await pohyb({ counterparty_name: `Zákazník ${r}`, amount: castka, transaction_date: '2041-12-20', variable_symbol: number, external_id: `idk-${r}-vs-${i}` });
        return { f, tx };
      };
      const omylem = async ({ tx }, castka, uzivatelId = null) => zalozInterniDoklad(sql, { txId: tx, radky: [{ druh: 'jine', popis: 'Omyl', castka: String(castka) }], uzivatelId });
      const pohybRadek = async (tx) => (await sql`SELECT matched_interni_doklad_id, matched_at, matched_by FROM accounting_bank_transactions WHERE id = ${tx}`)[0];

      const sClovekem = await platba(1, 250);
      const d1 = await omylem(sClovekem, 250, u.id);
      assert.deepEqual(await zrusInterniDoklad(sql, { id: d1.id, uzivatelId: u.id }), { zrusen: true });
      assert.deepEqual(await pohybRadek(sClovekem.tx), { matched_interni_doklad_id: null, matched_at: null, matched_by: u.id }, 'značka: kdo doklad zrušil');

      // Skript bez uživatele: značku nemá komu zapsat, pohyb pohlídá zrušený doklad.
      const skriptem = await platba(2, 260);
      const d2 = await omylem(skriptem, 260);
      await zrusInterniDoklad(sql, { id: d2.id });
      assert.equal((await pohybRadek(skriptem.tx)).matched_by, null);

      // Kontrola: pohyb bez interního dokladu dodatečné párování spáruje.
      const bezDokladu = await platba(3, 270);

      await sparujNezlikvidovane(sql);
      assert.equal((await stav(sClovekem.f)).status, 'Nezaplacena', 'se značkou se nespáruje');
      assert.equal((await stav(skriptem.f)).status, 'Nezaplacena', 'bez značky hlídá zrušený doklad');
      assert.deepEqual(await stav(bezDokladu.f), { status: 'Zaplacena', paid_date: '2041-12-20', bank_transaction_id: bezDokladu.tx });

      // Zpětná likvidace oba nabídne jen nezaškrtnuté s varováním, okno Zlikvidovat bankou je nabízí.
      const { pary } = await navrhLikvidace(sql, { od: OD });
      for (const x of [sClovekem, skriptem]) {
        const par = pary.find(n => n.pohyb.id === x.tx);
        assert.equal(par?.doklad.id, x.f);
        assert.equal(par.zaskrtnout, false);
        assert.deepEqual(par.varovani, ['Interní doklad k této platbě někdo zrušil.']);
        const [dok] = await sql`SELECT i.*, NULL AS order_number FROM accounting_invoices i WHERE id = ${x.f}`;
        assert.ok((await pohybyKDokladu(sql, { doklad: dok, limit: 500 })).some(t => t.id === x.tx), 'okno Zlikvidovat bankou');
      }

      // Ručně zlikvidovat jde dál: nový interní doklad s fakturou značku přepíše.
      const novy = await zalozInterniDoklad(sql, { txId: sClovekem.tx, radky: [{ invoiceId: sClovekem.f }], uzivatelId: u.id });
      assert.equal((await stav(sClovekem.f)).status, 'Zaplacena');
      const po = await pohybRadek(sClovekem.tx);
      assert.deepEqual([po.matched_interni_doklad_id, po.matched_by], [novy.id, u.id]);
    } finally {
      await sql`DELETE FROM users WHERE id = ${u.id}`;
    }
  });

  test('sledování zásilek: vyřízená dobírka dostane den doručení, vrácená push jednou', async () => {
    const now = new Date();
    const dorucena = await objednavkaSFakturou({ castka: 300, tracking: `Z41${crypto.randomInt(1e7, 9e7)}` });
    const vracena = await objednavkaSFakturou({ castka: 400, tracking: `Z42${crypto.randomInt(1e7, 9e7)}` });
    const prevod = await objednavkaSFakturou({ castka: 500, platba: 'Bankovní převod', tracking: `Z43${crypto.randomInt(1e7, 9e7)}` });
    const moje = new Set([dorucena.oid, vracena.oid, prevod.oid]);
    const kDoruceni = (await najdiDobirkyKDoruceni(sql, { now, davka: 1000 })).filter(o => moje.has(o.id)).map(o => o.id).sort();
    assert.deepEqual(kDoruceni, [dorucena.oid, vracena.oid].sort(), 'převod se na doručení nesleduje');

    const [{ tracking_number: tDor }] = await sql`SELECT tracking_number FROM shop_orders WHERE id = ${dorucena.oid}`;
    const okamzik = new Date('2041-12-08T06:10:29Z');
    const pushe = [];
    const tik = () => tikSledovaniZasilek(null, {
      sql, now,
      nactiStav: async (c) => (c === tDor
        ? { codeText: 'delivered', statusText: 'Doručena', dateTime: okamzik, isReturning: false }
        : { codeText: 'posted back', statusText: 'Vrací se', dateTime: now, isReturning: true }),
      vyrid: async () => ({ vysledek: 'nic' }),
      notify: async (p) => { pushe.push(p); },
    });
    await tik();
    const [o] = await sql`SELECT doruceno_at, packet_status FROM shop_orders WHERE id = ${dorucena.oid}`;
    assert.equal(o.doruceno_at.toISOString(), okamzik.toISOString());
    assert.equal(o.packet_status, 'delivered');
    assert.equal(pushe.filter(p => /vrací/i.test(p.title)).length, 1);
    // Další kolo (po intervalu) už doručenou nesleduje a push o vrácené neopakuje.
    await sql`UPDATE shop_orders SET packet_checked_at = NULL WHERE id = ANY(${[dorucena.oid, vracena.oid]})`;
    await tik();
    assert.equal(pushe.length, 1);
    assert.ok(!(await najdiDobirkyKDoruceni(sql, { now, davka: 1000 })).some(x => x.id === dorucena.oid));
  });
});

describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql, req, uzivatel, sid, ucetId, shopId;
  const faktury = [];
  const objednavky = [];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`idks-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    const p = await prihlas(sql, uzivatel.id);
    sid = p.sid;
    req = pozadavky(p.cookie);
    [{ id: ucetId }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Test IDKS ${r}`}, 'Fio banka', ${`77${crypto.randomInt(1e7, 9e7)}/2010`}, 'CZK') RETURNING id`;
    [{ id: shopId }] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`idks-${r}`}, 'Test IDKS', 'https://example.invalid', TRUE) RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`UPDATE accounting_bank_transactions SET matched_interni_doklad_id = NULL WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM interni_doklady WHERE bank_transaction_id IN (SELECT id FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId})`;
    await sql`DELETE FROM interni_rady WHERE rok = 42`;
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetId}`;
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('výplata Zásilkovny: návrh na stránce, uložení, detail, Banka, faktura, zrušení', async () => {
    const oid = `idks-o-${r}`;
    await sql`INSERT INTO shop_orders ${sql({ id: oid, shop_id: shopId, order_number: `42${crypto.randomInt(1e6, 9e6)}`, status: 'Vyřízena', payment_method: 'Dobírka', total_price: 700, doruceno_at: '2042-03-02T10:00:00+01:00' })}`;
    objednavky.push(oid);
    const fid = `idks-${r}`;
    await sql`INSERT INTO accounting_invoices ${sql({ id: fid, type: 'issued', status: 'Po splatnosti', number: `9943${crypto.randomInt(1e5, 9e5)}`, order_id: oid, shop_id: shopId, issue_date: '2042-03-01', due_date: '2042-03-02', amount: 700, vat_amount: 0, total_amount: 700, currency: 'CZK', client_name: `Zákazník ${r}` })}`;
    faktury.push(fid);
    const vs = String(6_100_000_000 + crypto.randomInt(0, 99_999_999));
    const zid = `idks-z-${r}`;
    await sql`INSERT INTO accounting_invoices ${sql({ id: zid, type: 'received', status: 'Nezaplacena', number: vs, supplier_number: vs, supplier: 'Zásilkovna s.r.o.', supplier_ico: '28408306', issue_date: '2042-03-08', due_date: '2042-03-16', amount: 100, vat_amount: 0, total_amount: 100, currency: 'CZK' })}`;
    faktury.push(zid);
    const [t] = await sql`INSERT INTO accounting_bank_transactions ${sql({ bank_account_id: ucetId, type: 'credit', amount: 600, currency: 'CZK', transaction_date: '2042-03-09', variable_symbol: vs, ...ZASILKOVNA, message: `idks ${r}` })} RETURNING id, public_id`;

    const novy = await req.get(`/ucetnictvi/interni-doklady/novy?pohyb=${t.public_id}`);
    assert.equal(novy.status, 200);
    const html = await novy.text();
    assert.match(html, /data-navrh="sedi"/);
    assert.ok(html.includes(fid) && html.includes(zid), 'návrh nese obě faktury');

    // Nesedí: zpátky na formulář s chybou a rozdílem.
    const spatne = await req.post('/ucetnictvi/interni-doklady', { pohyb: t.public_id, radky: JSON.stringify([{ invoiceId: fid }]) });
    assert.equal(spatne.status, 302);
    assert.match(spatne.headers.get('location'), /\/ucetnictvi\/interni-doklady\/novy\?pohyb=[0-9a-f]{32}&chyba=nesedi&rozdil=-100.00/);
    const sChybou = await (await req.get(spatne.headers.get('location'))).text();
    assert.match(sChybou, /data-chyba/);

    const ok = await req.post('/ucetnictvi/interni-doklady', { pohyb: t.public_id, popis: 'Test', radky: JSON.stringify([{ invoiceId: fid }, { invoiceId: zid }]) });
    assert.equal(ok.status, 302);
    const kam = ok.headers.get('location');
    assert.match(kam, /^\/ucetnictvi\/interni-doklady\/[0-9a-f]{32}\?ulozeno=1$/);
    const [doklad] = await sql`SELECT id, public_id, cislo FROM interni_doklady WHERE bank_transaction_id = ${t.id} AND zrusen_at IS NULL`;
    assert.match(doklad.cislo, /^ID42-\d{4}$/);

    const detail = await (await req.get(kam)).text();
    assert.ok(detail.includes(doklad.cislo));
    assert.match(detail, /data-radek="vydana"/);
    assert.match(detail, /data-radek="prijata"/);
    // Stará číselná adresa vede na veřejnou.
    const stara = await req.get(`/ucetnictvi/interni-doklady/${doklad.id}`);
    assert.equal(stara.status, 302);
    assert.equal(stara.headers.get('location'), `/ucetnictvi/interni-doklady/${doklad.public_id}`);

    const seznam = await (await req.get('/ucetnictvi/interni-doklady')).text();
    assert.ok(seznam.includes(doklad.cislo));
    const banka = await (await req.get(`/ucetnictvi/banka?ucet=${ucetId}`)).text();
    assert.ok(banka.includes(doklad.cislo), 'Banka ukazuje číslo dokladu ve sloupci Zlikvidováno');
    assert.ok(banka.includes(`/ucetnictvi/interni-doklady/${doklad.public_id}`));

    const [{ public_id: fPub }] = await sql`SELECT public_id FROM accounting_invoices WHERE id = ${fid}`;
    const fakturaHtml = await (await req.get(`/ucetnictvi/vydane-faktury/${fPub}`)).text();
    assert.match(fakturaHtml, /data-interni-doklad-faktury/);
    assert.ok(!/data-sparovany-pohyb/.test(fakturaHtml), 'karta pohybu se nezdvojí');
    assert.ok(!/data-likvidovat-bankou/.test(fakturaHtml));
    const [{ public_id: zPub }] = await sql`SELECT public_id FROM accounting_invoices WHERE id = ${zid}`;
    assert.match(await (await req.get(`/ucetnictvi/prijate-faktury/${zPub}`)).text(), /data-interni-doklad-faktury/);

    // Zrušit párování v Bance vede na doklad, nic neruší.
    const zp = await req.post(`/ucetnictvi/banka/${t.id}/zrusit-parovani`, {});
    assert.equal(zp.status, 302);
    assert.equal(zp.headers.get('location'), `/ucetnictvi/interni-doklady/${doklad.public_id}`);
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${fid}`)[0].status, 'Zaplacena');

    // Formulář k už zlikvidovanému pohybu vede na jeho doklad.
    const znovu = await req.get(`/ucetnictvi/interni-doklady/novy?pohyb=${t.public_id}`);
    assert.equal(znovu.status, 302);

    const zr = await req.post(`/ucetnictvi/interni-doklady/${doklad.public_id}/zrusit`, {});
    assert.equal(zr.status, 302);
    const poZruseni = await (await req.get(`/ucetnictvi/interni-doklady/${doklad.public_id}`)).text();
    assert.match(poZruseni, /data-zruseny/);
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${fid}`)[0].status, 'Nezaplacena');
    const bankaPo = await (await req.get(`/ucetnictvi/banka?ucet=${ucetId}`)).text();
    assert.match(bankaPo, new RegExp(`data-interni-doklad="${t.id}"`), 'pohyb je znovu k likvidaci');
  });

  test('neznámý pohyb a doklad: 404', async () => {
    assert.equal((await req.get('/ucetnictvi/interni-doklady/novy?pohyb=0123456789abcdef0123456789abcdef')).status, 404);
    assert.equal((await req.get('/ucetnictvi/interni-doklady/0123456789abcdef0123456789abcdef')).status, 404);
  });

  test('bez práva Banky: interní doklady nejdou otevřít ani v menu', async () => {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`idks-bez-${r}@example.invalid`}, 'x', TRUE, FALSE) RETURNING id`;
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, 'ucetnictvi.banka', FALSE), (${u.id}, 'ucetnictvi.vydane-faktury', TRUE)`;
    const p = await prihlas(sql, u.id);
    try {
      const bez = pozadavky(p.cookie);
      for (const cesta of ['/ucetnictvi/interni-doklady', '/ucetnictvi/interni-doklady/novy?pohyb=1']) {
        assert.equal((await bez.get(cesta)).status, 403, cesta);
      }
      assert.equal((await bez.post('/ucetnictvi/interni-doklady', { pohyb: '1', radky: '[]' })).status, 403);
      const menu = await (await bez.get('/ucetnictvi/vydane-faktury')).text();
      assert.ok(menu.includes('href="/ucetnictvi/vydane-faktury"'), 'menu se vykreslilo');
      assert.ok(!menu.includes('href="/ucetnictvi/interni-doklady"'));
    } finally {
      await sql`DELETE FROM session WHERE sid = ${p.sid}`;
      await sql`DELETE FROM user_access WHERE user_id = ${u.id}`;
      await sql`DELETE FROM users WHERE id = ${u.id}`;
    }
  });
});
