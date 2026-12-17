// Potvrzení přijaté platby převodem: text e-mailu, řádek na detailu
// objednávky, rozlišení trvalé chyby a klíč idempotence až do požadavku na
// Resend. Běží bez databáze i serveru:
//
//   node --test test/potvrzeni-platby.test.js
//
// Resend tu zastupuje falešný server na 127.0.0.1: SDK si adresu API
// (RESEND_BASE_URL) čte při načtení, proto se src/email.js načítá až po jeho
// spuštění. Pojistkou je fetch, který jinam než na falešný server nepustí.
// Výběr objednávek, souběh a opakování po chybě hlídá
// test/potvrzeni-platby-db.test.js.

import { describe, test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_BCC;

const pozadavky = [];
let odpoved;
const falesnyResend = http.createServer((req, res) => {
  let telo = '';
  req.on('data', (c) => { telo += c; });
  req.on('end', () => {
    pozadavky.push({ method: req.method, url: req.url, headers: req.headers, body: telo ? JSON.parse(telo) : null });
    res.writeHead(odpoved.status, { 'content-type': odpoved.text ? 'text/plain' : 'application/json' });
    res.end(odpoved.text ?? JSON.stringify(odpoved.body));
  });
});
await new Promise((res) => falesnyResend.listen(0, '127.0.0.1', res));
const ADRESA_RESENDU = `http://127.0.0.1:${falesnyResend.address().port}`;
process.env.RESEND_BASE_URL = ADRESA_RESENDU;

const puvodniFetch = globalThis.fetch;
globalThis.fetch = (url, volby) => (String(url).startsWith(ADRESA_RESENDU)
  ? puvodniFetch(url, volby)
  : Promise.reject(new Error(`Test nesmí volat ven: ${url}`)));

const { castkaProZakaznika, potvrzeniPlatby, pripominkaPlatby, sendPaymentReceivedEmail } = await import('../src/email.js');
const { jeTrvalaChyba, klicIdempotence, popisPotvrzeniPlatby, MAX_POKUSU } = await import('../src/potvrzeni-platby.js');
const { BrandIncompleteError } = await import('../src/brand.js');

after(async () => {
  globalThis.fetch = puvodniFetch;
  falesnyResend.closeAllConnections();
  await new Promise((res) => falesnyResend.close(res));
});

const brand = {
  name: 'Dílna Test', url: 'https://dilna.example.invalid', tagline: '', claim: '',
  color_primary: '#b5645a', color_primary_dark: '#8c4a42', color_primary_light: '#c97b70',
  color_on_primary_soft: '#fde8e4', support_email: 'info@dilna-test.cz', support_phone: '',
  logo_mark_url: '', logo_wordmark_url: '', email_from_name: 'Dílna Test', email_from_address: 'noreply@dilna-test.cz',
  email_reply_to: '',
};
const issuer = { name: 'SEIL s.r.o.', address: 'Rybná 716/24', zip: '11000', city: 'Praha', ico: '04245610' };
const order = { id: 'ord-261292402', order_number: '261292402', currency: 'CZK' };
const proforma = { id: 'zf-1', number: 'ZF-2612002', total_amount: '229.00', currency: 'CZK' };
const items = [
  { name: 'Vlna-Hep Re-cotton - 81222', quantity: 10, price: '16.00' },
  { name: 'Doprava (Zásilkovna, Z-BOX)', quantity: 1, price: '69.00' },
];
const zprava = { brand, issuer, order, items, proforma, denPlatby: '2026-12-15' };

// Blok „Vaše objednávka“ (souhrnObjednavky v src/email.js) až po konec tabulky.
const souhrn = (html) => html.match(/<div style="background:#f4f4f5[^"]*">\s*<div[^>]*>Vaše objednávka<\/div>[\s\S]*?<\/table>/)?.[0];

describe('e-mail potvrzení přijaté platby', () => {
  const { subject, html } = potvrzeniPlatby(zprava);

  test('předmět a pruh nesou číslo objednávky', () => {
    assert.equal(subject, 'Platbu za objednávku #261292402 jsme přijali');
    assert.match(html, /<div[^>]*>Platba přijata<\/div>/);
    assert.match(html, /<div[^>]*>Objednávka #261292402<\/div>/);
  });

  test('říká, že platba dorazila a objednávku začínáme vyřizovat', () => {
    assert.match(html, /vaše platba za objednávku č\. <strong>261292402<\/strong> k nám dorazila\. Objednávku teď začínáme vyřizovat\./);
  });

  test('zaplacená částka a den připsání na účet, i ze sloupce DATE', () => {
    assert.ok(html.includes(`<strong>${castkaProZakaznika('229.00', 'CZK')}</strong>`), 'částka zálohovky');
    assert.match(html, /Připsáno na účet<\/td>\s*<td[^>]*>15\. 12\. 2026</);
    const zDate = potvrzeniPlatby({ ...zprava, denPlatby: new Date('2026-12-15T00:00:00Z') }).html;
    assert.match(zDate, /Připsáno na účet<\/td>\s*<td[^>]*>15\. 12\. 2026</);
    const bezDne = potvrzeniPlatby({ ...zprava, denPlatby: null }).html;
    assert.ok(!bezDne.includes('Připsáno na účet'), 'bez dne platby řádek není');
  });

  test('cizí měna zálohovky', () => {
    const eur = potvrzeniPlatby({ ...zprava, proforma: { ...proforma, total_amount: '12.50', currency: 'EUR' } }).html;
    assert.ok(eur.includes(`<strong>${castkaProZakaznika('12.50', 'EUR')}</strong>`));
    assert.match(castkaProZakaznika('12.50', 'EUR'), /^12,50\sEUR$/);
  });

  test('položky a Celkem: tentýž blok jako v připomínce platby', () => {
    const blok = souhrn(html);
    assert.ok(blok, 'blok Vaše objednávka je v e-mailu');
    assert.match(blok, /Vlna-Hep Re-cotton - 81222 <span[^>]*>×\s10<\/span>/);
    assert.match(blok, /Celkem<\/td>\s*<td[^>]*>229\sKč</);
    const pripominka = pripominkaPlatby({
      brand, issuer, order, items, proforma: { ...proforma, issue_date: '2026-12-02', due_date: '2026-12-09' },
      paymentDetails: { bankAccount: '2800828200/2010', iban: 'CZ5620100000002800828200', variableSymbol: '261292402', dueDate: '9. 12. 2026' },
    }).html;
    assert.equal(souhrn(pripominka), blok, 'souhrnObjednavky sdílí obě šablony');
  });

  test('bez položek bez bloku Vaše objednávka', () => {
    assert.ok(!potvrzeniPlatby({ ...zprava, items: [] }).html.includes('Vaše objednávka'));
  });

  test('co bude dál: e-mail s fakturou a číslem zásilky', () => {
    assert.ok(html.includes('Jakmile zásilku předáme dopravci, pošleme vám e-mail s fakturou a číslem zásilky, podle kterého ji budete moct sledovat.'));
  });

  test('bez platebních údajů a QR kódu, není to výzva k platbě', () => {
    assert.doesNotMatch(html, /Platební údaje|Variabilní symbol|\/api\/qr|Splatnost/);
  });

  test('kontakt: podpora jako odkaz, jinak odpověď na e-mail, bez obou nic', () => {
    assert.ok(html.includes('Máte dotaz? Napište nám na <a href="mailto:info@dilna-test.cz"'));
    assert.ok(html.includes('nebo stačí odpovědět na tento e-mail.'));
    const sOdpovedi = potvrzeniPlatby({ ...zprava, brand: { ...brand, support_email: '', email_reply_to: 'obchod@dilna-test.cz' } }).html;
    assert.ok(sOdpovedi.includes('Máte dotaz? Stačí odpovědět na tento e-mail.'));
    assert.ok(!sOdpovedi.includes('mailto:'));
    const nic = potvrzeniPlatby({ ...zprava, brand: { ...brand, support_email: '', email_reply_to: '' } }).html;
    assert.ok(!nic.includes('Máte dotaz?'), 'odpověď by šla na noreply odesílatele');
  });

  test('název položky i číslo objednávky se escapují', () => {
    const { html: h } = potvrzeniPlatby({
      ...zprava, order: { ...order, order_number: '<b>7</b>' },
      items: [{ name: '<img src=x onerror=alert(1)>', quantity: 1, price: '10' }],
    });
    assert.ok(!h.includes('<img src=x'));
    assert.ok(!h.includes('<b>7</b>'));
    assert.match(h, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  test('obsah je stálý: nezávisí na okamžiku odeslání (týž klíč idempotence)', () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2027-03-01T12:00:00Z') });
    try {
      assert.equal(new Date().getUTCFullYear(), 2027);
      assert.deepEqual(potvrzeniPlatby(zprava), { subject, html });
    } finally {
      mock.timers.reset();
    }
  });

  test('bez dlouhé pomlčky', () => {
    assert.ok(!subject.includes('\u2014') && !html.includes('\u2014'));
  });

  test('bez značky e-shopu se neodešle a další pokus to nespraví', async () => {
    await assert.rejects(
      sendPaymentReceivedEmail({ ...zprava, brand: null, email: 'jana@platba-test.cz' }),
      (err) => /nemá značku e-shopu/.test(err.message) && jeTrvalaChyba(err),
    );
  });
});

describe('řádek na detailu objednávky', () => {
  const prevod = { payment_method: 'Bankovní převod' };
  const odeslano = { stav: 'odeslano', email: 'jana@platba-test.cz', pokusu: 1, chyba: '', odeslano_at: new Date('2026-12-15T23:30:00Z') };

  test('odesláno: den podle Prahy a adresa', () => {
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: odeslano }),
      { ton: 'ok', text: 'Potvrzení platby odesláno 16. 12. 2026 na jana@platba-test.cz.' });
  });

  test('chyba před posledním pokusem varuje, po posledním je konečná', () => {
    const chyba = { stav: 'chyba', email: 'jana@platba-test.cz', pokusu: 1, chyba: 'Resend error: Too many requests.', posledni_pokus_at: new Date('2026-12-16T09:00:00Z') };
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: chyba }),
      { ton: 'varovani', text: 'Potvrzení platby zatím neodešlo (Resend error: Too many requests), zkusí se znovu.' });
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: { ...chyba, pokusu: MAX_POKUSU } }),
      { ton: 'chyba', text: 'Potvrzení platby neodešlo: Resend error: Too many requests. Samo se už nepošle.' });
  });

  test('další pokus nepřijde (vyřízená, storno, vypnutý přepínač, platba mimo okno): konečná věta i před posledním pokusem', () => {
    const chyba = { stav: 'chyba', email: 'jana@platba-test.cz', pokusu: 1, chyba: 'Resend error: Too many requests.', posledni_pokus_at: new Date('2026-12-16T09:00:00Z') };
    const konec = { ton: 'chyba', text: 'Potvrzení platby neodešlo: Resend error: Too many requests. Samo se už nepošle.' };
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: { ...chyba, zkusiSe: false } }), konec);
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: { ...chyba, zkusiSe: false }, zaplaceno: false }), konec);
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: { ...chyba, zkusiSe: true } }),
      { ton: 'varovani', text: 'Potvrzení platby zatím neodešlo (Resend error: Too many requests), zkusí se znovu.' });
    // Nezaplacená zálohová (zkusiSe null): rozhodne až nová úhrada.
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: { ...chyba, zkusiSe: null }, zaplaceno: false }),
      { ton: 'varovani', text: 'Potvrzení platby zatím neodešlo (Resend error: Too many requests). Zálohová faktura teď zaplacená není, znovu se zkusí až po její úhradě.' });
  });

  test('zálohová teď nezaplacená (zrušené spárování): odeslané varuje, opakování čeká na úhradu', () => {
    // poZruseniParovani vrátí zálohovou na Nezaplacenou, záznam potvrzení zůstává.
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: odeslano, zaplaceno: false }),
      { ton: 'varovani', text: 'Potvrzení platby odesláno 16. 12. 2026 na jana@platba-test.cz, zálohová faktura ale teď zaplacená není.' });
    const chyba = { stav: 'chyba', email: 'jana@platba-test.cz', pokusu: 1, chyba: 'Resend error: Too many requests.', posledni_pokus_at: new Date('2026-12-16T09:00:00Z') };
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: chyba, zaplaceno: false }),
      { ton: 'varovani', text: 'Potvrzení platby zatím neodešlo (Resend error: Too many requests). Zálohová faktura teď zaplacená není, znovu se zkusí až po její úhradě.' });
    assert.deepEqual(popisPotvrzeniPlatby({ order: prevod, potvrzeni: { ...chyba, pokusu: MAX_POKUSU }, zaplaceno: false }),
      { ton: 'chyba', text: 'Potvrzení platby neodešlo: Resend error: Too many requests. Samo se už nepošle.' }, 'konečná chyba beze změny');
    // Výchozí je zaplacená (volající bez stavu zálohové, testy výš).
    assert.equal(popisPotvrzeniPlatby({ order: prevod, potvrzeni: odeslano, zaplaceno: true }).ton, 'ok');
  });

  test('bez záznamu, z nabídky, kartou ani na dobírku nic', () => {
    assert.equal(popisPotvrzeniPlatby({ order: prevod, potvrzeni: null }), null);
    assert.equal(popisPotvrzeniPlatby({ order: prevod, potvrzeni: odeslano, zNabidky: true }), null);
    for (const payment_method of ['Platba kartou', 'Dobírka', '']) {
      assert.equal(popisPotvrzeniPlatby({ order: { payment_method }, potvrzeni: odeslano }), null, payment_method);
    }
    assert.equal(popisPotvrzeniPlatby(), null);
  });
});

describe('trvalá chyba a klíč idempotence', () => {
  test('trvalá: identita e-shopu, adresa, data odmítnutá Resendem', () => {
    const trvale = [
      new BrandIncompleteError(5, ['email_from_address']),
      Object.assign(new Error('Neplatná adresa zákazníka: jana'), { trvala: true }),
      Object.assign(new Error('Resend error: Invalid `to` field.'), { resendName: 'validation_error' }),
      new Error('Adresa nemůže existovat, neodesílám: jana@example.invalid'),
      new Error('Chybí adresa příjemce'),
      new Error('Zákaznický e-mail se pokusil odejít z firemní adresy: x@seil.cz'),
      new Error('Objednávka #1 nemá značku e-shopu, potvrzení platby se neodesílá'),
    ];
    for (const err of trvale) assert.equal(jeTrvalaChyba(err), true, err.message);
  });

  test('přechodná: výpadek, 429, 5xx, chyba databáze', () => {
    const prechodne = [
      Object.assign(new Error('Resend error: Too many requests'), { resendName: 'rate_limit_exceeded' }),
      Object.assign(new Error('Resend error: Unable to fetch data.'), { resendName: 'application_error' }),
      Object.assign(new Error('Resend error: Internal server error'), { resendName: 'internal_server_error' }),
      new Error('connect ECONNREFUSED 127.0.0.1:5432'),
    ];
    for (const err of prechodne) assert.equal(jeTrvalaChyba(err), false, err.message);
    assert.equal(jeTrvalaChyba(null), false);
  });

  test('klíč idempotence je stálý pro objednávku', () => {
    assert.equal(klicIdempotence('ord-1'), 'potvrzeni-platby/ord-1');
    assert.equal(klicIdempotence('ord-1'), klicIdempotence('ord-1'));
  });
});

describe('odeslání přes Resend (falešný server na 127.0.0.1)', () => {
  const vstup = { ...zprava, email: 'jana@platba-test.cz, petr@platba-test.cz' };

  before(() => { process.env.RESEND_API_KEY = 're_test_falesny_klic'; });
  after(() => { delete process.env.RESEND_API_KEY; });
  beforeEach(() => {
    pozadavky.length = 0;
    odpoved = { status: 200, body: { id: 'falesny-resend-1' } };
  });

  test('klíč idempotence jde v hlavičce Idempotency-Key, adresy jako pole, odesílatel e-shopu', async () => {
    const v = await sendPaymentReceivedEmail({ ...vstup, idempotencyKey: klicIdempotence(order.id) });
    assert.deepEqual(v, { subject: 'Platbu za objednávku #261292402 jsme přijali', resendId: 'falesny-resend-1' });
    assert.equal(pozadavky.length, 1);
    const [p] = pozadavky;
    assert.equal(p.method, 'POST');
    assert.equal(p.url, '/emails');
    assert.equal(p.headers['idempotency-key'], 'potvrzeni-platby/ord-261292402');
    assert.deepEqual(p.body.to, ['jana@platba-test.cz', 'petr@platba-test.cz']);
    assert.equal(p.body.from, 'Dílna Test <noreply@dilna-test.cz>');
    assert.equal(p.body.reply_to, 'info@dilna-test.cz');
    assert.equal(p.body.subject, v.subject);
    assert.equal(p.body.html, potvrzeniPlatby(zprava).html);
    assert.equal(p.body.bcc, undefined, 'bez EMAIL_BCC bez skryté kopie');
    assert.equal(p.body.attachments, undefined, 'bez přílohy');
  });

  test('bez klíče hlavička není (ostatní e-maily beze změny), náhled má jiný předmět', async () => {
    const v = await sendPaymentReceivedEmail({ ...vstup, subject: 'NÁHLED – Platbu za objednávku #261292402 jsme přijali' });
    assert.equal(v.subject, 'NÁHLED – Platbu za objednávku #261292402 jsme přijali');
    assert.equal(pozadavky.length, 1);
    assert.equal(pozadavky[0].headers['idempotency-key'], undefined);
    assert.equal(pozadavky[0].body.subject, v.subject);
  });

  test('odmítnutí Resendem (422 validation_error) je trvalá chyba', async () => {
    odpoved = { status: 422, body: { statusCode: 422, name: 'validation_error', message: 'Invalid `to` field.' } };
    await assert.rejects(sendPaymentReceivedEmail({ ...vstup, idempotencyKey: 'k' }), (err) => {
      assert.equal(err.message, 'Resend error: Invalid `to` field.');
      assert.equal(err.resendName, 'validation_error');
      assert.equal(err.statusCode, 422);
      return jeTrvalaChyba(err);
    });
  });

  test('429 a chyba serveru se zkouší znovu', async () => {
    odpoved = { status: 429, body: { statusCode: 429, name: 'rate_limit_exceeded', message: 'Too many requests' } };
    await assert.rejects(sendPaymentReceivedEmail({ ...vstup, idempotencyKey: 'k' }),
      (err) => err.resendName === 'rate_limit_exceeded' && !jeTrvalaChyba(err));
    odpoved = { status: 502, text: 'Bad gateway' };
    await assert.rejects(sendPaymentReceivedEmail({ ...vstup, idempotencyKey: 'k' }),
      (err) => err.resendName === 'application_error' && err.statusCode === 502 && !jeTrvalaChyba(err));
  });

  test('adresa, která nemůže existovat, k Resendu ani nedojde', async () => {
    await assert.rejects(sendPaymentReceivedEmail({ ...vstup, email: 'jana@example.invalid', idempotencyKey: 'k' }),
      (err) => /^Adresa nemůže existovat/.test(err.message) && jeTrvalaChyba(err));
    assert.equal(pozadavky.length, 0);
  });
});
