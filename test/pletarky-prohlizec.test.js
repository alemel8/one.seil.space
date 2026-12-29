// Co na zakázce pletařky dělá až prohlížeč: kontrola fotek a dnů na kartě poptávky
// (public/js/kus-pletarky.js) a štítek na výrobek (public/js/stitek-vyrobku.js) od
// vyplnění po vytištěnou A4. Co karta ukáže a co pustí server, hlídá
// test/pletarky-obrazovky.test.js.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/pletarky-prohlizec.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import sharp from 'sharp';
import { BASE, PRESKOCIT, lokalniDatabaze, prihlas, serverBezi } from './pomocnici/server.js';
import { fotkyKTestu } from './pomocnici/fotky-kusu.js';
import { zakazkyKTestu } from './pomocnici/na-miru.js';
import { odpovidatNaPotvrzeni } from './pomocnici/potvrzeni.js';
import { verejna } from './pomocnici/verejne.js';
import { deleteAttachment } from '../src/attachments.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';

const NOW = new Date();
const den = (n) => pridejDny(prazskeDatum(NOW), n);
const cas = (n) => new Date(NOW.getTime() + n * 86_400_000);
const FIRMA = Object.freeze({ name: 'Vzorová dílna s.r.o.', address: 'Krátká 1', zip: '11000', city: 'Praha' });
/** Nezlomitelné mezery na štítku; v testu na nich nezáleží. */
const mezery = (text) => text.replace(/\u00A0/g, ' ');

describe('zakázka pletařky v prohlížeči', { skip: PRESKOCIT }, () => {
  let sql, zk, shop, fotky, browser, page, session, userId, puvodniFirma, slozka;
  let poradi = 0;
  const potvrzene = [];
  const odeslane = [];
  const chybyStranky = [];
  /** Otázka prohlížeče, jestli odejít od rozepsaného: test jde dál, kde na ni záleží, si ji vymění. */
  const odejit = (dialog) => dialog.accept();
  let naDialog = odejit;

  /** Zaplacená zakázka na míru vybrané pletařky se závazným potvrzením: { p, o, url }. */
  async function zakazka({ poptavka = {}, ...osloveni } = {}) {
    const { p, o } = await zk.poptavka(shop, {
      polozky: [], osloveni: {
        cena_prace: 1500, termin: den(30), odeslano_at: cas(-9), odpoved_at: cas(-8), rozhodnuto_at: cas(-7), potvrzeno_at: cas(-7),
        potvrzeni: sql.json({ cena: 1500, termin: den(30), prize: 'Merino šedá 50 g × 6\nMohér bílý 25 g × 2', prizeDo: den(-5) }), ...osloveni,
      },
    });
    const c = `${zk.r}-${++poradi}`;
    await sql`INSERT INTO shop_orders ${sql({ id: `pr-o-${c}`, shop_id: shop.id, order_number: `P${c}`, status: 'Zaplaceno', payment_method: 'Platba kartou', email: 'zakaznice@na-miru-test.cz', total_price: 4600 })}`;
    await sql`INSERT INTO nabidky ${sql({ id: `pr-n-${c}`, cislo: `N${c}`, poptavka_id: p.id, stav: 'schvalena', shop_order_id: `pr-o-${c}`, na_miru: true, zaplaceno_at: cas(-7), rozhodnuto_at: cas(-8) })}`;
    await sql`UPDATE poptavky SET ${sql({ stav: 'prize_odeslana', ...poptavka })} WHERE id = ${p.id}`;
    return { p, o, url: await verejna(sql, `/ucetnictvi/poptavky/${p.id}`) };
  }

  const pauza = (ms = 150) => new Promise((res) => setTimeout(res, ms));
  const jdi = async (cesta) => { await page.goto(BASE + cesta, { waitUntil: 'networkidle0' }); potvrzene.length = odeslane.length = 0; };
  /** Klepne na tlačítko karty podle jeho textu. */
  const klepni = (text) => page.evaluate((hledany) => {
    [...document.querySelectorAll('#pletarky summary, #pletarky button')].find((el) => el.textContent.trim() === hledany && el.checkVisibility()).click();
  }, text);
  const soubor = async (jmeno, obsah) => writeFile(path.join(slozka, jmeno), obsah);
  /** Vybere soubory do pole a počká, až je skript projde. Vrací hlášku u pole. */
  async function vyber(pole, ...jmena) {
    await (await page.$(`#${pole}`)).uploadFile(...jmena.map((j) => path.join(slozka, j)));
    await page.waitForFunction((id) => !document.getElementById(id).validationMessage.startsWith('Fotky se ještě'), {}, pole);
    return page.$eval(`#${pole}Chyba`, (el) => (el.hidden ? '' : el.innerText));
  }
  const napis = (id, hodnota) => page.$eval(`#${id}`, (el, v) => {
    el.value = v;
    for (const udalost of ['input', 'change']) el.dispatchEvent(new Event(udalost, { bubbles: true }));
  }, hodnota);
  const zaskrtni = (id) => page.$eval(`#${id}`, (el) => el.click());
  const hlaskaPole = (id) => page.$eval(`#${id}`, (el) => el.validationMessage);

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    zk = zakazkyKTestu(sql);
    fotky = fotkyKTestu(sql);
    shop = await zk.eshop({ vyrobni_kroky: true, pletarky_odkaz: 'https://www.na-miru-test.cz/muj-ucet/zakazky', podminky_odkaz: 'https://www.na-miru-test.cz/podminky-pletarky' });
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active) VALUES (${`prohlizec-${zk.r}@na-miru-test.cz`}, 'x', 'Olga', 'Test', TRUE, TRUE) RETURNING id`;
    userId = u.id;
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${userId}, 'ucetnictvi.poptavky-vse', TRUE)`;
    session = await prihlas(sql, userId);
    [puvodniFirma] = await sql`SELECT name, address, zip, city FROM company_settings LIMIT 1`;
    await sql`UPDATE company_settings SET ${sql(FIRMA)}`;

    slozka = await mkdtemp(path.join(os.tmpdir(), 'pletarky-prohlizec-'));
    const obrazek = (i) => sharp({ create: { width: 90 + i, height: 60, channels: 3, background: '#8a5a44' } }).jpeg().toBuffer();
    for (let i = 1; i <= 7; i++) await soubor(`kus-${i}.jpg`, await obrazek(i));
    await soubor('smlouva.pdf', '%PDF-1.4');
    await soubor('z-iphonu.heic', 'heic');
    await soubor('poskozena.jpg', 'tohle obrázek není');
    await soubor('velka.jpg', Buffer.alloc(20 * 1024 * 1024 + 1, 1));
    await soubor('obri.png', await sharp({ create: { width: 8000, height: 7000, channels: 3, background: '#8a5a44' } }).png().toBuffer());

    browser = await puppeteer.launch({ headless: true });
    page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 900 });
    await page.setCookie({ name: 'sessionId', value: session.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
    page.on('pageerror', (e) => chybyStranky.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') chybyStranky.push(m.text()); });
    page.on('request', (q) => { if (q.method() === 'POST') odeslane.push(new URL(q.url()).pathname); });
    // Tisk jen počítá, okno tiskárny by test zastavilo.
    await page.evaluateOnNewDocument(() => { window.tisku = 0; window.print = () => { window.tisku += 1; }; });
    await odpovidatNaPotvrzeni(page, (otazka) => { potvrzene.push(otazka); return 'accept'; });
    page.on('dialog', (dialog) => naDialog(dialog));
  });

  after(async () => {
    await browser?.close();
    if (slozka) await rm(slozka, { recursive: true, force: true });
    if (!sql) return;
    if (puvodniFirma) await sql`UPDATE company_settings SET ${sql(puvodniFirma)}`;
    await fotky?.uklid();
    await zk?.uklid();
    await sql`DELETE FROM session WHERE sid = ${session?.sid ?? ''}`;
    if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql.end();
  });

  test('fotky hotového kusu: hned u pole řekne, která neprošla a proč, a formulář s ní neodejde; dobré se nahrají', async () => {
    const z = await zakazka();
    await jdi(z.url);
    await klepni('Další možnosti…');
    await klepni('Zapsat upleteno…');

    const VIC = 'Vyberte jich méně.';
    assert.equal(await vyber('fotky_kusu', ...[1, 2, 3, 4, 5, 6, 7].map((i) => `kus-${i}.jpg`)), `Vybrali jste jich 7, vejde se jich sem 6. ${VIC}`);
    assert.equal(await vyber('fotky_stitku', 'kus-1.jpg', 'kus-2.jpg', 'kus-3.jpg'), `Vybrali jste jich 3, vejde se jich sem 2. ${VIC}`);
    assert.deepEqual((await vyber('fotky_kusu', 'smlouva.pdf', 'z-iphonu.heic', 'poskozena.jpg', 'kus-1.jpg', 'velka.jpg', 'obri.png')).split('\n'), [
      'smlouva.pdf: není to JPG, PNG ani WebP. Uložte ji jako JPG.', 'z-iphonu.heic: není to JPG, PNG ani WebP. Uložte ji jako JPG.',
      'poskozena.jpg: nejde otevřít, nejspíš je poškozená.', 'velka.jpg: je moc velká, nejvýš může mít 20 MB.',
      'obri.png: má 56 megapixelů, nejvýš jich může mít 50. Zmenšete ji.',
    ], 'každá na svém řádku, dobrá mezi nimi není');

    await klepni('Zapsat upleteno');
    await pauza(300);
    assert.deepEqual([odeslane, potvrzene], [[], []], 'formulář s chybou se ani neptá, ani neodejde');

    assert.equal(await vyber('fotky_kusu', 'kus-1.jpg', 'kus-2.jpg'), '');
    await klepni('Zapsat upleteno');
    await pauza(300);
    assert.deepEqual(odeslane, [], 'fotek štítku je pořád moc');
    assert.equal(await vyber('fotky_stitku', 'kus-3.jpg'), '');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), klepni('Zapsat upleteno')]);
    assert.equal(potvrzene.length, 1);
    assert.ok(page.url().endsWith(`${z.url}?saved=pletarky-upleteno#pletarky`), page.url());
    const ulozene = await sql`SELECT path, category FROM attachments WHERE osloveni_id = ${z.o} ORDER BY sort_order, id`;
    assert.deepEqual(ulozene.map((f) => f.category), ['hotovy-kus', 'hotovy-kus', 'hotovy-stitek']);

    // Náhledy se na kartě opravdu načtou, celá fotka je za odkazem.
    const nahledy = await page.$$eval('.pop-fotky img', (obrazky) => Promise.all(obrazky.map(async (o) => { o.loading = 'eager'; await o.decode(); return o.naturalWidth > 0; })));
    assert.deepEqual(nahledy, [true, true, true]);
    for (const f of ulozene) await deleteAttachment(f.path);
  });

  test('vybrané a nenahrané fotky: odchod ze stránky se zeptá', async () => {
    const z = await zakazka();
    await jdi(z.url);
    await klepni('Další možnosti…');
    await klepni('Zapsat upleteno…');
    const zeptalSe = async () => {
      const dotazy = [];
      naDialog = (dialog) => { dotazy.push(dialog.type()); return dialog.dismiss(); };
      await page.evaluate(() => { location.href = '/profil'; });
      await pauza(500);
      naDialog = odejit;
      return dotazy;
    };
    // Prohlížeč se ptá, jen když se stránky někdo dotkl.
    await page.click('h1');
    assert.equal(await vyber('fotky_kusu', 'kus-1.jpg'), '');
    assert.deepEqual(await zeptalSe(), ['beforeunload']);
    assert.ok(page.url().includes(z.url), 'stránka zůstala');
    await page.$eval('#fotky_kusu', (el) => { el.value = ''; });
    assert.deepEqual(await zeptalSe(), []);
  });

  test('dny předání a převzetí: zákazník nemohl kus převzít dřív, než ho pletařka předala', async () => {
    const VETA = 'Zákazník nemohl kus převzít dřív, než ho pletařka předala. Zkontrolujte oba dny.';
    const z = await zakazka({ poptavka: { stav: 'odeslana_zakaznikovi' }, upleteno_at: cas(-5), predano_at: cas(-3) });
    await jdi(z.url);
    await klepni('Kus předán a převzat dne…');
    await napis(`prevzato-${z.o}`, den(-4));
    assert.equal(await hlaskaPole(`prevzato-${z.o}`), VETA);
    await page.$eval(`#prevzato-${z.o}`, (el) => el.form.requestSubmit());
    await pauza(300);
    assert.deepEqual([odeslane, potvrzene], [[], []]);
    await napis(`prevzato-${z.o}`, den(-3));
    assert.equal(await hlaskaPole(`prevzato-${z.o}`), '', 'týž den jde');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval(`#prevzato-${z.o}`, (el) => el.form.requestSubmit())]);
    assert.ok(page.url().includes('saved=pletarky-den'), page.url());

    // Opačně: předání nejde posunout za převzetí.
    await page.$$eval('#pletarky details', (d) => d.forEach((x) => { x.open = true; }));
    await napis(`predano-${z.o}`, den(-2));
    assert.equal(await hlaskaPole(`predano-${z.o}`), VETA);
    await napis(`predano-${z.o}`, den(-4));
    assert.equal(await hlaskaPole(`predano-${z.o}`), '');
  });

  test('oba dny vyplněné naráz: otázka i tlačítko to řeknou a zapíšou se oba bez dotazu prohlížeče na odchod', async () => {
    const z = await zakazka({ poptavka: { stav: 'odeslana_zakaznikovi' }, upleteno_at: cas(-5) });
    await jdi(z.url);
    await klepni('Kus předán a převzat dne…');
    const tlacitko = (co) => page.$eval(`#${co}-${z.o}`, (el) => el.form.querySelector('button[type="submit"]').textContent);
    await page.click('h1');
    await napis(`predano-${z.o}`, den(-4));
    assert.deepEqual([await tlacitko('predano'), await tlacitko('prevzato')], ['Zapsat den', 'Zapsat oba dny']);
    await napis(`prevzato-${z.o}`, den(-2));
    assert.equal(await tlacitko('predano'), 'Zapsat oba dny');
    const dialogy = [];
    naDialog = (dialog) => { dialogy.push(dialog.type()); return dialog.accept(); };
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval(`#predano-${z.o}`, (el) => el.form.requestSubmit())]);
    naDialog = odejit;
    assert.deepEqual(dialogy, []);
    assert.ok(page.url().includes('saved=pletarky-dny'), page.url());
    assert.match(potvrzene.join(), /Zapsat oba dny\?/);
    const [o] = await sql`SELECT predano_at, doruceno_at FROM poptavky_pletarky WHERE id = ${z.o}`;
    assert.deepEqual([prazskeDatum(o.predano_at), prazskeDatum(o.doruceno_at)], [den(-4), den(-2)]);
  });

  test('stav změněný tužkou: Poslat zákazníkovi a Zrušená se před uložením zeptají, ostatní ne', async () => {
    const z = await zakazka();
    await jdi(z.url);
    const zeptaSe = (stav) => page.evaluate((v) => {
      const form = document.querySelector('form.upravitelne[autocomplete="off"]');
      const pole = form.elements.stav;
      pole.disabled = false;
      pole.value = v;
      // Otázku nastaví posluchač na window; dál ať událost nejde a nic se neuloží.
      const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
      window.addEventListener('submit', stop, true);
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      window.removeEventListener('submit', stop, true);
      return [form.dataset.potvrditNadpis ?? null, form.dataset.potvrdit ?? null, pole.value];
    }, stav);
    const [nadpis, otazka] = await zeptaSe('poslat_zakaznikovi');
    assert.equal(nadpis, 'Poslat kus zákazníkovi?');
    assert.match(otazka, /^Pletařka ještě neoznámila, že má upleteno\. Opravdu má kus poslat\?/);
    const zruseni = await zeptaSe('zrusena');
    assert.deepEqual(zruseni, ['Zrušit poptávku?', 'Pletařce hned odejde e-mail, že zakázka končí a že jí zaplatíme, co má hotové.', 'zrusena']);
    assert.deepEqual(await zeptaSe('objednana'), [null, null, 'objednana']);
    assert.deepEqual(await zeptaSe('prize_odeslana'), [null, null, 'prize_odeslana'], 'beze změny');
  });

  // ── Štítek na výrobek ────────────────────────────────────────

  const stitek = async () => mezery(await page.$eval('#stitekUkazka', (el) => el.innerText)).split('\n').map((r) => r.trim()).filter(Boolean);
  const chybi = () => page.$eval('#stitekChyby', (el) => (el.hidden ? null : el.innerText.split('\n').map((r) => r.trim()).filter(Boolean)));
  const vytiskni = async () => { await page.click('#stitekVytisknout'); return page.evaluate(() => [window.tisku, document.querySelectorAll('.stitek-tisk .stitek').length]); };
  /** Příze `i`: [[vlákno, procent], …]. */
  async function prize(i, vlakna) {
    for (const [j, [vlakno, procent]] of vlakna.entries()) {
      if (j) await page.$eval(`#stitekPrize${i + 1}`, (el) => [...el.querySelectorAll('button')].find((b) => b.textContent === 'Přidat další vlákno').click());
      await napis(`vlakno-${i}-${j}`, vlakno);
      await napis(`procent-${i}-${j}`, String(procent));
    }
  }
  const rezim = (hodnota) => page.$eval(`input[name="rezim"][value="${hodnota}"]`, (el) => el.click());

  test('štítek: co chybí, řekne a netiskne; vyplněný se vytiskne ve skutečné velikosti, šestnáct na jednu A4', async () => {
    const z = await zakazka();
    const PECE = 'Zaškrtněte, jak se má kus prát. Najdete to na obalu příze.';
    await jdi(`${z.url}/stitek-vyrobku`);
    assert.ok((await stitek()).includes('Složení: …'), 'dokud není celé, složení na něm není');
    assert.deepEqual(await vytiskni(), [0, 0]);
    assert.deepEqual(await chybi(), ['Ještě to doplňte:', 'Vyberte vlákno u příze.', 'Procenta u příze dávají 0, musí jich být 100.', PECE]);
    // Fokus má ovládání seznamu (public/js/vyber.js), pole samo je pod ním schované.
    assert.equal(await page.evaluate(() => document.activeElement.querySelector('select')?.id), 'vlakno-0-0');

    await prize(0, [['vlna', 80], ['polyamid', 15]]);
    assert.deepEqual(await chybi(), ['Ještě to doplňte:', 'Procenta u příze dávají 95, musí jich být 100.', PECE], 'seznam se zkracuje, jak obsluha doplňuje');
    // Vlákno bez procent: na štítku by bylo, i když ho v přízi nikdo nespočítal.
    await napis('procent-0-0', '100');
    await napis('procent-0-1', '');
    assert.deepEqual(await chybi(), ['Ještě to doplňte:', 'Doplňte procenta u příze.', PECE]);
    await napis('procent-0-0', '80');
    await napis('procent-0-1', '20');
    assert.deepEqual(await chybi(), ['Ještě to doplňte:', PECE]);
    for (const i of [0, 3]) await zaskrtni(`pece-${i}`);
    assert.equal(await chybi(), null);
    const TEXT = [
      shop.name, 'Složení: 80 % vlna, 20 % polyamid', 'Péče: Perte ručně ve vlažné vodě. Nebělte.', `Zakázka: ${z.p.cislo}`,
      'Výrobce: Vzorová dílna s.r.o.', 'Krátká 1', '110 00 Praha', shop.email_reply_to,
    ];
    assert.equal((await stitek()).join(' '), TEXT.join(' '));
    await zaskrtni('stitekZvirata');
    assert.ok((await stitek()).includes('Obsahuje netextilní části živočišného původu.'));

    await napis('stitekPocet', '40');
    assert.deepEqual(await vytiskni(), [1, 16], 'víc se na A4 nevejde');
    assert.equal(await page.$eval('#stitekPocet', (el) => el.value), '16', 'a obsluha to vidí');
    await page.emulateMediaType('print');
    const rozmery = await page.$$eval('.stitek-tisk .stitek', (stitky) => stitky.map((s) => {
      const { width, height } = s.getBoundingClientRect();
      return [Math.round(width / 96 * 25.4), Math.round(height / 96 * 25.4), s.scrollHeight <= s.clientHeight + 1].join('×');
    }));
    assert.deepEqual([...new Set(rozmery)], ['48×70×true'], 'text se do každého vejde');
    assert.equal(await page.evaluate(() => [...document.body.children].filter((el) => el.checkVisibility()).map((el) => el.className).join()), 'stitek-tisk', 'nic jiného se netiskne');
    const pdf = Buffer.from(await page.pdf({ preferCSSPageSize: true, printBackground: true })).toString('latin1');
    assert.equal(pdf.match(/\/Type\s*\/Page\b(?!s)/g).length, 1, 'jedna A4');
    await page.emulateMediaType(null);
  });

  test('štítek ze dvou přízí: dohromady podle gramů, u dvou částí každá zvlášť; součet je vždycky sto', async () => {
    const z = await zakazka();
    await jdi(`${z.url}/stitek-vyrobku`);
    await zaskrtni('pece-0');
    await rezim('dohromady');
    await prize(0, [['vlna', 100]]);
    await prize(1, [['mohér', 70], ['hedvábí', 30]]);
    await vytiskni();
    assert.deepEqual(await chybi(), ['Ještě to doplňte:', 'Doplňte, kolik gramů první příze v kusu je.', 'Doplňte, kolik gramů druhé příze v kusu je.']);
    await napis('vaha-0', '100');
    await napis('vaha-1', '50');
    assert.ok((await stitek()).includes('Složení: 67 % vlna, 23 % mohér, 10 % hedvábí'), (await stitek()).join(' | '));
    // Totéž vlákno v obou přízích se sečte.
    await napis('vlakno-1-0', 'vlna');
    assert.ok((await stitek()).includes('Složení: 90 % vlna, 10 % hedvábí'), (await stitek()).join(' | '));

    await rezim('casti');
    assert.equal(await page.$('#vaha-0'), null, 'gramy se u částí neptají');
    const casti = async () => { const s = await stitek(); return s.slice(s.indexOf('Složení:') + 1, s.indexOf('Složení:') + 3); };
    assert.deepEqual(await casti(), ['Vrch: 100 % vlna', 'Podšívka: 70 % vlna, 30 % hedvábí']);
    await napis('cast-1', '');
    await vytiskni();
    assert.deepEqual(await chybi(), ['Ještě to doplňte:', 'Doplňte název druhé části.']);
    await napis('cast-1', 'Lem');
    assert.equal((await casti())[1], 'Lem: 70 % vlna, 30 % hedvábí');
    await rezim('jedna');
    assert.ok((await stitek()).includes('Složení: 100 % vlna'), 'druhá příze už se nepočítá');
  });

  test('text, který se na štítek nevejde, se zmenší, a když ani to nestačí, tisk se nespustí', async () => {
    const z = await zakazka();
    await jdi(`${z.url}/stitek-vyrobku`);
    await prize(0, [['vlna', 100]]);
    const pismo = () => page.$eval('#stitekUkazka', (el) => el.style.fontSize);
    const PRETEKA = '#stitekPreteka';
    assert.deepEqual([await pismo(), await page.$eval(PRETEKA, (el) => el.hidden)], ['9pt', true]);
    for (let i = 0; i < 9; i++) await zaskrtni(`pece-${i}`);
    assert.notEqual(await pismo(), '9pt');
    // Dlouhé složení k tomu: pod sedm bodů se písmo nezmenší.
    await rezim('casti');
    await napis('cast-0', 'Vrchní díl i s kapucí');
    await prize(1, [['metalizované vlákno', 20], ['polyamid', 20], ['viskóza', 20], ['polyester', 20], ['bavlna', 20]]);
    assert.deepEqual([await pismo(), await page.$eval(PRETEKA, (el) => el.hidden)], ['7pt', false]);
    assert.deepEqual(await vytiskni(), [0, 0]);
    // Pokyny k péči ubývají po jednom, dokud se zbytek nevejde.
    let pokynu = 9;
    while (pokynu > 1 && !(await page.$eval(PRETEKA, (el) => el.hidden))) await zaskrtni(`pece-${--pokynu}`);
    assert.equal(await page.$eval(PRETEKA, (el) => el.hidden), true, 's jediným pokynem se vejde');
    assert.deepEqual(await vytiskni(), [1, 1]);
    assert.equal(await page.$eval('.stitek-tisk .stitek', (el) => el.style.fontSize), await pismo(), 'vytištěný má písmo náhledu');
  });

  test('stránky při tom všem nehlásí žádnou chybu', () => assert.deepEqual(chybyStranky, []));
});
