// Měsíční uzávěrka pro POHODU (src/uzaverka.js), daňový doklad k přijaté
// platbě při stornu (src/doklad-k-platbe.js) a zápočet nezaplacené faktury
// s dobropisem (src/interni-doklady.js), migrace 120.
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test --test-concurrency=1 test/uzaverka.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  denDph, kontrolyDokladu, obdobiMesice, otiskDokladu, predchoziMesic, xmlUzaverky, zahranicniDodavatel,
} from '../src/uzaverka.js';
import { prijataPlatba } from '../src/doklad-k-platbe.js';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

const kody = (doklady) => kontrolyDokladu(doklady).map((k) => `${k.uroven}:${k.kod}`);

describe('bez databáze', () => {
  test('období: přelom roku, únor a neplatný měsíc', () => {
    assert.deepEqual(obdobiMesice('2026-12'), { mesic: '2026-12', od: '2026-12-01', do: '2026-12-31', pristi: '2027-01-01', opozdeneOd: '2026-09-01' });
    assert.equal(obdobiMesice('2027-02').do, '2027-02-28');
    for (const m of ['2026-13', '2026-1', '', undefined, '2026-12-01']) assert.equal(obdobiMesice(m), null);
    assert.equal(predchoziMesic(new Date('2027-01-15T10:00:00Z')), '2026-12');
    // V Praze je už leden, v UTC ještě prosinec.
    assert.equal(predchoziMesic(new Date('2026-12-31T23:30:00Z')), '2026-12');
  });

  test('den pro DPH: DUZP před vystavením, dobropis pozdější z obou, účtenka svoje datum', () => {
    assert.equal(denDph({ type: 'issued', issue_date: '2027-01-02', taxable_date: '2026-12-31' }), '2026-12-31');
    assert.equal(denDph({ type: 'received', issue_date: '2026-12-05', taxable_date: null }), '2026-12-05');
    assert.equal(denDph({ type: 'dobropis', issue_date: '2027-01-02', taxable_date: '2026-12-31' }), '2027-01-02');
    assert.equal(denDph({ type: 'dobropis', issue_date: '2026-12-30', taxable_date: '2027-01-04' }), '2027-01-04');
    assert.equal(denDph({ _type: 'receipt', receipt_date: '2026-12-09' }), '2026-12-09');
  });

  test('kontroly pro kontrolní hlášení: limit 10 000 Kč, DIČ, číslo, DUZP, zahraničí', () => {
    const prijata = { id: 'p', type: 'received', number: 'F1', amount: 10000, vat_amount: 2100, total_amount: 12100, currency: 'CZK', issue_date: '2026-12-01', taxable_date: '2026-12-01', supplier_dic: 'CZ1', supplier_ico: '12345678' };
    assert.deepEqual(kody([prijata]), []);
    assert.deepEqual(kody([{ ...prijata, supplier_dic: '' }]), ['chyba:dic-dodavatele']);
    assert.deepEqual(kody([{ ...prijata, number: '' }]), ['chyba:cislo-dodavatele']);
    assert.deepEqual(kody([{ ...prijata, taxable_date: null }]), ['varovani:duzp']);
    assert.deepEqual(kody([{ ...prijata, total_amount: 13000 }]), ['chyba:soucet']);
    assert.deepEqual(kody([{ ...prijata, supplier_dic: '', vat_deductible: false }]), [], 'bez odpočtu do hlášení nejde');
    // Přesně 10 000 Kč ještě DIČ nepotřebuje.
    assert.deepEqual(kody([{ ...prijata, supplier_dic: '', amount: 8264.46, vat_amount: 1735.54, total_amount: 10000 }]), []);
    const vydana = { id: 'v', type: 'issued', number: '1', amount: 10000, vat_amount: 2100, total_amount: 12100, currency: 'CZK', issue_date: '2026-12-01', client_ico: '12345678' };
    assert.deepEqual(kody([vydana]), ['varovani:dic-odberatele']);
    const cizi = { id: 'z', type: 'received', number: 'A', amount: 20, vat_amount: 0, total_amount: 20, currency: 'USD', issue_date: '2026-12-01' };
    assert.deepEqual(kody([cizi]), ['varovani:zahranici']);
    assert.deepEqual(kody([{ ...cizi, pohoda_cleneni_dph: 'PDslRC' }]), []);
    assert.equal(zahranicniDodavatel({ supplier_dic: 'IE 123', currency: 'CZK' }), true);
    assert.equal(zahranicniDodavatel({ supplier_country: 'Česká republika', currency: 'CZK' }), false);
    assert.deepEqual(kody([{ id: 1, _type: 'receipt', amount: 10, vat_amount: 0, total_amount: 10, currency: 'EUR', payment_method: 'Hotovost' }]), ['chyba:hotove-cizi']);
  });

  test('otisk: úhrada ho nemění, částka, DUZP a položka ano', () => {
    const d = { type: 'issued', number: '1', total_amount: '121.00', amount: 100, vat_amount: 21, issue_date: '2026-12-01', taxable_date: '2026-12-01', _items: [{ name: 'A', amount: 100, vat_amount: 21, vat_rate: 21 }] };
    const o = otiskDokladu(d);
    assert.equal(otiskDokladu({ ...d, total_amount: 121, issue_date: new Date('2026-12-01T00:00:00Z'), status: 'Zaplacena', paid_date: '2026-12-02' }), o);
    for (const z of [{ total_amount: 122 }, { taxable_date: '2026-12-02' }, { client_dic: 'CZ1' }, { _items: [] }]) assert.notEqual(otiskDokladu({ ...d, ...z }), o);
  });

  test('přijatá platba bez faktury: převod podle zálohové, karta podle paid_at, dobírka nikdy', () => {
    const o = { total_price: 269, payment_method: 'Bankovní převod', status: 'Přijata' };
    const zf = { status: 'Zaplacena', paid_date: '2026-12-24' };
    assert.deepEqual(prijataPlatba(o, { proforma: zf }), { den: '2026-12-24', castka: 269, mena: 'CZK' });
    assert.equal(prijataPlatba(o, { proforma: { ...zf, status: 'Nezaplacena' } }), null);
    assert.equal(prijataPlatba(o, { proforma: zf, invoice: { id: 'x' } }), null);
    assert.equal(prijataPlatba({ ...o, payment_method: 'Dobírka' }, { proforma: zf }), null);
    assert.equal(prijataPlatba({ ...o, payment_method: 'Platba kartou', paid_at: '2026-12-24T12:00:00Z' }).den, '2026-12-24');
    assert.equal(prijataPlatba({ ...o, payment_method: 'Platba kartou' }), null);
  });

  test('XML: opozdilá přijatá se uplatní v měsíci uzávěrky, do hlášení jde její DUZP; doklad k platbě má svou předkontaci', () => {
    const xml = xmlUzaverky([
      { id: 'a', type: 'received', number: 'D1', issue_date: '2026-11-28', taxable_date: '2026-11-25', _uplatnit: '2026-12-01', amount: 100, vat_amount: 21, total_amount: 121, currency: 'CZK', supplier: 'Dodavatel', supplier_dic: 'CZ12345678' },
      { id: 'b', type: 'issued', number: 'V1', doklad_k_platbe: true, issue_date: '2026-12-29', taxable_date: '2026-12-24', amount: 100, vat_amount: 21, total_amount: 121, currency: 'CZK', client_name: 'Zákazník', client_dic: 'CZ87654321' },
    ], { ico: '12345678', pohoda_predkontace_zalohy: 'ZAL', pohoda_predkontace_vydane: '3Fv' }, obdobiMesice('2026-12'), 2);
    assert.match(xml, /id="one-seil-2026-12-2"/);
    assert.match(xml, /<inv:dateTax>2026-12-01<\/inv:dateTax>/);
    assert.match(xml, /<inv:dateKHDPH>2026-11-25<\/inv:dateKHDPH>/);
    assert.match(xml, /<typ:ids>ZAL<\/typ:ids>/);
    assert.match(xml, /<typ:dic>CZ87654321<\/typ:dic>/);
  });
});

// Měsíc daleko od skutečných dat i od ostatních testů.
describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const M = '2024-05';
  let sql, req, uzivatel, sid, shopId, firma, rady, ucet;
  const faktury = [], objednavky = [], uctenky = [];

  const faktura = async (prepis = {}) => {
    const id = `uz-${r}-${faktury.length}`;
    const f = { id, type: 'issued', status: 'Zaplacena', number: `9971${crypto.randomInt(1e5, 9e5)}`, issue_date: '2024-05-10',
      amount: 200, vat_amount: 42, total_amount: 242, currency: 'CZK', client_name: `Klient ${r}`, ...prepis };
    await sql`INSERT INTO accounting_invoices ${sql(f)}`;
    await sql`INSERT INTO accounting_invoice_items (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total)
              VALUES (${id}, 'Zboží', 1, 'ks', ${f.amount}, 21, ${f.amount}, ${f.vat_amount}, ${f.total_amount})`;
    faktury.push(id);
    return { ...f, id };
  };
  const objednavka = async (prepis = {}) => {
    const id = `uz-o-${r}-${objednavky.length}`;
    const o = { id, shop_id: shopId, order_number: `26${crypto.randomInt(1e6, 9e6)}`, status: 'Přijata', payment_method: 'Bankovní převod',
      total_price: 242, email: 'zakaznik@uzaverka-test.cz', first_name: 'Jana', last_name: 'Testová', ...prepis };
    await sql`INSERT INTO shop_orders ${sql(o)}`;
    await sql`INSERT INTO shop_order_items (order_id, name, quantity, price) VALUES (${id}, 'Klubko', 2, 121)`;
    objednavky.push(id);
    return o;
  };
  const exportovano = async (id) => (await sql`SELECT pohoda_exported_at FROM accounting_invoices WHERE id = ${id}`)[0].pohoda_exported_at;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`uz-${r}@uzaverka-test.cz`}, 'x', TRUE, TRUE) RETURNING id`;
    const p = await prihlas(sql, uzivatel.id);
    sid = p.sid;
    req = pozadavky(p.cookie);
    [{ id: shopId }] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`uz-${r}`}, 'Test UZ', 'https://uzaverka-test.cz', TRUE, 'Test UZ', 'obchod@uzaverka-test.cz') RETURNING id`;
    [{ id: ucet }] = await sql`INSERT INTO accounting_bank_accounts (name) VALUES (${`UZ ${r}`}) RETURNING id`;
    rady = await sql`SELECT id, current_number FROM invoice_number_series`;
    [firma] = await sql`SELECT id, ico FROM company_settings LIMIT 1`;
    if (firma) await sql`UPDATE company_settings SET ico = '12345678' WHERE id = ${firma.id}`;
    else await sql`INSERT INTO company_settings (name, ico) VALUES ('Test', '12345678')`;
  });

  after(async () => {
    if (!sql) return;
    const vse = await sql`SELECT id FROM accounting_invoices WHERE id = ANY(${faktury}) OR order_id = ANY(${objednavky}) OR opravuje_invoice_id = ANY(${faktury})`;
    const ids = vse.map((f) => f.id);
    await sql`DELETE FROM interni_doklady WHERE id IN (SELECT doklad_id FROM interni_doklady_radky WHERE invoice_id = ANY(${ids}))`;
    await sql`DELETE FROM uzaverky WHERE mesic BETWEEN '2024-01-01' AND '2024-12-01'`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucet}`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucet}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${ids}) AND opravuje_invoice_id IS NOT NULL`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${ids})`;
    await sql`DELETE FROM receipts WHERE id = ANY(${uctenky})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    for (const x of rady) await sql`UPDATE invoice_number_series SET current_number = ${x.current_number} WHERE id = ${x.id}`;
    if (firma) await sql`UPDATE company_settings SET ico = ${firma.ico} WHERE id = ${firma.id}`;
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('soubor nese doklady měsíce podle DPH, opozdilé a účtenky; podruhé se neposílají, zrušení je vrátí', async () => {
    const v = await faktura();
    const pristi = await faktura({ issue_date: '2024-05-31', taxable_date: '2024-06-01' });
    const zpetna = await faktura({ issue_date: '2024-06-02', taxable_date: '2024-05-31' });
    const storno = await faktura({ status: 'Storno' });
    const odeslana = await faktura({ pohoda_exported_at: new Date() });
    const zPohody = await faktura({ pohoda_v_evidenci: true });
    const opozdena = await faktura({ type: 'received', supplier: 'Dodavatel', supplier_dic: 'CZ12345678', issue_date: '2024-04-20', taxable_date: '2024-04-18' });
    const [u] = await sql`INSERT INTO receipts (vendor, vendor_dic, amount, vat_amount, total_amount, currency, receipt_date, payment_method, category)
      VALUES (${`PHM ${r}`}, 'CZ12345678', 100, 21, 121, 'CZK', '2024-05-12', 'Karta', 'PHM') RETURNING id`;
    uctenky.push(u.id);

    const stranka = await req.get(`/ucetnictvi/uzaverka?mesic=${M}`);
    assert.equal(stranka.status, 200);
    const html = await stranka.text();
    assert.match(html, /Vytvořit XML \(4\)/);
    assert.match(html, /data-kontrola="opozdene-odpocet"/);

    const res = await req.post('/ucetnictvi/uzaverka', { mesic: M });
    assert.equal(res.headers.get('location'), `/ucetnictvi/uzaverka?mesic=${M}&hotovo=1`);
    const [uz] = await sql`SELECT * FROM uzaverky WHERE mesic = '2024-05-01'`;
    assert.equal(uz.pocet, 4);
    const soubor = await req.get(`/ucetnictvi/uzaverka/${uz.public_id}/xml`);
    assert.match(soubor.headers.get('content-disposition'), /pohoda-uzaverka-2024-05\.xml/);
    const xml = await soubor.text();
    for (const f of [v, zpetna, opozdena]) assert.ok(xml.includes(f.number), f.id);
    for (const f of [pristi, storno, odeslana, zPohody]) assert.ok(!xml.includes(f.number), f.id);
    assert.ok(xml.includes(`PHM ${r}`));
    assert.match(xml, /<inv:dateKHDPH>2024-04-18<\/inv:dateKHDPH>/);
    assert.ok(await exportovano(v.id) && !await exportovano(pristi.id));

    assert.match((await req.post('/ucetnictvi/uzaverka', { mesic: M })).headers.get('location'), /chyba=prazdna/);

    // Změna po odeslání se ohlásí, úhrada ne.
    await sql`UPDATE accounting_invoices SET paid_date = '2024-05-20' WHERE id = ${zpetna.id}`;
    assert.doesNotMatch(await (await req.get(`/ucetnictvi/uzaverka?mesic=${M}`)).text(), /data-kontrola="zmenene"/);
    await sql`UPDATE accounting_invoices SET client_dic = 'CZ999' WHERE id = ${zpetna.id}`;
    assert.match(await (await req.get(`/ucetnictvi/uzaverka?mesic=${M}`)).text(), /data-kontrola="zmenene"/);

    // Doplňková uzávěrka nese jen nový doklad.
    const novy = await faktura();
    await req.post('/ucetnictvi/uzaverka', { mesic: M });
    const [druha] = await sql`SELECT * FROM uzaverky WHERE mesic = '2024-05-01' AND poradi = 2`;
    assert.equal(druha.pocet, 1);
    assert.ok(druha.xml.includes(novy.number));

    const zrus = await req.post(`/ucetnictvi/uzaverka/${uz.public_id}/zrusit`);
    assert.match(zrus.headers.get('location'), /zruseno=1/);
    assert.equal(await exportovano(v.id), null);
    assert.ok(await exportovano(novy.id), 'druhá uzávěrka platí dál');
    assert.equal((await req.post(`/ucetnictvi/uzaverka/${uz.public_id}/zrusit`)).status, 404);
  });

  test('chyba kontroly soubor nepustí bez potvrzení', async () => {
    await faktura({ type: 'received', supplier: 'Bez DIČ', issue_date: '2024-08-05', taxable_date: '2024-08-05', amount: 10000, vat_amount: 2100, total_amount: 12100 });
    assert.match((await req.post('/ucetnictvi/uzaverka', { mesic: '2024-08' })).headers.get('location'), /chyba=chyby/);
    assert.match(await (await req.get('/ucetnictvi/uzaverka?mesic=2024-08')).text(), /data-kontrola="dic-dodavatele" data-uroven="chyba"/);
    assert.match((await req.post('/ucetnictvi/uzaverka', { mesic: '2024-08', presto: '1' })).headers.get('location'), /hotovo=1/);
  });

  test('storno zaplaceného převodu bez faktury: doklad k platbě s datem platby a dobropis, sklad se nehne', async () => {
    const o = await objednavka();
    const zf = await faktura({ type: 'proforma', order_id: o.id, shop_id: shopId, issue_date: '2024-05-01', paid_date: '2024-05-03' });
    await sql`INSERT INTO accounting_bank_transactions (bank_account_id, transaction_date, amount, currency, variable_symbol, matched_invoice_id)
              VALUES (${ucet}, '2024-05-03', 242, 'CZK', ${o.order_number}, ${zf.id})`;
    const adresa = `/ucetnictvi/objednavky/${(await sql`SELECT public_id FROM shop_orders WHERE id = ${o.id}`)[0].public_id}`;
    assert.match(await (await req.get(adresa)).text(), /data-dobropis-pri-stornu/);

    const res = await req.post(`/ucetnictvi/objednavky/${o.id}/stav`, { status: 'Stornována', dobropis: 'on', send_email: 'on' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /vystaven=1/);
    const doklady = await sql`SELECT *, taxable_date::text AS duzp FROM accounting_invoices WHERE order_id = ${o.id} AND type <> 'proforma' ORDER BY created_at`;
    const doklad = doklady.find((d) => d.type === 'issued');
    const dobropis = doklady.find((d) => d.type === 'dobropis');
    assert.deepEqual([doklad.doklad_k_platbe, doklad.duzp, doklad.status, Number(doklad.total_amount)], [true, '2024-05-03', 'Zaplacena', 242]);
    assert.deepEqual([dobropis.opravuje_invoice_id, Number(dobropis.total_amount)], [doklad.id, -242]);
    assert.equal((await sql`SELECT 1 FROM interni_doklady_radky WHERE invoice_id = ${dobropis.id}`).length, 0, 'zaplacený doklad se nezapočítává');
    assert.equal((await req.get(res.headers.get('location'))).status, 200);
    const pdf = await req.get(`/ucetnictvi/vydane-faktury/${doklad.public_id}/pdf`);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    const detail = await req.get(`/ucetnictvi/vydane-faktury/${doklad.public_id}`);
    assert.match(await detail.text(), /Daňový doklad k přijaté platbě/);
  });

  test('už stornovaná zaplacená objednávka: uzávěrka ji hlásí a tlačítko doklady vystaví jednou', async () => {
    const o = await objednavka({ status: 'Stornována' });
    const zf = await faktura({ type: 'proforma', order_id: o.id, shop_id: shopId, issue_date: '2024-10-01', paid_date: '2024-10-03' });
    await sql`INSERT INTO accounting_bank_transactions (bank_account_id, transaction_date, amount, currency, variable_symbol, matched_invoice_id)
              VALUES (${ucet}, '2024-10-03', 242, 'CZK', ${o.order_number}, ${zf.id})`;
    const uz = await (await req.get('/ucetnictvi/uzaverka?mesic=2024-10')).text();
    assert.match(uz, /data-kontrola="storno-bez-dokladu"/);
    assert.ok(uz.includes(`#${o.order_number}`));
    await req.post(`/ucetnictvi/objednavky/${o.id}/doklad-k-platbe`);
    await req.post(`/ucetnictvi/objednavky/${o.id}/doklad-k-platbe`);
    const typy = (await sql`SELECT type FROM accounting_invoices WHERE order_id = ${o.id} AND type <> 'proforma' ORDER BY type`).map((d) => d.type);
    assert.deepEqual(typy, ['dobropis', 'issued']);
    assert.doesNotMatch(await (await req.get('/ucetnictvi/uzaverka?mesic=2024-10')).text(), /storno-bez-dokladu/);
  });

  test('dobropis na celou nezaplacenou fakturu ji započte interním dokladem, částečný ne', async () => {
    const f = await faktura({ status: 'Nezaplacena' });
    await req.post(`/ucetnictvi/vydane-faktury/${f.id}/dobropis`, { rozsah: 'cela', duvod: 'storno' });
    const [d] = await sql`SELECT id, public_id, status FROM accounting_invoices WHERE opravuje_invoice_id = ${f.id}`;
    const radky = await sql`SELECT r.druh, i.druh AS doklad FROM interni_doklady_radky r JOIN interni_doklady i ON i.id = r.doklad_id
      WHERE r.invoice_id IN (${f.id}, ${d.id}) ORDER BY r.druh`;
    assert.deepEqual(radky.map((x) => [x.druh, x.doklad]), [['dobropis', 'zapocet'], ['vydana', 'zapocet']]);
    assert.equal(d.status, 'Zaplacena');
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${f.id}`)[0].status, 'Zaplacena');
    assert.match(await (await req.get(`/ucetnictvi/vydane-faktury/${d.public_id}`)).text(), /data-vraceni="zapocet"/);
  });
});
