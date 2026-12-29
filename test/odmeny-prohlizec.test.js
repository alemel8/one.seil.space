// Odměny pletařkám v opravdovém prohlížeči (Puppeteer): co testy přes HTTP
// nevidí. Otázka před schválením, dvojklik, návrat zpět, obnovení stránky, dvě
// otevřené záložky, částka v otázce podle toho, co obsluha napsala, a že se na
// telefonu nic nerozjede. Doklad se tu opravdu vystaví a pošle.
// Běží proti serveru a lokální databázi, fixtury si založí a uklidí. E-maily
// z procesu bez RESEND_API_KEY skončí v [DEV EMAIL].
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/odmeny-prohlizec.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { odpovidatNaPotvrzeni } from './pomocnici/potvrzeni.js';
import { ICO, odmenyKTestu } from './pomocnici/odmeny.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';

const CESTA = '/ucetnictvi/odmeny-pletarek';
const DNES = prazskeDatum(new Date());
const kdyPred = (n) => new Date(`${pridejDny(DNES, -n)}T09:00:00Z`);

describe('Odměny pletařkám v prohlížeči', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let ucetni; let browser;
  const jsChyby = [];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    ucetni = await od.clovek({ is_admin: true }, { 'ucetnictvi.odmeny-pletarek': true });
    browser = await puppeteer.launch({ headless: true });
  });
  after(async () => {
    await browser?.close();
    if (!sql) return;
    try {
      await od?.uklid();
    } finally {
      await sql.end();
    }
  });

  /**
   * Záložka přihlášené obsluhy: { page, otazky, odeslano, jdi, url, text, klik, odejde }.
   * `otazky` = texty potvrzovacích oken, `odpoved.volba` = co se na ně klepne, `odeslano` = adresy POST.
   */
  async function zalozka({ sirka = 1280, vyska = 900 } = {}) {
    const page = await browser.newPage();
    await page.setViewport({ width: sirka, height: vyska });
    await page.setCookie({ name: 'sessionId', value: ucetni.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
    const otazky = []; const odeslano = []; const odpoved = { volba: 'accept' };
    page.on('pageerror', (e) => jsChyby.push(e.message));
    page.on('request', (q) => { if (q.method() === 'POST' && q.url().includes(CESTA)) odeslano.push(new URL(q.url()).pathname); });
    await odpovidatNaPotvrzeni(page, (otazka) => { otazky.push(otazka.replace(/\u00a0/g, ' ')); return odpoved.volba; });
    return {
      page, otazky, odeslano, odpoved,
      jdi: (cesta) => page.goto(BASE + cesta, { waitUntil: 'load' }),
      url: () => page.evaluate(() => location.pathname + location.search),
      text: () => page.evaluate(() => document.querySelector('main').innerText.replace(/\u00a0/g, ' ')),
      /** Udělá `prace` a počká, až se načte další stránka. PDF dokladu chvíli trvá. */
      odejde: (prace) => Promise.all([page.waitForNavigation({ waitUntil: 'load', timeout: 60000 }), prace()]),
    };
  }

  const zakazka = (volby = {}) => od.zakazka(shop, {
    co: 'Čepice', ...volby,
    osloveni: {
      termin: pridejDny(DNES, -14), odeslano_at: kdyPred(60), odpoved_at: kdyPred(59), rozhodnuto_at: kdyPred(58), potvrzeno_at: kdyPred(57),
      potvrzeni: { cena: 800, termin: pridejDny(DNES, -14), prizeDo: pridejDny(DNES, -50), pletarkaPlatceDph: false }, predano_at: kdyPred(12), doruceno_at: kdyPred(8),
    },
  });
  const schvaleni = (x) => `${CESTA}/schvalit/${x.o}`;
  /** Jediná odměna zakázky a její účtenka. */
  async function jedina(x) {
    const odmeny = await od.odmeny(x);
    assert.equal(odmeny.length, 1, 'odměna je jedna');
    const o = await od.odmena(odmeny[0].id);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM receipts WHERE notes = ${`Odměna za zakázku ${x.p.cislo}`}`;
    assert.equal(n, 1, 'doklad je jeden');
    return o;
  }

  test('schválení na dvojklik: jedna otázka s částkou a jménem, jedna odměna, doklad odešel a jde otevřít', async () => {
    const x = await zakazka();
    const z = await zalozka();
    await z.jdi(schvaleni(x));
    await z.odejde(() => z.page.$eval('[data-schvalit] button[type=submit]', (b) => { b.click(); b.click(); }));
    assert.deepEqual(z.otazky, ['Schválit odměnu 800 Kč? Pletařka Drahomíra Smyšlená dostane e-mailem doklad. Peníze tím neodejdou, pošlete je potom vy.']);
    assert.deepEqual(z.odeslano, [schvaleni(x)]);
    const o = await jedina(x);
    assert.equal(await z.url(), `${CESTA}/${o.public_id}?saved=schvaleno`);
    const t = await z.text();
    assert.ok(t.includes('Odměna je schválená. Doklad pletařce odešel e-mailem.') && t.includes('Zaplaťte 800 Kč do'), t);
    assert.ok(o.odeslano_at !== null);
    const pdf = await ucetni.get(`${CESTA}/${o.public_id}/soubor`);
    assert.equal(pdf.status, 200);
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    assert.ok(await z.page.$eval('.odm-qr img', (img) => img.complete && img.naturalWidth > 0), 'QR kód je vidět');

    // Obnovení detailu nic neodešle, návrat zpět neukáže formulář ke schválení, ale hotovou odměnu.
    await z.page.reload({ waitUntil: 'load' });
    await z.page.goBack({ waitUntil: 'load' });
    await z.page.waitForFunction((adresa) => location.pathname === adresa, {}, `${CESTA}/${o.public_id}`);
    assert.equal(z.odeslano.length, 1);
    await jedina(x);
    await z.page.close();
  });

  test('klepnutí během odesílání: tlačítko říká Chvilku…, na nic se neptá a nic dalšího neodejde', async () => {
    const x = await zakazka();
    const z = await zalozka();
    await z.jdi(schvaleni(x));
    // Dokud stránka čeká na server, zvenku ji ovládat nejde: druhé klepnutí a co je při něm vidět si zapíše sama.
    await z.page.evaluate(() => {
      const tlacitko = document.querySelector('[data-schvalit] button[type=submit]');
      document.addEventListener('submit', (e) => {
        if (e.defaultPrevented) return;
        setTimeout(() => {
          sessionStorage.popisek = tlacitko.textContent;
          tlacitko.click();
          sessionStorage.okno = String(Boolean(document.querySelector('dialog.potvrzeni[open]')));
        }, 300);
      });
    });
    // Odeslání zdrží zámek zakázky v databázi.
    const konec = z.page.waitForNavigation({ waitUntil: 'load', timeout: 60000 });
    await sql.begin(async (tx) => {
      await tx`SELECT 1 FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`;
      await z.page.click('[data-schvalit] button[type=submit]');
      await new Promise((r) => setTimeout(r, 2000));
    });
    await konec;
    assert.deepEqual(await z.page.evaluate(() => [sessionStorage.popisek, sessionStorage.okno]), ['Chvilku…', 'false']);
    assert.equal(z.otazky.length, 1, 'zeptá se jen jednou');
    assert.deepEqual(z.odeslano, [schvaleni(x)]);
    assert.match(await z.url(), /\?saved=schvaleno$/);
    await jedina(x);
    await z.page.close();
  });

  test('dvě otevřené záložky: druhá skončí na téže odměně a řekne to', async () => {
    const x = await zakazka();
    const [prvni, druha] = [await zalozka(), await zalozka()];
    await prvni.jdi(schvaleni(x));
    await druha.jdi(schvaleni(x));
    await prvni.page.bringToFront();
    await prvni.odejde(() => prvni.page.click('[data-schvalit] button[type=submit]'));
    await druha.page.bringToFront();
    await druha.odejde(() => druha.page.click('[data-schvalit] button[type=submit]'));
    const o = await jedina(x);
    assert.deepEqual([await prvni.url(), await druha.url()], [`${CESTA}/${o.public_id}?saved=schvaleno`, `${CESTA}/${o.public_id}?saved=uz`]);
    assert.ok((await druha.text()).includes('Tahle zakázka už je vyřízená, tady je, jak to dopadlo. Podruhé se nic nezapsalo.'));
    await prvni.page.close();
    await druha.page.close();
  });

  test('jiná částka: otázka řekne napsanou částku, Zpět nic neodešle; po chybě obnovení stránky nic neodešle znovu', async () => {
    const x = await zakazka();
    const z = await zalozka();
    await z.jdi(schvaleni(x));
    await z.page.click('.odm-jina > summary');
    assert.equal(await z.page.$eval('[data-schvalit]', (f) => getComputedStyle(f).display), 'none', 'na stránce je jen jedno Schválit');
    await z.page.type('#odmenaCastka', '1 000');
    await z.page.type('#odmenaDuvod', '   ');
    z.odpoved.volba = 'dismiss';
    await z.page.click('[data-schvalit-jinou] button[type=submit]');
    await z.page.waitForFunction(() => !document.querySelector('dialog.potvrzeni[open]'));
    assert.deepEqual(z.otazky, ['Schválit odměnu 1 000 Kč? Pletařka Drahomíra Smyšlená dostane e-mailem doklad. Peníze tím neodejdou, pošlete je potom vy.']);
    assert.deepEqual(z.odeslano, []);
    assert.equal(await z.page.$eval('#odmenaCastka', (p) => p.value), '1 000');

    z.odpoved.volba = 'accept';
    await z.odejde(() => z.page.click('[data-schvalit-jinou] button[type=submit]'));
    assert.ok((await z.text()).includes('Nic se nezapsalo. Zkontrolujte vyplněná pole.'));
    assert.ok(await z.page.evaluate(() => document.activeElement.hasAttribute('data-neproslo')), 'čtečka i klávesnice začnou u chyby');
    assert.equal(await z.page.$eval('#odmenaCastka', (p) => p.value), '1 000');
    await z.page.reload({ waitUntil: 'load' });
    assert.equal(z.odeslano.length, 1, 'obnovení je obyčejné načtení');
    assert.ok(!(await z.text()).includes('Nic se nezapsalo.'));
    assert.equal((await od.odmeny(x)).length, 0);
    await z.page.close();
  });

  test('návrat zpět na zaplacenou odměnu: QR kód ani účet tam už nejsou', async () => {
    const x = await zakazka();
    const v = await od.schval(x, { now: new Date() });
    const o = await od.odmena(v.id);
    const z = await zalozka();
    await z.jdi(`${CESTA}/${o.public_id}`);
    assert.ok(await z.page.$('.odm-qr img'));
    await z.odejde(() => z.page.click('.page-header a.btn-ghost'));
    await od.zaplat({ receipt_id: o.receipt_id }, { dne: DNES });
    await z.page.goBack({ waitUntil: 'load' });
    await z.page.waitForFunction(() => document.querySelector('[data-stav]')?.textContent === 'Vyplaceno');
    assert.equal(await z.page.$('[data-platba]'), null);

    // Stránku, kterou prohlížeč vytáhl z paměti, si vyžádá znovu.
    const druha = await od.odmena((await od.schval(await zakazka(), { now: new Date() })).id);
    await z.jdi(`${CESTA}/${druha.public_id}`);
    await od.zaplat({ receipt_id: druha.receipt_id }, { dne: DNES });
    await z.odejde(() => z.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))));
    assert.equal(await z.page.$('[data-platba]'), null);
    await z.page.close();
  });

  test('na telefonu se nic nerozjede a QR kód se vejde celý', async () => {
    const x = await zakazka({ co: 'Dlouhý pletený svetr s copánky, raglánem a rolákem pro dospělého' });
    const faktura = await zakazka({ profil: { ico: ICO }, udaje: { narozeni: null } });
    await od.faktura({ issue_date: pridejDny(DNES, -5), supplier_ico: '45274649', supplier_number: `DLOUHE-CISLO-FAKTURY-${od.r}`, amount: 950, total_amount: 950 });
    const o = await od.odmena((await od.schval(await zakazka(), { now: new Date() })).id);
    const z = await zalozka({ sirka: 390, vyska: 844 });
    for (const cesta of [CESTA, schvaleni(x), `${schvaleni(x)}/vyplaceno`, schvaleni(faktura), `${schvaleni(faktura)}/faktura`, `${CESTA}/${o.public_id}`]) {
      await z.jdi(cesta);
      await z.page.evaluate(() => document.querySelectorAll('main details').forEach((d) => { d.open = true; }));
      const siroke = await z.page.evaluate(() => (document.documentElement.scrollWidth <= innerWidth ? [] : [...document.querySelectorAll('main *')]
        .filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map((e) => `${e.tagName}.${e.className} ${Math.round(e.getBoundingClientRect().right)}`)));
      assert.deepEqual(siroke, [], cesta);
    }
    const qr = await z.page.$eval('.odm-qr img', (img) => { const b = img.getBoundingClientRect(); return { vlevo: b.left, vpravo: b.right, sirka: b.width, pomer: b.width / b.height }; });
    assert.ok(qr.vlevo >= 24 && qr.vpravo <= 390 - 24 && qr.sirka >= 240 && Math.abs(qr.pomer - 1) < 0.01, JSON.stringify(qr));
    await z.page.close();
  });

  test('v konzoli není žádná chyba', () => assert.deepEqual(jsChyby, []));
});
