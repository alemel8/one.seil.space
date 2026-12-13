// Veřejný formulář poptávky pro statické stránky: POST /api/formular/:klic.
//
// Část A jde bez serveru: převod polí formuláře (poptavkaZFormulare), limity
// s podvrženým časem, IP klienta za proxy a e-mail s poptávkou do schránky.
// Část B jede proti běžícímu serveru a lokální databázi: klíč (404), origin
// (403), typ a velikost těla dřív, než se čte (415, 413), past na roboty,
// chyby polí (400 s `pole`), uložení s adresou z originu, opakování se
// stejným externi_id, stránka bez JavaScriptu a limit na IP, který podvržená
// hlavička nevynuluje.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/formular.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { poptavkaZFormulare, normalizujDomeny, LIMITY } from '../src/poptavky.js';
import { vytvorLimity, ipKlienta } from '../src/formular-limity.js';
import { emailPoptavkyZWebu } from '../src/email.js';

// ── A) bez serveru ──────────────────────────────────────────

describe('pole veřejného formuláře na poptávku', () => {
  const isvana = {
    jmeno: ' Jan  Novák ', email: 'jan@example.invalid', telefon: '+420 777 000 111', model: 'Isvana Pro',
    zprava: 'Dobrý den,\r\nmám zájem.', souhlas: 'ano', typ: 'Nezávazná poptávka', jazyk: 'cs',
    souhlas_text: 'Souhlasím se zpracováním osobních údajů.', externi_id: '6f1c2a9e-3b7d-4c55-9a0e-1f2b3c4d5e6f',
    _honey: '', web: '',
  };

  test('pole stránky Isvana: model do údajů i do názvu, souhlas s časem, klíč odesílatele', () => {
    const v = poptavkaZFormulare(isvana);
    assert.equal(v.pole, undefined);
    assert.equal(v.data.jmeno, 'Jan  Novák');
    assert.equal(v.data.email, 'jan@example.invalid');
    assert.equal(v.data.typ, 'Nezávazná poptávka');
    assert.equal(v.data.nazev, 'Isvana Pro: Jan  Novák');
    assert.equal(v.data.zprava, 'Dobrý den,\nmám zájem.');
    assert.deepEqual(v.data.udaje, [{ klic: 'model', popisek: 'Model', hodnota: 'Isvana Pro' }]);
    assert.equal(v.data.souhlasText, 'Souhlasím se zpracováním osobních údajů.');
    assert.ok(v.data.souhlasAt instanceof Date);
    assert.equal(v.data.zdrojUrl, '', 'adresu dosadí server z originu, ne formulář');
    assert.equal(v.externiId, '6f1c2a9e-3b7d-4c55-9a0e-1f2b3c4d5e6f');
    assert.deepEqual(v.upozorneni, []);
  });

  test('povinný je platný e-mail a souhlas (česky „ano“, anglicky „yes“), jméno ne', () => {
    const en = poptavkaZFormulare({ email: 'a@example.invalid', souhlas: 'yes', jazyk: 'en' });
    assert.equal(en.pole, undefined);
    assert.equal(en.data.jazyk, 'en');
    assert.equal(en.data.nazev, 'Poptávka: a@example.invalid');
    assert.deepEqual(poptavkaZFormulare({ email: 'a@example.invalid' }).pole, ['souhlas']);
    assert.deepEqual(poptavkaZFormulare({ email: 'neni-email', souhlas: 'ano' }).pole, ['email']);
    assert.deepEqual(poptavkaZFormulare({ telefon: '777000111', souhlas: 'ano' }).pole, ['email']);
    assert.deepEqual(poptavkaZFormulare({}).pole, ['email', 'souhlas']);
    for (const telo of [undefined, null, 'text', []]) assert.deepEqual(poptavkaZFormulare(telo).pole, ['email', 'souhlas']);
    assert.deepEqual(poptavkaZFormulare({ ...isvana, jmeno: 'x'.repeat(LIMITY.jmeno + 1) }).pole, ['jmeno']);
  });

  test('každé pole je jeden řetězec, údaje jen se slušným názvem, klíč odesílatele jen platný', () => {
    const v = poptavkaZFormulare({
      email: ['a@example.invalid', 'b@example.invalid'], souhlas: 'ano', jmeno: ['Jana', 'Petr'],
      'pocet-osob': '4', obdobi_dodani: 'jaro', _interni: 'ne', '1spatne': 'ne', ['x'.repeat(51)]: 'ne',
      stav: 'hotova', externi_id: 'má mezeru',
    });
    assert.equal(v.data.email, 'a@example.invalid');
    assert.equal(v.data.jmeno, 'Jana');
    assert.deepEqual(v.data.udaje.map((u) => [u.klic, u.popisek, u.hodnota]), [
      ['pocet-osob', 'Pocet osob', '4'],
      ['obdobi_dodani', 'Obdobi dodani', 'jaro'],
      ['stav', 'Stav', 'hotova'],
    ]);
    assert.equal(v.data.stav, undefined, 'stav z formuláře nejde nastavit');
    assert.equal(v.externiId, null);
  });
});

test('povolené domény: přesné originy se schématem, jinak nic', () => {
  assert.deepEqual(normalizujDomeny('https://isvana.seil.cz\r\nhttp://isvana.seil.cz'), ['https://isvana.seil.cz', 'http://isvana.seil.cz']);
  assert.deepEqual(normalizujDomeny('https://Isvana.SEIL.cz/en/?a=1, https://isvana.seil.cz:443'), ['https://isvana.seil.cz']);
  assert.deepEqual(normalizujDomeny('  '), []);
  for (const spatna of ['isvana.seil.cz', 'ftp://isvana.seil.cz', 'https://', 'https:///x', 'javascript:alert(1)',
    Array.from({ length: 21 }, (_, i) => `https://d${i}.example.invalid`).join('\n')]) {
    assert.equal(normalizujDomeny(spatna), null, spatna.slice(0, 40));
  }
});

describe('limity veřejného formuláře', () => {
  const t0 = Date.UTC(2026, 11, 4, 10);
  const HODINA = 3600_000;

  test('na IP: 5 za posuvnou hodinu, odmítnutý pokus se nepočítá', () => {
    const l = vytvorLimity();
    for (let i = 0; i < 5; i++) assert.equal(l.povolIp('10.0.0.1', t0 + i * 1000), true, `pokus ${i + 1}`);
    assert.equal(l.povolIp('10.0.0.1', t0 + 10_000), false);
    assert.equal(l.povolIp('10.0.0.1', t0 + HODINA - 1), false, 'odmítnuté pokusy okno neprodlužují');
    assert.equal(l.povolIp('10.0.0.2', t0 + 10_000), true, 'jiná adresa má svůj limit');
    // Hodinu po prvním pokusu se uvolní jedno místo, ne všech pět.
    assert.equal(l.povolIp('10.0.0.1', t0 + HODINA + 1), true);
    assert.equal(l.povolIp('10.0.0.1', t0 + HODINA + 2), false);
  });

  test('na IP: počet adres v paměti má strop', () => {
    const l = vytvorLimity({ naIpZaHodinu: 5, naFormularZaDen: 200, maxIp: 3 });
    for (let i = 0; i < 10; i++) {
      l.povolIp(`10.0.1.${i}`, t0 + i);
      assert.ok(l.velikost() <= 3, `po ${i + 1}. adrese ${l.velikost()}`);
    }
    // Prošlé záznamy úklid smaže dřív než ty živé.
    const k = vytvorLimity({ naIpZaHodinu: 5, naFormularZaDen: 200, maxIp: 2 });
    k.povolIp('stara', t0);
    k.povolIp('nova', t0 + HODINA);
    k.povolIp('nejnovejsi', t0 + HODINA + 1);
    assert.equal(k.velikost(), 2);
  });

  test('na formulář: strop za den, „prave“ jen jednou, další den znovu', () => {
    const l = vytvorLimity({ naIpZaHodinu: 5, naFormularZaDen: 3, maxIp: 10 });
    for (let i = 0; i < 3; i++) assert.deepEqual(l.povolFormular(7, '2026-12-04'), { povoleno: true, prave: false });
    assert.deepEqual(l.povolFormular(7, '2026-12-04'), { povoleno: false, prave: true });
    assert.deepEqual(l.povolFormular(7, '2026-12-04'), { povoleno: false, prave: false });
    assert.deepEqual(l.povolFormular(8, '2026-12-04'), { povoleno: true, prave: false }, 'jiný e-shop má svůj strop');
    assert.deepEqual(l.povolFormular(7, '2026-12-05'), { povoleno: true, prave: false });
  });

  test('IP klienta: poslední položka X-Forwarded-For, CF-Connecting-IP se nečte', () => {
    const r = (headers, ip = '172.18.0.5') => ({ headers, ip });
    assert.equal(ipKlienta(r({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7', 'cf-connecting-ip': '9.9.9.9' })), '203.0.113.7');
    assert.equal(ipKlienta(r({ 'x-forwarded-for': ['1.1.1.1', '203.0.113.8'] })), '203.0.113.8');
    assert.equal(ipKlienta(r({ 'cf-connecting-ip': '9.9.9.9' })), '172.18.0.5');
    assert.equal(ipKlienta(r({ 'x-forwarded-for': ' , ' })), '172.18.0.5');
    assert.equal(ipKlienta(r({ 'x-forwarded-for': 'x'.repeat(500) })).length, 64);
  });
});

describe('e-mail s poptávkou z webu', () => {
  const poptavka = {
    id: 'abc123', cislo: 'POP26-0007', jmeno: 'Jan <b>Novák</b>', email: 'jan@example.invalid',
    telefon: '+420 777 000 111', firma: '', ico: '', typ: 'Nezávazná poptávka', jazyk: 'cs',
    zprava: 'Dobrý den,\n<script>alert(1)</script>',
    udaje: [{ klic: 'model', popisek: 'Model', hodnota: 'Isvana <i>Pro</i>' }],
    zdrojUrl: 'https://isvana.seil.cz', souhlasText: 'Souhlasím.', prijatoAt: new Date('2026-12-04T13:05:00Z'),
  };

  test('předmět: e-shop, model nebo typ, kdo, jazyk', () => {
    assert.equal(emailPoptavkyZWebu({ poptavka, eshop: 'Isvana' }).subject,
      'Poptávka z webu Isvana: Isvana <i>Pro</i> (Jan <b>Novák</b>)');
    assert.equal(emailPoptavkyZWebu({ poptavka: { ...poptavka, udaje: [], jazyk: 'en' }, eshop: 'Isvana' }).subject,
      'Poptávka z webu Isvana: Nezávazná poptávka (Jan <b>Novák</b>) (EN)');
    assert.equal(emailPoptavkyZWebu({ poptavka: { ...poptavka, udaje: [], typ: '', jmeno: '' }, eshop: '' }).subject,
      'Poptávka z webu SEIL (jan@example.invalid)');
  });

  test('tělo: každá hodnota escapovaná, odkaz na detail podle APP_URL', () => {
    const puvodni = process.env.APP_URL;
    process.env.APP_URL = 'https://one.example.invalid/';
    try {
      const { html } = emailPoptavkyZWebu({ poptavka, eshop: 'Isvana <x>' });
      assert.doesNotMatch(html, /<script>|<b>|<i>|<x>/);
      assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
      assert.match(html, /Dobrý den,<br>/);
      assert.match(html, /href="https:\/\/one\.example\.invalid\/ucetnictvi\/poptavky\/abc123"/);
      assert.match(html, /href="mailto:jan@example\.invalid"/);
      assert.match(html, /href="tel:\+420777000111"/);
      assert.match(html, /POP26-0007/);
      assert.match(html, /4\. 12\. 2026 14:05/);
    } finally {
      if (puvodni === undefined) delete process.env.APP_URL; else process.env.APP_URL = puvodni;
    }
  });
});

// ── B) proti serveru ────────────────────────────────────────

describe('POST /api/formular/:klic', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const ORIGIN = `https://formular-${r}.example.invalid`;
  const shops = [];
  let sql; let isvana; let vypnuty;

  /** Každý test vlastní adresu: limit na IP žije v paměti serveru i mezi běhy testů. */
  const nahodnaIp = () => `198.18.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`;

  /** Neaktivní e-shop jako Isvana před spuštěním; e-mail do schránky schválně nedoručitelný. */
  async function zalozFormular(nazev, { aktivni = true } = {}) {
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-form-${nazev}-${r}`}, ${`Test ${nazev} ${r}`}, ${ORIGIN}, FALSE, '', '')
      RETURNING *`;
    shops.push(shop.id);
    const klic = crypto.randomBytes(18).toString('base64url');
    await sql`
      INSERT INTO shop_poptavky (shop_id, formular_aktivni, formular_klic, povolene_domeny, email_upozorneni)
      VALUES (${shop.id}, ${aktivni}, ${klic}, ${[ORIGIN, 'http://druha.example.invalid']}, 'obchod@example.invalid')`;
    return { ...shop, klic };
  }

  async function posli(klic, pole, { origin = ORIGIN, typ = 'application/x-www-form-urlencoded', accept = 'application/json',
    ip = nahodnaIp(), hlavicky = {}, telo } = {}) {
    const headers = { 'x-forwarded-for': ip, ...hlavicky };
    if (origin) headers.origin = origin;
    if (typ) headers['content-type'] = typ;
    if (accept) headers.accept = accept;
    const res = await fetch(`${BASE}/api/formular/${klic}`, { method: 'POST', headers, body: telo ?? new URLSearchParams(pole) });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body, headers: res.headers };
  }

  const platna = (navic = {}) => ({
    jmeno: 'Jan Testovací', email: 'jan@example.invalid', telefon: '777 000 111', model: 'Isvana Pro',
    zprava: 'Dobrý den', souhlas: 'ano', typ: 'Nezávazná poptávka', jazyk: 'cs',
    souhlas_text: 'Souhlasím se zpracováním osobních údajů.', ...navic,
  });

  const poptavky = async (shop) => sql`
    SELECT id, cislo, zdroj, zdroj_url, nazev, typ, stav, jazyk, jmeno, email, udaje, externi_id,
           souhlas_text, souhlas_at, shop_id
      FROM poptavky WHERE shop_id = ${shop.id} ORDER BY created_at, id`;

  /** Jen hlavičky s ohlášenou délkou, bez těla: server má odmítnout dřív, než tělo čte. */
  function jenHlavicky(klic, delka) {
    return new Promise((resolve, reject) => {
      const req = http.request(`${BASE}/api/formular/${klic}`, {
        method: 'POST',
        headers: { origin: ORIGIN, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded',
          'content-length': delka, 'x-forwarded-for': nahodnaIp() },
      });
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (kus) => { text += kus; });
        res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) }); });
      });
      req.on('error', reject);
      req.flushHeaders();
    });
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    isvana = await zalozFormular('isvana');
    vypnuty = await zalozFormular('vypnuty', { aktivni: false });
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shops})`;
    await sql.end();
  });

  test('neznámý, vadný nebo vypnutý klíč 404 bez CORS; nic nevznikne', async () => {
    for (const klic of ['neexistujici-klic-0000', 'kratky', 'má-diakritiku-0000000', vypnuty.klic]) {
      const res = await posli(encodeURIComponent(klic), platna());
      assert.equal(res.status, 404, klic);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error, 'Formulář nenalezen.');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    }
    assert.equal((await poptavky(vypnuty)).length, 0);
  });

  test('cizí, chybějící nebo „null“ origin 403 bez CORS; nic nevznikne', async () => {
    for (const origin of ['https://cizi.example.invalid', `${ORIGIN}.cizi.example`, ORIGIN.replace('https:', 'http:'), 'null', '']) {
      const res = await posli(isvana.klic, platna(), { origin });
      assert.equal(res.status, 403, origin || '(bez originu)');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    }
    assert.equal((await poptavky(isvana)).length, 0);
  });

  test('jiný typ těla 415 a příliš velké tělo 413 dřív, než se čte; CORS pro povolený origin', async () => {
    const multipart = new FormData();
    multipart.set('email', 'jan@example.invalid');
    multipart.set('souhlas', 'ano');
    for (const [typ, telo] of [[null, multipart], ['application/json', JSON.stringify(platna())], ['text/plain', 'email=a']]) {
      const res = await posli(isvana.klic, null, { typ, telo });
      assert.equal(res.status, 415, String(typ));
      assert.equal(res.body.ok, false);
      assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    }
    const velke = await jenHlavicky(isvana.klic, 64 * 1024 + 1);
    assert.equal(velke.status, 413);
    assert.deepEqual(velke.body, { ok: false, error: 'Formulář je příliš dlouhý.' });
    assert.equal(velke.headers['access-control-allow-origin'], ORIGIN);
    assert.equal((await poptavky(isvana)).length, 0);
  });

  test('past na roboty předstírá úspěch a nic neuloží', async () => {
    for (const past of [{ _honey: 'x' }, { web: 'https://spam.example' }]) {
      const res = await posli(isvana.klic, platna(past));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true });
    }
    assert.equal((await poptavky(isvana)).length, 0);
  });

  test('chyby polí 400 s `pole` v jazyce odesílatele; nic nevznikne', async () => {
    let res = await posli(isvana.klic, { jmeno: 'Jan' });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { ok: false, error: 'Zkontrolujte prosím vyplněná pole.', pole: ['email', 'souhlas'] });
    res = await posli(isvana.klic, platna({ email: 'neni-email', jazyk: 'en' }));
    assert.deepEqual(res.body, { ok: false, error: 'Please check the fields you filled in.', pole: ['email'] });
    res = await posli(isvana.klic, { email: 'x' }, { hlavicky: { 'accept-language': 'en-GB,en;q=0.9' } });
    assert.equal(res.body.error, 'Please check the fields you filled in.');
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal((await poptavky(isvana)).length, 0);
  });

  test('uloží poptávku: zdroj formulář, adresa z originu, model v údajích; stav ani e-shop z těla nejdou', async () => {
    const res = await posli(isvana.klic, platna({
      externi_id: `ext-${r}-1`, zdroj_url: 'https://podvrh.example', zdrojUrl: 'https://podvrh.example',
      stav: 'hotova', zdroj: 'rucne', shop_id: '1',
    }), { hlavicky: { referer: 'https://podvrh.example/stranka' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true });
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const [p] = await poptavky(isvana);
    assert.ok(p, 'poptávka vznikla');
    assert.match(p.cislo, /^POP\d{2}-\d{4}$/);
    assert.equal(p.shop_id, isvana.id);
    assert.equal(p.zdroj, 'formular');
    assert.equal(p.zdroj_url, ORIGIN);
    assert.equal(p.stav, 'nova');
    assert.equal(p.nazev, 'Isvana Pro: Jan Testovací');
    assert.equal(p.typ, 'Nezávazná poptávka');
    assert.equal(p.externi_id, `ext-${r}-1`);
    assert.equal(p.souhlas_text, 'Souhlasím se zpracováním osobních údajů.');
    assert.ok(p.souhlas_at);
    assert.deepEqual(p.udaje.find((u) => u.klic === 'model'), { klic: 'model', popisek: 'Model', hodnota: 'Isvana Pro' });

    // E-mail do schránky běží po odpovědi; adresa example.invalid je nedoručitelná,
    // takže v historii musí být vidět, že neodešel.
    let udalosti = [];
    for (let i = 0; i < 40; i++) {
      udalosti = await sql`SELECT druh, text FROM poptavky_udalosti WHERE poptavka_id = ${p.id} ORDER BY created_at, id`;
      if (udalosti.length >= 2) break;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    assert.deepEqual(udalosti.map((u) => u.druh), ['prijata', 'upozorneni']);
    assert.equal(udalosti[0].text, `Poptávka přijata z formuláře na ${ORIGIN}`);
    assert.match(udalosti[1].text, /obchod@example\.invalid neodešel/);
  });

  test('anglická stránka se „yes“; opakované odeslání se stejným externi_id je jedna poptávka', async () => {
    const pole = platna({ jazyk: 'en', souhlas: 'yes', email: 'en@example.invalid', externi_id: `ext-${r}-en` });
    const ip = nahodnaIp();
    for (let i = 0; i < 3; i++) {
      const res = await posli(isvana.klic, pole, { ip });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true });
    }
    const ulozene = (await poptavky(isvana)).filter((p) => p.externi_id === `ext-${r}-en`);
    assert.equal(ulozene.length, 1);
    assert.equal(ulozene[0].jazyk, 'en');
  });

  test('bez JavaScriptu stránka: poděkování s odkazem zpět, chyby s poli a kontaktem', async () => {
    let res = await posli(isvana.klic, platna({ externi_id: `ext-${r}-html` }), { accept: 'text/html', origin: 'http://druha.example.invalid' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/html/);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(res.body, /Děkujeme, poptávku jsme přijali/);
    assert.match(res.body, /href="http:\/\/druha\.example\.invalid"/);

    res = await posli(isvana.klic, { email: '<script>', jazyk: 'en' }, { accept: 'text/html' });
    assert.equal(res.status, 400);
    assert.match(res.body, /<html lang="en">/);
    assert.match(res.body, /Fields concerned: email, consent to data processing\./);
    assert.match(res.body, /mailto:info@seil\.cz/);
    assert.doesNotMatch(res.body, /<script>/);
  });

  test('limit na IP: šestá poptávka za hodinu 429, podvržené hlavičky ho neobejdou', async () => {
    const ip = nahodnaIp();
    // Chyby polí se do limitu nepočítají: zákazník je opravuje.
    for (let i = 0; i < 6; i++) assert.equal((await posli(isvana.klic, { email: 'x' }, { ip })).status, 400);

    const podvrh = (i) => ({ 'cf-connecting-ip': `203.0.113.${i}`, 'x-real-ip': `203.0.113.${i}` });
    for (let i = 0; i < 5; i++) {
      const res = await posli(isvana.klic, platna({ externi_id: `ext-${r}-ip-${i}` }), { ip: `10.1.1.${i}, ${ip}`, hlavicky: podvrh(i) });
      assert.equal(res.status, 200, `pokus ${i + 1}`);
    }
    const sesta = await posli(isvana.klic, platna({ externi_id: `ext-${r}-ip-5` }), { ip: `10.1.1.99, ${ip}`, hlavicky: podvrh(99) });
    assert.equal(sesta.status, 429);
    assert.deepEqual(sesta.body, { ok: false, error: 'Příliš mnoho pokusů, zkuste to prosím později.' });
    assert.equal(sesta.headers.get('access-control-allow-origin'), ORIGIN);

    // Adresu, kterou přidal proxy (poslední), útočník nepřebije tím, že ji pošle první.
    const jina = await posli(isvana.klic, platna({ externi_id: `ext-${r}-ip-6` }), { ip: `${ip}, ${nahodnaIp()}` });
    assert.equal(jina.status, 200);
    const ulozene = (await poptavky(isvana)).filter((p) => p.externi_id?.startsWith(`ext-${r}-ip-`));
    assert.equal(ulozene.length, 6);
  });
});

// ── C) Nastavení → Eshopy → detail → Poptávky ───────────────
// Detail e-shopu má v adrese veřejné ID (src/verejne-adresy.js): formulář
// i návrat po uložení ho nesou, POST na starou adresu dál projde.

describe('nastavení poptávek e-shopu', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const ORIGIN = `https://nastaveni-${r}.example.invalid`;
  let sql; let admin; let clen; let sAdmin; let sClen; let shop;
  // Adresa detailu e-shopu s veřejným ID a se starým číselným id (naplní before).
  let adr; let stara;

  const nastaveni = async () => (await sql`SELECT * FROM shop_poptavky WHERE shop_id = ${shop.id}`)[0];
  const ulozit = (pole) => pozadavky(sAdmin.cookie).post(`${adr}/poptavky`, pole);
  const chyba = (res) => new URL(res.headers.get('location'), BASE).searchParams.get('error');
  const formular = (klic, pole = {}) => fetch(`${BASE}/api/formular/${klic}`, {
    method: 'POST', body: new URLSearchParams(pole),
    headers: { origin: ORIGIN, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': `198.19.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}` },
  });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [admin] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`pop-admin-${r}@example.invalid`}, 'x', 'Pop', 'Správce', TRUE) RETURNING id`;
    [clen] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`pop-clen-${r}@example.invalid`}, 'x', 'Pop', 'Člen', FALSE) RETURNING id`;
    sAdmin = await prihlas(sql, admin.id);
    sClen = await prihlas(sql, clen.id);
    [shop] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-nast-${r}`}, ${`Nastavení ${r}`}, ${ORIGIN}, FALSE, '', '') RETURNING id, public_id`;
    stara = `/nastaveni/eshopy/${shop.id}`;
    adr = `/nastaveni/eshopy/${shop.public_id}`;
    assert.match(adr, /^\/nastaveni\/eshopy\/[0-9a-f]{32}$/);
    assert.equal(await verejna(sql, stara), adr);
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM session WHERE sid = ANY(${[sAdmin?.sid ?? '', sClen?.sid ?? '']})`;
    await sql`DELETE FROM shops WHERE id = ${shop?.id ?? 0}`;
    await sql`DELETE FROM users WHERE id = ANY(${[admin?.id ?? 0, clen?.id ?? 0]})`;
    await sql.end();
  });

  test('bez řádku: záložka s výchozími hodnotami, uložení založí řádek bez klíče', async () => {
    // Stará adresa (záložky, e-maily) přesměruje na veřejnou i se záložkou.
    const presmerovani = await pozadavky(sAdmin.cookie).get(`${stara}?tab=poptavky`);
    assert.equal(presmerovani.status, 302);
    assert.equal(presmerovani.headers.get('location'), `${adr}?tab=poptavky`);

    const stranka = await pozadavky(sAdmin.cookie).get(`${adr}?tab=poptavky`);
    assert.equal(stranka.status, 200);
    const html = await stranka.text();
    assert.ok(html.includes(`action="${adr}/poptavky" id="formPoptavky"`), 'formulář poptávek míří na veřejnou adresu');
    assert.ok(html.includes(`action="${adr}/poptavky/klic"`), 'obnovení klíče míří na veřejnou adresu');
    assert.ok(html.includes('>Vygenerovat klíč</button>'));
    assert.doesNotMatch(html, new RegExp(`/nastaveni/eshopy/${shop.id}(?![0-9A-Za-z])`), 'staré id e-shopu v odkazech není');

    const res = await ulozit({ uchovani_mesicu: '12', povolene_domeny: '', email_upozorneni: '' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${adr}?tab=poptavky&saved=1`);
    const n = await nastaveni();
    assert.equal(n.vyrobni_kroky, false);
    assert.equal(n.uchovani_mesicu, 12);
    assert.equal(n.formular_aktivni, false);
    assert.equal(n.formular_klic, null);
    assert.deepEqual(n.povolene_domeny, []);
  });

  test('chybné hodnoty vrátí do úprav s kódem a nic nezmění', async () => {
    const pred = await nastaveni();
    const pripady = [
      [{ uchovani_mesicu: '0' }, 'poptavky-uchovani'],
      [{ uchovani_mesicu: '121' }, 'poptavky-uchovani'],
      [{ uchovani_mesicu: '1.5' }, 'poptavky-uchovani'],
      [{ uchovani_mesicu: 'rok' }, 'poptavky-uchovani'],
      [{ uchovani_mesicu: '12', povolene_domeny: 'isvana.seil.cz' }, 'poptavky-domeny'],
      [{ uchovani_mesicu: '12', email_upozorneni: 'neni-email' }, 'poptavky-email'],
      [{ uchovani_mesicu: '12', formular_aktivni: '1', email_upozorneni: 'info@example.invalid' }, 'poptavky-formular'],
      [{ uchovani_mesicu: '12', formular_aktivni: '1', povolene_domeny: ORIGIN }, 'poptavky-formular'],
    ];
    for (const [pole, kod] of pripady) {
      const res = await ulozit(pole);
      assert.equal(res.status, 302, JSON.stringify(pole));
      assert.equal(chyba(res), kod, JSON.stringify(pole));
      assert.match(res.headers.get('location'), /upravit=1/);
      assert.ok(res.headers.get('location').startsWith(`${adr}?`), 'chyba vrátí na veřejnou adresu');
    }
    assert.deepEqual(await nastaveni(), pred);
  });

  test('zapnutí vygeneruje klíč, domény uloží jako originy; další uložení klíč nechá', async () => {
    let res = await ulozit({ vyrobni_kroky: '1', uchovani_mesicu: '24', formular_aktivni: '1',
      povolene_domeny: `${ORIGIN}/cs/stranka\r\n${ORIGIN}\r\nhttp://nastaveni-${r}.example.invalid`, email_upozorneni: ' Info@Example.invalid ' });
    assert.match(res.headers.get('location'), /saved=1$/);
    const n = await nastaveni();
    assert.equal(n.vyrobni_kroky, true);
    assert.equal(n.uchovani_mesicu, 24);
    assert.equal(n.formular_aktivni, true);
    assert.match(n.formular_klic, /^[A-Za-z0-9_-]{24}$/);
    assert.deepEqual(n.povolene_domeny, [ORIGIN, `http://nastaveni-${r}.example.invalid`]);
    assert.equal(n.email_upozorneni, 'info@example.invalid');
    assert.equal((await formular(n.formular_klic)).status, 400, 'klíč platí: prázdný formulář je chyba polí, ne 404');

    // Vypnout a znovu zapnout: klíč zůstává, stránka se nemusí měnit.
    await ulozit({ uchovani_mesicu: '24', povolene_domeny: ORIGIN, email_upozorneni: 'info@example.invalid' });
    assert.equal((await nastaveni()).formular_aktivni, false);
    assert.equal((await formular(n.formular_klic)).status, 404, 'vypnutý formulář nepřijímá');
    await ulozit({ uchovani_mesicu: '24', formular_aktivni: 'on', povolene_domeny: ORIGIN, email_upozorneni: 'info@example.invalid' });
    assert.equal((await nastaveni()).formular_klic, n.formular_klic);

    const html = await (await pozadavky(sAdmin.cookie).get(`${adr}?tab=poptavky`)).text();
    assert.ok(html.includes(`/api/formular/${n.formular_klic}`), 'adresa pro action na stránce');
  });

  test('obnovení klíče: starý přestane platit, nový platí hned', async () => {
    const stary = (await nastaveni()).formular_klic;
    const res = await pozadavky(sAdmin.cookie).post(`${adr}/poptavky/klic`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${adr}?tab=poptavky&klic=novy`);
    const novy = (await nastaveni()).formular_klic;
    assert.notEqual(novy, stary);
    assert.equal((await formular(stary)).status, 404);
    assert.equal((await formular(novy)).status, 400);
  });

  test('automatické rozesílání pletařkám: uloží se a načte jen s výrobními kroky', async () => {
    const stranka = async () => (await pozadavky(sAdmin.cookie).get(`${adr}?tab=poptavky&upravit=1`)).text();
    const zaklad = { uchovani_mesicu: '12', povolene_domeny: '', email_upozorneni: '' };

    await ulozit({ ...zaklad, pletarky_automaticky: '1' });
    assert.deepEqual([(await nastaveni()).vyrobni_kroky, (await nastaveni()).pletarky_automaticky], [false, false], 'bez výrobních kroků se neuloží');
    assert.ok(!(await stranka()).includes('name="pletarky_automaticky"'), 'bez výrobních kroků přepínač není');

    await ulozit({ ...zaklad, vyrobni_kroky: '1', pletarky_automaticky: '1' });
    assert.equal((await nastaveni()).pletarky_automaticky, true);
    let html = await stranka();
    assert.match(html, /name="pletarky_automaticky"[^>]*checked/, 'načte se zapnutý');
    assert.ok(html.includes('Automaticky, od 8 do 20 h'));

    await ulozit({ ...zaklad, vyrobni_kroky: '1' });
    assert.equal((await nastaveni()).pletarky_automaticky, false, 'nezaškrtnutý přepínač se vypne');
    html = await stranka();
    assert.doesNotMatch(html, /name="pletarky_automaticky"[^>]*checked/);
    assert.ok(html.includes('Jen ručně z karty poptávky'));

    await ulozit({ ...zaklad, vyrobni_kroky: 'on', pletarky_automaticky: 'on' });
    assert.equal((await nastaveni()).pletarky_automaticky, true);
    await ulozit({ ...zaklad, pletarky_automaticky: '1' });
    assert.equal((await nastaveni()).pletarky_automaticky, false, 'vypnutí výrobních kroků vypne i rozesílání');
  });

  test('bez správce 403, neznámý e-shop 404', async () => {
    const pred = await nastaveni();
    const clenovy = pozadavky(sClen.cookie);
    for (const zaklad of [adr, stara]) {
      assert.equal((await clenovy.post(`${zaklad}/poptavky`, { uchovani_mesicu: '1' })).status, 403, zaklad);
      assert.equal((await clenovy.post(`${zaklad}/poptavky/klic`)).status, 403, zaklad);
    }
    assert.deepEqual(await nastaveni(), pred);
    const spravce = pozadavky(sAdmin.cookie);
    for (const nezname of ['999999999', '0123456789abcdef0123456789abcdef']) {
      assert.equal((await spravce.post(`/nastaveni/eshopy/${nezname}/poptavky`, { uchovani_mesicu: '12' })).status, 404, nezname);
      assert.equal((await spravce.post(`/nastaveni/eshopy/${nezname}/poptavky/klic`)).status, 404, nezname);
    }
  });
});
