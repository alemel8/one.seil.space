// Pravidla odměny pletařky (src/pletarky-vyplata.js). Hlídá se:
//
//  - jaký doklad dostane podle IČO, Plátce DPH a souhlasu s vyúčtováním a co
//    k němu z údajů k výplatě chybí;
//  - kolik přijde na účet: s DPH jen té, která ji platila už v závazném
//    potvrzení a platí ji i teď, na haléř;
//  - kdy je zaplaceno. Rozhoduje pohyb v bance, ať k dokladu přijde kteroukoli
//    cestou (ruční párování, Fio hned i dodatečně, interní doklad na víc faktur,
//    zpětná likvidace), a jeho zrušení ji zase odebere. Stav Zaplacena, den
//    úhrady z POHODY ani hotovost platba nejsou;
//  - ručně zapsaný den platí, jen když pohyb není.
//
// Pohyby jsou v roce 2047, ať se nepotkají s jinými daty. Jede proti místnímu
// serveru a databázi, nic neodesílá a smyšlené údaje po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4166 \
//   SESSION_SECRET=<stejný jako server> node --test test/pletarky-vyplata.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, pozadavky, prihlas, serverBezi } from './pomocnici/server.js';
import { chybiUdaje, druhDokladu, kVyplate, vyplacenoSql } from '../src/pletarky-vyplata.js';
import { sparujNezlikvidovane, ulozPohyby } from '../src/banka.js';
import { zalozInterniDoklad, zrusInterniDoklad } from '../src/interni-doklady.js';
import { provedLikvidaci } from '../src/zpetna-likvidace.js';

const SOUHLAS = new Date('2047-01-05T10:00:00Z');
const UDAJE = { jmeno: 'Jana Vymyšlená', ulice: 'Smyšlená 1', mesto: 'Praha', psc: '11000', narozeni: '1980-05-17', ucet: '19-2000145399/0800' };

describe('druh dokladu', () => {
  for (const [ico, platceDph, vyuctovaniAt, druh, proc] of [
    ['', false, null, 'doklad', 'bez IČO'],
    ['', false, SOUHLAS, 'doklad', 'bez IČO, souhlas z doby, kdy ho měla, nic neznamená'],
    ['12345679', false, SOUHLAS, 'vyuctovani', 'IČO, neplátce, souhlasí'],
    ['12345679', false, null, 'faktura', 'IČO bez souhlasu'],
    ['12345679', true, null, 'faktura', 'plátce DPH'],
    ['12345679', true, SOUHLAS, 'faktura', 'plátce DPH, souhlas z dřívějška neplatí'],
  ]) {
    test(`${proc}: ${druh}`, () => assert.equal(druhDokladu({ ico, platceDph, vyuctovaniAt }), druh));
  }
});

describe('co v údajích chybí', () => {
  test('nevyplněné údaje: každý druh chce to svoje, v pořadí formuláře', () => {
    for (const nic of [null, {}, { jmeno: '', ulice: '', mesto: '', psc: '', narozeni: null, ucet: '' }]) {
      assert.deepEqual(chybiUdaje('doklad', nic), ['jmeno', 'adresa', 'narozeni', 'ucet']);
      assert.deepEqual(chybiUdaje('vyuctovani', nic), ['jmeno', 'adresa', 'ucet']);
      assert.deepEqual(chybiUdaje('faktura', nic), ['ucet']);
    }
  });

  test('vyplněné údaje nechybí a adresa je celá, jen když má ulici, město i PSČ', () => {
    for (const druh of ['doklad', 'vyuctovani', 'faktura']) assert.deepEqual(chybiUdaje(druh, UDAJE), []);
    for (const pole of ['ulice', 'mesto', 'psc']) assert.deepEqual(chybiUdaje('doklad', { ...UDAJE, [pole]: '' }), ['adresa'], pole);
    assert.deepEqual(chybiUdaje('doklad', { ...UDAJE, narozeni: null }), ['narozeni']);
    assert.deepEqual(chybiUdaje('vyuctovani', { ...UDAJE, narozeni: null }), [], 's IČO se datum narození nechce');
    assert.deepEqual(chybiUdaje('faktura', { ucet: UDAJE.ucet }), [], 'jméno i adresu nese její faktura');
  });
});

describe('kolik přijde na účet', () => {
  const potvrzeni = (pletarkaPlatceDph) => ({ cena: 800, pletarkaPlatceDph });

  for (const [popis, z, ceka] of [
    ['neplátce', { platce_dph: false, potvrzeni: potvrzeni(false) }, 800],
    ['plátce v potvrzení i teď', { platce_dph: true, potvrzeni: potvrzeni(true) }, 968],
    ['plátkyní se stala až potom', { platce_dph: true, potvrzeni: potvrzeni(false) }, 800],
    ['plátkyní už není', { platce_dph: false, potvrzeni: potvrzeni(true) }, 800],
    ['plátce bez závazného potvrzení, podle profilu', { platce_dph: true, potvrzeni: null }, 968],
    ['neplátce bez závazného potvrzení', { platce_dph: false, potvrzeni: null }, 800],
  ]) {
    test(`${popis}: ${ceka} Kč`, () => assert.equal(kVyplate(800, z), ceka));
  }

  test('na haléř, i z textu, který vrací databáze, a bez částky nic', () => {
    const platce = { platce_dph: true, potvrzeni: null };
    const neplatce = { platce_dph: false, potvrzeni: null };
    assert.equal(kVyplate(333, platce), 402.93);
    assert.equal(kVyplate(1, platce), 1.21);
    assert.equal(kVyplate('1234.50', platce), 1493.75, '1493,745 se zaokrouhlí nahoru');
    assert.equal(kVyplate('1234.50', neplatce), 1234.5);
    assert.equal(kVyplate(0.29, neplatce), 0.29, '0,29 × 100 není přesně 29');
    assert.equal(kVyplate(null, platce), null);
    // Součet v haléřích sedí pro každou celou cenu.
    for (let cena = 1; cena <= 5000; cena++) assert.equal(Math.round(kVyplate(cena, platce) * 100), cena * 121, `${cena} Kč`);
  });
});

describe('kdy je zaplaceno', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const LOG = { info() {}, warn() {}, error() {} };
  let sql; let u; let userId; let sid; let ucetId;
  let poradi = 0;
  const ids = { odmeny: [], faktury: [], uctenky: [], pohyby: [] };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    [{ id: userId }] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`vyplata-${r}@pletarky-test.cz`}, 'x', 'Olga', 'Obsluhová', TRUE) RETURNING id`;
    const s = await prihlas(sql, userId);
    sid = s.sid;
    u = pozadavky(s.cookie);
    [{ id: ucetId }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Výplaty ${r}`}, 'Fio banka', ${`8${crypto.randomInt(1e8, 9e8)}/2010`}, 'CZK') RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM pletarky_odmeny WHERE id = ANY(${ids.odmeny})`;
    await sql`UPDATE accounting_bank_transactions SET matched_interni_doklad_id = NULL WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM interni_doklady WHERE bank_transaction_id IN (SELECT id FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId})`;
    await sql`DELETE FROM interni_rady WHERE rok = 47`;
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ANY(${ids.faktury})`;
    await sql`UPDATE receipts SET bank_tx_id = NULL WHERE id = ANY(${ids.uctenky})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM receipts WHERE id = ANY(${ids.uctenky})`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetId}`;
    if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql.end();
  });

  const cislo = () => String(crypto.randomInt(1e9, 9e9));
  const uctenka = async (navic = {}) => {
    const [d] = await sql`INSERT INTO receipts ${sql({
      vendor: `Pletařka ${r}`, number: cislo(), receipt_date: '2047-03-20', amount: 800, vat_amount: 0, total_amount: 800,
      currency: 'CZK', payment_method: 'Převodem', status: 'Nezaúčtována', ...navic,
    })} RETURNING id`;
    ids.uctenky.push(d.id);
    return d.id;
  };
  const faktura = async (navic = {}) => {
    const id = `vypl-${r}-${ids.faktury.length}`;
    const c = cislo();
    await sql`INSERT INTO accounting_invoices ${sql({
      id, type: 'received', status: 'Nezaplacena', number: c, supplier_number: c, supplier: `Pletařka ${r}`,
      issue_date: '2047-03-20', due_date: '2047-04-01', amount: 800, vat_amount: 0, total_amount: 800, currency: 'CZK', ...navic,
    })}`;
    ids.faktury.push(id);
    return { id, vs: c };
  };
  const odmena = async (navic = {}) => {
    const [o] = await sql`INSERT INTO pletarky_odmeny ${sql({
      shop_id: 1, contact_id: `vypl-${r}`, pletarka_id: `vypl-${r}`, osloveni_id: crypto.randomInt(1e9, 2e9) + poradi++,
      poptavka_id: `vypl-${r}`, stav: 'schvalena', druh: 'doklad', castka: 800, k_vyplate: 800, ...navic,
    })} RETURNING id`;
    ids.odmeny.push(o.id);
    return o.id;
  };
  const pohyb = async (navic = {}) => (await sql`INSERT INTO accounting_bank_transactions ${sql({
    bank_account_id: ucetId, type: 'debit', amount: 800, currency: 'CZK', message: `vypl ${r}`, transaction_date: '2047-03-26', ...navic,
  })} RETURNING id`)[0].id;
  const zaplaceno = async (id) => (await sql`SELECT ${vyplacenoSql(sql)}::text AS den FROM pletarky_odmeny odm WHERE odm.id = ${id}`)[0].den;
  const stavFaktury = async (id) => (await sql`SELECT status, paid_date::text AS dne FROM accounting_invoices WHERE id = ${id}`)[0];

  test('schválená s dokladem, bez platby: nezaplacená', async () => {
    assert.equal(await zaplaceno(await odmena({ receipt_id: await uctenka() })), null);
    assert.equal(await zaplaceno(await odmena({ druh: 'vyuctovani', invoice_id: (await faktura()).id })), null);
    assert.equal(await zaplaceno(await odmena({ stav: 'neni', druh: null, castka: 0, k_vyplate: 0 })), null, 'nic nedostane');
  });

  test('ruční párování v Bance: účtenka i faktura, a jeho zrušení', async () => {
    const receiptId = await uctenka();
    const { id: invoiceId } = await faktura();
    for (const [typ, dokladId, id] of [
      ['receipt', receiptId, await odmena({ receipt_id: receiptId })],
      ['invoice', invoiceId, await odmena({ druh: 'vyuctovani', invoice_id: invoiceId })],
    ]) {
      const txId = await pohyb();
      assert.equal((await u.post(`/ucetnictvi/banka/${txId}/parovat`, { document_type: typ, document_id: dokladId })).status, 302);
      assert.equal(await zaplaceno(id), '2047-03-26', typ);
      assert.equal((await u.post(`/ucetnictvi/banka/${txId}/zrusit-parovani`)).status, 302);
      assert.equal(await zaplaceno(id), null, `${typ} po zrušení`);
    }
    assert.deepEqual(await stavFaktury(invoiceId), { status: 'Nezaplacena', dne: null }, 'faktura odměny se vrátí mezi nezaplacené');
  });

  test('platba z Fio podle variabilního symbolu: při stažení i dodatečně, když faktura přišla po ní', async () => {
    const prvni = await faktura();
    const id = await odmena({ druh: 'faktura', invoice_id: prvni.id });
    const zFio = (vs, datum) => ({ externalId: `vypl-${r}-${vs}`, datum, castka: -800, mena: 'CZK', protiucet: '2000145399/0800', vs });
    assert.equal((await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [zFio(prvni.vs, '2047-03-27')] })).matched, 1);
    assert.equal(await zaplaceno(id), '2047-03-27');

    const vs = cislo();
    assert.equal((await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [zFio(vs, '2047-03-28')] })).matched, 0);
    const druha = await faktura({ number: vs, supplier_number: vs });
    const druhe = await odmena({ druh: 'faktura', invoice_id: druha.id });
    assert.equal(await zaplaceno(druhe), null);
    await sparujNezlikvidovane(sql, { now: new Date('2047-04-01T10:00:00Z') });
    assert.equal(await zaplaceno(druhe), '2047-03-28');
  });

  test('interní doklad na dvě vyúčtování jednou platbou, a jeho zrušení', async () => {
    const a = await faktura();
    const b = await faktura({ amount: 1200, total_amount: 1200 });
    const odmeny = [await odmena({ druh: 'vyuctovani', invoice_id: a.id }), await odmena({ druh: 'vyuctovani', invoice_id: b.id, castka: 1200, k_vyplate: 1200 })];
    const txId = await pohyb({ amount: 2000, transaction_date: '2047-03-30' });
    const doklad = await zalozInterniDoklad(sql, { txId, radky: [{ invoiceId: a.id }, { invoiceId: b.id }] });
    for (const id of odmeny) assert.equal(await zaplaceno(id), '2047-03-30');
    assert.deepEqual(await zrusInterniDoklad(sql, { id: doklad.id, uzivatelId: userId }), { zrusen: true });
    for (const id of odmeny) assert.equal(await zaplaceno(id), null);
  });

  test('zpětná likvidace: pohyb se připojí i faktuře, která už je Zaplacena, a platí den pohybu', async () => {
    const f = await faktura({ status: 'Zaplacena', paid_date: '2047-03-15' });
    const id = await odmena({ druh: 'faktura', invoice_id: f.id });
    assert.equal(await zaplaceno(id), null, 'den úhrady bez pohybu nestačí');
    const vysledek = await provedLikvidaci(sql, { pary: [{ txId: await pohyb({ transaction_date: '2047-03-14' }), docId: f.id }], userId, log: LOG });
    assert.deepEqual(vysledek, { zaplaceno: 0, pripojeno: 1, preskoceno: 0 });
    assert.equal(await zaplaceno(id), '2047-03-14');
    assert.deepEqual(await stavFaktury(f.id), { status: 'Zaplacena', dne: '2047-03-15' });
  });

  test('ručně nastavený stav, úhrada z POHODY ani hotovost platba nejsou', async () => {
    // Jen vlastní faktura pletařky: stav vyúčtování, které vystavil systém, ručně změnit nejde.
    const rucne = await faktura();
    const rucni = await odmena({ druh: 'faktura', invoice_id: rucne.id });
    assert.equal((await u.post(`/ucetnictvi/prijate-faktury/${rucne.id}/stav`, { status: 'Zaplacena' })).status, 302);
    assert.equal((await stavFaktury(rucne.id)).status, 'Zaplacena');
    assert.equal(await zaplaceno(rucni), null, 'přijatá faktura ručně Zaplacena');

    // Totéž zapíše import z POHODY (syncStatus v scripts/import-faktury-xlsx.js).
    const zPohody = await faktura();
    const pohoda = await odmena({ druh: 'faktura', invoice_id: zPohody.id });
    await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = '2047-03-25', modified_at = NOW() WHERE id = ${zPohody.id}`;
    assert.equal(await zaplaceno(pohoda), null, 'úhrada z POHODY');

    const receiptId = await uctenka({ payment_method: 'Hotovost' });
    const hotove = await odmena({ receipt_id: receiptId });
    assert.equal((await u.post(`/ucetnictvi/uctenky/${receiptId}/stav`, { status: 'Zaúčtována' })).status, 302);
    assert.equal(await zaplaceno(hotove), null, 'zaúčtovaná účtenka v hotovosti');
    await sql`UPDATE pletarky_odmeny SET vyplaceno_dne = '2047-03-21', vyplaceno_duvod = 'Zaplaceno v hotovosti' WHERE id = ${hotove}`;
    assert.equal(await zaplaceno(hotove), '2047-03-21', 'hotovost má jen ručně zapsaný den');
  });

  test('ručně zapsaný den platí, jen dokud k dokladu není pohyb, a po zrušení párování zůstane', async () => {
    const receiptId = await uctenka();
    const id = await odmena({ druh: 'drive', receipt_id: receiptId, vyplaceno_dne: '2047-02-10' });
    assert.equal(await zaplaceno(id), '2047-02-10');
    const txId = await pohyb({ transaction_date: '2047-02-08' });
    await u.post(`/ucetnictvi/banka/${txId}/parovat`, { document_type: 'receipt', document_id: receiptId });
    assert.equal(await zaplaceno(id), '2047-02-08');
    await u.post(`/ucetnictvi/banka/${txId}/zrusit-parovani`);
    assert.equal(await zaplaceno(id), '2047-02-10');
  });

  test('jeden dřívější doklad za víc zakázek zaplatí všechny a platba cizího dokladu žádnou', async () => {
    const { id: invoiceId } = await faktura({ amount: 1600, total_amount: 1600 });
    const dve = [await odmena({ druh: 'drive', invoice_id: invoiceId }), await odmena({ druh: 'drive', invoice_id: invoiceId })];
    const cizi = await odmena({ druh: 'faktura', invoice_id: (await faktura()).id });
    const txId = await pohyb({ amount: 1600, transaction_date: '2047-01-02' });
    await u.post(`/ucetnictvi/banka/${txId}/parovat`, { document_type: 'invoice', document_id: invoiceId });
    for (const id of dve) assert.equal(await zaplaceno(id), '2047-01-02');
    assert.equal(await zaplaceno(cizi), null);
  });

  test('je to den: jde podle něj řadit i sčítat po letech', async () => {
    const [a, b] = [await odmena({ druh: 'drive', vyplaceno_dne: '2046-12-31' }), await odmena({ druh: 'drive', vyplaceno_dne: '2047-01-01' })];
    const roky = await sql`
      SELECT EXTRACT(YEAR FROM ${vyplacenoSql(sql)})::int AS rok, SUM(odm.k_vyplate)::text AS soucet
        FROM pletarky_odmeny odm WHERE odm.id = ANY(${[a, b]}) GROUP BY 1 ORDER BY 1`;
    assert.deepEqual([...roky], [{ rok: 2046, soucet: '800.00' }, { rok: 2047, soucet: '800.00' }]);
  });
});
