// Úprava položek přijaté objednávky (požadavek majitele 27. 12. 2026,
// src/uprava-objednavky.js, src/katalog-objednavky.js, migrace 104):
//
//  - čisté funkce: výměna, odebrání, přidání, počty a ceny, procentní sleva,
//    částka mimo řádky, chyby; změna dobírky (zmenDobirku) podle odpovědí;
//  - proti serveru: katalog jen e-shopu objednávky, dobírka u Zásilkovny
//    (změna, zrušení a nové podání, odmítnutí, výpadek), zálohová faktura,
//    zaplacená objednávka, sklad a rozpad vydané objednávky, překážky, práva;
//  - v prohlížeči: výběr s hledáním, přepočet, ✕, uložení, chyba a telefon.
//
// Server musí běžet s PACKETA_API_PASSWORD a PACKETA_SOAP_URL na 127.0.0.1
// (stejná hodnota i pro test: na té adrese poslouchá falešná Zásilkovna).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> PACKETA_SOAP_URL=http://127.0.0.1:4012/api/soap \
//   node --test test/uprava-objednavky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { CHYBY_UPRAVY, ChybaUpravy, automatickaSleva, procentaSlevy, popisZmen, prekazkaUpravy, radkyFormulare, sestavUpravu } from '../src/uprava-objednavky.js';
import { ChybaDobirky, zmenDobirku } from '../src/packeta.js';
import * as S from '../src/sklad.js';
import { closeAll } from '../src/db.js';

const SOAP_OK = (x = '') => `<?xml version="1.0"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body>${x}</SOAP-ENV:Body></SOAP-ENV:Envelope>`;
const SOAP_FAULT = (druh) => SOAP_OK(`<SOAP-ENV:Fault><faultcode>SOAP-ENV:Server</faultcode><faultstring>chyba</faultstring><detail><${druh}/></detail></SOAP-ENV:Fault>`);
const COD = (n) => SOAP_OK(`<ns1:packetCodResponse><packetCodResult>${n}</packetCodResult></ns1:packetCodResponse>`);

const KATALOG = [
  { sku: 'A-1', nazev: 'Příze A', cena: 100, kod: 'KA', nakup: null, produktId: 'recA' },
  { sku: 'B-2', nazev: 'Příze B', cena: 150, kod: 'KB', nakup: 80, produktId: 'recB' },
];
const POLOZKY = [
  { id: 1, sku: 'A-1', name: 'Příze A', quantity: 2, price: '100.00' },
  { id: 2, sku: 'X-9', name: 'Stará příze', quantity: 1, price: '50.00' },
  { id: 3, sku: 'SLEVA-REG', name: 'Sleva pro registrované (5 %)', quantity: 1, price: '-13.00' },
  { id: 4, sku: 'DOPRAVA', name: 'Doprava', quantity: 1, price: '79.00' },
];
const sestav = (radky, prepis = {}) => sestavUpravu({ polozky: POLOZKY, katalog: KATALOG, celkem: '316.00', ...prepis, radky: radky.map((r) => ({ id: null, ks: '', cena: '', ...r })) });
const kod = (k) => (e) => e instanceof ChybaUpravy && e.kod === k && Boolean(CHYBY_UPRAVY[k]);

describe('čisté funkce', () => {
  test('výměna bere název, cenu i kód z katalogu, sleva se přepočítá', () => {
    const v = sestav([{ id: 1, volba: 'b-2', ks: '2', cena: '150' }]);
    assert.deepEqual([v.po[0].sku, v.po[0].name, v.po[0].price, v.po[0].supplier_code, v.po[0].cost_price, v.po[0].cost_price_vat_included],
      ['B-2', 'Příze B', 150, 'KB', 80, false]);
    assert.equal(v.po[2].price, -18, '5 % z 350 = 17,5');
    assert.equal(v.celkem, 350 - 18 + 79);
    assert.equal(v.zmenaZbozi, true);
  });
  test('odebrání, přidání, změna počtu i ceny; chybějící řádek zůstává', () => {
    assert.equal(sestav([{ id: 2, volba: '' }]).po.length, 3);
    const v = sestav([{ id: 1, volba: '=', ks: '3', cena: '90,50' }, { volba: 'B-2', ks: '', cena: '' }]);
    assert.deepEqual([v.po[0].quantity, v.po[0].price], [3, 90.5]);
    assert.deepEqual([v.po[4].id, v.po[4].sku, v.po[4].quantity, v.po[4].price], [null, 'B-2', 1, 150]);
    assert.equal(v.po[1].sku, 'X-9');
  });
  test('beze změny: nic; jen cena dopravy: zboží stejné', () => {
    const nic = sestav(POLOZKY.map((p) => ({ id: p.id, volba: '=', ks: String(p.quantity), cena: String(p.price) })));
    assert.deepEqual([nic.zmeneno, nic.zmenaZbozi, nic.celkem], [false, false, 316]);
    const d = sestav([{ id: 4, volba: '=', cena: '0' }]);
    assert.deepEqual([d.zmeneno, d.zmenaZbozi, d.celkem], [true, false, 237]);
  });
  test('částka mimo řádky se zachová, sleva bez shody procent zůstává ruční', () => {
    assert.equal(sestav([{ id: 2, volba: '' }], { celkem: '400.00' }).celkem, 400 - 50 + 3);
    const jina = POLOZKY.map((p) => (p.id === 3 ? { ...p, price: '-40.00' } : p));
    assert.equal(automatickaSleva(jina[2], jina), null);
    assert.equal(automatickaSleva(POLOZKY[2], POLOZKY), 5);
    assert.equal(sestav([{ id: 2, volba: '' }], { polozky: jina, celkem: '289' }).po.find((p) => p.id === 3).price, '-40.00');
    assert.equal(procentaSlevy({ sku: 'SLEVA-REG', name: 'Sleva s kódem VLNENKA5 (7,5 %)' }), 7.5);
    assert.equal(procentaSlevy({ sku: 'DOPRAVA', name: 'Doprava (5 %)' }), null);
  });
  test('chyby', () => {
    assert.throws(() => sestav([{ id: 1, volba: 'CIZI-1', ks: '1', cena: '1' }]), kod('katalog'));
    assert.throws(() => sestav([{ id: 4, volba: 'B-2' }]), kod('katalog'));
    for (const ks of ['0', '-1', '1,5', '1000', 'x']) assert.throws(() => sestav([{ id: 1, volba: '=', ks, cena: '1' }]), kod('pocet'), ks);
    for (const cena of ['-1', 'x', '1,234']) assert.throws(() => sestav([{ id: 1, volba: '=', ks: '1', cena }]), kod('cena'), cena);
    assert.throws(() => sestav([{ id: 4, volba: '=', cena: '-79' }]), kod('cena'));
    assert.throws(() => sestav([{ id: 1, volba: '' }, { id: 2, volba: '' }]), kod('prazdna'));
    assert.throws(() => sestav([{ id: 1, volba: '=', ks: '1', cena: '0' }, { id: 2, volba: '' }, { id: 4, volba: '=', cena: '0' }]), kod('celkem'));
  });
  test('formulář: jen řetězce, id jen číslo', () => {
    assert.deepEqual(radkyFormulare({ radek_0_id: '7', radek_0_volba: '=', radek_0_ks: ' 2 ', radek_0_cena: ['1', '2'], radek_2_id: 'x', radek_2_volba: 'A-1', radek_5_ks: '1' }),
      [{ id: 7, volba: '=', ks: '2', cena: '' }, { id: null, volba: 'A-1', ks: '', cena: '' }]);
  });
  test('pořadí: podle pozice, bez ní na místě; nový kamkoli; stejné zboží', () => {
    const v = sestav([{ id: 2, volba: '=', pozice: 0 }, { id: 1, volba: '=', pozice: 1 }, { volba: 'B-2', pozice: 2 }, { id: 3, volba: '=', pozice: 3 }, { id: 4, volba: '=', pozice: 4 }]);
    assert.deepEqual(v.po.map((p) => p.sku), ['X-9', 'A-1', 'B-2', 'SLEVA-REG', 'DOPRAVA']);
    const jen = sestav([{ id: 1, volba: '=', ks: '2', pozice: 1 }, { id: 2, volba: '=', pozice: 0 }, { id: 3, volba: '=', pozice: 2 }]);
    assert.deepEqual([jen.po.map((p) => p.id), jen.zmeneno, jen.zmenaZbozi, jen.celkem], [[2, 1, 3, 4], true, false, 316]);
    assert.deepEqual(popisZmen(POLOZKY, jen.po), ['Změněno pořadí položek']);
    const f = { radek_0_id: '7', radek_0_volba: '=', radek_1_id: '8', radek_1_volba: '=' };
    assert.deepEqual(radkyFormulare({ ...f, poradi: '1,0' }).map((x) => x.pozice), [1, 0]);
    assert.deepEqual(radkyFormulare({ ...f, poradi: '1,x' }).map((x) => x.pozice), [undefined, undefined]);
  });
  test('překážky: balík na cestě zpátky, odeslaná do skladu, jen se skladem', () => {
    const stav = { faktura: false, nabidka: false, expedice: false, maSklad: true, balikNejisty: false, nova: false, dobirka: true, prevod: false, zaplaceno: null };
    const o = { status: 'Přijata', currency: 'CZK', packet_status: '', tracking_number: 'Z1' };
    assert.equal(prekazkaUpravy(o, stav), '');
    assert.equal(prekazkaUpravy({ ...o, packet_status: 'posted back' }, stav), 'prevzata');
    assert.equal(prekazkaUpravy({ ...o, packet_status: 'received data' }, stav), '');
    assert.equal(prekazkaUpravy({ ...o, warehouse_sent_at: new Date() }, stav), 'sklad');
    assert.equal(prekazkaUpravy({ ...o, warehouse_sent_at: new Date() }, { ...stav, maSklad: false }), '');
    assert.equal(prekazkaUpravy({ ...o, tracking_number: '' }, { ...stav, nova: true }), 'zaklada');
    assert.equal(prekazkaUpravy(o, { ...stav, dobirka: false }), 'platba');
  });
  test('popis změn', () => {
    const p = (id, sku, name, quantity, price) => ({ id, sku, name, quantity, price });
    assert.deepEqual(popisZmen([p(1, 'A', 'Á', 1, 10), p(2, 'B', 'Bé', 1, 5), p(3, 'C', 'Cé', 1, 5)], [p(1, 'D', 'Dé', 2, 20), p(3, 'C', 'Cé', 2, 5), p(9, 'E', 'É', 1, 1)]), [
      'Vyměněno: Á (1 ks po 10 Kč) → Dé (2 ks po 20 Kč)', 'Odebráno: Bé (1 ks po 5 Kč)', 'Změněno: Cé (1 ks po 5 Kč) → Cé (2 ks po 5 Kč)', 'Přidáno: É (1 ks po 1 Kč)',
    ]);
  });
});

describe('zmenDobirku', () => {
  const heslo = process.env.PACKETA_API_PASSWORD;
  before(() => { process.env.PACKETA_API_PASSWORD = 'testheslo1234567890'; });
  after(() => { if (heslo === undefined) delete process.env.PACKETA_API_PASSWORD; else process.env.PACKETA_API_PASSWORD = heslo; });
  const f = (odpovedi, volani = []) => async (_u, init) => {
    const m = init.headers.SOAPAction.split('/').pop();
    volani.push([m, init.body]);
    if (odpovedi[m] instanceof Error) throw odpovedi[m];
    return new Response(odpovedi[m]);
  };
  const druh = (d) => (e) => e instanceof ChybaDobirky && e.druh === d;
  test('změní a ověří čtením; výpadek rozhodne čtení', async () => {
    const volani = [];
    assert.equal(await zmenDobirku('Z 123', 450, { fetchImpl: f({ updatePacket: SOAP_OK(), packetCod: COD('450.00') }, volani) }), 450);
    assert.deepEqual(volani.map((v) => v[0]), ['updatePacket', 'packetCod']);
    assert.match(volani[0][1], /<packetId>123<\/packetId>\s*<updateAttributes><cod>450<\/cod><\/updateAttributes>/);
    assert.equal(await zmenDobirku('Z1', 450, { fetchImpl: f({ updatePacket: new Error('timeout'), packetCod: COD(450) }) }), 450);
  });
  test('druhy chyb', async () => {
    const zkus = (odpovedi, d) => assert.rejects(zmenDobirku('Z1', 450, { fetchImpl: f(odpovedi) }), druh(d), d);
    await zkus({ updatePacket: SOAP_FAULT('TooLateToUpdateCodFault') }, 'pozde');
    await zkus({ updatePacket: SOAP_FAULT('CodUpdateNotAllowedFault') }, 'nejde');
    await zkus({ updatePacket: SOAP_FAULT('PacketIdFault') }, 'zasilka');
    await zkus({ updatePacket: SOAP_OK(), packetCod: COD(500) }, 'nejde');
    await zkus({ updatePacket: new Error('timeout'), packetCod: COD(500) }, 'nejiste');
    await zkus({ updatePacket: new Error('timeout'), packetCod: new Error('timeout') }, 'nejiste');
  });
});

const FALESNA = process.env.PACKETA_SOAP_URL ? new URL(process.env.PACKETA_SOAP_URL) : null;
describe('proti serveru', { skip: PRESKOCIT || (!FALESNA && 'bez PACKETA_SOAP_URL') }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const R = r.toUpperCase();
  const u = { users: [], sids: [], shops: [] };
  const packeta = { cod: new Map(), rezim: '', volani: [] };
  let sql; let shop; let cizi; let spravce; let omezeny; let zasilkovna; let web; let browser; let n = 0;
  const podaneWebem = [];

  const naslouchej = (server, port = 0, host = '127.0.0.1') => new Promise((ok) => server.listen(port, host, () => ok(server.address().port)));
  const zavri = (server) => new Promise((ok) => { if (!server) return ok(); server.closeAllConnections?.(); server.close(ok); });

  async function clovek(klic, { eshopy = null } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`upo-${klic}-${r}@example.invalid`}, 'x', 'Úprava', ${klic}, ${eshopy === null}, TRUE, ${eshopy !== null}) RETURNING id`;
    u.users.push(x.id);
    const { sid, cookie } = await prihlas(sql, x.id);
    u.sids.push(sid);
    return { id: x.id, cookie, ...pozadavky(cookie) };
  }
  async function eshop(klic) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret, warehouse_dispatch_days)
      VALUES (${`upo-${klic}-${r}`}, ${`Úprava ${klic} ${r}`}, ${web.url}, TRUE, 'Úprava', 'noreply@example.invalid', 'tajne', '{}') RETURNING *`;
    u.shops.push(s.id);
    await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu, zdroj, prepnuto_at) VALUES (${s.id}, 'dilna', 'one-seil', now())`;
    const z = (id, tabulka, pole) => sql`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole) VALUES (${s.id}, ${`rec${id}${klic}${r}`.padEnd(17, '0').slice(0, 17)}, ${tabulka}, ${sql.json(pole)})`;
    const produkt = `recP${klic}${r}`.padEnd(17, '0').slice(0, 17);
    await z('P', 'produkty', { nazev: `Merino ${klic}`, zakladniCena: 120, zobrazeno: true });
    const v = (id, sku, navic) => z(id, 'varianty', { sku, produkt: [produkt], zobrazeno: true, ...navic });
    await v('A', `${klic}A-${R}`, { nazev: 'Červená', kodDodavatele: `KA${R}`, skladDodavatele: 7 });
    await v('B', `${klic}B-${R}`, { nazev: 'Modrá', cena: 200, kodDodavatele: `KB${R}`, skladDodavatele: 0 });
    await v('C', `${klic}C-${R}`, { nazev: 'Skrytá', zobrazeno: false });
    await v('D', `${klic}D-${R}`, { nazev: 'Neprodejná', cena: 0 });
    await z('K', 'balicky', { nazev: 'Balíček zima', sku: `${klic}K-${R}`, cena: 900, zobrazeno: true });
    const rec = (id) => `rec${id}${klic}${r}`.padEnd(17, '0').slice(0, 17);
    await z('X', 'polozkyBalicku', { balicek: [rec('K')], varianta: [rec('A')], mnozstvi: 2 });
    await z('V', 'balicky', { nazev: 'Balíček s volbou', sku: `${klic}V-${R}`, cena: 500, zobrazeno: true });
    await z('Y', 'polozkyBalicku', { balicek: [rec('V')], produkt: [produkt], mnozstvi: 1 });
    return s;
  }
  const sku = (x) => `S${x}-${R}`;

  /** Objednávka 2× Červená po 120 + doprava 79 (+ dobírka 30), stará hodinu. */
  async function objednavka({ platba = 'Dobírka', stav = 'Přijata', tracking = null, zaloha = null, paid = null, eshopId = shop.id, stari = '1 hour' } = {}) {
    const id = `upo${r}${++n}`;
    const dob = platba === 'Dobírka';
    const cislo = tracking ?? (dob ? `Z${7000000000 + n}` : '');
    const celkem = dob ? 349 : 319;
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, first_name, last_name, pickup_point_id, pickup_point_name,
                               shipping_method, tracking_number, total_price, paid_at, created_at)
      VALUES (${id}, ${eshopId}, ${`U${r}${n}`}, ${stav}, ${platba}, 'jana@example.invalid', 'Jana', 'Upravená', '123', 'Brno', 'Zásilkovna',
              ${cislo}, ${celkem}, ${paid}, now() - ${stari}::interval)`;
    if (cislo) packeta.cod.set(cislo.slice(1), dob ? celkem : 0);
    await sql`INSERT INTO shop_order_items (order_id, sku, name, supplier_code, quantity, price) VALUES (${id}, ${sku('A')}, 'Merino Červená', ${`KA${R}`}, 2, 120)`;
    await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, 'DOPRAVA', 'Doprava', 1, 79)`;
    if (dob) await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, 'DOBIRKA', 'Dobírka', 1, 30)`;
    if (zaloha) {
      await sql`
        INSERT INTO accounting_invoices (id, type, number, status, shop_id, order_id, amount, vat_amount, total_amount, currency, source, paid_date)
        VALUES (${`${id}zf`}, 'proforma', ${`ZF${r}${n}`}, ${zaloha}, ${eshopId}, ${id}, 263.64, 55.36, ${celkem}, 'CZK', 'eshop', ${zaloha === 'Zaplacena' ? sql`CURRENT_DATE` : null})`;
    }
    return id;
  }
  const stavObj = async (id) => {
    const [o] = await sql`SELECT * FROM shop_orders WHERE id = ${id}`;
    return { ...o, celkem: Number(o.total_price), polozky: await sql`SELECT * FROM shop_order_items WHERE order_id = ${id} ORDER BY id` };
  };
  const posledni = async (id) => (await sql`SELECT * FROM objednavky_upravy WHERE order_id = ${id} ORDER BY id DESC LIMIT 1`)[0];
  const adresa = (id) => `/ucetnictvi/objednavky/${id}`;
  /** GET i přes přesměrování ze starého id na veřejné. */
  const nacti = (kdo, cesta, hlavicky = {}) => fetch(BASE + cesta, { headers: { cookie: kdo.cookie, ...hlavicky } });
  /** Tělo formuláře podle stránky, `zmena(telo, řádky)` ho upraví. */
  async function uloz(id, zmena, kdo = spravce) {
    const html = await (await nacti(kdo, adresa(id))).text();
    const otisk = html.match(/name="otisk" value="([0-9a-f]+)"/)?.[1] ?? '';
    const telo = { otisk };
    const o = await stavObj(id);
    o.polozky.forEach((p, i) => Object.assign(telo, { [`radek_${i}_id`]: p.id, [`radek_${i}_volba`]: '=', [`radek_${i}_ks`]: p.quantity, [`radek_${i}_cena`]: p.price }));
    zmena(telo);
    const res = await kdo.post(`${adresa(id)}/polozky`, telo);
    return { status: res.status, kam: res.headers.get('location') ?? '' };
  }
  const naModrou = (t) => { t.radek_0_volba = sku('B'); t.radek_0_ks = '1'; t.radek_0_cena = '200'; };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await serverBezi();
    zasilkovna = http.createServer(async (req, res) => {
      let telo = ''; for await (const k of req) telo += k;
      const m = String(req.headers.soapaction).split('/').pop();
      const id = telo.match(/<packetId>(\d+)</)?.[1];
      packeta.volani.push([m, id]);
      if (m === 'updatePacket') {
        if (packeta.rezim) return res.end(SOAP_FAULT(packeta.rezim));
        packeta.cod.set(id, Number(telo.match(/<cod>(\d+)</)[1]));
        return res.end(SOAP_OK());
      }
      if (m === 'packetCod') return res.end(COD(packeta.cod.get(id)));
      if (m === 'cancelPacket') { packeta.cod.delete(id); return res.end(SOAP_OK()); }
      res.statusCode = 404; res.end();
    });
    await naslouchej(zasilkovna, Number(FALESNA.port), FALESNA.hostname);
    const server = http.createServer(async (req, res) => {
      let telo = ''; for await (const k of req) telo += k;
      const d = JSON.parse(telo || '{}');
      const [o] = await sql`SELECT id, total_price FROM shop_orders WHERE order_number = ${String(d.orderNumber)}`;
      const tracking = `Z${crypto.randomInt(1e9, 9e9)}`;
      podaneWebem.push({ id: o.id, cod: Math.round(Number(o.total_price)), tracking });
      await sql`UPDATE shop_orders SET tracking_number = ${tracking} WHERE id = ${o.id} AND tracking_number = ''`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, tracking }));
    });
    web = { server, url: `http://127.0.0.1:${await naslouchej(server)}` };
    shop = await eshop('S');
    cizi = await eshop('T');
    spravce = await clovek('spravce');
    omezeny = await clovek('omezeny', { eshopy: [] });
  });

  after(async () => {
    await browser?.close();
    if (sql) {
      const orders = (await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${u.shops})`).map((x) => x.id);
      await sql`DELETE FROM nakupni_doklady WHERE shop_id = ANY(${u.shops})`;
      await sql`DELETE FROM sklad_pohyby WHERE order_id = ANY(${orders}) OR sklad_polozka_id IN (SELECT id FROM sklad_polozky WHERE kod LIKE ${`%${R}`})`;
      await sql`DELETE FROM sklad_doklady WHERE order_id = ANY(${orders})`;
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${orders})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${orders})`;
      await sql`DELETE FROM obchod_problemy WHERE shop_id = ANY(${u.shops})`;
      await sql`DELETE FROM sklad_vazby WHERE shop_id = ANY(${u.shops})`;
      await sql`DELETE FROM sklad_polozky WHERE kod LIKE ${`%${R}`}`;
      await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${u.shops})`;
      await sql`DELETE FROM warehouse_dispatches WHERE shop_id = ANY(${u.shops})`;
      await sql`DELETE FROM sortiment_zaznamy WHERE shop_id = ANY(${u.shops})`;
      await sql`DELETE FROM sortiment_eshopu WHERE shop_id = ANY(${u.shops})`;
      await sql`DELETE FROM shops WHERE id = ANY(${u.shops})`;
      await sql`DELETE FROM session WHERE sid = ANY(${u.sids})`;
      await sql`DELETE FROM users WHERE id = ANY(${u.users})`;
      await sql.end();
    }
    await closeAll();
    await zavri(zasilkovna);
    await zavri(web?.server);
  });

  test('katalog: jen e-shop objednávky, bez skrytých a neprodejných, s dostupností a ETagem', async () => {
    const id = await objednavka();
    const res = await nacti(spravce, `${adresa(id)}/katalog`);
    const { polozky } = await res.json();
    assert.deepEqual(polozky, [
      [sku('K'), 'Balíček zima', 900, ''],
      [sku('A'), 'Merino S - Červená', 120, ''],
      [sku('B'), 'Merino S - Modrá', 200, 'vyprodáno'],
    ]);
    const znovu = await nacti(spravce, `${adresa(id)}/katalog`, { 'if-none-match': res.headers.get('etag') });
    assert.equal(znovu.status, 304);
    const { kam } = await uloz(id, (t) => { t.radek_0_volba = `TA-${R}`; });
    assert.match(kam, /error=polozky-katalog&upravit=1/, 'produkt jiného e-shopu');
    assert.equal((await stavObj(id)).polozky[0].sku, sku('A'));
    // Balíček nese kódy složek, ať jde objednat u dodavatele.
    await uloz(id, (t) => { t.radek_0_volba = sku('K'); t.radek_0_ks = '1'; t.radek_0_cena = ''; });
    const [b] = (await stavObj(id)).polozky;
    assert.deepEqual([b.sku, b.supplier_code, Number(b.price)], [sku('K'), `KA${R} × 2`, 900]);
  });

  test('dobírka: výměna změní celkovou cenu i dobírku u Zásilkovny, historie a hláška', async () => {
    const id = await objednavka();
    const cislo = (await stavObj(id)).tracking_number;
    const { status, kam } = await uloz(id, naModrou);
    assert.equal(status, 302);
    assert.match(kam, /\?upraveno=1$/);
    const o = await stavObj(id);
    assert.equal(o.celkem, 309);
    assert.deepEqual([o.polozky[0].sku, o.polozky[0].name, o.polozky[0].supplier_code, o.polozky[0].quantity], [sku('B'), 'Merino S - Modrá', `KB${R}`, 1]);
    assert.equal(o.tracking_number, cislo, 'zásilka zůstala');
    assert.equal(packeta.cod.get(cislo.slice(1)), 309);
    const h = await posledni(id);
    assert.deepEqual([h.dobirka, Number(h.celkem_pred), Number(h.celkem_po), h.created_by, h.zaplaceno], ['zmenena', 349, 309, spravce.id, null]);
    const html = await (await spravce.get(kam)).text();
    assert.match(html, /data-upraveno[\s\S]*štítek vytiskněte znovu/);
    assert.match(html, /Vyměněno: Merino Červená \(2 ks po 120 Kč\) → Merino S - Modrá \(1 ks po 200 Kč\)/);
    assert.ok(!html.includes('\u2014'), 'bez dlouhé pomlčky');
  });

  test('pořadí: uloží se, nový produkt nad dopravou, Zásilkovna ani sklad se nevolá', async () => {
    const id = await objednavka({ platba: 'Bankovní převod', zaloha: 'Nezaplacená' });
    await uloz(id, (t) => { Object.assign(t, { radek_5_id: '', radek_5_volba: sku('B'), radek_5_ks: '1', radek_5_cena: '200', poradi: '5,0,1' }); });
    const nazvy = async () => (await stavObj(id)).polozky.map((p) => p.sku);
    assert.deepEqual(await nazvy(), [sku('B'), sku('A'), 'DOPRAVA']);
    const { kam } = await uloz(id, (t) => { t.poradi = '1,0,2'; });
    assert.match(kam, /upraveno=1/);
    assert.deepEqual(await nazvy(), [sku('A'), sku('B'), 'DOPRAVA']);
    const h = await posledni(id);
    assert.deepEqual([h.celkem_pred, h.upozorneni], [h.celkem_po, []]);
    const html = await (await spravce.get(kam)).text();
    assert.match(html, /celková cena zůstala/);
    assert.match(html, /<div>Změněno pořadí položek<\/div>/);
    const zf = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${`${id}zf`} ORDER BY id`;
    assert.match(JSON.stringify(zf[0]), /Červená/);
  });

  test('dobírka: stejná cena Zásilkovnu nevolá; odmítnutí a výpadek nic nezmění', async () => {
    const id = await objednavka();
    let pred = packeta.volani.length;
    await uloz(id, (t) => { t.radek_0_volba = sku('B'); t.radek_0_ks = '2'; t.radek_0_cena = '120'; });
    assert.equal((await stavObj(id)).polozky[0].sku, sku('B'));
    assert.equal(packeta.volani.length, pred);
    for (const [rezim, chyba] of [['TooLateToUpdateCodFault', 'pozde'], ['JinaChyba', 'nejiste'], ['PacketIdFault', 'zasilka']]) {
      packeta.rezim = rezim;
      const { kam } = await uloz(id, (t) => { t.radek_0_ks = '1'; });
      packeta.rezim = '';
      assert.match(kam, new RegExp(`error=polozky-dobirka-${chyba}&upravit=1`));
      const o = await stavObj(id);
      assert.deepEqual([o.celkem, o.polozky[0].quantity], [349, 2]);
    }
    assert.equal((await sql`SELECT 1 FROM objednavky_upravy WHERE order_id = ${id}`).length, 1);
  });

  test('dobírka nejde změnit: stará zásilka se zruší a web podá novou s novou částkou', async () => {
    const id = await objednavka();
    const stare = (await stavObj(id)).tracking_number;
    packeta.rezim = 'CodUpdateNotAllowedFault';
    const { kam } = await uloz(id, naModrou);
    packeta.rezim = '';
    assert.match(kam, /upraveno=1&balik=podano/);
    const o = await stavObj(id);
    assert.ok(packeta.volani.some(([m, z]) => m === 'cancelPacket' && z === stare.slice(1)));
    assert.deepEqual(podaneWebem.filter((p) => p.id === id).map((p) => [p.cod, p.tracking]), [[309, o.tracking_number]]);
    assert.notEqual(o.tracking_number, stare);
    assert.equal((await posledni(id)).dobirka, 'nova-zasilka');
  });

  test('převod nezaplacený: zálohová faktura dostane nové řádky a částku, číslo zůstane', async () => {
    const id = await objednavka({ platba: 'Bankovní převod', zaloha: 'Nezaplacena' });
    const { kam } = await uloz(id, naModrou);
    const [z] = await sql`SELECT * FROM accounting_invoices WHERE order_id = ${id}`;
    assert.deepEqual([Number(z.total_amount), Number(z.amount), Number(z.vat_amount), z.status], [279, 230.58, 48.42, 'Nezaplacena']);
    const radky = await sql`SELECT name, total FROM accounting_invoice_items WHERE invoice_id = ${z.id} ORDER BY id`;
    assert.deepEqual(radky.map((x) => [x.name, Number(x.total)]), [['Merino S - Modrá', 200], ['Doprava', 79]]);
    const html = await (await spravce.get(kam)).text();
    assert.match(html, /data-zalohova-znovu/);
    assert.doesNotMatch(html, /data-vratit/);
  });

  test('zaplacená: zlevnění řekne kolik vrátit i podruhé, zdražit nejde, zálohová zůstává', async () => {
    const id = await objednavka({ platba: 'Bankovní převod', zaloha: 'Zaplacena' });
    assert.match((await uloz(id, (t) => { t.radek_0_ks = '3'; })).kam, /error=polozky-zaplaceno&upravit=1/);
    const { kam } = await uloz(id, naModrou);
    assert.match(await (await spravce.get(kam)).text(), /data-vratit>[\s\S]*Vraťte mu 40,00 Kč/);
    assert.equal(Number((await sql`SELECT total_amount FROM accounting_invoices WHERE order_id = ${id}`)[0].total_amount), 319);

    const karta = await objednavka({ platba: 'Platba kartou', paid: new Date(), stav: 'Zaplaceno' });
    await uloz(karta, naModrou);
    await uloz(karta, (t) => { t.radek_0_cena = '100'; });
    const h = await posledni(karta);
    assert.deepEqual([Number(h.zaplaceno), Number(h.celkem_po), Number(h.vratit)], [319, 179, 140], 'zaplaceno z první úpravy');
    await uloz(karta, (t) => { t.radek_0_cena = '240'; });
    assert.equal((await stavObj(karta)).celkem, 319, 'zpátky do výše platby jde');
  });

  test('překážky a cizí změna: uložení nic nezmění, detail řekne proč', async () => {
    const zkus = async (volby, kodChyby, priprava) => {
      const id = await objednavka(volby);
      if (priprava) await priprava(id);
      const { kam } = await uloz(id, naModrou);
      assert.match(kam, new RegExp(`error=polozky-${kodChyby}$`), kodChyby);
      assert.equal((await stavObj(id)).polozky[0].sku, sku('A'));
      const html = await (await spravce.get(kam)).text();
      assert.doesNotMatch(html, /id="formPolozky"/, kodChyby);
      assert.match(html, /data-chyba-upravy/);
      assert.equal(/data-proc-nejde-upravit/.test(html), !['vyrizena', 'stornovana'].includes(kodChyby), kodChyby);
    };
    await zkus({ stav: 'Vyřízena' }, 'vyrizena');
    await zkus({ stav: 'Stornována' }, 'stornovana');
    await zkus({ platba: 'Platba kartou', stav: 'Čeká na platbu' }, 'platba');
    await zkus({ tracking: '', stari: '1 minute' }, 'zaklada');
    await zkus({}, 'prevzata', (id) => sql`UPDATE shop_orders SET packet_status = 'arrived' WHERE id = ${id}`);
    await zkus({}, 'faktura', (id) => sql`INSERT INTO accounting_invoices (id, type, number, status, shop_id, order_id) VALUES (${`${id}fv`}, 'issued', ${`FV${id}`}, 'Nezaplacena', ${shop.id}, ${id})`);

    const id = await objednavka();
    const { kam } = await uloz(id, (t) => { naModrou(t); t.otisk = 'jiny'; });
    assert.match(kam, /error=polozky-zmena$/);
    assert.match((await uloz(id, () => {})).kam, /\?saved=1$/, 'beze změny');
    assert.equal((await sql`SELECT 1 FROM objednavky_upravy WHERE order_id = ${id}`).length, 0);
    assert.notEqual((await nacti(omezeny, `${adresa(id)}/katalog`)).status, 200);
    const zakaz = await omezeny.post(`${adresa(id)}/polozky`, { radek_0_volba: '' });
    assert.ok(![200].includes(zakaz.status) && !/upraveno|saved/.test(zakaz.headers.get('location') ?? ''), 'mimo rozsah');
    assert.equal((await stavObj(id)).polozky.length, 3);
  });

  test('sklad: dorazilé kusy se vrátí, rozpad vydané objednávky se přepočítá, značka zmizí', async () => {
    await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od, faktury_od) VALUES (${shop.id}, 'evidence', now() - interval '30 days', CURRENT_DATE - 30)`;
    const tx = (fn) => S.transakceSkladu(sql, fn);
    const karta = {};
    for (const x of ['A', 'B']) {
      karta[x] = (await tx((t) => S.zalozKartu(t, { kod: `UK${x}-${R}`, nazev: `Karta ${x}`, kodDodavatele: `K${x}${R}` }))).id;
      await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${shop.id}, ${sku(x)}, ${karta[x]})`;
    }
    const id = await objednavka();
    // Dorazilo 5 ks Červené, 2 z nich vydané pro objednávku.
    await tx((t) => S.prijem(t, { radky: [{ kartaId: karta.A, pocet: 5, cena: 10 }] }));
    const [pr] = await sql`SELECT doklad_id FROM sklad_pohyby WHERE sklad_polozka_id = ${karta.A} AND druh = 'prijem'`;
    await sql`INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id, order_id, idempotentni_klic) VALUES (${karta.A}, 'vydej', -2, ${pr.doklad_id}, ${id}, ${`upo-${r}`})`;
    // Druhá vydaná objednávka bez dodávky, s rozpadem na Červenou i Modrou.
    const vo = `upovo${r}`;
    await sql`INSERT INTO nakupni_doklady (id, cislo, druh, stav, shop_id, rozpad_at) VALUES (${vo}, ${`VOU${r}`}, 'vydana_objednavka', 'objednana', ${shop.id}, now())`;
    await sql`INSERT INTO nakupni_doklady_polozky (doklad_id, kod, nazev, pocet, poradi) VALUES (${vo}, ${`KB${R}`}, 'Modrá', 10, 1)`;
    await sql`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${vo}, ${id})`;
    await sql`INSERT INTO objednavky_vykryte_skladem (order_id, zdroj) VALUES (${id}, 'plan-webu')`;

    await uloz(id, naModrou);
    assert.equal((await stavObj(id)).polozky[0].sku, sku('B'));
    assert.equal((await S.stavKaret(sql, [karta.A])).get(karta.A).naSklade, 5, '2 ks zpátky');
    const rozpad = await sql`SELECT order_id, pocet FROM nakupni_doklady_rozpad WHERE doklad_id = ${vo} ORDER BY order_id NULLS LAST`;
    assert.deepEqual(rozpad.map((x) => [x.order_id, x.pocet]), [[id, 1], [null, 9]]);
    assert.equal((await sql`SELECT 1 FROM objednavky_vykryte_skladem WHERE order_id = ${id}`).length, 0);
    const h = await posledni(id);
    assert.equal(h.upozorneni.length, 2);
    assert.match(h.upozorneni[0], /Karta A 2 ks/);
    assert.match(h.upozorneni[1], new RegExp(`VOU${r}`));
  });

  test('v prohlížeči: hledání, přepočet, přidání, ✕, uložení, návrat po chybě, telefon', async () => {
    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    const chyby = [];
    page.on('pageerror', (e) => chyby.push(e.message));
    page.on('dialog', async (d) => { chyby.push(`dialog ${d.type()}: ${d.message()}`); await d.accept(); });
    page.setDefaultTimeout(8000);
    const [jmeno, ...hodnota] = spravce.cookie.split('=');
    await page.setCookie({ name: jmeno, value: hodnota.join('='), url: BASE });
    await page.setViewport({ width: 1280, height: 1000 });
    const id = await objednavka();
    const otevri = async () => {
      await page.goto(`${BASE}${adresa(id)}`, { waitUntil: 'load' });
      await Promise.all([page.waitForResponse((x) => x.url().endsWith('/katalog')), page.click('#polozky .upravit-otevrit')]);
    };
    const nove = () => page.$eval('[data-nove-celkem]', (e) => e.textContent.replace(/\s/g, ' '));
    const vyber = async (radek, text) => {
      const o = (await page.$$('#formPolozky [data-radek]'))[radek];
      await (await o.$('.vyber')).click();
      await page.waitForSelector('.vyber-panel:not([hidden])');
      await page.keyboard.type(text);
      const videt = await page.$$eval('.vyber-panel [role="option"]', (e) => e.filter((x) => !x.hidden && x.offsetParent).map((x) => x.textContent.trim()));
      await page.keyboard.press('Enter');
      return videt;
    };
    // Uložit je půl sekundy po otevření úprav zamčené (pojistka proti dvojkliku, public/js/upravy.js).
    const uloz2 = () => new Promise((ok) => setTimeout(ok, 550)).then(() => Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('#polozky .pol-akce .upravit-ulozit')]));

    await otevri();
    const videt = await vyber(0, 'mod');
    assert.equal(videt.length, 1, `po 3 znacích jen Modrá: ${videt}`);
    assert.match(videt[0], /Modrá · SB-.* · 200 Kč · vyprodáno/);
    assert.match(await page.$eval('[data-radek="0"] .vyber-text', (e) => e.textContent), /^Merino S - Modrá · SB-\S+$/, 'v poli bez ceny a dostupnosti');
    assert.equal(await nove(), '509,00 Kč', '2 × 200 + 109');
    // Prázdný řádek není, dokud ho nepřidá tlačítko; to rovnou otevře hledání.
    const videtRadky = () => page.$$eval('[data-radek]', (e) => e.filter((x) => x.offsetParent).map((x) => x.dataset.radek).join());
    assert.equal(await videtRadky(), '0,1,2');
    await page.click('[data-pridat]');
    await page.waitForSelector('.vyber-panel:not([hidden])');
    assert.equal(await videtRadky(), '0,3,1,2', 'nad dopravou');
    await page.keyboard.type('zima');
    assert.deepEqual(await page.$$eval('.vyber-panel [role="option"]', (e) => e.filter((x) => x.offsetParent).map((x) => x.textContent.trim())), [`Balíček zima · ${sku('K')} · 900 Kč`]);
    await page.keyboard.press('Enter');
    assert.equal(await nove(), '1 409,00 Kč');
    // Přesun tažením i šipkami.
    const uchyt = async (i) => { const b = await (await page.$(`[data-radek="${i}"] [data-uchyt]`)).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    const [od, na] = [await uchyt(3), await uchyt(0)];
    await page.mouse.move(...od); await page.mouse.down(); await page.mouse.move(...na, { steps: 8 });
    if (process.env.SNIMKY) await page.screenshot({ path: `${process.env.SNIMKY}/uprava-tazeni.png` });
    await page.mouse.up();
    assert.equal(await videtRadky(), '3,0,1,2');
    await page.focus('[data-radek="3"] [data-uchyt]');
    await page.keyboard.press('ArrowDown');
    assert.equal(await videtRadky(), '0,3,1,2');
    await page.keyboard.press('ArrowDown');
    assert.equal(await videtRadky(), '0,3,1,2', 'pod dopravu ne');
    await page.keyboard.press('ArrowUp');
    if (process.env.SNIMKY) await page.screenshot({ path: `${process.env.SNIMKY}/uprava-pocitac.png`, fullPage: true });
    await page.evaluate(() => document.querySelector('[data-radek="3"] [data-odebrat]').click());
    assert.equal(await nove(), '509,00 Kč');
    assert.equal(await videtRadky(), '0,1,2');
    await page.click('[data-pridat]');
    await page.waitForSelector('.vyber-panel:not([hidden])');
    await page.keyboard.type('erven'); await page.keyboard.press('Enter');
    await page.focus('[data-radek="3"] [data-uchyt]'); await page.keyboard.press('ArrowUp');
    // Chyba uložení vrátí rozepsaný řádek i s výběrem.
    await page.$eval('[data-radek="0"] [data-ks]', (e) => { e.value = '0'; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await uloz2();
    assert.match(page.url(), /error=polozky-pocet&upravit=1/);
    assert.deepEqual(await page.$eval('[data-radek="0"]', (e) => [e.querySelector('[data-volba]').value, e.querySelector('[data-ks]').value, e.querySelector('[data-cena]').value]), [sku('B'), '0', '200']);
    assert.equal(await videtRadky(), '3,0,1,2', 'po chybě i přidaný řádek a pořadí');
    await page.$eval('[data-radek="0"] [data-ks]', (e) => { e.value = '1'; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await uloz2();
    assert.match(page.url(), /upraveno=1/);
    const ulozeno = await stavObj(id);
    assert.deepEqual([ulozeno.celkem, ulozeno.polozky.map((p) => p.sku)], [429, [sku('A'), sku('B'), 'DOPRAVA', 'DOBIRKA']]);
    if (process.env.SNIMKY) await page.screenshot({ path: `${process.env.SNIMKY}/uprava-hotovo.png`, fullPage: true });

    // Zrušit vrátí odebraný řádek; telefon nepřeteče.
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await otevri();
    await page.evaluate(() => document.querySelector('[data-odebrat]').click());
    assert.equal(await page.$eval('[data-radek="0"]', (e) => e.hidden), true);
    assert.equal(await nove(), '309,00 Kč');
    await page.evaluate(() => document.getElementById('formPolozky').reset());
    await new Promise((ok) => setTimeout(ok, 50));
    assert.deepEqual([await page.$eval('[data-radek="0"]', (e) => e.hidden), await nove()], [false, '429,00 Kč']);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'bez vodorovného posunu');
    if (process.env.SNIMKY) await page.screenshot({ path: `${process.env.SNIMKY}/uprava-telefon.png`, fullPage: true });
    // Přesun prstem na telefonu.
    const [p1, p2] = [await uchyt(0), await uchyt(1)];
    const dotyk = await page.touchscreen.touchStart(...p1);
    for (let k = 1; k <= 6; k++) await dotyk.move(p1[0], p1[1] + ((p2[1] + 20 - p1[1]) * k) / 6);
    await dotyk.end();
    assert.equal(await videtRadky(), '1,0,2,3');
    assert.deepEqual(chyby, []);
  });
});
