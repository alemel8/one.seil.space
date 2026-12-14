// ARES ve Firmách proti serveru, lokální databázi a napodobenině ARES:
// GET /api/ares/:ico (údaje a firmy v CRM se stejným IČO), založení firmy
// z IČO (POST /crm/firmy/vytvorit), uložení detailu s ověřením v ARES
// (POST /crm/firmy/:id?ares=…) a obojí v prohlížeči – dialog Přidat firmu
// a Aktualizovat z ARES v režimu úprav (public/js/ares.js).
//
// Napodobenina ARES běží v tomto testu na TEST_ARES_PORT a server ji musí
// mít v ARES_URL. Bez TEST_ARES_PORT se test přeskočí – na skutečný ARES
// se z testů nechodí.
//
//   ARES_URL=http://127.0.0.1:3997 PORT=3999 DATABASE_URL=… SESSION_SECRET=… node src/server.js
//   TEST_ARES_PORT=3997 DATABASE_URL=… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/crm-ares.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna, idZAdresy } from './pomocnici/verejne.js';
import { odpovidatNaPotvrzeni } from './pomocnici/potvrzeni.js';

const PORT_ARES = Number(process.env.TEST_ARES_PORT) || 0;
const PRESKOCIT_ARES = PRESKOCIT || (!PORT_ARES && 'bez TEST_ARES_PORT (napodobenina ARES, server s ARES_URL) se test přeskakuje');

/** Náhodné IČO s platnou kontrolní číslicí – testy se nepotkají s daty předchozích běhů. */
function nahodneIco() {
  const zaklad = String(crypto.randomInt(1_000_000, 10_000_000));
  const soucet = [...zaklad].reduce((s, c, i) => s + Number(c) * (8 - i), 0);
  return zaklad + ((11 - (soucet % 11)) % 10);
}

const zaznam = (ico, prepis = {}) => ({
  ico, obchodniJmeno: `Vlněnka ${ico} s.r.o.`, dic: `CZ${ico}`, pravniForma: '112', datumVzniku: '2019-04-01',
  sidlo: {
    kodStatu: 'CZ', nazevStatu: 'Česká republika', nazevObce: 'Brno', nazevUlice: 'Údolní',
    cisloDomovni: 53, cisloOrientacni: 7, psc: 60200, typCisloDomovni: 1,
  },
  seznamRegistraci: { stavZdrojeVr: 'AKTIVNI', stavZdrojeRos: 'AKTIVNI' },
  ...prepis,
});

describe('ARES ve Firmách', { skip: PRESKOCIT_ARES }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const firmy = new Map();   // IČO → základní záznam napodobeniny
  const vypisy = new Map();  // IČO → výpis z OR
  const chybne = new Set();  // IČO, na které napodobenina odpoví 500
  const dotazy = [];
  let mock, sql, api, userId, sid, browser, page;
  const jsChyby = [];

  const ICO = { nova: nahodneIco(), dupl: nahodneIco(), detail: nahodneIco(), dialog: nahodneIco(), chyba: nahodneIco(), nezname: nahodneIco(),
    doplnit: nahodneIco(), nesedi: nahodneIco() };
  for (const k of ['nova', 'dupl', 'detail', 'dialog', 'doplnit', 'nesedi']) {
    firmy.set(ICO[k], zaznam(ICO[k]));
    vypisy.set(ICO[k], { zaznamy: [{ primarniZaznam: true, spisovaZnacka: [{ soud: 'KSBR', oddil: 'C', vlozka: 4242, datumZapisu: '2019-04-01' }] }] });
  }
  chybne.add(ICO.chyba);

  const firma = async (id) => (await sql`SELECT * FROM crm_companies WHERE id = ${id}`)[0];
  // Detail firmy má v adrese veřejné ID (src/verejne-adresy.js): přesměrování
  // po založení vede na něj, id firmy se dohledá v tabulce.
  const idZPresmerovani = async (res) => {
    const kam = res.headers.get('location');
    assert.match(kam ?? '', /^\/crm\/firmy\/[0-9a-f]{32}\?saved=1$/, `přesměrování na detail s veřejným ID: ${kam}`);
    return idZAdresy(sql, kam);
  };
  const adresaFirmy = (id) => verejna(sql, `/crm/firmy/${id}`);
  const pauza = (ms = 150) => new Promise(res => setTimeout(res, ms));

  before(async () => {
    mock = http.createServer((req, res) => {
      req.resume();
      dotazy.push(`${req.method} ${req.url}`);
      const poslat = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method === 'POST' && req.url === '/ciselniky-nazevniky/vyhledat') {
        return poslat(200, { ciselniky: [{ polozkyCiselniku: [{ kod: '112', nazev: [{ kodJazyka: 'cs', nazev: 'Společnost s ručením omezeným' }] }] }] });
      }
      let m = req.url.match(/^\/ekonomicke-subjekty\/(\d{8})$/);
      if (m) {
        if (chybne.has(m[1])) return poslat(500, {});
        return firmy.has(m[1]) ? poslat(200, firmy.get(m[1])) : poslat(404, { kod: 'NENALEZENO' });
      }
      m = req.url.match(/^\/ekonomicke-subjekty-vr\/(\d{8})$/);
      if (m && vypisy.has(m[1])) return poslat(200, vypisy.get(m[1]));
      return poslat(404, {});
    });
    await new Promise((res, rej) => mock.listen(PORT_ARES, '127.0.0.1', res).on('error', rej));

    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`ares-${r}@example.invalid`}, 'x', 'Test', 'ARES', TRUE) RETURNING id`;
    userId = u.id;
    const prihlaseni = await prihlas(sql, userId);
    sid = prihlaseni.sid;
    api = pozadavky(prihlaseni.cookie);

    // Napodobenina opravdu odpovídá serveru: jinak by testy níž padaly nesrozumitelně.
    const res = await api.get(`/api/ares/${ICO.nova}`);
    assert.equal(res.status, 200, `server neví o napodobenině ARES – spusťte ho s ARES_URL=http://127.0.0.1:${PORT_ARES}`);

    browser = await puppeteer.launch({ headless: true });
    page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 900 });
    await page.setCookie({ name: 'sessionId', value: prihlaseni.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
    page.on('pageerror', e => jsChyby.push(e.message));
    page.on('dialog', d => d.accept());
    await odpovidatNaPotvrzeni(page, () => 'accept');
  });

  after(async () => {
    await browser?.close();
    if (sql) {
      await sql`DELETE FROM crm_companies WHERE created_by = ${userId} OR modified_by = ${userId} OR ico = ANY(${Object.values(ICO)})`;
      if (userId) await sql`DELETE FROM ares_doplneni WHERE spustil = ${userId}`;
      if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
      if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
      await sql.end();
    }
    await new Promise(res => (mock ? mock.close(res) : res()));
  });

  // ── API ──────────────────────────────────────────────────

  test('GET /api/ares/:ico: sloupce firmy, firmy v CRM se stejným IČO a ?krome=', async () => {
    let res = await api.get(`/api/ares/${ICO.dupl.slice(0, 4)} ${ICO.dupl.slice(4)}`.replace(' ', '%20'));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data, {
      ico: ICO.dupl, name: `Vlněnka ${ICO.dupl} s.r.o.`, dic: `CZ${ICO.dupl}`,
      address: 'Údolní 53/7', city: 'Brno', zip: '602 00', country: 'Česká republika',
      legal_form: 'Společnost s ručením omezeným', founded_date: '2019-04-01',
      registration_info: 'C 4242 vedená u Krajského soudu v Brně', company_status: 'Aktivní', vCrm: [],
    });

    const id = `ares${r}dupl`;
    await sql`INSERT INTO crm_companies (id, name, ico, created_by) VALUES (${id}, ${`Existující ${r}`}, ${ICO.dupl}, ${userId})`;
    res = await api.get(`/api/ares/${ICO.dupl}`);
    assert.deepEqual((await res.json()).vCrm, [{ name: `Existující ${r}`, url: await verejna(sql, `/crm/firmy/${id}`) }], 'firma v CRM se stejným IČO, odkaz s veřejným ID');
    res = await api.get(`/api/ares/${ICO.dupl}?krome=${id}`);
    assert.deepEqual((await res.json()).vCrm, [], 'upravovaná firma se nepočítá');

    // Starší záznam s IČO v jiném zápisu je pořád táž firma.
    const ico = nahodneIco();
    firmy.set(ico, zaznam(ico));
    await sql`INSERT INTO crm_companies (id, name, ico, created_by) VALUES (${`ares${r}zapis`}, 'Jiný zápis', ${`${ico.slice(0, 3)} ${ico.slice(3)}`}, ${userId})`;
    res = await api.get(`/api/ares/${ico}`);
    assert.deepEqual((await res.json()).vCrm, [{ name: 'Jiný zápis', url: await verejna(sql, `/crm/firmy/ares${r}zapis`) }], 'IČO s mezerou');
    res = await api.post('/crm/firmy/vytvorit', { ico });
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/ares${r}zapis?error=ico-existuje`), 'založení duplicitu pozná taky');
  });

  test('GET /api/ares/:ico: neplatné IČO 400 bez dotazu na ARES, neznámé 404, výpadek 502', async () => {
    const pred = dotazy.length;
    let res = await api.get('/api/ares/12345678');
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /kontrolní číslici/);
    assert.equal(dotazy.length, pred, 'na ARES se nešlo');

    res = await api.get(`/api/ares/${ICO.nezname}`);
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /v ARES není/);

    res = await api.get(`/api/ares/${ICO.chyba}`);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /500/);
  });

  // ── Založení firmy ───────────────────────────────────────

  test('nová firma jen z IČO: zbytek doplní ARES, přesměruje na detail', async () => {
    const res = await api.post('/crm/firmy/vytvorit', { ico: ` ${ICO.nova.slice(0, 3)} ${ICO.nova.slice(3)} `, name: '', company_type: 'Dodavatel' });
    assert.equal(res.status, 302);
    const id = await idZPresmerovani(res);
    assert.ok(id, `přesměrování na detail: ${res.headers.get('location')}`);
    const f = await firma(id);
    assert.equal(f.ico, ICO.nova, 'IČO na osm číslic bez mezer');
    assert.equal(f.name, `Vlněnka ${ICO.nova} s.r.o.`);
    assert.equal(f.company_type, 'Dodavatel');
    assert.equal(f.dic, `CZ${ICO.nova}`);
    assert.equal(f.address, 'Údolní 53/7');
    assert.equal(f.city, 'Brno');
    assert.equal(f.zip, '602 00');
    assert.equal(f.country, 'Česká republika');
    assert.equal(f.legal_form, 'Společnost s ručením omezeným');
    assert.equal(f.registration_info, 'C 4242 vedená u Krajského soudu v Brně');
    assert.equal(f.company_status, 'Aktivní');
    assert.equal(f.founded_date.toISOString().slice(0, 10), '2019-04-01');
    assert.equal(f.ares_data?.ico, ICO.nova, 'uložený záznam ARES');
    assert.ok(f.ares_synced_at, 'datum ověření');
    assert.equal(f.created_by, userId);
  });

  test('vyplněné údaje mají přednost před ARES, chybějící doplní', async () => {
    const ico = nahodneIco();
    firmy.set(ico, zaznam(ico, { dic: null }));
    const res = await api.post('/crm/firmy/vytvorit', {
      ico, name: `Vlastní název ${r}`, address: 'Jiná 5', city: '', email: `info-${r}@example.invalid`,
    });
    const f = await firma(await idZPresmerovani(res));
    assert.equal(f.name, `Vlastní název ${r}`);
    assert.equal(f.address, 'Jiná 5');
    assert.equal(f.city, 'Brno', 'prázdné město z ARES');
    assert.equal(f.dic, '', 'neplátce: ARES DIČ nemá');
    assert.equal(f.email, `info-${r}@example.invalid`);
    assert.equal(f.legal_form, 'Společnost s ručením omezeným');
  });

  test('druhou firmu se stejným IČO nezaloží, pošle na existující a řekne proč', async () => {
    const [{ pred }] = await sql`SELECT COUNT(*)::int AS pred FROM crm_companies WHERE ico = ${ICO.dupl}`;
    const res = await api.post('/crm/firmy/vytvorit', { ico: ICO.dupl, name: 'Kopie' });
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/ares${r}dupl?error=ico-existuje`));
    const [{ po }] = await sql`SELECT COUNT(*)::int AS po FROM crm_companies WHERE ico = ${ICO.dupl}`;
    assert.equal(po, pred);
    const html = await (await api.get(res.headers.get('location'))).text();
    assert.ok(html.includes('Firma s tímto IČO už v CRM je'), 'hláška na detailu');
  });

  test('neplatné IČO, neznámé IČO bez názvu a nic: nezaloží a seznam ukáže proč', async () => {
    const pocet = async () => (await sql`SELECT COUNT(*)::int AS n FROM crm_companies WHERE created_by = ${userId}`)[0].n;
    const pred = await pocet();
    for (const [telo, chyba, text] of [
      [{ ico: '12345678', name: 'Překlep' }, 'ico-neplatne', 'nemá platnou kontrolní číslici'],
      [{ ico: ICO.nezname, name: '' }, 'ares-nenalezeno', 'nepodařilo načíst'],
      [{ ico: '', name: '  ' }, 'nazev', 'Vyplňte název firmy'],
    ]) {
      const res = await api.post('/crm/firmy/vytvorit', telo);
      assert.equal(res.headers.get('location'), `/crm/firmy?error=${chyba}`, chyba);
      const html = await (await api.get(res.headers.get('location'))).text();
      assert.match(html, new RegExp(`<div class="hlaska hlaska-chyba" role="alert" data-hlaska>[^<]*${text}`), chyba);
    }
    assert.equal(await pocet(), pred);
  });

  test('ARES nezná nebo neodpovídá, název je vyplněný: firma vznikne bez údajů z ARES', async () => {
    for (const ico of [ICO.nezname, ICO.chyba]) {
      const res = await api.post('/crm/firmy/vytvorit', { ico, name: `Ruční ${ico}` });
      const f = await firma(await idZPresmerovani(res));
      assert.equal(f.ico, ico);
      assert.equal(f.name, `Ruční ${ico}`);
      assert.equal(f.legal_form, '');
      assert.equal(f.ares_synced_at, null);
    }
    const res = await api.post('/crm/firmy/vytvorit', { name: `Bez IČO ${r}` });
    const f = await firma(await idZPresmerovani(res));
    assert.equal(f.ico, '', 'firma bez IČO jako dřív');
  });

  // ── Uložení detailu ──────────────────────────────────────

  test('uložení s ?ares= zapíše datum ověření jen pro načtené IČO; platné IČO se uloží na osm číslic', async () => {
    const id = `ares${r}uloz`;
    await sql`INSERT INTO crm_companies (id, name, ico, created_by) VALUES (${id}, 'Uložit', '', ${userId})`;
    const adr = await adresaFirmy(id);
    const telo = (ico) => ({ name: 'Uložit', company_type: 'Zákazník', ico, dic: '', country: '', city: '', zip: '', address: '',
      email: '', phone: '', website: '', notes: '', legal_form: '', founded_date: '', registration_info: '', company_status: '' });

    await api.post(`${adr}?ares=${ICO.detail}`, telo(nahodneIco()));
    assert.equal((await firma(id)).ares_synced_at, null, 'IČO ve formuláři není to načtené');

    // POST na starou adresu (stránka otevřená před veřejným ID) uloží taky.
    await api.post(`/crm/firmy/${id}`, telo(`${ICO.detail.slice(0, 4)} ${ICO.detail.slice(4)}`));
    let f = await firma(id);
    assert.equal(f.ico, ICO.detail, 'mezery pryč');
    assert.equal(f.ares_synced_at, null, 'bez ?ares= se neověřuje');

    const res = await api.post(`${adr}?ares=${ICO.detail}`, telo(ICO.detail));
    assert.equal(res.headers.get('location'), `${adr}?saved=1`);
    f = await firma(id);
    assert.ok(f.ares_synced_at, 'datum ověření');
    assert.equal(f.ares_data?.ico, ICO.detail);
    assert.equal(f.name, 'Uložit', 'ukládá se formulář, ne ARES');

    await api.post(adr, telo('A-123'));
    assert.equal((await firma(id)).ico, 'A-123', 'neplatné IČO (cizí identifikátor) zůstane, jak je');

    for (const a of [`/crm/firmy/${id}`, adr]) {
      assert.equal((await api.post(`${a}/ares`, { name: 'x' })).status, 404, `starý slepý přepis je pryč (${a})`);
    }
  });

  // ── Prohlížeč ────────────────────────────────────────────

  test('detail: Aktualizovat z ARES vyplní úpravy, ukáže původní hodnoty, Ponechat vrátí, Uložit uloží', async () => {
    const id = `ares${r}det`;
    await sql`INSERT INTO crm_companies (id, name, ico, address, city, zip, dic, email, created_by)
      VALUES (${id}, 'Stará firma', ${ICO.detail}, 'Stará 1', 'Brno', '60200', '', ${`stara-${r}@example.invalid`}, ${userId})`;
    const adr = await adresaFirmy(id);
    await page.goto(`${BASE}${adr}?tab=zakladni`, { waitUntil: 'networkidle0' });
    await page.click('.page-header-akce [data-ares-aktualizovat]');
    await page.waitForFunction(() => document.querySelector('[data-ares-stav]')?.textContent.startsWith('Načteno z ARES'));
    assert.equal(await page.$eval('[data-rezim]', el => el.dataset.rezim), 'upravy');

    const hodnota = (sel) => page.$eval(sel, el => el.value);
    assert.equal(await hodnota('#pole-name'), `Vlněnka ${ICO.detail} s.r.o.`);
    assert.equal(await hodnota('#pole-legal_form'), 'Společnost s ručením omezeným');
    assert.equal(await hodnota('#pole-zip'), '60200', 'PSČ se liší jen mezerou – nemění se');
    const stav = await page.$eval('[data-ares-stav]', el => el.textContent);
    assert.match(stav, /Změněno: Název, Adresa\./);
    assert.match(stav, /Doplněno: [^.]*DIČ/);
    assert.match(stav, /Zkontrolujte údaje a uložte/);
    assert.equal(await page.$eval('#pole-name', el => el.closest('.form-group').querySelector('.ares-puvodni').textContent), 'Dříve: Stará firma · Ponechat');
    assert.ok(await page.$eval('#pole-dic', el => el.closest('.form-group').classList.contains('ares-zmena')), 'doplněné pole je zvýrazněné');

    await page.$eval('#pole-address', el => el.closest('.form-group').querySelector('.ares-puvodni button').click());
    assert.equal(await hodnota('#pole-address'), 'Stará 1', 'Ponechat vrátí původní hodnotu');
    assert.equal(await page.$$eval('#pole-address', els => els[0].closest('.form-group').querySelectorAll('.ares-puvodni').length), 0);

    await pauza(600); // pojistka upravy.js nepustí Uložit první půlsekundu po otevření
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('.page-header-akce .upravit-ulozit')]);
    assert.equal(new URL(page.url()).pathname, adr, 'po uložení zpět na veřejnou adresu');
    assert.equal(new URL(page.url()).search, '?saved=1');
    const f = await firma(id);
    assert.equal(f.name, `Vlněnka ${ICO.detail} s.r.o.`);
    assert.equal(f.address, 'Stará 1');
    assert.equal(f.dic, `CZ${ICO.detail}`);
    assert.equal(f.registration_info, 'C 4242 vedená u Krajského soudu v Brně');
    assert.equal(f.email, `stara-${r}@example.invalid`, 'pole mimo ARES zůstala');
    assert.ok(f.ares_synced_at, 'datum ověření v ARES');
    assert.ok((await page.$eval('main', el => el.innerText)).includes('Údaje naposledy ověřeny v ARES'));
  });

  test('detail z jiné záložky: odkaz otevře úpravy a načte, Zrušit vrátí uložené', async () => {
    const id = `ares${r}zal`;
    await sql`INSERT INTO crm_companies (id, name, ico, created_by) VALUES (${id}, 'Záložka', ${ICO.detail}, ${userId})`;
    // Stará adresa z prohlížeče přesměruje na veřejnou i se záložkou.
    await page.goto(`${BASE}/crm/firmy/${id}?tab=kontakty`, { waitUntil: 'networkidle0' });
    assert.equal(page.url(), `${BASE}${await adresaFirmy(id)}?tab=kontakty`);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('.page-header-akce [data-ares-aktualizovat]')]);
    await page.waitForFunction(() => document.querySelector('[data-ares-stav]')?.textContent.startsWith('Načteno z ARES'));
    assert.equal(await page.evaluate(() => location.search), '?tab=zakladni&upravit=1', 'ares=1 z adresy zmizí, F5 nenačítá znovu');
    assert.equal(await page.$eval('#pole-name', el => el.value), `Vlněnka ${ICO.detail} s.r.o.`);
    await page.click('.page-header-akce .upravit-zrusit');
    await pauza();
    assert.equal(await page.$eval('[data-rezim]', el => el.dataset.rezim), 'zobrazeni');
    assert.equal(await page.$eval('#pole-name', el => el.value), 'Záložka', 'Zrušit vrátí uloženou hodnotu');
    assert.equal(await page.$$eval('.ares-zmena, .ares-puvodni', els => els.length), 0, 'zvýraznění zmizí');
    assert.equal((await firma(id)).ares_synced_at, null);
  });

  test('dialog Přidat firmu: osm číslic IČO načte údaje, uložení založí firmu se vším z ARES', async () => {
    await page.goto(`${BASE}/crm/firmy`, { waitUntil: 'networkidle0' });
    await page.click('[data-modal-open="modalCreateCompany"]');
    await page.waitForSelector('#novaFirmaIco', { visible: true });
    await page.waitForFunction(() => document.activeElement?.id === 'novaFirmaIco');
    await page.keyboard.type(ICO.dialog); // kurzor stojí v IČO hned po otevření
    await page.waitForFunction(() => document.querySelector('#modalCreateCompany [data-ares-stav]')?.textContent.startsWith('Načteno z ARES'));
    assert.equal(await page.$eval('#novaFirmaNazev', el => el.value), `Vlněnka ${ICO.dialog} s.r.o.`);
    assert.equal(await page.$eval('#novaFirmaPsc', el => el.value), '602 00');
    assert.equal(await page.$$eval('#modalCreateCompany .ares-zmena', els => els.length), 0, 'v prázdném dialogu se nic nezvýrazňuje');
    await page.type('#novaFirmaTelefon', '+420 777 000 000');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#modalCreateCompany [type="submit"]')]);
    const misto = new URL(page.url()).pathname;
    assert.match(misto, /^\/crm\/firmy\/[0-9a-f]{32}$/, 'po založení detail s veřejným ID');
    const f = await firma(await idZAdresy(sql, misto));
    assert.equal(f.ico, ICO.dialog);
    assert.equal(f.phone, '+420 777 000 000');
    assert.equal(f.registration_info, 'C 4242 vedená u Krajského soudu v Brně', 'spisovou značku doplnil server');
  });

  test('dialog Přidat firmu: IČO, které v CRM už je, zakládání zablokuje a odkáže na firmu', async () => {
    await page.goto(`${BASE}/crm/firmy`, { waitUntil: 'networkidle0' });
    await page.click('[data-modal-open="modalCreateCompany"]');
    await page.waitForSelector('#novaFirmaIco', { visible: true });
    await page.type('#novaFirmaIco', ICO.dupl);
    await page.waitForFunction(() => document.querySelector('#modalCreateCompany [data-ares-stav]')?.textContent.includes('už v CRM je'));
    // Odkaz bere public/js/ares.js z url v JSON /api/ares, které vrstva přepsala na veřejné ID.
    assert.equal(await page.$eval('#modalCreateCompany [data-ares-stav] a', el => el.getAttribute('href')), await verejna(sql, `/crm/firmy/ares${r}dupl`));
    assert.equal(await page.$eval('#modalCreateCompany [type="submit"]', el => el.disabled), true);
    await page.keyboard.press('Backspace');
    assert.equal(await page.$eval('#modalCreateCompany [type="submit"]', el => el.disabled), false, 'jiné IČO zakládání zase pustí');
    assert.equal(await page.$eval('#modalCreateCompany [data-ares-stav]', el => el.textContent), '');
  });

  // ── Hromadné doplnění ───────────────────────────────────

  test('Doplnit z ARES v seznamu: doplní prázdné, vyplněné nechá, průběh a výsledek ukáže seznam', async () => {
    const prazdna = { dic: '', address: '', zip: '', country: '', legal_form: '', registration_info: '', company_status: '' };
    await sql`INSERT INTO crm_companies ${sql([
      { ...prazdna, id: `ares${r}doplnit`, name: 'Moje Vlněnka', ico: ICO.doplnit, city: 'Brno', phone: '+420 111 222 333' },
      { ...prazdna, id: `ares${r}nesedi`, name: 'Vlněnka pobočka', ico: ICO.nesedi, city: 'Ostrava', phone: '' },
    ])}`;
    await page.goto(`${BASE}/crm/firmy`, { waitUntil: 'networkidle0' });
    const tlacitko = 'form[action="/crm/firmy/doplnit-z-ares"] [type="submit"]';
    await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.click(tlacitko)]); // potvrzovací okno odsouhlasí odpovidatNaPotvrzeni
    assert.match(page.url(), /\/crm\/firmy\?doplneni=1$/);
    await page.waitForSelector('[data-doplneni-hotovo]', { timeout: 30_000 }); // běžící stránka se po konci obnoví sama
    const hlaska = await page.$eval('[data-doplneni-hotovo]', el => el.textContent.replace(/\s+/g, ' '));
    assert.match(hlaska, /Doplnění z ARES hotovo/);
    assert.match(hlaska, /Adresa v CRM nesedí se sídlem v ARES, adresa se nedoplnila: \d+/);
    assert.match(hlaska, /Pravděpodobně zaniklé, ARES firmu s tímto IČO nezná: \d+ \(nebo je v CRM špatné IČO\)/);
    assert.ok(hlaska.includes(`Ruční ${ICO.nezname} · IČO ${ICO.nezname}`), 'firma, kterou ARES nezná, je v seznamu');
    assert.ok(await page.$(`[data-doplneni-hotovo] a[href="${await adresaFirmy(`ares${r}nesedi`)}"]`), 'pobočka je v seznamu s odkazem (veřejné ID)');
    assert.equal(await page.$(`[data-doplneni-hotovo] a[href="/crm/firmy/ares${r}nesedi"]`), null, 'odkaz bez starého id');

    const d = await firma(`ares${r}doplnit`);
    assert.equal(d.name, 'Moje Vlněnka', 'vyplněný název zůstal');
    assert.equal(d.phone, '+420 111 222 333');
    assert.equal(d.dic, `CZ${ICO.doplnit}`);
    assert.equal(d.address, 'Údolní 53/7');
    assert.equal(d.zip, '602 00');
    assert.equal(d.legal_form, 'Společnost s ručením omezeným');
    assert.equal(d.registration_info, 'C 4242 vedená u Krajského soudu v Brně');
    assert.equal(d.modified_by, userId);
    const n = await firma(`ares${r}nesedi`);
    assert.equal(n.city, 'Ostrava');
    assert.equal(n.address, '', 'k jinému městu se ulice nedoplnila');
    assert.equal(n.dic, `CZ${ICO.nesedi}`, 'ostatní údaje ano');

    const stav = await (await api.get('/crm/firmy/doplnit-z-ares/stav')).json();
    assert.equal(stav.bezi, false);
    await page.goto(`${BASE}/crm/firmy`, { waitUntil: 'networkidle0' });
    assert.equal(await page.$('[data-doplneni-hotovo]'), null, 'bez ?doplneni=1 výsledek v seznamu nevisí');
    assert.match(await page.$eval('[data-posledni-doplneni]', el => el.textContent), /^výsledek doplnění z ARES \d+\. \d+\. \d{4} \d+:\d\d$/);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('[data-posledni-doplneni]')]);
    assert.match(await page.$eval('[data-doplneni-hotovo]', el => el.textContent), /Doplnění z ARES hotovo \d+\. \d+\. \d{4}/, 'odkaz výsledek znovu otevře');
  });

  test('bez chyb v JavaScriptu', () => {
    assert.deepEqual(jsChyby, []);
  });
});
