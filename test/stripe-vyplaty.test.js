// Výplaty Stripe interním dokladem (src/stripe-vyplaty.js, migrace 098).
//
// Bez databáze: rozpis výplaty, měsíce poplatků, klíče z env.
// V databázi (rok 2044): automat s falešným API Stripe podle výplaty Dílny
// ze 4. 12. 2026 (platby z listopadu i prosince, Radar strhnutý den po dni
// v popisu, Climate), úhrada měsíčních faktur za poplatky po víc výplatách,
// čekání, dvě stejné výplaty, vratka, zrušení dokladu.
// Proti serveru (TEST_BASE_URL, rok 2045): formulář bez klíče, detail
// dokladu s výplatou a faktura za poplatky. S TEST_STRIPE_BASE_URL navíc
// formulář s rozpisem z falešného Stripe: druhý server spuštěný s
//   STRIPE_API_URL=http://127.0.0.1:<TEST_STRIPE_FAKE_PORT>/v1/
//   STRIPE_READ_KEY_STRIPETESTFORM=rk_live_formular1

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import {
  cisloObjednavky, mesicRadaru, mesicStripe, navrhVyplatyStripe, predponaFaktury, rozpisVyplaty,
  uctyStripe, uhradFakturyPoplatku, zpracujVyplatyStripe,
} from '../src/stripe-vyplaty.js';
import { zalozInterniDoklad, zrusInterniDoklad } from '../src/interni-doklady.js';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

const epoch = (iso) => Math.floor(Date.parse(iso) / 1000);
let citac = 0;
/** Transakce zůstatku jako z API Stripe (částky v haléřích). */
function bt(type, { amount, fee = 0, created, description = null, objednavka = null, obchod = null, metadataKlic = 'dv_orderNumber' }) {
  const id = `txn_${++citac}`;
  const source = (type === 'charge' || type === 'payment')
    ? { id: `ch_${citac}`, metadata: {}, payment_intent: { id: `pi_${citac}`, metadata: { ...(objednavka ? { [metadataKlic]: objednavka } : {}), ...(obchod ? { obchod } : {}) } } }
    : `src_${citac}`;
  return { id, type, amount, fee, net: amount - fee, currency: 'czk', created: epoch(created), description, source };
}

/** Výplata Dílny ze 4. 12. 2026 posunutá do roku 2044 (platby A1–A3). */
function transakceVyplatyA(cisla, obchod) {
  return [
    bt('payout', { amount: -175049, created: '2044-12-03T08:00:00Z' }),
    bt('stripe_fee', { amount: -560, created: '2044-12-02T05:00:00Z', description: 'Radar (2044-12-01): Standard' }),
    bt('contribution', { amount: -450, created: '2044-12-01T12:00:00Z', description: 'Climate contribution' }),
    bt('charge', { amount: 45000, fee: 1325, created: '2044-12-01T12:00:00Z', objednavka: cisla[2], obchod }),
    bt('stripe_fee', { amount: -140, created: '2044-12-01T05:00:00Z', description: 'Radar (2044-11-30): Standard' }),
    bt('contribution', { amount: -1043, created: '2044-11-30T10:00:00Z', description: 'Climate contribution' }),
    bt('charge', { amount: 104300, fee: 2215, created: '2044-11-30T10:00:00Z', objednavka: cisla[1], obchod }),
    bt('stripe_fee', { amount: -140, created: '2044-11-28T05:00:00Z', description: 'Radar (2044-11-27): Standard' }),
    bt('contribution', { amount: -331, created: '2044-11-27T12:00:00Z', description: 'Climate contribution' }),
    bt('charge', { amount: 33100, fee: 1147, created: '2044-11-27T12:00:00Z', objednavka: cisla[0], obchod }),
  ];
}

describe('bez databáze', () => {
  test('měsíc poplatku: Radar podle dne v popisu, platba podle času v Praze', () => {
    assert.equal(mesicRadaru('Radar (2026-11-30): Standard'), '2026-11');
    assert.equal(mesicRadaru('Climate contribution'), null);
    assert.equal(mesicStripe(epoch('2044-11-30T22:30:00Z')), '2044-11');
    assert.equal(mesicStripe(epoch('2044-11-30T23:30:00Z')), '2044-12', 'v Praze už je 1. 12.');
  });

  test('číslo objednávky z metadat všech tří e-shopů', () => {
    assert.equal(cisloObjednavky({ orderNumber: '26118857', customerEmail: 'x' }), '26118857');
    assert.equal(cisloObjednavky({ obchod: 'dilnavlnenka', dv_orderNumber: '261283401' }), '261283401');
    assert.equal(cisloObjednavky({ osami_orderNumber: ' 12 ' }), '12');
    assert.equal(cisloObjednavky({ orderId: 'x' }), null);
    assert.equal(cisloObjednavky(null), null);
  });

  test('rozpis výplaty: platby, poplatky po měsících, Climate, součet netto', () => {
    const r = rozpisVyplaty(transakceVyplatyA(['1', '2', '3'], 'dilna'));
    assert.deepEqual(r.platby.map(p => [p.objednavka, p.castkaH, p.poplatekH, p.obchod]),
      [['3', 45000, 1325, 'dilna'], ['2', 104300, 2215, 'dilna'], ['1', 33100, 1147, 'dilna']]);
    assert.deepEqual(r.poplatky, [{ obdobi: '2044-11', castkaH: 3642 }, { obdobi: '2044-12', castkaH: 1885 }]);
    assert.equal(r.climateH, 1824);
    assert.equal(r.soucetH, 175049);
    assert.deepEqual(r.nezname, []);
    const s = rozpisVyplaty([bt('refund', { amount: -4000, created: '2044-12-01T12:00:00Z', description: 'REFUND' })]);
    assert.deepEqual(s.nezname, [{ typ: 'refund', castkaH: -4000, popis: 'REFUND' }]);
  });

  test('klíče z env: jen omezené ostré, e-shop z názvu proměnné', () => {
    assert.deepEqual(uctyStripe({
      STRIPE_READ_KEY_TONERACEK: 'rk_live_abc123', STRIPE_READ_KEY_DILNAVLNENKA: ' rk_live_xyz9 ',
      STRIPE_READ_KEY_PLNY: 'sk_live_abc', STRIPE_READ_KEY_TEST: 'rk_test_abc', STRIPE_SECRET_KEY: 'rk_live_jiny',
      STRIPE_READ_KEY_PRAZDNY: '',
    }), [{ eshop: 'dilnavlnenka', klic: 'rk_live_xyz9' }, { eshop: 'toneracek', klic: 'rk_live_abc123' }]);
    assert.equal(predponaFaktury('acct_1AbCdjLyTYmPz'), 'JLYTYMPZ');
  });
});

/** Falešné API Stripe: účty podle klíče, výplaty s oknem připsání, transakce výplaty. */
function falesneApi(ucty) {
  const volani = [];
  const api = async (klic, cesta) => {
    volani.push(cesta.split('?')[0]);
    const u = ucty[klic];
    if (!u) throw new Error('Stripe: 401 invalid_request_error');
    if (u.chyba) throw new Error(`Stripe ${cesta.split('?')[0]}: 500 api_error`);
    const q = new URLSearchParams(cesta.split('?')[1] ?? '');
    if (cesta === 'account') return { id: u.id };
    if (cesta.startsWith('payouts')) {
      const od = Number(q.get('arrival_date[gte]'));
      const po = Number(q.get('arrival_date[lte]'));
      return { data: u.vyplaty.filter(p => p.arrival_date >= od && p.arrival_date <= po), has_more: false };
    }
    if (cesta.startsWith('balance_transactions')) return { data: u.transakce[q.get('payout')] ?? [], has_more: false };
    throw new Error(`neznámá adresa ${cesta}`);
  };
  return { api, volani };
}

const vyplata = (id, castkaH, den, prepis = {}) => ({
  id, amount: castkaH, currency: 'czk', arrival_date: epoch(`${den}T00:00:00Z`), status: 'paid', automatic: true, ...prepis,
});

describe('v databázi', { skip: PRESKOCIT }, () => {
  let sql;
  const r = crypto.randomBytes(4).toString('hex');
  const slugA = `strpa${r}`;
  const slugB = `strpb${r}`;
  const ucetA = `acct_1T${r}AbCdEfGh`;
  const ucetB = `acct_1T${r}ToNeRaCk`;
  const ids = { shops: [], faktury: [], objednavky: [] };
  let ucetBanky;
  const fakturaObjednavky = async (shopId, castka, { faktura = true } = {}) => {
    const cislo = `44${crypto.randomInt(1e6, 9e6)}`;
    const oid = `strp-o-${r}-${ids.objednavky.length}`;
    await sql`INSERT INTO shop_orders ${sql({ id: oid, shop_id: shopId, order_number: cislo, status: 'Vyřízena', payment_method: 'Platba kartou', total_price: castka })}`;
    ids.objednavky.push(oid);
    if (!faktura) return { cislo, fid: null };
    const fid = `strp-f-${r}-${ids.faktury.length}`;
    await sql`INSERT INTO accounting_invoices ${sql({
      id: fid, type: 'issued', status: 'Zaplacena', paid_date: '2044-11-27', number: `F${cislo}`, order_id: oid, shop_id: shopId,
      issue_date: '2044-11-27', due_date: '2044-11-27', amount: castka, vat_amount: 0, total_amount: castka, currency: 'CZK', client_name: `Zákazník ${r}`,
    })}`;
    ids.faktury.push(fid);
    return { cislo, fid };
  };
  const fakturaPoplatku = async (predpona, obdobi, castka) => {
    const fid = `strp-p-${r}-${ids.faktury.length}`;
    await sql`INSERT INTO accounting_invoices ${sql({
      id: fid, type: 'received', status: 'Nezaplacena', number: `${predpona}-${obdobi}`, supplier: 'Stripe Payments Europe, Limited',
      issue_date: `${obdobi}-28`, due_date: `${obdobi}-28`, amount: castka, vat_amount: 0, total_amount: castka, currency: 'CZK',
    })}`;
    ids.faktury.push(fid);
    return fid;
  };
  const pohyb = async (castka, den) => (await sql`INSERT INTO accounting_bank_transactions ${sql({
    bank_account_id: ucetBanky, type: 'credit', currency: 'CZK', amount: castka, transaction_date: den,
    counterparty_account: '2533960302/2600', counterparty_name: 'STRIPE TECHNOLOGY EU', variable_symbol: '0', message: 'STRIPE',
  })} RETURNING id, type, amount, currency, counterparty_name, counterparty_account, message, variable_symbol, transaction_date::text AS datum`)[0];
  const stav = async (fid) => (await sql`SELECT status, paid_date::text AS paid_date, bank_transaction_id FROM accounting_invoices WHERE id = ${fid}`)[0];
  const dokladPohybu = async (txId) => (await sql`
    SELECT d.* FROM interni_doklady d JOIN accounting_bank_transactions t ON t.matched_interni_doklad_id = d.id WHERE t.id = ${txId}`)[0];
  const radky = async (dokladId) => sql`
    SELECT druh, invoice_id, castka::text AS castka, obdobi, faktura_poplatku_id, popis FROM interni_doklady_radky
     WHERE doklad_id = ${dokladId} ORDER BY poradi`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    for (const slug of [slugA, slugB]) {
      const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${slug}, ${`Stripe ${slug}`}, 'https://example.invalid', TRUE) RETURNING id`;
      ids.shops.push(s.id);
    }
    [{ id: ucetBanky }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Test Stripe ${r}`}, 'Fio banka', ${`9${crypto.randomInt(1e8, 9e8)}/2010`}, 'CZK') RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`UPDATE accounting_bank_transactions SET matched_interni_doklad_id = NULL WHERE bank_account_id = ${ucetBanky}`;
    await sql`DELETE FROM interni_doklady WHERE bank_transaction_id IN (SELECT id FROM accounting_bank_transactions WHERE bank_account_id = ${ucetBanky})`;
    await sql`DELETE FROM interni_rady WHERE rok = 44`;
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetBanky}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${ids.objednavky})`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetBanky}`;
    await sql`DELETE FROM shops WHERE id = ANY(${ids.shops})`;
    await sql.end();
  });

  test('automat: výplaty dvou účtů, faktury za poplatky, čekání, zrušení', async () => {
    const [shopA, shopB] = ids.shops;
    const a = [await fakturaObjednavky(shopA, 331), await fakturaObjednavky(shopA, 1043), await fakturaObjednavky(shopA, 450)];
    const b1 = await fakturaObjednavky(shopA, 408);
    const c1 = await fakturaObjednavky(shopA, 403, { faktura: false });
    const t1 = await fakturaObjednavky(shopB, 300);
    const predA = predponaFaktury(ucetA);
    const listopad = await fakturaPoplatku(predA, '2044-11', 36.42);
    const prosinec = await fakturaPoplatku(predA, '2044-12', 31.47); // 18,85 z výplaty A + 12,62 z výplaty B
    const cizi = await fakturaPoplatku(predponaFaktury(ucetB), '2044-11', 36.42); // jiný účet, stejná částka

    const ucty = {
      rk_live_A: {
        id: ucetA,
        vyplaty: [vyplata('po_A', 175049, '2044-12-04'), vyplata('po_B', 39130, '2044-12-10'),
          vyplata('po_C', 38522, '2044-12-17'), vyplata('po_D', 50000, '2044-12-20')],
        transakce: {
          po_A: transakceVyplatyA(a.map(x => x.cislo), slugA),
          po_B: [bt('payout', { amount: -39130, created: '2044-12-09T08:00:00Z' }),
            bt('contribution', { amount: -408, created: '2044-12-07T12:00:00Z' }),
            bt('charge', { amount: 40800, fee: 1262, created: '2044-12-07T12:00:00Z', objednavka: b1.cislo, obchod: slugA })],
          po_C: [bt('payout', { amount: -38522, created: '2044-12-16T08:00:00Z' }),
            bt('payment', { amount: 40300, fee: 1778, created: '2044-12-14T12:00:00Z', objednavka: c1.cislo, obchod: slugA })],
        },
      },
      rk_live_B: {
        id: ucetB,
        vyplaty: [vyplata('po_E', 50000, '2044-12-20'), vyplata('po_F', 25000, '2044-12-22')],
        transakce: {
          po_F: [bt('payout', { amount: -25000, created: '2044-12-21T08:00:00Z' }),
            bt('charge', { amount: 30000, fee: 1000, created: '2044-12-18T12:00:00Z', objednavka: t1.cislo, metadataKlic: 'orderNumber' }),
            bt('refund', { amount: -4000, created: '2044-12-19T12:00:00Z', description: 'REFUND FOR CHARGE' })],
        },
      },
    };
    const { api } = falesneApi(ucty);
    const klice = [{ eshop: slugA, klic: 'rk_live_A' }, { eshop: slugB, klic: 'rk_live_B' }];

    const pA = await pohyb(1750.49, '2044-12-04');
    const pC = await pohyb(385.22, '2044-12-17');
    const pD = await pohyb(500, '2044-12-20');
    const pF = await pohyb(250, '2044-12-22');
    const pX = await pohyb(77.77, '2044-12-23');

    const v1 = await zpracujVyplatyStripe(sql, { od: '2044-01-01', ucty: klice, api });
    assert.equal(v1.zalozeno.length, 1, JSON.stringify(v1));
    assert.deepEqual(Object.fromEntries(v1.ceka.map(c => [c.txId, c.duvod])),
      { [pC.id]: 'faktury', [pD.id]: 'vic-vyplat', [pF.id]: 'jine-transakce', [pX.id]: 'chybi-vyplata' },
      'čekající výplata nezastaví ostatní');

    const dA = await dokladPohybu(pA.id);
    assert.equal(dA.druh, 'stripe');
    assert.equal(dA.automaticky, true);
    assert.equal(dA.stripe_payout_id, 'po_A');
    assert.equal(dA.stripe_ucet, ucetA);
    const rA = await radky(dA.id);
    assert.deepEqual(rA.map(x => [x.druh, x.castka, x.obdobi]), [
      ['vydana', '450.00', null], ['vydana', '1043.00', null], ['vydana', '331.00', null],
      ['poplatek', '-36.42', '2044-11'], ['poplatek', '-18.85', '2044-12'], ['jine', '-18.24', null],
    ]);
    assert.deepEqual(rA.slice(3).map(x => x.popis), ['Poplatky Stripe 11/2044', 'Poplatky Stripe 12/2044', 'Příspěvek Stripe Climate']);
    for (const x of a) {
      const s = await stav(x.fid);
      assert.equal(s.status, 'Zaplacena');
      assert.equal(s.paid_date, '2044-11-27', 'platba kartou zaplacená už předtím, dostala jen pohyb');
      assert.equal(s.bank_transaction_id, pA.id);
    }
    // Listopad je celý ve výplatě A: faktura zaplacená. Prosinec čeká na výplatu B, cizí účet nic.
    assert.deepEqual(v1.faktury, [`${predA}-2044-11`]);
    assert.deepEqual(await stav(listopad), { status: 'Zaplacena', paid_date: '2044-12-04', bank_transaction_id: null });
    assert.equal(rA.find(x => x.obdobi === '2044-11').faktura_poplatku_id, listopad);
    assert.equal((await stav(prosinec)).status, 'Nezaplacena');
    assert.equal((await stav(cizi)).status, 'Nezaplacena');

    // Výplata B přijde později: doplní prosinec a faktura je zaplacená.
    const pB = await pohyb(391.30, '2044-12-10');
    const v2 = await zpracujVyplatyStripe(sql, { od: '2044-01-01', ucty: klice, api });
    assert.equal(v2.zalozeno.length, 1);
    assert.deepEqual(v2.faktury, [`${predA}-2044-12`]);
    assert.deepEqual(await stav(prosinec), { status: 'Zaplacena', paid_date: '2044-12-10', bank_transaction_id: null });
    const dB = await dokladPohybu(pB.id);
    assert.deepEqual((await radky(dB.id)).map(x => [x.druh, x.castka, x.obdobi, x.faktura_poplatku_id]), [
      ['vydana', '408.00', null, null], ['poplatek', '-12.62', '2044-12', prosinec], ['jine', '-4.08', null, null],
    ]);

    // Návrh čekající výplaty C: rozpis s problémem a částí, která se najít dala.
    const nC = await navrhVyplatyStripe(sql, pC, { ucty: klice, api });
    assert.equal(nC.duvod, 'faktury');
    assert.equal(nC.radky, undefined);
    assert.deepEqual(nC.platby.map(p => [p.objednavka, p.problem]), [[c1.cislo, 'bez-faktury']]);
    assert.deepEqual(nC.castecne, [{ druh: 'poplatek', obdobi: '2044-12', popis: 'Poplatky Stripe 12/2044', castka: '-17.78' }]);
    // Výplata F s vratkou: rozpis ukáže, co automat nezná.
    const nF = await navrhVyplatyStripe(sql, pF, { ucty: klice, api });
    assert.equal(nF.duvod, 'jine-transakce');
    assert.deepEqual(nF.rozpis.nezname.map(n => n.typ), ['refund']);
    assert.equal(nF.platby[0].problem, null, 'Toneráček: orderNumber bez obchod, e-shop podle účtu');

    // Zrušení dokladu A: obě faktury za poplatky jsou zase nezaplacené, řádky B ztratí odkaz.
    assert.deepEqual(await zrusInterniDoklad(sql, { id: dA.id }), { zrusen: true });
    assert.deepEqual(await stav(listopad), { status: 'Nezaplacena', paid_date: null, bank_transaction_id: null });
    assert.equal((await stav(prosinec)).status, 'Nezaplacena');
    assert.equal((await radky(dB.id)).find(x => x.druh === 'poplatek').faktura_poplatku_id, null);
    for (const x of a) assert.deepEqual(await stav(x.fid), { status: 'Zaplacena', paid_date: '2044-11-27', bank_transaction_id: null });
    // Automat zrušený doklad sám znovu nezaloží a prosinec bez výplaty A nesedí.
    const v3 = await zpracujVyplatyStripe(sql, { od: '2044-01-01', ucty: klice, api });
    assert.deepEqual(v3.zalozeno, []);
    assert.equal(v3.ceka.find(c => c.txId === pA.id).duvod, 'zruseny');
    assert.deepEqual(v3.faktury, []);
    // Ručně ze stejného návrhu znovu, s výplatou: faktury za poplatky se uhradí zase.
    const nA = await navrhVyplatyStripe(sql, pA, { ucty: klice, api });
    assert.ok(nA.radky);
    await zalozInterniDoklad(sql, { txId: pA.id, radky: nA.radky, stripe: { payoutId: nA.payout.id, ucet: nA.ucet } });
    assert.deepEqual(await uhradFakturyPoplatku(sql), [`${predA}-2044-11`, `${predA}-2044-12`]);
    // Stejná výplata podruhé do jiného dokladu nejde.
    const navic = await pohyb(1750.49, '2044-12-05');
    await assert.rejects(zalozInterniDoklad(sql, { txId: navic.id, radky: [{ druh: 'jine', popis: 'x', castka: '1750.49' }], stripe: { payoutId: 'po_A', ucet: ucetA } }),
      (e) => e.kod === 'vyplata-v-dokladu');
    const nNavic = await navrhVyplatyStripe(sql, navic, { ucty: klice, api });
    assert.equal(nNavic.duvod, 'vyplata-v-dokladu');
  });

  test('bez klíče, chyba API, měsíc poplatku jen RRRR-MM', async () => {
    const p = await pohyb(12.34, '2044-12-27');
    assert.equal((await navrhVyplatyStripe(sql, p, { ucty: [] })).duvod, 'bez-klice');
    assert.deepEqual(await zpracujVyplatyStripe(sql, { od: '2044-12-27', ucty: [] }), { zalozeno: [], ceka: [], faktury: [] });
    const { api } = falesneApi({ rk_live_X: { chyba: true } });
    const v = await zpracujVyplatyStripe(sql, { od: '2044-12-27', ucty: [{ eshop: 'x', klic: 'rk_live_X' }], api });
    assert.deepEqual(v.ceka, [{ txId: p.id, duvod: 'api' }]);
    await assert.rejects(zalozInterniDoklad(sql, { txId: p.id, radky: [{ druh: 'poplatek', popis: 'x', castka: '12.34', obdobi: '2044-13' }] }),
      (e) => e.kod === 'radek');
  });
});

describe('proti serveru', { skip: PRESKOCIT }, () => {
  let sql;
  let req;
  let sid;
  let uzivatel;
  const r = crypto.randomBytes(4).toString('hex');
  let ucetBanky;
  let shopId;
  const faktury = [];
  const objednavky = [];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`strps-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    const p = await prihlas(sql, uzivatel.id);
    sid = p.sid;
    req = pozadavky(p.cookie);
    [{ id: ucetBanky }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Test Stripe S ${r}`}, 'Fio banka', ${`8${crypto.randomInt(1e8, 9e8)}/2010`}, 'CZK') RETURNING id`;
    [{ id: shopId }] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`strps${r}`}, 'Test Stripe S', 'https://example.invalid', TRUE) RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`UPDATE accounting_bank_transactions SET matched_interni_doklad_id = NULL WHERE bank_account_id = ${ucetBanky}`;
    await sql`DELETE FROM interni_doklady WHERE bank_transaction_id IN (SELECT id FROM accounting_bank_transactions WHERE bank_account_id = ${ucetBanky})`;
    await sql`DELETE FROM interni_rady WHERE rok = 45`;
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetBanky}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetBanky}`;
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('formulář bez klíče, detail dokladu s výplatou, faktura za poplatky', async () => {
    const [t] = await sql`INSERT INTO accounting_bank_transactions ${sql({
      bank_account_id: ucetBanky, type: 'credit', currency: 'CZK', amount: 391.30, transaction_date: '2045-12-10',
      counterparty_account: '2533960302/2600', counterparty_name: 'STRIPE TECHNOLOGY EU', variable_symbol: '0', message: 'STRIPE',
    })} RETURNING id, public_id`;
    const html = await (await req.get(`/ucetnictvi/interni-doklady/novy?pohyb=${t.public_id}`)).text();
    assert.match(html, /data-navrh="nesedi"/);
    assert.match(html, /nemá klíč ke Stripe/);
    assert.ok(!/name="stripe_payout"/.test(html));
    // Podvržená výplata z formuláře: server ji ve Stripe neověří, doklad nevznikne.
    const res = await req.post('/ucetnictvi/interni-doklady', {
      pohyb: t.public_id, stripe_payout: 'po_podvrh', radky: JSON.stringify([{ druh: 'jine', popis: 'x', castka: '391.30' }]),
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /chyba=stripe-vyplata/);

    const oid = `strps-o-${r}`;
    await sql`INSERT INTO shop_orders ${sql({ id: oid, shop_id: shopId, order_number: `45${crypto.randomInt(1e6, 9e6)}`, status: 'Vyřízena', payment_method: 'Platba kartou', total_price: 408 })}`;
    objednavky.push(oid);
    const fid = `strps-f-${r}`;
    await sql`INSERT INTO accounting_invoices ${sql({ id: fid, type: 'issued', status: 'Zaplacena', paid_date: '2045-12-07', number: `FS${r}`, order_id: oid, shop_id: shopId, issue_date: '2045-12-07', due_date: '2045-12-07', amount: 408, vat_amount: 0, total_amount: 408, currency: 'CZK', client_name: `Zákazník ${r}` })}`;
    faktury.push(fid);
    const ucet = `acct_1S${r}ServErXy`;
    const pid = `strps-p-${r}`;
    await sql`INSERT INTO accounting_invoices ${sql({ id: pid, type: 'received', status: 'Nezaplacena', number: `${predponaFaktury(ucet)}-2045-12`, supplier: 'Stripe Payments Europe, Limited', issue_date: '2045-12-31', due_date: '2045-12-31', amount: 12.62, vat_amount: 0, total_amount: 12.62, currency: 'CZK' })}`;
    faktury.push(pid);
    const d = await zalozInterniDoklad(sql, {
      txId: t.id, automaticky: true, popis: 'Výplata Stripe test', stripe: { payoutId: `po_S${r}`, ucet },
      radky: [{ invoiceId: fid }, { druh: 'poplatek', obdobi: '2045-12', popis: 'Poplatky Stripe 12/2045', castka: '-12.62' }, { druh: 'jine', popis: 'Příspěvek Stripe Climate', castka: '-4.08' }],
    });
    assert.equal((await uhradFakturyPoplatku(sql)).filter(c => c.endsWith('-2045-12')).length, 1);

    const detail = await (await req.get(`/ucetnictvi/interni-doklady/${d.public_id}`)).text();
    assert.match(detail, new RegExp(`data-stripe-vyplata="po_S${r}"`));
    const [fp] = await sql`SELECT public_id FROM accounting_invoices WHERE id = ${pid}`;
    assert.match(detail, new RegExp(`data-faktura-poplatku>Uhrazuje fakturu Stripe <a href="/ucetnictvi/prijate-faktury/${fp.public_id}"`));
    const prijata = await (await req.get(`/ucetnictvi/prijate-faktury/${fp.public_id}`)).text();
    assert.match(prijata, /data-interni-doklady-poplatku/);
    assert.ok(prijata.includes(`/ucetnictvi/interni-doklady/${d.public_id}`));
    assert.ok(!/data-likvidovat-bankou/.test(prijata), 'uhrazenou srážkami nejde likvidovat bankou');
  });
});

// Formulář s rozpisem: server spuštěný s falešným Stripe (viz hlavička).
const STRIPE_SERVER = process.env.TEST_STRIPE_BASE_URL;
const FAKE_PORT = Number(process.env.TEST_STRIPE_FAKE_PORT || 0);
const UCET_FORMULARE = 'acct_1StripeTestFormUlar';
describe('formulář s rozpisem ze Stripe', { skip: PRESKOCIT || (!STRIPE_SERVER && 'bez TEST_STRIPE_BASE_URL') }, () => {
  let sql;
  let fake;
  let req;
  let sid;
  let uzivatel;
  let ucetBanky;
  let shopId;
  const r = crypto.randomBytes(4).toString('hex');
  const faktury = [];
  const objednavky = [];
  const ucty = {};

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    const { api } = falesneApi(ucty);
    fake = http.createServer(async (rq, rs) => {
      try {
        const klic = String(rq.headers.authorization ?? '').replace(/^Bearer /, '');
        const telo = await api(klic, decodeURIComponent(rq.url.replace(/^\/v1\//, '')));
        rs.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(telo));
      } catch (err) {
        rs.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: 'invalid_request_error', message: err.message } }));
      }
    });
    await new Promise((ok) => fake.listen(FAKE_PORT, '127.0.0.1', ok));
    const health = await fetch(`${STRIPE_SERVER}/health`).catch(() => null);
    assert.ok(health?.ok, `server s falešným Stripe neběží na ${STRIPE_SERVER}`);
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`strpf-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    const p = await prihlas(sql, uzivatel.id);
    sid = p.sid;
    const cookie = p.cookie;
    req = {
      get: (cesta) => fetch(STRIPE_SERVER + cesta, { headers: { cookie }, redirect: 'manual' }),
      post: (cesta, body) => fetch(STRIPE_SERVER + cesta, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }),
    };
    [{ id: ucetBanky }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Test Stripe F ${r}`}, 'Fio banka', ${`7${crypto.randomInt(1e8, 9e8)}/2010`}, 'CZK') RETURNING id`;
    // E-shop klíče serveru: STRIPE_READ_KEY_STRIPETESTFORM. Slug je pevný, starý se uklidí.
    await sql`DELETE FROM shops WHERE slug = 'stripetestform' AND NOT EXISTS (SELECT 1 FROM shop_orders o WHERE o.shop_id = shops.id)`;
    [{ id: shopId }] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES ('stripetestform', 'Test Stripe formulář', 'https://example.invalid', TRUE)
      ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`;
  });

  after(async () => {
    fake?.close();
    if (!sql) return;
    await sql`UPDATE accounting_bank_transactions SET matched_interni_doklad_id = NULL WHERE bank_account_id = ${ucetBanky}`;
    await sql`DELETE FROM interni_doklady WHERE bank_transaction_id IN (SELECT id FROM accounting_bank_transactions WHERE bank_account_id = ${ucetBanky})`;
    await sql`DELETE FROM interni_rady WHERE rok = 46`;
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetBanky}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetBanky}`;
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('chybějící faktura: rozpis s problémem, doplnit ručně, uložit s výplatou', async () => {
    const zalozObj = async (castka, faktura) => {
      const cislo = `46${crypto.randomInt(1e6, 9e6)}`;
      const oid = `strpf-o-${r}-${objednavky.length}`;
      await sql`INSERT INTO shop_orders ${sql({ id: oid, shop_id: shopId, order_number: cislo, status: 'Zaplaceno', payment_method: 'Platba kartou', total_price: castka })}`;
      objednavky.push(oid);
      if (faktura) {
        const fid = `strpf-f-${r}-${faktury.length}`;
        await sql`INSERT INTO accounting_invoices ${sql({ id: fid, type: 'issued', status: 'Zaplacena', paid_date: '2046-12-14', number: `FF${cislo}`, order_id: oid, shop_id: shopId, issue_date: '2046-12-14', due_date: '2046-12-14', amount: castka, vat_amount: 0, total_amount: castka, currency: 'CZK', client_name: `Zákazník ${r}` })}`;
        faktury.push(fid);
        return { cislo, fid };
      }
      return { cislo, fid: null };
    };
    const s1 = await zalozObj(342, true);
    const s2 = await zalozObj(403, false);
    ucty.rk_live_formular1 = {
      // Pevné ID: server si účet ke klíči pamatuje i mezi běhy testu.
      id: UCET_FORMULARE,
      vyplaty: [vyplata(`po_F${r}`, 70992, '2046-12-17')],
      transakce: {
        [`po_F${r}`]: [
          bt('payout', { amount: -70992, created: '2046-12-16T08:00:00Z' }),
          bt('charge', { amount: 34200, fee: 1163, created: '2046-12-13T12:00:00Z', objednavka: s1.cislo, obchod: 'stripetestform' }),
          bt('payment', { amount: 40300, fee: 1778, created: '2046-12-14T12:00:00Z', objednavka: s2.cislo, obchod: 'stripetestform' }),
          bt('stripe_fee', { amount: -140, created: '2046-12-15T05:00:00Z', description: 'Radar (2046-12-14): Standard' }),
          bt('contribution', { amount: -427, created: '2046-12-14T12:00:00Z' }),
        ],
      },
    };
    const [t] = await sql`INSERT INTO accounting_bank_transactions ${sql({
      bank_account_id: ucetBanky, type: 'credit', currency: 'CZK', amount: 709.92, transaction_date: '2046-12-17',
      counterparty_account: '2533960302/2600', counterparty_name: 'STRIPE TECHNOLOGY EU', variable_symbol: '0', message: 'STRIPE',
    })} RETURNING id, public_id`;
    const html = await (await req.get(`/ucetnictvi/interni-doklady/novy?pohyb=${t.public_id}`)).text();
    assert.match(html, new RegExp(`data-navrh="nesedi" data-stripe-vyplata="po_F${r}"`));
    assert.match(html, /data-problem="bez-faktury"/);
    assert.ok(html.includes(`#${s2.cislo}`));
    assert.match(html, new RegExp(`name="stripe_payout" value="po_F${r}"`));
    const data = JSON.parse(html.match(/<script type="application\/json" id="idData">([\s\S]*?)<\/script>/)[1]);
    assert.deepEqual(data.radky.map(x => [x.druh, x.castka, x.obdobi ?? null]),
      [['vydana', 342, null], ['poplatek', -30.81, '2046-12'], ['jine', -4.27, null]]);

    // Obsluha doplní chybějící platbu řádkem bez faktury a uloží.
    const radky = [{ invoiceId: s1.fid }, { druh: 'poplatek', popis: 'Poplatky Stripe 12/2046', castka: '-30.81', obdobi: '2046-12' },
      { druh: 'jine', popis: 'Příspěvek Stripe Climate', castka: '-4.27' }, { druh: 'jine', popis: `Platba #${s2.cislo} bez faktury`, castka: '403.00' }];
    const res = await req.post('/ucetnictvi/interni-doklady', { pohyb: t.public_id, stripe_payout: `po_F${r}`, radky: JSON.stringify(radky), popis: 'Výplata Stripe ručně' });
    assert.equal(res.status, 302, await res.text());
    assert.match(res.headers.get('location'), /\?ulozeno=1$/);
    const [d] = await sql`SELECT stripe_payout_id, stripe_ucet, automaticky FROM interni_doklady WHERE bank_transaction_id = ${t.id} AND zrusen_at IS NULL`;
    assert.deepEqual(d, { stripe_payout_id: `po_F${r}`, stripe_ucet: UCET_FORMULARE, automaticky: false });
    const [{ obdobi }] = await sql`SELECT r.obdobi FROM interni_doklady_radky r JOIN interni_doklady d ON d.id = r.doklad_id WHERE d.bank_transaction_id = ${t.id} AND r.druh = 'poplatek'`;
    assert.equal(obdobi, '2046-12');
  });
});
