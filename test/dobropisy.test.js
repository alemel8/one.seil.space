// Dobropisy (opravné daňové doklady k vydaným fakturám, src/dobropisy.js,
// migrace 100): výpočet řádků, vystavení v databázi, PDF, export do POHODY
// a stránky proti běžícímu serveru (formulář, detail, seznam, storno
// objednávky s dobropisem, smazání faktury s dobropisem).
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test --test-concurrency=1 test/dobropisy.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  ChybaDobropisu, dobropisyFaktury, polozkyKOprave, radkyDobropisu, vyberZFormulare, vystavDobropis, zbyvaZFaktury,
  zpusobVraceni,
} from '../src/dobropisy.js';
import { buildPohodaXml } from '../src/pohoda.js';
import { renderInvoiceHtml } from '../src/pdf.js';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

const polozka = (id, quantity, total, amount, prepis = {}) => ({
  id, name: `Položka ${id}`, quantity, unit: 'ks', vat_rate: 21, price_per_unit: amount / quantity, amount, total,
  vraceno_kusu: 0, vraceno_zaklad: 0, vraceno_celkem: 0, zbyva_kusu: quantity, ...prepis,
});

describe('bez databáze', () => {
  test('celá faktura: všechny zbývající kusy, částky odečtem toho, co už vrátily dřívější dobropisy', () => {
    const polozky = [
      polozka(1, 3, 363, 300),
      polozka(2, 1, 121, 100, { vraceno_kusu: 1, vraceno_zaklad: 100, vraceno_celkem: 121, zbyva_kusu: 0 }),
      polozka(3, 3, 100, 82.64, { vraceno_kusu: 1, vraceno_zaklad: 27.55, vraceno_celkem: 33.33, zbyva_kusu: 2 }),
    ];
    const radky = radkyDobropisu(polozky, null);
    assert.deepEqual(radky.map(r => [r.itemId, r.quantity, r.total, r.amount, r.vatAmount]), [
      [1, 3, 363, 300, 63],
      [3, 2, 66.67, 55.09, 11.58],
    ], 'vrácená položka 2 se vynechá, zbytek položky 3 vyjde na haléř (100 − 33,33)');
  });

  test('vybrané kusy poměrem, nad zbytek chyba, neznámá položka chyba, nula se vynechá', () => {
    const polozky = [polozka(1, 3, 100, 82.64), polozka(2, 2, 242, 200)];
    const [r] = radkyDobropisu(polozky, [{ itemId: 1, kusy: 1 }, { itemId: 2, kusy: 0 }]);
    assert.deepEqual([r.itemId, r.quantity, r.total, r.amount], [1, 1, 33.33, 27.55]);
    assert.equal(radkyDobropisu(polozky, [{ itemId: 2, kusy: 0 }]).length, 0);
    assert.throws(() => radkyDobropisu(polozky, [{ itemId: 2, kusy: 3 }]), (e) => e instanceof ChybaDobropisu && e.kod === 'pocet');
    assert.throws(() => radkyDobropisu(polozky, [{ itemId: 99, kusy: 1 }]), (e) => e.kod === 'polozky');
  });

  test('zbývá z faktury: stornované dobropisy se nepočítají', () => {
    const f = { total_amount: 500 };
    assert.equal(zbyvaZFaktury(f, []), 500);
    assert.equal(zbyvaZFaktury(f, [{ total_amount: -120.5, status: 'Nezaplacena' }, { total_amount: -100, status: 'Storno' }]), 379.5);
    assert.equal(zbyvaZFaktury(f, [{ total_amount: -500, status: 'Zaplacena' }]), 0);
  });

  test('výběr z formuláře a způsob vrácení podle platby', () => {
    assert.deepEqual(vyberZFormulare({ kusy_12: '2', kusy_13: '', kusy_14: '0', kusy_15: '1,5', jine: '3', kusy_x: '1' }),
      [{ itemId: 12, kusy: 2 }, { itemId: 15, kusy: 1.5 }]);
    assert.equal(zpusobVraceni('Platba kartou').kod, 'karta');
    assert.equal(zpusobVraceni('Převodem').kod, 'ucet');
    assert.equal(zpusobVraceni(undefined).kod, 'ucet', 'faktura mimo e-shop se vrací převodem');
    assert.match(zpusobVraceni('Platba kartou', { vraceno: true }).pdf, /vrátili/);
  });

  test('POHODA: opravný daňový doklad s párovým symbolem, datem opravy a zápornými částkami', () => {
    const xml = buildPohodaXml([{
      id: 'dbp-1', type: 'dobropis', number: '260400007', opravuje_number: '2025000123', status: 'Nezaplacena',
      issue_date: '2026-12-17', taxable_date: '2026-12-15', due_date: '2026-12-31', client_name: 'Zákazník',
      amount: -100, vat_amount: -21, total_amount: -121, currency: 'CZK', notes: '',
      _items: [{ name: 'Toner', quantity: 1, amount: -100, vat_amount: -21, total: -121, vat_rate: 21 }],
    }], { ico: '12345678' });
    assert.match(xml, /<inv:invoiceType>issuedCorrectiveTax<\/inv:invoiceType>/);
    assert.match(xml, /<typ:numberRequested>260400007<\/typ:numberRequested>/);
    assert.match(xml, /<inv:symPar>2025000123<\/inv:symPar>/);
    assert.match(xml, /<inv:dateTax>2026-12-15<\/inv:dateTax>/);
    // Snížení daně platí nejdřív dnem, kdy doklad vznikl a odešel (§ 42 odst. 6 ZDPH).
    assert.match(xml, /<inv:dateApplicationVAT>2026-12-17<\/inv:dateApplicationVAT>/);
    assert.match(xml, /<inv:dateKHDPH>2026-12-15<\/inv:dateKHDPH>/, 'do kontrolního hlášení patří den opravy');
    assert.match(xml, /<typ:priceHigh>-100\.00<\/typ:priceHigh>/);
    assert.match(xml, /<typ:priceHighVAT>-21\.00<\/typ:priceHighVAT>/);
    assert.match(xml, /<inv:symVar>260400007<\/inv:symVar>/, 'peníze se vracejí pod číslem dobropisu');
    assert.match(xml, /Opravný daňový doklad k faktuře 2025000123/);
    // Pořadí prvků podle XSD: symPar za symVar, před date; dateApplicationVAT za dateDue.
    assert.ok(xml.indexOf('<inv:symVar>') < xml.indexOf('<inv:symPar>') && xml.indexOf('<inv:symPar>') < xml.indexOf('<inv:date>'));
    assert.ok(xml.indexOf('<inv:dateDue>') < xml.indexOf('<inv:dateApplicationVAT>') && xml.indexOf('<inv:dateApplicationVAT>') < xml.indexOf('<inv:accounting>') + 1e9);
    // Vydaná faktura má párovým symbolem svoje číslo, datum uplatnění nedostane.
    const faktura = buildPohodaXml([{ id: 'f-1', type: 'issued', number: '2025000123', issue_date: '2026-12-01', amount: 100, vat_amount: 21, total_amount: 121, currency: 'CZK' }], {});
    assert.match(faktura, /issuedInvoice/);
    assert.match(faktura, /<inv:symPar>2025000123<\/inv:symPar>/);
    assert.doesNotMatch(faktura, /dateApplicationVAT/);
  });

  test('PDF: nadpis, opravovaný doklad, důvod, datum opravy a bez platebních instrukcí', async () => {
    const invoice = {
      id: 'dbp-2', type: 'dobropis', number: '260400008', status: 'Nezaplacena', issue_date: '2026-12-17', taxable_date: '2026-12-16',
      due_date: '2026-12-31', amount: -100, vat_amount: -21, total_amount: -121, currency: 'CZK', client_name: 'Zákazník',
    };
    const items = [{ name: 'Toner', quantity: 1, unit: 'ks', price_per_unit: -100, vat_rate: 21, amount: -100, vat_amount: -21, total: -121 }];
    const issuer = { name: 'SEIL s.r.o.', ico: '1', bank_account: '111/0100', iban: 'CZ6508000000192000145399' };
    const html = await renderInvoiceHtml({ invoice, items, issuer, vatSummary: [{ rate: 21, base: -100, vat: -21, total: -121 }],
      dobropis: { fakturaCislo: '2025000123', fakturaDuzp: '2026-12-01', duvod: 'Storno objednávky', vraceni: 'Částku vrátíme na platební kartu, kterou jste platili.' } });
    assert.match(html, /OPRAVNÝ DAŇOVÝ DOKLAD/);
    assert.match(html, /K VRÁCENÍ/);
    assert.match(html, /Opravovaný doklad[\s\S]*2025000123/);
    assert.match(html, /Storno objednávky/);
    assert.match(html, /16\. 12\. 2026/);
    assert.match(html, /Celkem k vrácení/);
    assert.match(html, /vrátíme na platební kartu/);
    assert.doesNotMatch(html, /Platební instrukce|QR platba|Variabilní symbol|Splatnost/);
    const vraceno = await renderInvoiceHtml({ invoice: { ...invoice, status: 'Zaplacena' }, items, issuer, vatSummary: [], dobropis: {} });
    assert.match(vraceno, /VRÁCENO/);
    assert.match(vraceno, /Celkem vráceno/);
  });
});

describe('v databázi', { skip: PRESKOCIT }, () => {
  let sql, rada, puvodniCitac;
  const r = crypto.randomBytes(4).toString('hex');
  const faktury = [];

  const faktura = async ({ polozky = [[2, 242, 200], [1, 121, 100]], prepis = {} } = {}) => {
    const id = `dbp-${r}-${faktury.length}`;
    const amount = polozky.reduce((s, p) => s + p[2], 0);
    const total = polozky.reduce((s, p) => s + p[1], 0);
    await sql`INSERT INTO accounting_invoices ${sql({
      id, type: 'issued', status: 'Zaplacena', number: `9951${crypto.randomInt(1e5, 9e5)}`, issue_date: '2026-12-01',
      taxable_date: '2026-11-30', due_date: '2026-12-15', amount: polozky.length ? amount : 1000, vat_amount: polozky.length ? total - amount : 210,
      total_amount: polozky.length ? total : 1210, currency: 'CZK', client_name: `Klient ${r}`, client_email: 'klient@dobropis-test.cz',
      pohoda_predkontace: '3Fv', ...prepis,
    })}`;
    for (const [q, t, a] of polozky) {
      await sql`INSERT INTO accounting_invoice_items (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total)
                VALUES (${id}, ${`Zboží ${q}`}, ${q}, 'ks', ${a / q}, 21, ${a}, ${t - a}, ${t})`;
    }
    faktury.push(id);
    return id;
  };
  const chyba = (kod) => (e) => e instanceof ChybaDobropisu && e.kod === kod;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [rada] = await sql`SELECT * FROM invoice_number_series WHERE entity_type = 'dobropis' AND active = TRUE ORDER BY id LIMIT 1`;
    puvodniCitac = rada.current_number;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM accounting_invoices WHERE opravuje_invoice_id = ANY(${faktury})`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury})`;
    await sql`UPDATE invoice_number_series SET current_number = ${puvodniCitac} WHERE id = ${rada.id}`;
    await sql.end();
  });

  test('migrace: řada RR04NNNNN, typ a kontrola znaménka', async () => {
    assert.equal(rada.format, 'YY04NNNNN');
    assert.equal(rada.shop_id, null);
    const fid = await faktura();
    await assert.rejects(sql`INSERT INTO accounting_invoices (id, type, number, total_amount, opravuje_invoice_id)
                              VALUES (${`dbp-${r}-kladny`}, 'dobropis', 'X', 10, ${fid})`, /accounting_invoices_dobropis_check/);
    await assert.rejects(sql`INSERT INTO accounting_invoices (id, type, number, total_amount)
                              VALUES (${`dbp-${r}-bez`}, 'dobropis', 'X', -10)`, /accounting_invoices_dobropis_check/);
  });

  test('celá faktura: záporné částky, položky s vazbou, údaje faktury a číslo z řady', async () => {
    const fid = await faktura();
    const now = new Date('2026-12-17T10:00:00+01:00');
    const pred = (await sql`SELECT current_number FROM invoice_number_series WHERE id = ${rada.id}`)[0].current_number;
    const d = await vystavDobropis(sql, { invoiceId: fid, duvod: 'odstoupeni', datumOpravy: '2026-12-16', now });
    assert.equal(d.type, 'dobropis');
    assert.equal(d.number, `2604${String(pred + 1).padStart(5, '0')}`);
    assert.equal(Number(d.total_amount), -363);
    assert.equal(Number(d.amount), -300);
    assert.equal(Number(d.vat_amount), -63);
    assert.equal(d.opravuje_invoice_id, fid);
    assert.equal(d.status, 'Nezaplacena');
    assert.equal(d.client_email, 'klient@dobropis-test.cz');
    assert.equal(d.pohoda_predkontace, '3Fv');
    const [den] = await sql`SELECT issue_date::text AS v, taxable_date::text AS t, due_date::text AS s FROM accounting_invoices WHERE id = ${d.id}`;
    assert.deepEqual([den.v, den.t, den.s], ['2026-12-17', '2026-12-16', '2026-12-31']);
    const radky = await sql`SELECT quantity::float8 AS q, total::float8 AS t, opravuje_item_id FROM accounting_invoice_items WHERE invoice_id = ${d.id} ORDER BY id`;
    assert.deepEqual(radky.map(x => [x.q, x.t]), [[2, -242], [1, -121]]);
    assert.ok(radky.every(x => x.opravuje_item_id));
    // Nic nezbývá: další dobropis nejde.
    await assert.rejects(vystavDobropis(sql, { invoiceId: fid, duvod: 'storno', now }), chyba('polozky'));
    assert.equal(zbyvaZFaktury({ total_amount: 363 }, await dobropisyFaktury(sql, fid)), 0);
  });

  test('po částech: kusy se hlídají, zbytek vyjde na haléř, storno dobropisu ho uvolní', async () => {
    const fid = await faktura({ polozky: [[3, 100, 82.64]] });
    const [p] = await polozkyKOprave(sql, fid);
    const a = await vystavDobropis(sql, { invoiceId: fid, vyber: [{ itemId: p.id, kusy: 1 }], duvod: 'reklamace' });
    assert.equal(Number(a.total_amount), -33.33);
    await assert.rejects(vystavDobropis(sql, { invoiceId: fid, vyber: [{ itemId: p.id, kusy: 3 }], duvod: 'reklamace' }), chyba('pocet'));
    const b = await vystavDobropis(sql, { invoiceId: fid, duvod: 'reklamace' });
    assert.equal(Number(b.total_amount), -66.67, 'zbytek = 100 − 33,33');
    await sql`UPDATE accounting_invoices SET status = 'Storno' WHERE id = ${a.id}`;
    const [po] = await polozkyKOprave(sql, fid);
    assert.equal(po.zbyva_kusu, 1);
    const c = await vystavDobropis(sql, { invoiceId: fid, duvod: 'reklamace' });
    assert.equal(Number(c.total_amount), -33.33);
  });

  test('faktura bez položek jen celá, storno faktura a neznámý důvod ne', async () => {
    const bez = await faktura({ polozky: [] });
    await assert.rejects(vystavDobropis(sql, { invoiceId: bez, vyber: [{ itemId: 1, kusy: 1 }], duvod: 'jine' }), chyba('polozky'));
    const d = await vystavDobropis(sql, { invoiceId: bez, duvod: 'sleva' });
    assert.equal(Number(d.total_amount), -1210);
    const [radek] = await sql`SELECT vat_rate::float8 AS s, amount::float8 AS a FROM accounting_invoice_items WHERE invoice_id = ${d.id}`;
    assert.deepEqual([radek.s, radek.a], [21, -1000]);

    const storno = await faktura({ prepis: { status: 'Storno' } });
    await assert.rejects(vystavDobropis(sql, { invoiceId: storno, duvod: 'storno' }), chyba('faktura'));
    await assert.rejects(vystavDobropis(sql, { invoiceId: await faktura(), duvod: 'neznamy' }), chyba('duvod'));
    await assert.rejects(vystavDobropis(sql, { invoiceId: await faktura(), duvod: 'storno', datumOpravy: 'zitra' }), chyba('datum'));
  });

  test('číslo obsazené opravným dokladem z POHODY (vydaná faktura RR04…) se nepoužije a nic nevznikne', async () => {
    const [{ current_number: citac }] = await sql`SELECT current_number FROM invoice_number_series WHERE id = ${rada.id}`;
    const dalsi = `2604${String(citac + 1).padStart(5, '0')}`;
    const pohoda = await faktura({ polozky: [], prepis: { number: dalsi, total_amount: -50, amount: -50, vat_amount: 0, source: 'pohoda' } });
    const fid = await faktura();
    await assert.rejects(vystavDobropis(sql, { invoiceId: fid, duvod: 'storno', now: new Date('2026-12-17T10:00:00+01:00') }), chyba('rada-obsazena'));
    assert.equal((await sql`SELECT current_number FROM invoice_number_series WHERE id = ${rada.id}`)[0].current_number, citac, 'čítač se vrátil s transakcí');
    assert.equal((await dobropisyFaktury(sql, fid)).length, 0);
    await sql`DELETE FROM accounting_invoices WHERE id = ${pohoda}`;
  });
});

describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql, req, uzivatel, sid, shopId;
  const faktury = [];
  const objednavky = [];

  const faktura = async (prepis = {}) => {
    const id = `dbs-${r}-${faktury.length}`;
    await sql`INSERT INTO accounting_invoices ${sql({
      id, type: 'issued', status: 'Zaplacena', number: `9952${crypto.randomInt(1e5, 9e5)}`, issue_date: '2026-12-01',
      due_date: '2026-12-15', amount: 200, vat_amount: 42, total_amount: 242, currency: 'CZK', client_name: `Klient ${r}`,
      client_email: 'klient@dobropis-test.cz', ...prepis,
    })}`;
    await sql`INSERT INTO accounting_invoice_items (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total)
              VALUES (${id}, 'Toner', 2, 'ks', 100, 21, 200, 42, 242)`;
    faktury.push(id);
    return id;
  };
  const dobropisy = (fid) => sql`SELECT * FROM accounting_invoices WHERE opravuje_invoice_id = ${fid} ORDER BY created_at`;
  // Adresy detailů nesou veřejné ID (src/verejne-adresy.js): GET se starým id
  // vrací 302 a přesměrování obsluhy dostane veřejné ID.
  const vf = async (id) => `/ucetnictvi/vydane-faktury/${(await sql`SELECT public_id FROM accounting_invoices WHERE id = ${id}`)[0].public_id}`;
  const obj = async (id) => `/ucetnictvi/objednavky/${(await sql`SELECT public_id FROM shop_orders WHERE id = ${id}`)[0].public_id}`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`dbp-${r}@dobropis-test.cz`}, 'x', TRUE, TRUE) RETURNING id`;
    const p = await prihlas(sql, uzivatel.id);
    sid = p.sid;
    req = pozadavky(p.cookie);
    [{ id: shopId }] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`dbp-${r}`}, 'Test DBP', 'https://dobropis-test.cz', TRUE, 'Test DBP', 'obchod@dobropis-test.cz') RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM accounting_invoices WHERE opravuje_invoice_id = ANY(${faktury})`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('formulář, vystavení s e-mailem, detail, PDF, seznam a karta na faktuře', async () => {
    const fid = await faktura();
    const form = await req.get(`${await vf(fid)}/dobropis`);
    assert.equal(form.status, 200);
    const html = await form.text();
    assert.match(html, /Dobropis k faktuře/);
    assert.match(html, /name="kusy_\d+"/);

    const detailFaktury = await (await req.get(await vf(fid))).text();
    assert.match(detailFaktury, /data-vystavit-dobropis/);

    const [polozka] = await sql`SELECT id FROM accounting_invoice_items WHERE invoice_id = ${fid}`;
    const bezDuvodu = await req.post(`/ucetnictvi/vydane-faktury/${fid}/dobropis`, { rozsah: 'cela', duvod: '' });
    assert.equal(bezDuvodu.status, 302);
    assert.match(bezDuvodu.headers.get('location'), /chyba=duvod/);
    const bezPolozek = await req.post(`/ucetnictvi/vydane-faktury/${fid}/dobropis`, { rozsah: 'polozky', duvod: 'reklamace' });
    assert.match(bezPolozek.headers.get('location'), /chyba=polozky&duvod=reklamace/);

    const res = await req.post(`/ucetnictvi/vydane-faktury/${fid}/dobropis`, {
      rozsah: 'polozky', [`kusy_${polozka.id}`]: '1', duvod: 'reklamace', datum_opravy: '2026-12-16', poznamka: 'Vadný kus',
      odeslat: 'on', email: 'klient@dobropis-test.cz',
    });
    assert.equal(res.status, 302);
    const [d] = await dobropisy(fid);
    assert.ok(d, 'dobropis vznikl');
    assert.equal(Number(d.total_amount), -121);
    assert.equal(d.notes, 'Vadný kus');
    assert.equal(res.headers.get('location'), `${await vf(d.id)}?vystaven=1&emailSent=1`);
    const [mail] = await sql`SELECT status, email, subject FROM invoice_emails WHERE invoice_id = ${d.id}`;
    assert.equal(mail.status, 'odeslano');
    assert.match(mail.subject, new RegExp(`Opravný daňový doklad ${d.number} k faktuře`));

    const detail = await req.get(`${await vf(d.id)}?vystaven=1&emailSent=1`);
    assert.equal(detail.status, 200);
    const dh = await detail.text();
    assert.match(dh, new RegExp(`Dobropis ${d.number}`));
    assert.match(dh, /data-dobropis-vystaven/);
    assert.match(dh, /Vrácení peněz/);
    assert.match(dh, /data-vraceni="ucet"/);
    assert.match(dh, /K vrácení/);

    const pdf = await req.get(`${await vf(d.id)}/pdf`);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.match(pdf.headers.get('content-disposition'), new RegExp(`dobropis-${d.number}\\.pdf`));

    const seznam = await (await req.get(`/ucetnictvi/dobropisy?q=${d.number}`)).text();
    assert.match(seznam, new RegExp(d.number));
    assert.match(seznam, /<h1>Dobropisy<\/h1>/);
    assert.doesNotMatch(seznam, /modalCreate/, 'na Dobropisech není formulář Nová faktura');

    const sKartou = await (await req.get(await vf(fid))).text();
    assert.match(sKartou, /data-dobropisy-faktury/);
    assert.match(sKartou, /Zbývá opravit 121,00/);
  });

  test('stav dobropisu: Vráceno s datem, Po splatnosti ne; faktura s dobropisem nejde smazat, dobropis ano', async () => {
    const fid = await faktura();
    await req.post(`/ucetnictvi/vydane-faktury/${fid}/dobropis`, { rozsah: 'cela', duvod: 'storno' });
    const [d] = await dobropisy(fid);
    assert.equal((await req.post(`/ucetnictvi/vydane-faktury/${d.id}/stav`, { status: 'Po splatnosti' })).status, 400);
    await req.post(`/ucetnictvi/vydane-faktury/${d.id}/stav`, { status: 'Zaplacena', paid_date: '2026-12-18' });
    const [po] = await sql`SELECT status, paid_date::text AS p FROM accounting_invoices WHERE id = ${d.id}`;
    assert.deepEqual([po.status, po.p], ['Zaplacena', '2026-12-18']);
    assert.match(await (await req.get(await vf(d.id))).text(), /Vráceno 18\. 12\. 2026/);

    const smazatFakturu = await req.post(`/ucetnictvi/vydane-faktury/${fid}/smazat`);
    assert.match(smazatFakturu.headers.get('location'), /smazatError=dobropis/);
    const smazatDobropis = await req.post(`/ucetnictvi/vydane-faktury/${d.id}/smazat`);
    assert.equal(smazatDobropis.headers.get('location'), '/ucetnictvi/dobropisy?smazano=1');
    assert.equal((await dobropisy(fid)).length, 0);
  });

  test('POHODA: export vydaných bere i dobropis jako opravný daňový doklad', async () => {
    const fid = await faktura();
    await req.post(`/ucetnictvi/vydane-faktury/${fid}/dobropis`, { rozsah: 'cela', duvod: 'storno' });
    const [d] = await dobropisy(fid);
    const res = await req.post('/ucetnictvi/vydane-faktury/pohoda-xml', { ids: d.id });
    assert.equal(res.status, 200);
    const xml = await res.text();
    assert.match(xml, /issuedCorrectiveTax/);
    const [f] = await sql`SELECT number FROM accounting_invoices WHERE id = ${fid}`;
    assert.match(xml, new RegExp(`<inv:symPar>${f.number}</inv:symPar>`));
  });

  test('storno objednávky s fakturou: dobropis na zbytek a detail s Stripe; bez zaškrtnutí nic', async () => {
    const zalozObjednavku = async (platba) => {
      const oid = `dbs-o-${r}-${objednavky.length}`;
      await sql`INSERT INTO shop_orders ${sql({
        id: oid, shop_id: shopId, order_number: `26${crypto.randomInt(1e6, 9e6)}`, status: 'Vyřízena', payment_method: platba,
        total_price: 242, email: 'zakaznik@dobropis-test.cz', first_name: 'Jana', last_name: 'Testová',
      })}`;
      objednavky.push(oid);
      return oid;
    };
    const oid = await zalozObjednavku('Platba kartou');
    // Faktura z e-shopu adresu neukládá: dobropis jde na e-mail objednávky.
    const fid = await faktura({ order_id: oid, shop_id: shopId, client_email: '' });
    const detail = await (await req.get(await obj(oid))).text();
    assert.match(detail, /data-dobropis-pri-stornu/);

    const res = await req.post(`/ucetnictvi/objednavky/${oid}/stav`, { status: 'Stornována', send_email: 'on', dobropis: 'on' });
    assert.equal(res.status, 302);
    const [d] = await dobropisy(fid);
    assert.ok(d, 'dobropis vznikl');
    assert.equal(d.duvod_opravy, 'storno');
    assert.equal(Number(d.total_amount), -242);
    assert.match(res.headers.get('location'), /vystaven=1&emailSent=1/);
    const [mail] = await sql`SELECT email, status FROM invoice_emails WHERE invoice_id = ${d.id}`;
    assert.deepEqual([mail.email, mail.status], ['zakaznik@dobropis-test.cz', 'odeslano']);
    const dh = await (await req.get(await vf(d.id))).text();
    assert.match(dh, /data-vraceni="karta"/);
    assert.match(dh, /dashboard\.stripe\.com\/search\?query=26\d{6}/);

    // Opakované uložení storna dobropis znovu nevystaví.
    await req.post(`/ucetnictvi/objednavky/${oid}/stav`, { status: 'Stornována', dobropis: 'on' });
    assert.equal((await dobropisy(fid)).length, 1);

    const oid2 = await zalozObjednavku('Převodem');
    const fid2 = await faktura({ order_id: oid2, shop_id: shopId });
    const bez = await req.post(`/ucetnictvi/objednavky/${oid2}/stav`, { status: 'Stornována' });
    assert.equal(bez.headers.get('location'), await obj(oid2));
    assert.equal((await dobropisy(fid2)).length, 0);
  });
});
