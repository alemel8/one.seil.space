// Hromadné akce v Přijatých objednávkách (odeslání vybraných do skladu, štítky
// každý v samostatném PDF) a kadence expedice v nastavení e-shopu – proti běžícímu
// serveru a lokální databázi. Ven nejde nic: odesílané objednávky nemají
// výdejní místo, takže se zadrží dřív, než by se volal e-shop, Zásilkovna
// nebo Resend. Nastavení e-shopu má v adrese veřejné ID (src/verejne-adresy.js).
//
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test test/hromadne-objednavky.test.js
//
// Stažení štítků v prohlížeči potřebuje falešnou Zásilkovnu: server i test
// s PACKETA_SOAP_URL na 127.0.0.1 (server i s NODE_ENV=test a libovolným
// PACKETA_API_PASSWORD), test ji na té adrese spustí sám. Jinak se přeskočí.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { stitekPdf } from './pomocnici/stitek-pdf.js';
import { BASE, PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';

const SEZNAM = '/ucetnictvi/objednavky';
const FALESNA = process.env.PACKETA_SOAP_URL ? new URL(process.env.PACKETA_SOAP_URL) : null;

describe('hromadné akce a kadence expedice', { skip: PRESKOCIT }, () => {
  const r = Math.random().toString(36).slice(2, 9);
  let sql; let sid; let req; let uzivatel; let shop; let bezSkladu; let cookie;
  const id = (k) => `HO-${r}-${k}`;

  async function objednavka(k, over = {}, eshop = shop) {
    const o = {
      id: id(k), shop_id: eshop.id, order_number: `9${r.length}${k.length}${Math.floor(Math.random() * 1e6)}`,
      status: 'Zaplaceno', payment_method: 'Platba kartou', pickup_point_id: '', tracking_number: '',
      email: `ho-${k}-${r}@example.invalid`, first_name: 'Test', last_name: `Hromadně ${r}`,
      total_price: 100, created_at: new Date(), modified_at: new Date(), ...over,
    };
    await sql`INSERT INTO shop_orders ${sql(o)}`;
    return o;
  }

  const ids = (...objednavky) => objednavky.map(o => ['ids', o.id]);
  const parametry = (adresa) => Object.fromEntries(new URL(adresa, 'http://x').searchParams);
  // Nastavení e-shopu: stará adresa s číselným id a veřejná adresa.
  const staraNastaveni = (eshop) => `/nastaveni/eshopy/${eshop.id}`;
  const nastaveni = async (eshop) => {
    const adresa = await verejna(sql, staraNastaveni(eshop));
    assert.match(adresa, /^\/nastaveni\/eshopy\/[0-9a-f]{32}$/, `${staraNastaveni(eshop)} má veřejnou adresu`);
    return adresa;
  };
  // Je v HTML adresa nastavení se starým id? Za id nesmí pokračovat další znak id.
  const maStarou = (html, eshop) => new RegExp(`${staraNastaveni(eshop)}(?![0-9A-Za-z])`).test(html);

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`ho-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    const prihlaseni = await prihlas(sql, uzivatel.id);
    sid = prihlaseni.sid;
    cookie = prihlaseni.cookie;
    req = pozadavky(cookie);

    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, warehouse_email, warehouse_dispatch_since,
                         warehouse_dispatch_days, warehouse_dispatch_time)
      VALUES (${`ho-${r}`}, ${`Hromadně ${r}`}, 'https://example.invalid', TRUE, 'sklad@example.invalid',
              '2000-01-01', '{3,7}', '19:00')
      RETURNING *`;
    [bezSkladu] = await sql`
      INSERT INTO shops (slug, name, url, active, warehouse_dispatch_since)
      VALUES (${`ho-bez-${r}`}, ${`Bez skladu ${r}`}, 'https://example.invalid', TRUE, '2000-01-01')
      RETURNING *`;
  });

  after(async () => {
    await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${[shop.id, bezSkladu.id]})`;
    await sql`DELETE FROM warehouse_dispatches WHERE shop_id = ANY(${[shop.id, bezSkladu.id]})`;
    await sql`DELETE FROM shops WHERE id = ANY(${[shop.id, bezSkladu.id]})`;
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('seznam má výběr a tooltip podle kadence e-shopu', async () => {
    const ceka = await objednavka('SEZNAM-CEKA', { pickup_point_id: '123', tracking_number: 'Z 123 456 7890' });
    const nezaplacena = await objednavka('SEZNAM-NEZAPLACENA', { status: 'Přijata' });
    const html = await (await req.get(`${SEZNAM}?eshop=${shop.slug}&q=${r}`)).text();

    assert.match(html, /id="vyberLista"/);
    assert.match(html, new RegExp(`value="${ceka.id}"[^>]*\\s+data-sklad="1"\\s+data-stitek="1"`));
    assert.match(html, new RegExp(`value="${nezaplacena.id}"[^>]*\\s+data-sklad=""\\s+data-stitek=""`));
    assert.match(html, /půjde do skladu v příští expedici \((st|ne) \d{1,2}\. \d{1,2}\. v 19:00\)/);
    assert.ok(html.includes('Automatická expedice: ve středu a v neděli v 19:00 na sklad@example.invalid'));
  });

  test('odeslání vybraných: zadržené nahlásí, ostatní přeskočí a vrátí se do téhož filtru', async () => {
    const bezMista = await objednavka('ODESLAT-BEZ-MISTA');
    const nezaplacena = await objednavka('ODESLAT-NEZAPLACENA', { status: 'Přijata' });
    const odeslana = await objednavka('ODESLAT-UZ-MA', { warehouse_sent_at: new Date() });
    const zpet = `${SEZNAM}?eshop=${shop.slug}&q=${r}&error=expedice-bezi&expedice=999`;

    const res = await req.post(`${SEZNAM}/vybrane/expedice`, [['zpet', zpet], ...ids(bezMista, nezaplacena, odeslana), ['ids', 'neexistuje']]);
    assert.equal(res.status, 302);
    const kam = res.headers.get('location');
    const p = parametry(kam);
    assert.equal(p.eshop, shop.slug);
    assert.equal(p.q, r);
    assert.equal(p.preskoceno, '3', 'nezaplacená, už odeslaná a neexistující');
    assert.equal(p.error, undefined, 'stará hláška se nepřenáší');

    const [beh] = await sql`SELECT * FROM warehouse_dispatches WHERE id = ${Number(p.expedice)}`;
    assert.equal(beh.shop_id, shop.id);
    assert.deepEqual(beh.order_ids, [bezMista.id]);
    assert.equal(beh.status, 'prazdno');
    assert.equal(beh.held_count, 1);

    const [o] = await sql`SELECT warehouse_hold_reason, warehouse_sent_at FROM shop_orders WHERE id = ${bezMista.id}`;
    assert.equal(o.warehouse_hold_reason, 'bez-vydejniho-mista');
    assert.equal(o.warehouse_sent_at, null);

    const html = await (await req.get(kam)).text();
    assert.ok(html.includes('Z vybraných objednávek do skladu nic neodešlo.'));
    assert.ok(html.includes('1 objednávku se nepodařilo připravit</a>'));
    assert.ok(html.includes('3 objednávky z výběru do skladu nešly'));
  });

  test('výběr bez čehokoli k odeslání nezaloží běh', async () => {
    const nezaplacena = await objednavka('NELZE', { status: 'Přijata' });
    const [{ n: pred }] = await sql`SELECT COUNT(*)::int AS n FROM warehouse_dispatches WHERE shop_id = ${shop.id}`;
    const res = await req.post(`${SEZNAM}/vybrane/expedice`, [['zpet', `${SEZNAM}?eshop=${shop.slug}`], ...ids(nezaplacena)]);
    const p = parametry(res.headers.get('location'));
    assert.equal(p.error, 'vyber-nelze');
    assert.equal(p.expedice, undefined);
    const [{ n: po }] = await sql`SELECT COUNT(*)::int AS n FROM warehouse_dispatches WHERE shop_id = ${shop.id}`;
    assert.equal(po, pred);

    const prazdny = await req.post(`${SEZNAM}/vybrane/expedice`, [['zpet', SEZNAM]]);
    assert.equal(parametry(prazdny.headers.get('location')).error, 'vyber-prazdny');
  });

  test('e-shop bez adresy skladu se přeskočí s hláškou; návrat jinam než na seznam nevede', async () => {
    const o = await objednavka('BEZ-SKLADU', {}, bezSkladu);
    const res = await req.post(`${SEZNAM}/vybrane/expedice`, [['zpet', '//cizi.example/ucetnictvi/objednavky'], ...ids(o)]);
    const kam = res.headers.get('location');
    assert.ok(kam.startsWith(`${SEZNAM}?`), kam);
    assert.equal(parametry(kam).error, 'sklad-email');
    assert.equal(parametry(kam).preskoceno, '1');

    // Hláška v seznamu jednoho e-shopu odkáže na jeho nastavení s veřejným ID.
    const html = await (await req.get(`${SEZNAM}?eshop=${bezSkladu.slug}&error=sklad-email`)).text();
    assert.ok(html.includes(`href="${await nastaveni(bezSkladu)}?tab=expedice"`), 'odkaz na nastavení expedice s veřejným ID');
    assert.ok(!maStarou(html, bezSkladu), 'bez adresy nastavení se starým id');
  });

  test('štítky: bez zásilky srozumitelná chyba, Zásilkovny se neptá', async () => {
    const bez = await objednavka('STITEK-BEZ');
    const res = await req.post(`${SEZNAM}/vybrane/stitky`, ids(bez));
    assert.equal(res.status, 422);
    assert.match((await res.json()).error, /nemá zásilku Zásilkovny/);

    const prazdny = await req.post(`${SEZNAM}/vybrane/stitky`, []);
    assert.equal(prazdny.status, 400);
  });

  test('štítky: každý se v prohlížeči uloží do vlastního souboru na šířku', { skip: !FALESNA && 'bez PACKETA_SOAP_URL' }, async () => {
    const s = Math.random().toString(36).slice(2, 7);
    const cislo = () => String(Math.floor(1e9 + Math.random() * 8e9));
    const [z1, z2, vadna] = [cislo(), cislo(), cislo()];
    const o1 = await objednavka('PDF-1', { last_name: `Pdf${s}`, tracking_number: `Z${z1}` });
    const o2 = await objednavka('PDF-2', { last_name: `Pdf${s}`, tracking_number: `Z${z2}` });
    const o3 = await objednavka('PDF-VADNA', { last_name: `Pdf${s}`, tracking_number: `Z${vadna}` });

    const zasilkovna = http.createServer(async (pozadavek, res) => {
      let telo = '';
      for await (const kus of pozadavek) telo += kus;
      const id = telo.match(/<packetId>(\d+)</)?.[1];
      res.end(id === vadna
        ? '<Fault><faultstring>Invalid packet id</faultstring></Fault>'
        : `<packetLabelPdfResult>${stitekPdf({ text: id }).toString('base64')}</packetLabelPdfResult>`);
    });
    await new Promise((ok, ne) => zasilkovna.once('error', ne).listen(Number(FALESNA.port), FALESNA.hostname, ok));
    const slozka = await fs.mkdtemp(path.join(os.tmpdir(), 'stitky-'));
    let browser;
    try {
      browser = await puppeteer.launch({ headless: true });
      const page = await browser.newPage();
      const cdp = await browser.target().createCDPSession();
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: slozka });
      await page.setCookie({ name: 'sessionId', value: cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
      await page.goto(`${BASE}${SEZNAM}?eshop=${shop.slug}&q=Pdf${s}`, { waitUntil: 'load' });
      await page.click('#vyberVse');
      assert.match(await page.$eval('#vyberStitky', b => b.textContent), /\(3\)/);
      await page.click('#vyberStitky');
      await page.waitForFunction(() => document.getElementById('vyberZprava').textContent, { timeout: 15_000 });

      const zprava = await page.$eval('#vyberZprava', z => z.textContent);
      assert.match(zprava, /^Staženo 2 štítky, každý v samostatném souboru\./);
      assert.ok(zprava.includes(`nepodařilo stáhnout k objednávkám #${o3.order_number}.`), zprava);

      const cekane = [`stitek-${o1.order_number}-Z${z1}.pdf`, `stitek-${o2.order_number}-Z${z2}.pdf`].sort();
      let soubory = [];
      for (let i = 0; i < 50; i++) {
        soubory = (await fs.readdir(slozka)).sort();
        if (soubory.join() === cekane.join()) break;
        await new Promise(ok => setTimeout(ok, 100));
      }
      assert.deepEqual(soubory, cekane);
      for (const [soubor, z] of [[`stitek-${o1.order_number}-Z${z1}.pdf`, z1], [`stitek-${o2.order_number}-Z${z2}.pdf`, z2]]) {
        const pdf = await fs.readFile(path.join(slozka, soubor), 'latin1');
        assert.match(pdf, /\/Rotate 90\//, 'na šířku');
        assert.ok(pdf.includes(`(${z})`), 'štítek patří ke své objednávce');
      }

      // Štítek z detailu jedné objednávky je na šířku taky.
      const detail = await req.get(await verejna(sql, `${SEZNAM}/${o1.id}/stitek`));
      assert.equal(detail.status, 200);
      assert.equal(detail.headers.get('content-type'), 'application/pdf');
      const pdf = Buffer.from(await detail.arrayBuffer()).toString('latin1');
      assert.match(pdf, /\/Rotate 90\//, 'detail na šířku');
      assert.ok(pdf.includes(`(${z1})`));
    } finally {
      await browser?.close();
      await new Promise(ok => zasilkovna.close(ok));
      await fs.rm(slozka, { recursive: true, force: true });
    }
  });

  test('kadence se ukládá z nastavení e-shopu a ukáže se řečí obsluhy', async () => {
    const detail = await nastaveni(shop);
    const adresa = `${detail}/expedice`;
    const zaklad = [['warehouse_email', 'sklad@example.invalid'], ['warehouse_email_bcc', ''], ['warehouse_dispatch_since', '']];
    const kadence = async () => (await sql`SELECT warehouse_dispatch_days, warehouse_dispatch_time FROM shops WHERE id = ${shop.id}`)[0];

    let res = await req.post(adresa, [...zaklad, ['kadence', '1'], ['warehouse_dispatch_days', '1'], ['warehouse_dispatch_days', '4'], ['warehouse_dispatch_time', '07:30']]);
    assert.equal(res.headers.get('location'), `${detail}?tab=expedice&saved=1`, 'zpět na veřejnou adresu nastavení');
    assert.deepEqual(await kadence(), { warehouse_dispatch_days: [1, 4], warehouse_dispatch_time: '07:30:00' });

    // Stará adresa (upozornění, záložka) přesměruje na veřejnou i s dotazem.
    const presmerovani = await req.get(`${staraNastaveni(shop)}?tab=expedice`);
    assert.equal(presmerovani.status, 302);
    assert.equal(presmerovani.headers.get('location'), `${detail}?tab=expedice`);

    const html = await (await req.get(`${detail}?tab=expedice`)).text();
    assert.ok(html.includes('V pondělí a ve čtvrtek'));
    assert.match(html, /name="warehouse_dispatch_days" value="1" checked/);
    assert.match(html, /name="warehouse_dispatch_days" value="2">/);
    assert.match(html, /type="time"[^>]*value="07:30"[^>]*name="warehouse_dispatch_time"/);
    assert.ok(html.includes(`action="${adresa}"`), 'formulář expedice posílá na veřejnou adresu');
    assert.ok(!maStarou(html, shop), 'nastavení bez adresy se starým id');

    // Formulář bez skrytého kadence=1 (jiný formulář, stará stránka) kadenci nechá.
    // Stránka otevřená před nasazením posílá na starou adresu: projde taky.
    res = await req.post(`${staraNastaveni(shop)}/expedice`, zaklad);
    assert.equal(res.headers.get('location'), `${detail}?tab=expedice&saved=1`);
    assert.deepEqual(await kadence(), { warehouse_dispatch_days: [1, 4], warehouse_dispatch_time: '07:30:00' });

    res = await req.post(adresa, [...zaklad, ['kadence', '1'], ['warehouse_dispatch_days', '3'], ['warehouse_dispatch_time', '25:00']]);
    assert.ok(res.headers.get('location').startsWith(`${detail}?`), res.headers.get('location'));
    assert.match(res.headers.get('location'), /error=sklad-cas/);
    assert.deepEqual(await kadence(), { warehouse_dispatch_days: [1, 4], warehouse_dispatch_time: '07:30:00' });

    // Nic nezaškrtnuto = jen ručně.
    res = await req.post(adresa, [...zaklad, ['kadence', '1'], ['warehouse_dispatch_time', '06:00']]);
    assert.deepEqual((await kadence()).warehouse_dispatch_days, []);
    const rucne = await (await req.get(`${detail}?tab=expedice`)).text();
    assert.ok(rucne.includes('Jen ručně – automat neposílá'));
  });
});
