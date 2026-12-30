// Měsíční uzávěrka pro POHODU (src/uzaverka.js), daňový doklad k přijaté
// platbě při stornu (src/doklad-k-platbe.js) a zápočet nezaplacené faktury
// s dobropisem (src/interni-doklady.js), migrace 120.
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test --test-concurrency=1 test/uzaverka.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  denDph, kontrolyDokladu, obdobiMesice, otiskDokladu, predchoziMesic, pripravUzaverku, xmlUzaverky,
} from '../src/uzaverka.js';
import { prijataPlatba } from '../src/doklad-k-platbe.js';
import { nastaveniPohody } from '../src/pohoda-uctovani.js';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

const kody = (doklady, nastaveni) => kontrolyDokladu(doklady, nastaveni).map((k) => `${k.uroven}:${k.kod}`);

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
    const prijata = { id: 'p', type: 'received', number: 'F1', pohoda_predkontace: '7Fp', amount: 10000, vat_amount: 2100, total_amount: 12100, currency: 'CZK', issue_date: '2026-12-01', taxable_date: '2026-12-01', supplier_dic: 'CZ12345678', supplier_ico: '12345678' };
    assert.deepEqual(kody([prijata]), []);
    for (const supplier_dic of ['', 'neplátce', '12345678']) assert.deepEqual(kody([{ ...prijata, supplier_dic }]), ['chyba:dic-dodavatele'], supplier_dic);
    assert.deepEqual(kody([{ ...prijata, number: '' }]), ['chyba:cislo-dodavatele']);
    assert.deepEqual(kody([{ ...prijata, taxable_date: null }]), ['varovani:duzp']);
    assert.deepEqual(kody([{ ...prijata, total_amount: 11900 }]), ['chyba:soucet']);
    assert.deepEqual(kody([{ ...prijata, supplier_dic: '', vat_deductible: false }]), [], 'bez odpočtu do hlášení nejde');
    assert.deepEqual(kody([{ ...prijata, supplier_dic: '', amount: -10000, vat_amount: -2100, total_amount: -12100 }]), ['chyba:dic-dodavatele'], 'přijatý dobropis');
    const uctenka = { id: 1, _type: 'receipt', account_debit: 'PHM', amount: 10000, vat_amount: 2100, total_amount: 12100, currency: 'CZK', payment_method: 'Platební karta' };
    for (const [vendor_dic, ceka] of [['CZ12345678', []], ['', ['chyba:dic-dodavatele']], ['neplátce', ['chyba:dic-dodavatele']]]) assert.deepEqual(kody([{ ...uctenka, vendor_dic }]), ceka, `účtenka ${vendor_dic}`);
    // Přesně 10 000 Kč ještě DIČ nepotřebuje.
    assert.deepEqual(kody([{ ...prijata, supplier_dic: '', amount: 8264.46, vat_amount: 1735.54, total_amount: 10000 }]), []);
    // Limit je v korunách, ne v měně dokladu.
    assert.deepEqual(kody([{ ...prijata, supplier_dic: '', currency: 'EUR', amount: 400, vat_amount: 84, total_amount: 484, _czk: 12100 }]), ['chyba:dic-dodavatele']);
    const vydana = { id: 'v', type: 'issued', number: '1', pohoda_predkontace: '5Fv', amount: 10000, vat_amount: 2100, total_amount: 12100, currency: 'CZK', issue_date: '2026-12-01', client_ico: '12345678' };
    assert.deepEqual(kody([vydana]), ['varovani:dic-odberatele']);
    const cizi = { id: 'z', type: 'received', number: 'A', pohoda_predkontace: '11Fp', amount: 20, vat_amount: 0, total_amount: 20, currency: 'USD', issue_date: '2026-12-01' };
    assert.deepEqual(kody([cizi]), ['varovani:zahranici']);
    assert.deepEqual(kody([{ ...cizi, supplier_country: 'Irsko' }]), ['varovani:zahranici']);
    for (const udaje of [{ supplier_country: 'USA' }, { supplier_dic: 'IE1234567AB' }]) assert.deepEqual(kody([{ ...cizi, ...udaje }]), [], JSON.stringify(udaje));
    // Cizí DPH se neodečítá, česká od zahraniční firmy s DIČ CZ ano.
    const sDph = { ...cizi, amount: 20, vat_amount: 4.2, total_amount: 24.2, taxable_date: '2026-12-01' };
    for (const udaje of [{ supplier_dic: 'IE1234567AB' }, { supplier_dic: 'EU 372 000 063', currency: 'CZK' }, { supplier_country: 'Irsko' }]) assert.deepEqual(kody([{ ...sDph, ...udaje }]), ['chyba:cizi-dph'], JSON.stringify(udaje));
    for (const udaje of [{ supplier_dic: 'CZ12345678' }, { supplier_dic: 'CZ12345678', supplier_country: 'Irsko' }, { supplier_dic: 'IE1234567AB', vat_deductible: false }]) assert.deepEqual(kody([{ ...sDph, ...udaje }]), [], JSON.stringify(udaje));
    // Jeden dodavatel = jeden odkaz na firmu, která údaje do dokladů propíše. Doklad bez ní nebo pod jiným názvem má svůj.
    const [{ odkazy }] = kontrolyDokladu([{ ...cizi, supplier: 'Cloud', _firma: 'f1' }, { ...cizi, id: 'z2', supplier: 'Cloud, Ltd', _firma: 'f1' },
      { ...cizi, id: 'z3', supplier: 'Jiný', number: 'B' }, { ...cizi, id: 'z4', supplier: 'Cloud Inc.', number: 'C', crm_company_id: 'f1' }]);
    assert.deepEqual(odkazy, [{ popis: 'Cloud (2×)', url: '/crm/firmy/f1?upravit=1', doklad: '/ucetnictvi/prijate-faktury/z' },
      { popis: 'Jiný B', url: '/ucetnictvi/prijate-faktury/z3' }, { popis: 'Cloud Inc. C', url: '/ucetnictvi/prijate-faktury/z4' }]);
    assert.deepEqual(kody([{ id: 1, _type: 'receipt', account_debit: 'x', amount: 10, vat_amount: 0, total_amount: 10, currency: 'EUR', payment_method: 'Hotovost' }]), ['chyba:hotove-cizi']);
  });

  test('kontroly součtů, sazby a účtování', () => {
    const prijata = { id: 'p', type: 'received', number: 'F1', pohoda_predkontace: '7Fp', amount: 1000, vat_amount: 210, total_amount: 1210, currency: 'CZK',
      issue_date: '2026-12-01', taxable_date: '2026-12-01', supplier_dic: 'CZ12345678', supplier_ico: '12345678' };
    const vydana = { id: 'v', type: 'issued', number: '1', pohoda_predkontace: '5Fv', amount: 1000, vat_amount: 210, total_amount: 1210, currency: 'CZK', issue_date: '2026-12-01' };
    assert.deepEqual(kody([prijata, vydana, { ...prijata, total_amount: 1210.4 }]), [], 'zaokrouhlení do koruny nevadí');
    // Platby mobilem na faktuře operátora: víc než základ s DPH, na vydané faktuře je to chyba.
    assert.deepEqual(kody([{ ...prijata, total_amount: 1279 }]), ['varovani:mimo-dph']);
    assert.deepEqual(kody([{ ...vydana, total_amount: 1279 }]), ['chyba:soucet']);
    assert.deepEqual(kody([{ ...prijata, vat_amount: 0 }]), ['chyba:soucet'], 'chybí DPH');
    assert.deepEqual(kody([{ ...prijata, total_amount: 0 }]), ['chyba:soucet'], 'celkem zůstalo nula');
    assert.deepEqual(kody([{ ...prijata, vat_amount: 21 }]), ['chyba:soucet', 'varovani:sazba'], 'překlep v DPH není částka mimo DPH');
    // Přijatý dobropis má záporné částky, mimo DPH je u něj ještě nižší celek.
    const dobropis = { ...prijata, amount: -1000, vat_amount: -210, total_amount: -1210 };
    assert.deepEqual([-1210, -1279, -1000, 0].map((total_amount) => kody([{ ...dobropis, total_amount }])[0]), [undefined, 'varovani:mimo-dph', 'chyba:soucet', 'chyba:soucet']);
    assert.deepEqual(kody([{ ...vydana, _items: [{ amount: 900, vat_amount: 189, vat_rate: 21 }] }]), ['chyba:soucet'], 'položky');
    assert.deepEqual(kody([{ ...prijata, amount: 1100, vat_amount: 110 }]), ['varovani:sazba']);
    assert.deepEqual(kody([{ ...prijata, amount: 1080.36, vat_amount: 129.64 }]), [], '12 %');

    assert.deepEqual(kody([{ ...prijata, pohoda_predkontace: '' }]), ['varovani:predkontace']);
    const odhad = { ...prijata, pohoda_predkontace: '', _vzor: { predkontace: '7Fp', cleneni: 'PD', ruzne: true } };
    assert.deepEqual(kody([{ ...odhad, _vzor: { ...odhad._vzor, ruzne: false } }]), []);
    assert.deepEqual(kody([odhad]), ['varovani:predkontace-odhad'], 'dodavatel s různými předkontacemi');
    assert.deepEqual(kody([{ ...vydana, pohoda_predkontace: '' }]), ['varovani:predkontace']);
    assert.deepEqual(kody([{ ...vydana, pohoda_predkontace: '', shop_id: 5 }]), [], 'e-shopy mají výchozí předkontaci');
    const uctenka = { id: 1, _type: 'receipt', category: 'PHM', payment_method: 'Karta', amount: 100, vat_amount: 21, total_amount: 121, currency: 'CZK' };
    assert.deepEqual(kody([uctenka]), ['varovani:predkontace']);
    const sPhm = { uctenky: { PHM: { zavazek: 'PHM' } } };
    assert.deepEqual(kody([uctenka], sPhm), []);
    // Zahraniční účtenka: podle DIČ, nebo cizí měny. Cizí DPH se neodečítá.
    for (const over of [{ currency: 'EUR' }, { vendor_dic: 'SK2020372640' }, { vendor_dic: 'ATU12' }]) {
      assert.deepEqual(kody([{ ...uctenka, ...over }], sPhm), ['chyba:cizi-dph-uctenka'], JSON.stringify(over));
      assert.deepEqual(kody([{ ...uctenka, ...over, vat_deductible: false }], sPhm), [], JSON.stringify(over));
    }
    assert.deepEqual(kody([{ ...uctenka, currency: 'EUR', vendor_dic: 'CZ12345678' }], sPhm), [], 'česká DPH v eurech');
    assert.deepEqual(kody([{ ...uctenka, currency: 'EUR', vendor_dic: 'CZ12345678', vat_amount: 20.5, total_amount: 120.5 }], sPhm), ['varovani:sazba'], 'v cizí měně přísněji');

    assert.deepEqual(kody([{ ...prijata, pohoda_cleneni_dph: 'bez' }]), ['varovani:odpocet-mimo']);
    const bezDph = { amount: 1210, vat_amount: 0 };
    assert.deepEqual(kody([{ ...vydana, ...bezDph }]), ['varovani:cleneni']);
    assert.deepEqual(kody([{ ...vydana, ...bezDph, pohoda_cleneni_dph: 'UKzahr' }]), []);
    assert.deepEqual(kody([{ ...prijata, ...bezDph, supplier_dic: '' }]), [], 'tuzemský neplátce s IČO');
    assert.deepEqual(kody([{ ...prijata, ...bezDph, supplier_dic: '', supplier_ico: '' }]), ['varovani:bez-ico']);
  });

  test('otisk: úhrada ho nemění, částka, DUZP a položka ano', () => {
    const d = { type: 'issued', number: '1', total_amount: '121.00', amount: 100, vat_amount: 21, issue_date: '2026-12-01', taxable_date: '2026-12-01', _items: [{ name: 'A', amount: 100, vat_amount: 21, vat_rate: 21 }] };
    const o = otiskDokladu(d);
    assert.equal(otiskDokladu({ ...d, total_amount: 121, issue_date: new Date('2026-12-01T00:00:00Z'), status: 'Zaplacena', paid_date: '2026-12-02' }), o);
    for (const z of [{ total_amount: 122 }, { taxable_date: '2026-12-02' }, { client_dic: 'CZ1' }, { _items: [] }]) assert.notEqual(otiskDokladu({ ...d, ...z }), o);
    // DIČ dodavatele tak, jak jde do XML: nepoužitelné jako žádné.
    const [bezDic, ...dalsi] = ['', 'neplátce', '12345678', 'CZ 12345678'].map((supplier_dic) => otiskDokladu({ ...d, type: 'received', supplier_dic }));
    assert.deepEqual(dalsi.map((x) => x === bezDic), [true, true, false]);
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
      { _type: 'receipt', id: 7, receipt_date: '2026-11-20', _uplatnit: '2026-12-01', payment_method: 'Karta', category: 'PHM', amount: 100, vat_amount: 21, total_amount: 121, currency: 'CZK', vendor: 'Pumpa' },
    ], nastaveniPohody({ ico: '12345678', pohoda_predkontace_zalohy: 'ZAL', pohoda_predkontace_vydane: '3Fv', pohoda_predkontace_uctenek: { PHM: { zavazek: 'PHM' } } }), obdobiMesice('2026-12'));
    assert.match(xml, /id="one-seil-space"/);
    assert.match(xml, /note="Uzávěrka 2026-12 z one\.seil\.space"/);
    assert.match(xml, /id="zavazek-7"[\s\S]*<inv:dateTax>2026-12-01<[\s\S]*<inv:dateKHDPH>2026-11-20<[\s\S]*<typ:ids>PHM</);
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
    // Smyšlená měna: 1 XUZ = 25 Kč v době dokladů, dnes 30 Kč.
    await sql`INSERT INTO kurzy_cnb (mena, datum, kurz) SELECT 'XUZ', d::date, CASE WHEN d < '2025-01-01' THEN 25 ELSE 30 END FROM generate_series('2024-01-01'::date, NOW(), '7 days') d`;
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
    await sql`DELETE FROM kurzy_cnb WHERE mena = 'XUZ'`;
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

  test('hotovost v cizí měně do POHODY nejde uzávěrkou ani ručním exportem, placená kartou ano', async () => {
    const [{ id }] = await sql`INSERT INTO receipts (vendor, amount, vat_amount, total_amount, currency, receipt_date, payment_method, category, vat_deductible)
      VALUES (${`PHM ${r}`}, 10, 0, 10, 'EUR', '2023-06-12', 'Hotovost', 'PHM', FALSE) RETURNING id`;
    uctenky.push(id);
    const rucne = () => req.post('/ucetnictvi/uctenky/pohoda-xml', { ids: id });
    const hotove = await rucne();
    assert.equal(hotove.status, 400);
    assert.ok((await hotove.text()).includes(`PHM ${r}`));
    assert.match((await req.post('/ucetnictvi/uzaverka', { mesic: '2023-06', presto: '1' })).headers.get('location'), /chyba=prazdna/);
    await sql`UPDATE receipts SET payment_method = 'Karta' WHERE id = ${id}`;
    assert.ok((await (await rucne()).text()).includes(`id="zavazek-${id}"`));
  });

  test('zahraniční služba: údaje doplněné u firmy ukončí varování, faktura jde mimo přiznání a zůstane v přehledu samovyměření', async () => {
    const m = '2024-02';
    const firmaId = `uz${r}`;
    await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${firmaId}, ${`Cloud ${r}`}, 'Dodavatel')`;
    try {
      const f = await faktura({ type: 'received', supplier: `Cloud ${r}`, crm_company_id: firmaId, currency: 'EUR',
        issue_date: '2024-02-10', taxable_date: '2024-02-10', amount: 40, vat_amount: 0, total_amount: 40 });
      const stranka = async () => (await req.get(`/ucetnictvi/uzaverka?mesic=${m}`)).text();
      const radek = (html) => html.match(/data-samovymereni[\s\S]*?<\/table>/)[0].replace(/\s+/g, ' ');
      const [{ public_id: firmaVerejna }] = await sql`SELECT public_id FROM crm_companies WHERE id = ${firmaId}`;
      const pred = await stranka();
      assert.match(pred, new RegExp(`data-kontrola="zahranici"[\\s\\S]*?href="/crm/firmy/${firmaVerejna}\\?upravit=1"[^>]*>Cloud ${r}<`));
      assert.match(radek(pred), /chybí stát/);

      await req.post(`/crm/firmy/${firmaId}`, { name: `Cloud ${r}`, company_type: 'Dodavatel', dic: 'IE1234567AB', country: 'Irsko' });
      const po = await stranka();
      assert.doesNotMatch(po, /data-kontrola="zahranici"/);
      for (const t of [f.number, 'IE1234567AB', '10. 2. 2024', '40,00 EUR', 'ř. 5 a 43', 'DDslRegEU / PDslRegEU']) assert.ok(radek(po).includes(t), t);

      await req.post('/ucetnictvi/uzaverka', { mesic: m });
      const [{ xml }] = await sql`SELECT xml FROM uzaverky WHERE mesic = ${`${m}-01`}`;
      assert.match(xml, /<inv:classificationVAT>\s*<typ:ids>bez</);
      assert.match(xml, /<typ:country>\s*<typ:ids>IE<\/typ:ids>/);
      assert.match(await stranka(), /data-samovymereni/, 'i po odeslání, účetní ho potřebuje až po importu');
    } finally {
      await sql`DELETE FROM accounting_invoices WHERE crm_company_id = ${firmaId}`;
      await sql`DELETE FROM crm_companies WHERE id = ${firmaId}`;
    }
  });

  test('opozdilá faktura ze zahraničí se uplatní v měsíci souboru a v jeho přehledu zůstane i po vytvoření', async () => {
    const irska = { type: 'received', supplier: `Cloud ${r}`, supplier_dic: 'IE1234567AB', currency: 'XUZ', amount: 40, vat_amount: 0, total_amount: 40 };
    const zRijna = await faktura({ ...irska, issue_date: '2024-10-28' });
    const zListopadu = await faktura({ ...irska, issue_date: '2024-11-10' });
    const bezOdpoctu = await faktura({ ...irska, issue_date: '2024-10-29', vat_deductible: false });
    const ceska = await faktura({ type: 'received', supplier: `Dodavatel ${r}`, supplier_dic: 'CZ12345678', issue_date: '2024-10-20', taxable_date: '2024-10-20' });
    const stav = async (mesic) => {
      const p = await pripravUzaverku(sql, obdobiMesice(mesic));
      const nase = p.samovymereni.doklady.filter((x) => faktury.includes(x.doklad.id));
      return { karta: nase.map((x) => x.doklad.id), dan: nase.reduce((s, x) => s + x.dan, 0), odpocet: p.dph.odpocet };
    };
    const pred = await stav('2024-11');
    assert.deepEqual(pred, { karta: [zRijna.id, zListopadu.id], dan: 420, odpocet: 42 });
    assert.deepEqual((await stav('2024-10')).karta, [zRijna.id, bezOdpoctu.id], 'dokud neodešla, je i ve svém měsíci');

    await req.post('/ucetnictvi/uzaverka', { mesic: '2024-11', presto: '1' });
    const [{ xml }] = await sql`SELECT xml FROM uzaverky WHERE mesic = '2024-11-01'`;
    const doklad = (f) => xml.split('<dat:dataPackItem').find((x) => x.includes(f.number));
    for (const [f, den] of [[zRijna, '2024-10-28'], [ceska, '2024-10-20']]) {
      assert.match(doklad(f), /<inv:dateTax>2024-11-01</);
      assert.match(doklad(f), new RegExp(`<inv:dateKHDPH>${den}<`));
    }
    assert.deepEqual(await stav('2024-11'), pred, 'po vytvoření souboru se přehled ani součet nezmění');
    const rijen = await stav('2024-10');
    assert.deepEqual(rijen, { karta: [bezOdpoctu.id], dan: 210, odpocet: 0 }, 'uplatněné v listopadu už do října nepatří, faktura bez odpočtu ano');
    await sql`UPDATE accounting_invoices SET taxable_date = '2024-07-31' WHERE id = ${ceska.id}`;
    assert.equal((await stav('2024-11')).odpocet, 42, 'ani s DUZP opraveným po odeslání o víc měsíců zpátky se neztratí');
  });

  test('Vyměření DPH v souboru: poznámka platí i po odeslání a po vypnutí nastavení, ruční export ho neposílá', async () => {
    const m = '2024-01';
    const irska = { type: 'received', supplier: `Cloud ${r}`, supplier_dic: 'IE1234567AB', currency: 'XUZ', issue_date: '2024-01-20', amount: 40, vat_amount: 0, total_amount: 40 };
    const cela = await faktura(irska);
    const bezDic = await faktura({ ...irska, supplier_dic: '', supplier_country: 'Irsko' });
    const rucne = await faktura(irska);
    const poznamky = async () => {
      const { samovymereni } = await pripravUzaverku(sql, obdobiMesice(m));
      return [cela, bezDic, rucne].map((f) => samovymereni.doklady.find((x) => x.doklad.id === f.id).vSouboru);
    };
    await sql`UPDATE company_settings SET pohoda_vymereni_dph = TRUE`;
    try {
      const xml = await (await req.post('/ucetnictvi/prijate-faktury/pohoda-xml', [['ids', rucne.id]])).text();
      assert.ok(xml.includes(rucne.number) && !xml.includes('<int:intDoc '));
      assert.deepEqual(await poznamky(), [true, false, false]);

      await req.post('/ucetnictvi/uzaverka', { mesic: m, presto: '1' });
      const [uz] = await sql`SELECT public_id, xml FROM uzaverky WHERE mesic = ${`${m}-01`}`;
      assert.deepEqual(uz.xml.match(/id="(?:prizn|odpoc)-[^"]+"/g), [`id="prizn-${cela.id}"`, `id="odpoc-${cela.id}"`]);
      await sql`UPDATE company_settings SET pohoda_vymereni_dph = FALSE`;
      assert.deepEqual(await poznamky(), [true, false, false], 'účetní by daň vyměřila podruhé');
      assert.match(await (await req.get(`/ucetnictvi/uzaverka?mesic=${m}`)).text(), /průvodce se u nich už nespouští/);

      await req.post(`/ucetnictvi/uzaverka/${uz.public_id}/zrusit`);
      assert.deepEqual(await poznamky(), [false, false, false]);
    } finally {
      await sql`UPDATE company_settings SET pohoda_vymereni_dph = FALSE`;
    }
  });

  test('údaje doplněné až po odeslání se hlásí jen u dokladu, kterému v POHODĚ chybí', async () => {
    const m = '2024-03';
    const prijata = (prepis) => faktura({ type: 'received', supplier: `Dodavatel ${r}`, issue_date: '2024-03-10', taxable_date: '2024-03-10', ...prepis });
    const mala = await prijata();
    const velka = await prijata({ amount: 10000, vat_amount: 2100, total_amount: 12100 });
    const velkaVMene = await prijata({ currency: 'XUZ', supplier_ico: '87654321', amount: 400, vat_amount: 84, total_amount: 484 });
    const zmenena = await prijata();
    const zahranicni = await prijata({ currency: 'XUZ', supplier_country: 'Irsko', amount: 40, vat_amount: 0, total_amount: 40 });
    const bezDph = { vat_amount: 0, total_amount: 200, amount: 200 };
    const [zCiziny, zTuzemska] = [await prijata(bezDph), await prijata({ ...bezDph, currency: 'XUZ' })];
    await req.post('/ucetnictvi/uzaverka', { mesic: m, presto: '1' });
    await sql`UPDATE accounting_invoices SET supplier_dic = 'CZ12345678' WHERE id = ANY(${[mala.id, velka.id, velkaVMene.id, zmenena.id]})`;
    await sql`UPDATE accounting_invoices SET supplier_dic = 'IE1234567AB' WHERE id = ${zahranicni.id}`;
    await sql`UPDATE accounting_invoices SET total_amount = 243 WHERE id = ${zmenena.id}`;
    await sql`UPDATE accounting_invoices SET supplier_country = 'Irsko' WHERE id = ${zCiziny.id}`;
    await sql`UPDATE accounting_invoices SET supplier_dic = 'CZ12345678' WHERE id = ${zTuzemska.id}`;
    const html = await (await req.get(`/ucetnictvi/uzaverka?mesic=${m}`)).text();
    const nalez = html.match(/data-kontrola="zmenene"[\s\S]*?<\/div>\s*<\/div>/)[0];
    for (const f of [velka, velkaVMene, zmenena]) assert.ok(nalez.includes(f.number), f.id);
    assert.ok(nalez.includes(zahranicni.number), 'v části A.2 limit není');
    for (const f of [zCiziny, zTuzemska]) assert.ok(nalez.includes(f.number), 'k samovyměření nově patří, nebo už nepatří');
    assert.ok(!nalez.includes(mala.number), 'malému dokladu DIČ v hlášení nechybí');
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
