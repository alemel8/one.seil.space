// Štítky Zásilkovny pro pletařky (migrace 101, src/stitky-pletarek.js)
// a výběr výdejního místa z mapy (views/includes/vyber-mista.ejs,
// public/js/vyber-mista.js).
//
// Tři části:
//  1. bez databáze: formulář, odesílatel, klíč widgetu, adresa API a volání
//     Zásilkovny (createPacket, cancelPacket) s podstrčeným fetch;
//  2. s lokální databází (DATABASE_URL): založení, zdvojení, odmítnutí,
//     nejistý výsledek, číslo zásilky, zakázka, zrušení, zahození, PDF;
//  3. proti běžícímu serveru s falešnou Zásilkovnou na 127.0.0.1: server
//     musí běžet s NODE_ENV=test, PACKETA_API_PASSWORD (libovolné),
//     PACKETA_API_KEY (libovolný) a PACKETA_REST_URL/PACKETA_SOAP_URL
//     na http://127.0.0.1:<port>/api/rest a /api/soap; test pak na tom portu
//     spustí falešnou Zásilkovnu sám. Bez PACKETA_REST_URL se část přeskočí.
//     Prohlížeč (Puppeteer) má widget podstrčený, na síť nejde.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4011 \
//   SESSION_SECRET=<stejný jako server> PACKETA_REST_URL=http://127.0.0.1:4012/api/rest \
//   node --test test/stitky-pletarek.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { odpovidatNaPotvrzeni } from './pomocnici/potvrzeni.js';
import {
  ChybaZasilky, adresaApi, chybaOdpovediRest, klicWidgetu, vytvorZasilku, zrusZasilku,
} from '../src/packeta.js';
import {
  cisloProZasilkovnu, jeNejisty, odesilatelEshopu, pdfStitku, popisOdmitnuti, stitkyPletarky, udajeStitkuZFormulare, vytvorStitek,
  vychoziHodnotyStitku, zahoditStitek, zakazkyProStitek, zrusitStitek,
} from '../src/stitky-pletarek.js';
import { stitekPdf } from './pomocnici/stitek-pdf.js';

const KLIC = () => crypto.randomUUID();
const FORMULAR = {
  jmeno: 'Jana', prijmeni: 'Nováková', email: 'jana@stitky-test.cz', telefon: '+420 777 123 456',
  misto_id: '12345', misto_nazev: 'Praha 7, Dělnická 1 (Trafika)', hodnota: '1 250,50', hmotnost: '0,8',
};
const OK_XML = (id = '1234567890') => `<?xml version="1.0" encoding="utf-8"?>
<response><status>ok</status><result><id>${id}</id><barcode>Z${id}</barcode><barcodeText>Z ${id}</barcodeText></result></response>`;
const FAULT_XML = `<?xml version="1.0" encoding="utf-8"?>
<response><status>fault</status><fault>PacketAttributesFault</fault><string>Invalid packet attributes</string>
<detail><attributes><fault><name>addressId</name><fault>Pobočka neexistuje</fault></fault></attributes></detail></response>`;
const SOAP_OK = (vysledek = '') => `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body>${vysledek}</SOAP-ENV:Body></SOAP-ENV:Envelope>`;
const SOAP_FAULT = (druh, text) => `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body><SOAP-ENV:Fault>
<faultcode>SOAP-ENV:Server</faultcode><faultstring>${text}</faultstring><detail><${druh}/></detail></SOAP-ENV:Fault></SOAP-ENV:Body></SOAP-ENV:Envelope>`;
const PDF = stitekPdf();
/** Týž štítek otočený na šířku, jak ho dostane obsluha. */
const PDF_NA_SIRKU = Buffer.from(PDF.toString('latin1').replace('/Rotate 0 /', '/Rotate 90/'), 'latin1');
const STAV_XML = (codeText) => SOAP_OK(`<packetStatusResponse><packetStatusResult><statusCode>1</statusCode><codeText>${codeText}</codeText>`
  + `<statusText>stav</statusText><dateTime>2026-12-21T10:00:00</dateTime></packetStatusResult></packetStatusResponse>`);
/** fetch Zásilkovny podle metody SOAP (cancelPacket, packetStatus): tělo, nebo vyhozená chyba. */
const podleMetody = (odpovedi) => falesnyFetch((url, init) => {
  const metoda = String(init.headers.SOAPAction || '').split('/').pop();
  const o = odpovedi[metoda];
  if (o instanceof Error) throw o;
  return o;
});

/** fetch, který vrátí dané tělo a zapamatuje si požadavky. */
function falesnyFetch(odpoved, { status = 200 } = {}) {
  const pozadavky = [];
  const f = async (url, init) => {
    pozadavky.push({ url, init });
    if (odpoved instanceof Error) throw odpoved;
    const telo = typeof odpoved === 'function' ? odpoved(url, init) : odpoved;
    return new Response(telo, { status });
  };
  f.pozadavky = pozadavky;
  return f;
}

// ── 1. Bez databáze ────────────────────────────────────────────

describe('formulář štítku', () => {
  const kod = (prepis) => udajeStitkuZFormulare({ klic: KLIC(), ...FORMULAR, ...prepis }).chyba;

  test('výchozí formulář: příjemcem pletařka, místo z profilu jen platné', () => {
    const p = { jmeno: ' Marie ', prijmeni: 'Pletená', email: 'marie@stitky-test.cz', telefon: '+420 777 000 111',
      vydejni_misto_id: '4321', vydejni_misto: 'Jihlava, Hlavní 1 (Trafika)', ignoruj: 'x' };
    assert.deepEqual(vychoziHodnotyStitku(p), {
      jmeno: 'Marie', prijmeni: 'Pletená', email: 'marie@stitky-test.cz', telefon: '+420 777 000 111',
      misto_id: '4321', misto_nazev: 'Jihlava, Hlavní 1 (Trafika)', hmotnost: 1,
    });
    // Neplatné nebo neúplné místo z profilu (dřívější ruční zápis) se nepředvyplní.
    for (const [id, nazev] of [['Z-4321', 'Jihlava'], ['4321', ''], ['', 'Jihlava'], ['1234567890123', 'Dlouhé']]) {
      const v = vychoziHodnotyStitku({ ...p, vydejni_misto_id: id, vydejni_misto: nazev });
      assert.deepEqual([v.misto_id, v.misto_nazev], ['', ''], `${id} / ${nazev}`);
    }
    assert.deepEqual(vychoziHodnotyStitku({ jmeno: null }), { jmeno: '', prijmeni: '', email: '', telefon: '', misto_id: '', misto_nazev: '', hmotnost: 1 });
  });

  test('platný formulář: čísla s čárkou a mezerami, hmotnost nahoru na gramy', () => {
    const { udaje } = udajeStitkuZFormulare({ klic: KLIC(), ...FORMULAR, hmotnost: '0,8004' });
    assert.equal(udaje.hodnota, 1250.5);
    assert.equal(udaje.hmotnost, 0.801);
    assert.equal(udaje.misto_id, '12345');
    assert.equal(udaje.poptavka_id, '');
  });

  test('chyby', () => {
    assert.equal(kod({ klic: '' }), 'klic');
    assert.equal(kod({ klic: 'x<script>' }), 'klic');
    assert.equal(kod({ prijmeni: '' }), 'jmeno');
    assert.equal(kod({ email: '', telefon: '' }), 'kontakt');
    assert.equal(kod({ email: 'neni-email' }), 'email');
    assert.equal(kod({ email: '', telefon: '123' }), 'telefon');
    assert.equal(kod({ misto_id: '' }), 'misto', 'místo z mapy je povinné');
    assert.equal(kod({ misto_id: 'Z-BOX 12' }), 'misto');
    assert.equal(kod({ misto_id: '1234567890123' }), 'misto', 'nejvýš 12 číslic');
    assert.equal(kod({ misto_nazev: '' }), 'misto');
    assert.equal(kod({ hodnota: '0' }), 'hodnota');
    assert.equal(kod({ hodnota: '-5' }), 'hodnota');
    assert.equal(kod({ hodnota: '2000000' }), 'hodnota');
    assert.equal(kod({ hmotnost: '' }), 'hmotnost');
    assert.equal(kod({ hmotnost: '31' }), 'hmotnost');
    assert.equal(kod({ jmeno: 'x'.repeat(101) }), 'dlouhe');
    assert.equal(kod({ email: '' }), undefined, 'stačí telefon');
    assert.equal(kod({ telefon: '' }), undefined, 'stačí e-mail');
  });
});

describe('odesílatel, klíč widgetu, adresa API', () => {
  test('číslo objednávky u Zásilkovny: jen písmena a číslice, pořadí za S, nejvýš 36 znaků', () => {
    assert.equal(cisloProZasilkovnu('POP26-0003'), 'POP260003');
    assert.equal(cisloProZasilkovnu('POP26-0003', 2), 'POP260003S2');
    assert.equal(cisloProZasilkovnu('A'.repeat(40), 12).length, 36);
    assert.match(cisloProZasilkovnu('A'.repeat(40), 12), /S12$/);
    assert.equal(cisloProZasilkovnu('--'), '');
  });

  test('odesílatel je host adresy e-shopu bez www', () => {
    assert.equal(odesilatelEshopu({ url: 'https://dilnavlnenka.cz' }), 'dilnavlnenka.cz');
    assert.equal(odesilatelEshopu({ url: 'https://www.Toneracek.cz/' }), 'toneracek.cz');
    assert.equal(odesilatelEshopu({ url: '' }), '');
    assert.equal(odesilatelEshopu(null), '');
  });

  test('klíč widgetu: PACKETA_API_KEY, jinak prvních 16 znaků hesla', () => {
    assert.equal(klicWidgetu({ PACKETA_API_KEY: ' vlastni ', PACKETA_API_PASSWORD: 'x'.repeat(32) }), 'vlastni');
    assert.equal(klicWidgetu({ PACKETA_API_PASSWORD: 'abcdefghijklmnopqrstuvwxyz012345' }), 'abcdefghijklmnop');
    assert.equal(klicWidgetu({ PACKETA_API_PASSWORD: 'kratke' }), '');
    assert.equal(klicWidgetu({}), '');
  });

  test('adresu API jde přesměrovat jen v testu a jen na localhost', () => {
    const jinam = { PACKETA_REST_URL: 'http://127.0.0.1:4012/api/rest', PACKETA_SOAP_URL: 'http://localhost:9/api/soap' };
    assert.equal(adresaApi('rest', { ...jinam, NODE_ENV: 'test' }), 'http://127.0.0.1:4012/api/rest');
    assert.equal(adresaApi('soap', { ...jinam, NODE_ENV: 'test' }), 'http://localhost:9/api/soap');
    assert.equal(adresaApi('rest', { ...jinam, NODE_ENV: 'production' }), 'https://www.zasilkovna.cz/api/rest');
    assert.equal(adresaApi('rest', { PACKETA_REST_URL: 'https://zly.example/api', NODE_ENV: 'test' }), 'https://www.zasilkovna.cz/api/rest');
    assert.equal(adresaApi('soap', {}), 'https://www.zasilkovna.cz/api/soap');
  });

  test('nejistý štítek: stav nejista, nebo podávání starší než 2 minuty', () => {
    const ted = new Date('2026-12-21T12:00:00Z');
    assert.equal(jeNejisty({ stav: 'nejista', created_at: ted }, ted), true);
    assert.equal(jeNejisty({ stav: 'podava_se', created_at: new Date(ted - 30_000) }, ted), false);
    assert.equal(jeNejisty({ stav: 'podava_se', created_at: new Date(ted - 3 * 60_000) }, ted), true);
    assert.equal(jeNejisty({ stav: 'vytvorena', created_at: new Date(0) }, ted), false);
  });
});

describe('volání Zásilkovny', () => {
  const ZASILKA = {
    cislo: 'POP26-0003', jmeno: 'Jana', prijmeni: 'Nová & <Syn>', email: 'jana@stitky-test.cz', telefon: '+420 777 123 456',
    mistoId: '12345', hodnota: 1250.5, hmotnost: 0.8, odesilatel: 'dilnavlnenka.cz',
  };
  let heslo;
  before(() => { heslo = process.env.PACKETA_API_PASSWORD; process.env.PACKETA_API_PASSWORD = 'testovaci-heslo-0123456789'; });
  after(() => { if (heslo === undefined) delete process.env.PACKETA_API_PASSWORD; else process.env.PACKETA_API_PASSWORD = heslo; });

  test('createPacket: tělo požadavku a výsledek', async () => {
    const f = falesnyFetch(OK_XML('987654321'));
    const z = await vytvorZasilku(ZASILKA, { fetchImpl: f });
    assert.deepEqual(z, { id: '987654321', barcode: 'Z987654321' });
    const telo = f.pozadavky[0].init.body;
    assert.match(telo, /<createPacket>/);
    assert.match(telo, /<number>POP26-0003<\/number>/);
    assert.match(telo, /<surname>Nová &amp; &lt;Syn&gt;<\/surname>/, 'XML escapované');
    assert.match(telo, /<phone>\+420777123456<\/phone>/, 'telefon bez mezer');
    assert.match(telo, /<addressId>12345<\/addressId>/);
    assert.match(telo, /<cod>0<\/cod>/, 'bez dobírky');
    assert.match(telo, /<value>1250.5<\/value>/);
    assert.match(telo, /<weight>0.8<\/weight>/);
    assert.match(telo, /<eshop>dilnavlnenka.cz<\/eshop>/);
    assert.match(telo, /<apiPassword>testovaci-heslo-0123456789<\/apiPassword>/);
  });

  test('createPacket bez e-mailu ani telefonu prázdný prvek neposílá', async () => {
    const f = falesnyFetch(OK_XML());
    await vytvorZasilku({ ...ZASILKA, email: '' }, { fetchImpl: f });
    assert.doesNotMatch(f.pozadavky[0].init.body, /<email>/);
    const g = falesnyFetch(OK_XML());
    await vytvorZasilku({ ...ZASILKA, telefon: '' }, { fetchImpl: g });
    assert.doesNotMatch(g.pozadavky[0].init.body, /<phone>/);
  });

  test('odmítnutí: jistá chyba s vadnými poli', async () => {
    await assert.rejects(vytvorZasilku(ZASILKA, { fetchImpl: falesnyFetch(FAULT_XML) }), (err) => {
      assert.ok(err instanceof ChybaZasilky);
      assert.equal(err.nejiste, false);
      assert.deepEqual(err.pole, [{ nazev: 'addressId', text: 'Pobočka neexistuje' }]);
      assert.equal(popisOdmitnuti(err), 'výdejní místo: Pobočka neexistuje');
      return true;
    });
    assert.deepEqual(chybaOdpovediRest('<response><status>fault</status><fault>X</fault><string>Jen text</string></response>'),
      { text: 'Jen text', pole: [] });
  });

  test('bez odpovědi nebo s nesmyslnou odpovědí: nejisté', async () => {
    for (const fetchImpl of [
      falesnyFetch(new TypeError('fetch failed')),
      falesnyFetch(Object.assign(new Error('timeout'), { name: 'TimeoutError' })),
      falesnyFetch('<html>502 Bad Gateway</html>', { status: 502 }),
      falesnyFetch('<response><status>ok</status></response>'),
    ]) {
      await assert.rejects(vytvorZasilku(ZASILKA, { fetchImpl }), (err) => err instanceof ChybaZasilky && err.nejiste === true);
    }
  });

  test('cancelPacket: úspěch, převzatou zásilku zrušit nejde', async () => {
    const f = falesnyFetch(SOAP_OK('<cancelPacketResponse/>'));
    await zrusZasilku('Z 123 456 7890', { fetchImpl: f });
    assert.match(f.pozadavky[0].init.body, /<tns:cancelPacket>[\s\S]*<packetId>1234567890<\/packetId>/);
    assert.equal(f.pozadavky[0].init.headers.SOAPAction, 'http://www.zasilkovna.cz/api/soap/cancelPacket');
    await assert.rejects(zrusZasilku('1', { fetchImpl: falesnyFetch(SOAP_FAULT('CancelNotAllowedFault', 'Cancel not allowed')) }),
      (err) => err.nejdeZrusit === true);
    await assert.rejects(zrusZasilku('1', { fetchImpl: falesnyFetch(SOAP_FAULT('PacketIdFault', 'Unknown packet')) }),
      (err) => !err.nejdeZrusit);
  });
});

// ── 2. S databází ──────────────────────────────────────────────

describe('štítky v databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql; let shop; let pletarka; let poptavka; let heslo;
  // Správce s Všemi systémy (jinak vidí jen poptávky, které vyřizuje: rozsahPoptavek).
  const spravce = { id: null, is_admin: true, access: { 'ucetnictvi.poptavky-vse': true }, can: () => true };
  const bezPoptavek = { id: null, is_admin: false, can: (k) => !k.startsWith('ucetnictvi.poptavky') };
  const ENV = { PACKETA_API_PASSWORD: 'testovaci-heslo-0123456789' };
  const udaje = (prepis = {}) => udajeStitkuZFormulare({ klic: KLIC(), ...FORMULAR, ...prepis }).udaje;
  const radek = async (id) => (await sql`SELECT * FROM pletarky_stitky WHERE id = ${id}`)[0];

  before(async () => {
    heslo = process.env.PACKETA_API_PASSWORD;
    process.env.PACKETA_API_PASSWORD = ENV.PACKETA_API_PASSWORD;
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-stitky-${r}`}, ${`Test Dílna ${r}`}, 'https://www.dilna.stitky-test.cz', TRUE, '', '') RETURNING id`;
    const contactId = `test_stitky_${r}`;
    await sql`INSERT INTO crm_contacts (id, email, first_name, last_name, source) VALUES (${contactId}, ${`plet-${r}@stitky-test.cz`}, 'Pletařka', 'Testovací', 'test')`;
    await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, active) VALUES (${contactId}, ${shop.id}, TRUE, TRUE)`;
    pletarka = `test_stitky_plet_${r}`;
    await sql`INSERT INTO pletarky ${sql({ id: pletarka, contact_id: contactId, shop_id: shop.id, stav: 'spolupracuje', zdroj: 'obsluha',
      registrovana_at: new Date(), smazat_po: '2028-12-31', souhlas_text: 'test', souhlas_at: new Date() })}`;
    const orderId = `test_stitky_obj_${r}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, first_name, last_name, email, phone, total_price, status)
              VALUES (${orderId}, ${shop.id}, ${`ST${r}`}, 'Eva', 'Zákaznice', ${`eva-${r}@stitky-test.cz`}, '+420 601 000 111', 2490, 'Přijata')`;
    poptavka = { id: `test_stitky_pop_${r}`, cislo: `POPT-${r}` };
    await sql`INSERT INTO poptavky (id, cislo, shop_id, stav, jmeno, email, shop_order_id)
              VALUES (${poptavka.id}, ${poptavka.cislo}, ${shop.id}, 'objednana', 'Eva Zákaznice', ${`eva-${r}@stitky-test.cz`}, ${orderId})`;
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${poptavka.id}, ${pletarka}, 'vybrana')`;
  });

  after(async () => {
    if (heslo === undefined) delete process.env.PACKETA_API_PASSWORD; else process.env.PACKETA_API_PASSWORD = heslo;
    if (!sql) return;
    if (shop) {
      await sql`DELETE FROM pletarky_stitky WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM poptavky WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM shop_orders WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM pletarky WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM crm_contacts WHERE id = ${`test_stitky_${r}`}`;
      await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    }
    await sql.end();
  });

  test('zakázky k předvyplnění: zákazník z objednávky, bez práva k Poptávkám nic', async () => {
    const z = await zakazkyProStitek(sql, pletarka, spravce);
    assert.equal(z.length, 1);
    assert.deepEqual({ ...z[0] }, {
      id: poptavka.id, cislo: poptavka.cislo, stav: 'objednana', jmeno: 'Eva', prijmeni: 'Zákaznice',
      email: `eva-${r}@stitky-test.cz`, telefon: '+420 601 000 111', hodnota: 2490,
    });
    assert.deepEqual(await zakazkyProStitek(sql, pletarka, bezPoptavek), []);
  });

  test('založení bez zakázky: číslo PLET<id>, odesílatel podle e-shopu, zdvojený formulář nic nezaloží', async () => {
    const u = udaje();
    const f = falesnyFetch(OK_XML('1111111111'));
    const v = await vytvorStitek(sql, { pletarkaId: pletarka, udaje: u, user: spravce, fetchImpl: f, env: ENV });
    assert.equal(v.ok, true);
    const s = await radek(v.stitek.id);
    assert.equal(s.stav, 'vytvorena');
    assert.equal(s.packet_id, '1111111111');
    assert.equal(s.barcode, 'Z1111111111');
    assert.equal(s.cislo, `PLET${s.id}`);
    assert.equal(s.odesilatel, 'dilna.stitky-test.cz');
    assert.equal(s.poptavka_id, null);
    assert.match(f.pozadavky[0].init.body, new RegExp(`<number>PLET${s.id}</number>`));
    assert.match(f.pozadavky[0].init.body, /<eshop>dilna.stitky-test.cz<\/eshop>/);

    const znovu = falesnyFetch(OK_XML('2222222222'));
    assert.deepEqual(await vytvorStitek(sql, { pletarkaId: pletarka, udaje: u, user: spravce, fetchImpl: znovu, env: ENV }), { duplicitni: true });
    assert.equal(znovu.pozadavky.length, 0, 'Zásilkovna se znovu nevolala');
  });

  test('se zakázkou: číslo poptávky, druhý štítek s pořadím; cizí zakázka nebo bez práva nejde', async () => {
    const prvni = await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje({ poptavka_id: poptavka.id }), user: spravce,
      fetchImpl: falesnyFetch(OK_XML('3333333333')), env: ENV });
    assert.equal((await radek(prvni.stitek.id)).cislo, poptavka.cislo.replace('-', ''));
    const druhy = await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje({ poptavka_id: poptavka.id }), user: spravce,
      fetchImpl: falesnyFetch(OK_XML('4444444444')), env: ENV });
    assert.equal((await radek(druhy.stitek.id)).cislo, `${poptavka.cislo.replace('-', '')}S2`);

    const nic = falesnyFetch(OK_XML());
    assert.deepEqual(await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje({ poptavka_id: poptavka.id }), user: bezPoptavek, fetchImpl: nic, env: ENV }),
      { chyba: 'zakazka' });
    assert.deepEqual(await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje({ poptavka_id: 'cizi' }), user: spravce, fetchImpl: nic, env: ENV }),
      { chyba: 'zakazka' });
    assert.equal(nic.pozadavky.length, 0);
  });

  test('odmítnutí Zásilkovnou záznam smaže, nejistý výsledek ho nechá jako nejista', async () => {
    const pred = (await sql`SELECT count(*)::int AS n FROM pletarky_stitky WHERE pletarka_id = ${pletarka}`)[0].n;
    const odmitnuto = await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje(), user: spravce, fetchImpl: falesnyFetch(FAULT_XML), env: ENV });
    assert.deepEqual(odmitnuto, { chyba: 'zasilkovna', zprava: 'výdejní místo: Pobočka neexistuje' });
    assert.equal((await sql`SELECT count(*)::int AS n FROM pletarky_stitky WHERE pletarka_id = ${pletarka}`)[0].n, pred);

    const nejiste = await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje(), user: spravce, fetchImpl: falesnyFetch(new TypeError('fetch failed')), env: ENV });
    assert.equal(nejiste.nejiste, true);
    const s = await radek(nejiste.stitek.id);
    assert.equal(s.stav, 'nejista');
    assert.match(s.chyba, /neodpověděla/);
    assert.equal(jeNejisty(s), true);

    // Nejistý jde zahodit (zůstane skrytý jako zahozena), vytvořený ne.
    assert.deepEqual(await zahoditStitek(sql, pletarka, s.public_id, { uzivatelId: spravce.id }), { ok: true });
    const zahozeny = await radek(s.id);
    assert.equal(zahozeny.stav, 'zahozena');
    assert.ok(zahozeny.zahozena_at);
    assert.ok(!(await stitkyPletarky(sql, pletarka)).some((x) => x.id === s.id), 'v seznamu není');
    assert.deepEqual(await zahoditStitek(sql, pletarka, s.public_id), { chyba: 'stav' }, 'podruhé nic');
    const [vytvoreny] = await sql`SELECT public_id FROM pletarky_stitky WHERE pletarka_id = ${pletarka} AND stav = 'vytvorena' LIMIT 1`;
    assert.deepEqual(await zahoditStitek(sql, pletarka, vytvoreny.public_id), { chyba: 'stav' });
    assert.deepEqual(await zahoditStitek(sql, 'jina-pletarka', vytvoreny.public_id), { chyba: 'nenalezen' });
  });

  test('bez hesla, adresy e-shopu nebo u smazaného profilu nic nevznikne', async () => {
    const nic = falesnyFetch(OK_XML());
    assert.deepEqual(await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje(), user: spravce, fetchImpl: nic, env: {} }), { chyba: 'heslo' });
    assert.deepEqual(await vytvorStitek(sql, { pletarkaId: 'neni', udaje: udaje(), user: spravce, fetchImpl: nic, env: ENV }), { chyba: 'nenalezena' });
    await sql`UPDATE shops SET url = '' WHERE id = ${shop.id}`;
    try {
      assert.deepEqual(await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje(), user: spravce, fetchImpl: nic, env: ENV }), { chyba: 'odesilatel' });
    } finally {
      await sql`UPDATE shops SET url = 'https://www.dilna.stitky-test.cz' WHERE id = ${shop.id}`;
    }
    await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${pletarka}`;
    try {
      assert.deepEqual(await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje(), user: spravce, fetchImpl: nic, env: ENV }), { chyba: 'profil-smazan' });
    } finally {
      await sql`UPDATE pletarky SET profil_smazan_at = NULL WHERE id = ${pletarka}`;
    }
    assert.equal(nic.pozadavky.length, 0);
  });

  test('PDF a zrušení', async () => {
    const v = await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje(), user: spravce, fetchImpl: falesnyFetch(OK_XML('5555555555')), env: ENV });
    const s = await radek(v.stitek.id);
    const f = falesnyFetch(SOAP_OK(`<packetLabelPdfResponse><packetLabelPdfResult>${PDF.toString('base64')}</packetLabelPdfResult></packetLabelPdfResponse>`));
    const pdf = await pdfStitku(sql, pletarka, s.public_id, { fetchImpl: f });
    assert.equal(pdf.barcode, 'Z5555555555');
    assert.deepEqual([pdf.pdf, pdf.naSirku], [PDF_NA_SIRKU, true]);
    assert.match(f.pozadavky[0].init.body, /<format>A6 on A6<\/format>/, 'A6 na A6 jako štítky přijatých objednávek');
    assert.equal(await pdfStitku(sql, 'jina-pletarka', s.public_id, { fetchImpl: f }), null);

    assert.deepEqual(await zrusitStitek(sql, pletarka, s.public_id, { fetchImpl: falesnyFetch(SOAP_FAULT('CancelNotAllowedFault', 'no')) }),
      { chyba: 'nejde-zrusit' });
    assert.equal((await radek(s.id)).stav, 'vytvorena');
    assert.deepEqual(await zrusitStitek(sql, pletarka, s.public_id, { fetchImpl: falesnyFetch(SOAP_OK('<cancelPacketResponse/>')) }), { ok: true });
    const zruseny = await radek(s.id);
    assert.equal(zruseny.stav, 'zrusena');
    assert.ok(zruseny.zrusena_at);
    assert.deepEqual(await zrusitStitek(sql, pletarka, s.public_id, { fetchImpl: falesnyFetch(SOAP_OK()) }), { chyba: 'stav' });
    assert.equal(await pdfStitku(sql, pletarka, s.public_id, { fetchImpl: f }), null, 'zrušená zásilka PDF nemá');

    const seznam = await stitkyPletarky(sql, pletarka);
    assert.ok(seznam.length >= 4);
    assert.equal(seznam[0].id, s.id, 'od nejnovějšího');
  });

  test('zrušení bez odpovědi: rozhodne stav zásilky u Zásilkovny', async () => {
    const novy = async (id) => (await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje(), user: spravce,
      fetchImpl: falesnyFetch(OK_XML(id)), env: ENV })).stitek;
    const vyprselo = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

    // Zrušení prošlo, ztratila se jen odpověď: stav „cancelled“ → zrušená.
    const a = await novy('6666666661');
    const f = podleMetody({ cancelPacket: vyprselo, packetStatus: STAV_XML('cancelled') });
    assert.deepEqual(await zrusitStitek(sql, pletarka, a.public_id, { fetchImpl: f }), { ok: true });
    assert.deepEqual(f.pozadavky.map((x) => x.init.headers.SOAPAction.split('/').pop()), ['cancelPacket', 'packetStatus']);
    assert.equal((await radek(a.id)).stav, 'zrusena');

    // Stav nejde zjistit: nejisté, štítek zůstává vytvořený.
    const b = await novy('6666666662');
    assert.deepEqual(await zrusitStitek(sql, pletarka, b.public_id,
      { fetchImpl: podleMetody({ cancelPacket: vyprselo, packetStatus: new TypeError('fetch failed') }) }), { chyba: 'nejiste' });
    assert.equal((await radek(b.id)).stav, 'vytvorena');

    // Zásilkovna odmítla a zásilka zrušená není: chyba, stav beze změny.
    assert.deepEqual(await zrusitStitek(sql, pletarka, b.public_id,
      { fetchImpl: podleMetody({ cancelPacket: SOAP_FAULT('PacketIdFault', 'x'), packetStatus: STAV_XML('received data') }) }), { chyba: 'zasilkovna' });
    assert.equal((await radek(b.id)).stav, 'vytvorena');

    // Druhé kliknutí po souběžném zrušení: Zásilkovna odmítne, stav řekne zrušená → hotovo.
    assert.deepEqual(await zrusitStitek(sql, pletarka, b.public_id,
      { fetchImpl: podleMetody({ cancelPacket: SOAP_FAULT('CancelNotAllowedFault', 'no'), packetStatus: STAV_XML('cancelled') }) }), { ok: true });
    assert.equal((await radek(b.id)).stav, 'zrusena');
  });

  test('vzniklá zásilka se ze záznamu nesmaže, ani když selže zápis', async () => {
    let selhani = 0;
    const zlySql = (limit) => {
      selhani = 0;
      const obal = (strings, ...hodnoty) => {
        if (Array.isArray(strings) && strings.join('?').includes("SET stav = 'vytvorena'") && selhani < limit) {
          selhani += 1;
          return Promise.reject(new Error('spojení s databází přerušeno'));
        }
        return sql(strings, ...hodnoty);
      };
      obal.begin = (...a) => sql.begin(...a);
      return obal;
    };

    // Jedno selhání: druhý pokus zápis dokončí.
    const v1 = await vytvorStitek(zlySql(1), { pletarkaId: pletarka, udaje: udaje(), user: spravce, fetchImpl: falesnyFetch(OK_XML('7777777771')), env: ENV });
    assert.equal(v1.ok, true);
    assert.equal(selhani, 1);
    assert.equal((await radek(v1.stitek.id)).stav, 'vytvorena');

    // Dvě selhání: záznam zůstane (podava_se → za chvíli nejistý), nesmaže se.
    const v2 = await vytvorStitek(zlySql(2), { pletarkaId: pletarka, udaje: udaje(), user: spravce, fetchImpl: falesnyFetch(OK_XML('7777777772')), env: ENV });
    assert.equal(v2.nejiste, true);
    const s2 = await radek(v2.stitek.id);
    assert.equal(s2.stav, 'podava_se');
    assert.equal(jeNejisty(s2, new Date(Date.now() + 3 * 60_000)), true);
  });

  test('číslo objednávky se neopakuje: souběžné štítky i po zahozeném záznamu', async () => {
    const zaklad = poptavka.cislo.replace('-', '');
    const [{ max }] = await sql`SELECT max(poradi)::int AS max FROM pletarky_stitky WHERE poptavka_id = ${poptavka.id}`;
    const soubezne = await Promise.all([1, 2, 3].map((i) => vytvorStitek(sql, { pletarkaId: pletarka,
      udaje: udaje({ poptavka_id: poptavka.id }), user: spravce, fetchImpl: falesnyFetch(OK_XML(`880000000${i}`)), env: ENV })));
    const cisla = await Promise.all(soubezne.map(async (v) => (await radek(v.stitek.id)).cislo));
    assert.deepEqual(cisla.sort(), [max + 1, max + 2, max + 3].map((n) => `${zaklad}S${n}`).sort());

    // Nejistý zahozený drží své číslo, další štítek dostane následující.
    const nejisty = await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje({ poptavka_id: poptavka.id }), user: spravce,
      fetchImpl: falesnyFetch(new TypeError('fetch failed')), env: ENV });
    assert.equal((await radek(nejisty.stitek.id)).cislo, `${zaklad}S${max + 4}`);
    assert.deepEqual(await zahoditStitek(sql, pletarka, nejisty.stitek.public_id), { ok: true });
    const dalsi = await vytvorStitek(sql, { pletarkaId: pletarka, udaje: udaje({ poptavka_id: poptavka.id }), user: spravce,
      fetchImpl: falesnyFetch(OK_XML('8800000009')), env: ENV });
    assert.equal((await radek(dalsi.stitek.id)).cislo, `${zaklad}S${max + 5}`);
  });
});

// ── 3. Proti serveru s falešnou Zásilkovnou ─────────────────────

const FALESNA = process.env.PACKETA_REST_URL ? new URL(process.env.PACKETA_REST_URL) : null;
const PRESKOCIT_SERVER = PRESKOCIT || (!FALESNA && 'bez PACKETA_REST_URL (falešná Zásilkovna pro server) se část proti serveru přeskakuje');

describe('štítky a výběr místa proti serveru', { skip: PRESKOCIT_SERVER }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql; let shop; let spravce; let bezPoptavek; let zasilkovna; let browser;
  const uklid = { users: [], sids: [], kontakty: [] };
  const packeta = { rezim: 'ok', dalsiId: 7000000000, pozadavky: [] };
  const pletarkyVerejne = new Map();
  const detail = (id) => `/crm/pletarky/${pletarkyVerejne.get(id)}`;

  async function uzivatel(jmeno, { admin = false, zakazat = [] } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`stitky-${jmeno}-${r}@example.invalid`}, 'x', 'Test', ${jmeno}, ${admin}) RETURNING id`;
    uklid.users.push(u.id);
    for (const klic of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { id: u.id, cookie, req: pozadavky(cookie) };
  }

  async function pletarka(jmeno, { misto = ['', ''] } = {}) {
    const contactId = `test_stitky_s_${crypto.randomBytes(6).toString('hex')}`;
    await sql`INSERT INTO crm_contacts (id, email, first_name, last_name, source)
              VALUES (${contactId}, ${`${jmeno}-${r}@stitky-test.cz`}, 'Pletařka', ${jmeno}, 'test')`;
    uklid.kontakty.push(contactId);
    await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, active, first_name, last_name, phone)
              VALUES (${contactId}, ${shop.id}, TRUE, TRUE, 'Pletařka', ${jmeno}, '+420 777 000 111')`;
    const id = `test_stitky_s_${crypto.randomBytes(6).toString('hex')}`;
    const [p] = await sql`INSERT INTO pletarky ${sql({ id, contact_id: contactId, shop_id: shop.id, stav: 'spolupracuje', zdroj: 'obsluha',
      registrovana_at: new Date(), smazat_po: '2028-12-31', souhlas_text: 'test', souhlas_at: new Date(),
      vydejni_misto_id: misto[0], vydejni_misto: misto[1] })} RETURNING public_id`;
    pletarkyVerejne.set(id, p.public_id);
    return id;
  }

  async function zakazka(pletarkaId) {
    const orderId = `test_stitky_so_${crypto.randomBytes(5).toString('hex')}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, first_name, last_name, email, phone, total_price, status)
              VALUES (${orderId}, ${shop.id}, ${`SS${crypto.randomBytes(3).toString('hex')}`}, 'Eva', 'Zákaznice',
                      ${`eva-${r}@stitky-test.cz`}, '+420 601 000 111', 2490, 'Přijata')`;
    const id = `test_stitky_sp_${crypto.randomBytes(5).toString('hex')}`;
    const cislo = `POPS-${crypto.randomBytes(3).toString('hex')}`;
    // Vyřizuje ji správce: bez Všech systémů vidí jen svoje poptávky (rozsahPoptavek).
    await sql`INSERT INTO poptavky (id, cislo, shop_id, stav, jmeno, shop_order_id, vyrizuje)
              VALUES (${id}, ${cislo}, ${shop.id}, 'objednana', 'Eva Zákaznice', ${orderId}, ${spravce.id})`;
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${id}, ${pletarkaId}, 'vybrana')`;
    return { id, cislo };
  }

  /** Falešná Zásilkovna: REST createPacket podle packeta.rezim, SOAP štítek a zrušení. */
  function spustZasilkovnu() {
    zasilkovna = http.createServer((req, res) => {
      let telo = '';
      req.on('data', (c) => { telo += c; });
      req.on('end', () => {
        packeta.pozadavky.push({ cesta: req.url, akce: req.headers.soapaction || '', telo });
        res.setHeader('content-type', 'text/xml; charset=utf-8');
        if (req.url.endsWith('/rest')) {
          if (packeta.rezim === 'fault') return res.end(FAULT_XML);
          if (packeta.rezim === 'nesmysl') { res.statusCode = 502; return res.end('<html>Bad Gateway</html>'); }
          return res.end(OK_XML(String(packeta.dalsiId++)));
        }
        if (/packetLabelPdf/.test(req.headers.soapaction || '')) {
          return res.end(SOAP_OK(`<packetLabelPdfResponse><packetLabelPdfResult>${PDF.toString('base64')}</packetLabelPdfResult></packetLabelPdfResponse>`));
        }
        if (/cancelPacket/.test(req.headers.soapaction || '')) return res.end(SOAP_OK('<cancelPacketResponse/>'));
        res.statusCode = 404;
        res.end();
      });
    });
    return new Promise((ok) => zasilkovna.listen(Number(FALESNA.port), FALESNA.hostname, ok));
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    await spustZasilkovnu();
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-stitky-s-${r}`}, ${`Test Dílna ${r}`}, 'https://dilna.stitky-test.cz', TRUE, '', '') RETURNING id, name`;
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shop.id}, TRUE)`;
    spravce = await uzivatel('spravce', { admin: true });
    bezPoptavek = await uzivatel('bez-poptavek', { zakazat: ['ucetnictvi.poptavky'] });
  });

  after(async () => {
    await browser?.close();
    await new Promise((ok) => (zasilkovna ? zasilkovna.close(ok) : ok()));
    if (!sql) return;
    if (shop) {
      await sql`DELETE FROM pletarky_stitky WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM poptavky WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM shop_orders WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM pletarky WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
      await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    }
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  const klicFormulare = (html) => html.match(/name="klic" value="([0-9a-f-]+)"/)?.[1];

  test('detail: karta štítků, výběr místa z mapy v profilu i ve formuláři, bez ručních polí', async () => {
    const id = await pletarka('detail', { misto: ['4321', 'Jihlava, Hlavní 1 (Trafika)'] });
    const html = await (await spravce.req.get(detail(id))).text();
    assert.match(html, /<h2 class="plet-nadpis">Štítky Zásilkovny<\/h2>/);
    assert.match(html, /Zatím žádný štítek/);
    assert.match(html, /<summary class="btn btn-primary btn-sm">Nový štítek…<\/summary>/);
    assert.ok(klicFormulare(html), 'formulář má jednorázový klíč');
    // Formulář štítku: příjemcem pletařka, místo z jejího profilu.
    assert.match(html, /<span class="sekundarni" style="font-size:13px;">balík pletařce<\/span>/);
    assert.match(html, /name="jmeno" id="stJmeno" class="form-control" maxlength="100" value="Pletařka" required/);
    assert.match(html, /name="prijmeni" id="stPrijmeni" class="form-control" maxlength="100" value="detail" required/);
    assert.match(html, new RegExp(`name="email" id="stEmail" class="form-control" maxlength="254" value="detail-${r}@stitky-test.cz"`));
    assert.match(html, /name="telefon" id="stTelefon" class="form-control" maxlength="50" value="\+420 777 000 111"/);
    assert.match(html, /name="misto_id" id="stMisto-id" value="4321"/);
    assert.match(html, /name="hodnota" id="stHodnota" class="form-control" inputmode="decimal" maxlength="12" value="" required/);
    assert.doesNotMatch(html, /data-stitek-zakazka|data-jmeno=/, 'zakázka příjemce nepřepisuje');
    // Profil: místo jen z mapy (skrytá pole jen ke čtení), žádné ruční vstupy.
    assert.match(html, /data-vyber-mista data-klic="[^"]+"/);
    assert.match(html, /<input type="text" name="vydejni_misto_id" id="pole-vydejni-misto-id" value="4321" maxlength="\d+" data-vyber-mista-id hidden readonly tabindex="-1" aria-hidden="true" form="formPletarka">/);
    assert.match(html, /name="vydejni_misto" id="pole-vydejni-misto-nazev" value="Jihlava, Hlavní 1 \(Trafika\)"[^>]*hidden readonly/);
    assert.doesNotMatch(html, /name="vydejni_misto_id"[^>]*class="form-control/);
    assert.match(html, /<div class="pole-hodnota">Jihlava, Hlavní 1 \(Trafika\) <span class="vyber-mista-cislo">ID 4321<\/span><\/div>/);
    // Formulář štítku: povinné místo zákazníka z mapy.
    assert.match(html, /data-vyber-mista data-klic="[^"]+" data-povinne>\s*<span class="form-label required" id="stMisto-popisek">Výdejní místo příjemce<\/span>/);
    assert.match(html, /<script src="\/static\/js\/vyber-mista.js"><\/script>/);
  });

  test('seznam pletařek: v modalu nové pletařky místo z mapy', async () => {
    const html = await (await spravce.req.get('/crm/pletarky')).text();
    assert.match(html, /name="vydejni_misto_id" id="npMisto-id" value="" maxlength="\d+" data-vyber-mista-id hidden readonly/);
    assert.doesNotMatch(html, /id="npMistoId"/);
  });

  test('uložení profilu s místem z mapy', async () => {
    const id = await pletarka('profil');
    const res = await spravce.req.post(detail(id), { vydejni_misto_id: '98765', vydejni_misto: 'Z-BOX Brno, Dlouhá 1', smazat_po: '2028-12-31', stav: 'spolupracuje' });
    assert.equal(res.status, 302);
    const [p] = await sql`SELECT vydejni_misto_id, vydejni_misto FROM pletarky WHERE id = ${id}`;
    assert.deepEqual({ ...p }, { vydejni_misto_id: '98765', vydejni_misto: 'Z-BOX Brno, Dlouhá 1' });
  });

  test('vytvoření štítku: zásilka, PDF ke stažení, zrušení', async () => {
    const id = await pletarka('stitek');
    const zak = await zakazka(id);
    let html = await (await spravce.req.get(detail(id))).text();
    assert.match(html, new RegExp(`<option value="${zak.id}">${zak.cislo} · Eva Zákaznice</option>`), 'zakázka jen s číslem a jménem zákazníka');
    packeta.rezim = 'ok';
    packeta.pozadavky.length = 0;
    const res = await spravce.req.post(`${detail(id)}/stitky`, { klic: klicFormulare(html), poptavka_id: zak.id, ...FORMULAR, hodnota: '2490' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\?saved=stitek#stitky$/);
    const [s] = await sql`SELECT * FROM pletarky_stitky WHERE pletarka_id = ${id}`;
    assert.equal(s.stav, 'vytvorena');
    assert.equal(s.cislo, zak.cislo.replace('-', ''));
    assert.equal(s.created_by, spravce.id);
    const podani = packeta.pozadavky.find((x) => x.cesta.endsWith('/rest'));
    assert.match(podani.telo, /<eshop>dilna.stitky-test.cz<\/eshop>/);
    assert.match(podani.telo, /<addressId>12345<\/addressId>/);

    html = await (await spravce.req.get(`${detail(id)}?saved=stitek`)).text();
    assert.match(html, /Zásilka v Zásilkovně vytvořena/);
    assert.match(html, new RegExp(`href="https://tracking.packeta.com/cs/${s.barcode}"`));
    assert.match(html, />Vytvořena<\/span>/);
    const pdfOdkaz = html.match(/href="([^"]+\/stitky\/[0-9a-f]{32}\/pdf)"/)?.[1];
    assert.ok(pdfOdkaz, 'odkaz na PDF');
    const pdf = await spravce.req.get(pdfOdkaz);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(pdf.headers.get('content-disposition'), `inline; filename="stitek-${s.barcode}.pdf"`, 'otevře se v prohlížeči jako u objednávek');
    assert.match(html, new RegExp(`<a href="${pdfOdkaz}" target="_blank" rel="noopener" class="btn btn-outline btn-sm">Štítek PDF</a>`));
    assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), PDF_NA_SIRKU);

    // Totéž odeslání formuláře znovu: nic nového.
    const znovu = await spravce.req.post(`${detail(id)}/stitky`, { klic: s.klic, ...FORMULAR });
    assert.match(znovu.headers.get('location'), /saved=stitek-znovu/);
    assert.equal((await sql`SELECT count(*)::int AS n FROM pletarky_stitky WHERE pletarka_id = ${id}`)[0].n, 1);

    const zrusit = await spravce.req.post(`${detail(id)}/stitky/${s.public_id}/zrusit`);
    assert.match(zrusit.headers.get('location'), /saved=stitek-zrusen/);
    assert.equal((await sql`SELECT stav FROM pletarky_stitky WHERE id = ${s.id}`)[0].stav, 'zrusena');
    assert.equal((await spravce.req.get(pdfOdkaz)).status, 404, 'zrušená zásilka PDF nemá');
  });

  test('chyby formuláře a odmítnutí: stránka znovu s vyplněným formulářem', async () => {
    const id = await pletarka('chyby');
    const html = await (await spravce.req.get(detail(id))).text();
    const klic = klicFormulare(html);
    let res = await spravce.req.post(`${detail(id)}/stitky`, { klic, ...FORMULAR, misto_id: '', misto_nazev: '' });
    assert.equal(res.status, 400);
    let telo = await res.text();
    assert.match(telo, /Vyberte výdejní místo na mapě Zásilkovny\./);
    assert.match(telo, /<details class="pop-prevod jen-zobrazeni plet-novy-stitek" id="novy-stitek" open>/);
    assert.match(telo, /name="prijmeni" id="stPrijmeni" class="form-control" maxlength="100" value="Nováková"/);
    assert.match(telo, new RegExp(`name="klic" value="${klic}"`), 'klíč zůstává');

    packeta.rezim = 'fault';
    res = await spravce.req.post(`${detail(id)}/stitky`, { klic: KLIC(), ...FORMULAR });
    assert.equal(res.status, 400);
    telo = await res.text();
    assert.match(telo, /Zásilkovna zásilku odmítla, nic nevzniklo: výdejní místo: Pobočka neexistuje/);
    assert.equal((await sql`SELECT count(*)::int AS n FROM pletarky_stitky WHERE pletarka_id = ${id}`)[0].n, 0);

    packeta.rezim = 'nesmysl';
    res = await spravce.req.post(`${detail(id)}/stitky`, { klic: KLIC(), ...FORMULAR });
    assert.match(res.headers.get('location'), /error=stitek-nejisty#stitky$/);
    telo = await (await spravce.req.get(`${detail(id)}?error=stitek-nejisty`)).text();
    assert.match(telo, /není jisté, jestli zásilka vznikla/);
    assert.match(telo, />Nejisté<\/span>/);
    const [s] = await sql`SELECT public_id FROM pletarky_stitky WHERE pletarka_id = ${id}`;
    res = await spravce.req.post(`${detail(id)}/stitky/${s.public_id}/zahodit`);
    assert.match(res.headers.get('location'), /saved=stitek-zahozen/);
    packeta.rezim = 'ok';
  });

  test('bez práva k Poptávkám: zakázky v nabídce nejsou a cizí zakázku nevezme', async () => {
    const id = await pletarka('prava');
    const zak = await zakazka(id);
    const html = await (await bezPoptavek.req.get(detail(id))).text();
    assert.doesNotMatch(html, /name="poptavka_id"/);
    const res = await bezPoptavek.req.post(`${detail(id)}/stitky`, { klic: KLIC(), poptavka_id: zak.id, ...FORMULAR });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Vybraná zakázka už k pletařce nepatří/);
  });

  test('v prohlížeči: místo z mapy, povinné místo před potvrzením, příjemcem pletařka i se zakázkou', async () => {
    const id = await pletarka('prohlizec');
    const zak = await zakazka(id);
    browser = await puppeteer.launch({ headless: true });
    const page = await browser.newPage();
    const dotazy = [];
    await odpovidatNaPotvrzeni(page, (otazka) => { dotazy.push(otazka); return 'accept'; });
    // Podstrčený widget: vrátí místo podle window.__misto (null = zavřeno bez výběru).
    await page.evaluateOnNewDocument(() => {
      window.__otevreno = [];
      window.Packeta = { Widget: { pick(klic, zpet, volby) { window.__otevreno.push({ klic, volby }); setTimeout(() => zpet(window.__misto ?? null), 10); } } };
    });
    await page.setCookie({ name: 'sessionId', value: spravce.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
    await page.goto(BASE + detail(id), { waitUntil: 'networkidle0' });
    await page.click('#novy-stitek > summary');

    // Bez místa: hláška u výběru, potvrzovací okno se neukáže, nic neodešlo.
    assert.equal(await page.$eval('#stPrijmeni', (el) => el.value), 'prohlizec', 'příjemcem je pletařka');
    await page.select('#stZakazka', zak.id);
    assert.equal(await page.$eval('#stPrijmeni', (el) => el.value), 'prohlizec', 'zakázka příjemce nemění');
    assert.equal(await page.$eval('#stHodnota', (el) => el.value), '', 'hodnotu obsahu zadá obsluha');
    await page.type('#stHodnota', '350');
    await page.click('[data-stitek-formular] button[type=submit]');
    await page.waitForFunction(() => !document.querySelector('[data-stitek-formular] [data-vyber-mista-chyba]').hidden);
    assert.equal(dotazy.length, 0, 'bez místa se na potvrzení neptá');
    assert.equal(page.url(), BASE + detail(id));

    // Cizí dopravce: odmítnuto.
    await page.evaluate(() => { window.__misto = { id: '999', name: 'Cizí box', pickupPointType: 'external', carrierId: '106' }; });
    await page.click('[data-stitek-formular] [data-vyber-mista-otevrit]');
    await page.waitForFunction(() => /jiný dopravce/.test(document.querySelector('[data-stitek-formular] [data-vyber-mista-chyba]').textContent));
    assert.equal(await page.$eval('#stMisto-id', (el) => el.value), '');

    // Z-BOX Zásilkovny: zapíše číslo a název, popis se překreslí.
    await page.evaluate(() => { window.__misto = { id: 23456, name: 'Praha 7, Dělnická 213/12', place: 'Trafika U Nádraží', group: 'zbox', pickupPointType: 'internal' }; });
    await page.click('[data-stitek-formular] [data-vyber-mista-otevrit]');
    await page.waitForFunction(() => document.querySelector('#stMisto-id').value === '23456');
    assert.equal(await page.$eval('#stMisto-nazev', (el) => el.value), 'Z-BOX Praha 7, Dělnická 213/12 (Trafika U Nádraží)');
    assert.match(await page.$eval('[data-stitek-formular] [data-vyber-mista-popis]', (el) => el.textContent), /Z-BOX Praha 7, Dělnická 213\/12 \(Trafika U Nádraží\)\s*ID 23456/);
    const otevreno = await page.evaluate(() => window.__otevreno);
    assert.equal(otevreno[0].klic, process.env.PACKETA_API_KEY || otevreno[0].klic, 'klíč ze serveru');
    assert.deepEqual(otevreno[0].volby.vendors, [{ country: 'cz' }, { country: 'cz', group: 'zbox' }]);

    packeta.rezim = 'ok';
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('[data-stitek-formular] button[type=submit]')]);
    assert.equal(dotazy.length, 1);
    assert.match(dotazy[0], /Vytvořit zásilku v Zásilkovně\?/);
    assert.match(page.url(), /saved=stitek#stitky$/);
    const [s] = await sql`SELECT misto_id, misto_nazev, poptavka_id, jmeno, prijmeni FROM pletarky_stitky WHERE pletarka_id = ${id}`;
    assert.deepEqual({ ...s }, { misto_id: '23456', misto_nazev: 'Z-BOX Praha 7, Dělnická 213/12 (Trafika U Nádraží)', poptavka_id: zak.id, jmeno: 'Pletařka', prijmeni: 'prohlizec' });

    // Profil v úpravách: změna místa z mapy a Uložit.
    await page.goto(BASE + detail(id) + '?upravit=1', { waitUntil: 'networkidle0' });
    await page.evaluate(() => { window.__misto = { id: '777', name: 'Brno, Dlouhá 1', place: '', group: '', pickupPointType: 'internal' }; });
    await page.click('#pole-vydejni-misto-popisek ~ .vyber-mista-ovladani [data-vyber-mista-otevrit]');
    await page.waitForFunction(() => document.querySelector('#pole-vydejni-misto-id').value === '777');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('.upravit-ulozit')]);
    const [p] = await sql`SELECT vydejni_misto_id, vydejni_misto FROM pletarky WHERE id = ${id}`;
    assert.deepEqual({ ...p }, { vydejni_misto_id: '777', vydejni_misto: 'Brno, Dlouhá 1' });
  });
});
