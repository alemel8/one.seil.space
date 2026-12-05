// Fakturační e-mail a firemní e-mail s fakturou – běží bez databáze i serveru:
//
//   node --test test/fakturacni-email.test.js
//
// Pořadí adres (src/fakturacni-email.js) a hlavičky e-mailu s fakturou
// (firemniEmailFaktury v src/email.js): odesílatel noreply@seil.cz, skrytá
// kopie na obchod@seil.cz, zdvořilý text, předmět a víc adres najednou.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fakturacniEmailZFormulare, rozdelAdresy, vyberFakturacniEmail, ZDROJE_FAKTURACNIHO_EMAILU } from '../src/fakturacni-email.js';
import { firemniEmailFaktury, firemniUpominka, bccFor, predmetFaktury } from '../src/email.js';

describe('výběr fakturačního e-mailu', () => {
  const plne = {
    sablona: { client_email: 'Sablona@A.cz' },
    projekt: { billing_email: 'projekt@a.cz' },
    firma: { billing_email: 'ucetni@a.cz', email: 'info@a.cz' },
    kontakt: { email: 'jana@a.cz' },
  };

  it('jde v pořadí šablona → projekt → firma → kontakt → e-mail firmy', () => {
    assert.deepEqual(vyberFakturacniEmail(plne), { email: 'sablona@a.cz', zdroj: 'sablona' });
    assert.deepEqual(vyberFakturacniEmail({ ...plne, sablona: { client_email: ' ' } }), { email: 'projekt@a.cz', zdroj: 'projekt' });
    assert.deepEqual(vyberFakturacniEmail({ ...plne, sablona: null, projekt: { billing_email: '' } }), { email: 'ucetni@a.cz', zdroj: 'firma' });
    assert.deepEqual(vyberFakturacniEmail({ kontakt: plne.kontakt, firma: { email: 'info@a.cz', billing_email: '' } }), { email: 'jana@a.cz', zdroj: 'kontakt' });
    assert.deepEqual(vyberFakturacniEmail({ firma: { email: ' Info@A.cz ' } }), { email: 'info@a.cz', zdroj: 'firma-obecny' });
  });

  it('bez adresy vrátí prázdný e-mail a zdroj null', () => {
    assert.deepEqual(vyberFakturacniEmail(), { email: '', zdroj: null });
    assert.deepEqual(vyberFakturacniEmail({ firma: { email: null, billing_email: '' } }), { email: '', zdroj: null });
  });

  it('z formuláře bere jednu i víc adres oddělených čárkou, prázdné pole je v pořádku', () => {
    assert.deepEqual(fakturacniEmailZFormulare(' Fakturace@Firma.cz '), { email: 'fakturace@firma.cz' });
    assert.deepEqual(fakturacniEmailZFormulare('Makovsky@Top-db.cz,havrda@ph-tonery.cz'), { email: 'makovsky@top-db.cz, havrda@ph-tonery.cz' });
    assert.deepEqual(fakturacniEmailZFormulare(' a@b.cz ; c@d.cz, a@b.cz, '), { email: 'a@b.cz, c@d.cz' }, 'středník, mezery, duplicita, čárka na konci');
    assert.deepEqual(fakturacniEmailZFormulare(''), { email: '' });
    assert.deepEqual(fakturacniEmailZFormulare(undefined), { email: '' });
    for (const spatne of ['Jana <a@b.cz>', 'bez-zavinace', 'a@b', 'a b@c.cz', 'a@b.cz c@d.cz', 'a@b.cz, bez-zavinace']) {
      assert.deepEqual(fakturacniEmailZFormulare(spatne), { chyba: true }, spatne);
    }
  });

  it('rozdelAdresy dělí podle čárky a středníku a vynechá prázdné', () => {
    assert.deepEqual(rozdelAdresy('a@b.cz, c@d.cz;e@f.cz,, '), ['a@b.cz', 'c@d.cz', 'e@f.cz']);
    assert.deepEqual(rozdelAdresy(''), []);
    assert.deepEqual(rozdelAdresy(null), []);
  });

  it('každý zdroj má popisek pro formuláře', () => {
    for (const zdroj of ['sablona', 'projekt', 'firma', 'kontakt', 'firma-obecny']) assert.ok(ZDROJE_FAKTURACNIHO_EMAILU[zdroj]);
  });
});

describe('e-mail s firemní fakturou', () => {
  let puvodni;
  beforeEach(() => { puvodni = { from: process.env.MAIL_FROM, bcc: process.env.INVOICE_BCC }; delete process.env.MAIL_FROM; delete process.env.INVOICE_BCC; });
  afterEach(() => {
    for (const [k, v] of [['MAIL_FROM', puvodni.from], ['INVOICE_BCC', puvodni.bcc]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  const issuer = { name: 'SEIL s.r.o.', email: 'info@seil.cz', phone: '+420 777 000 000' };
  const zaklad = { invoice: { number: '21260027', type: 'issued' }, issuer, subject: 'Faktura č. 21260027', summary: '' };
  const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  it('odchází z noreply@seil.cz se jménem firmy, odpovědi jdou na e-mail firmy', () => {
    const e = firemniEmailFaktury(zaklad);
    assert.equal(e.from, 'SEIL s.r.o. <noreply@seil.cz>');
    assert.equal(e.replyTo, 'info@seil.cz');
    assert.equal(e.audience, 'company');
  });

  it('skrytá kopie jde na obchod@seil.cz (nikdy invoice@), INVOICE_BCC ji změní nebo vypne', () => {
    assert.equal(firemniEmailFaktury(zaklad).bcc, 'obchod@seil.cz');
    assert.deepEqual(bccFor('company', 'klient@firma.cz', firemniEmailFaktury(zaklad).bcc), ['obchod@seil.cz']);
    assert.doesNotMatch(firemniEmailFaktury(zaklad).bcc, /invoice@/);
    process.env.INVOICE_BCC = 'a@seil.cz, b@seil.cz';
    assert.deepEqual(bccFor('company', 'klient@firma.cz', firemniEmailFaktury(zaklad).bcc), ['a@seil.cz', 'b@seil.cz']);
    assert.deepEqual(bccFor('company', ['klient@firma.cz', 'A@seil.cz'], firemniEmailFaktury(zaklad).bcc), ['b@seil.cz'],
      'kopie se nepošle adresátovi, který je mezi příjemci');
    process.env.INVOICE_BCC = '';
    assert.equal(firemniEmailFaktury(zaklad).bcc, undefined);
  });

  it('upomínka firemnímu klientovi má tutéž obálku a kopii na obchod@seil.cz', () => {
    const u = firemniUpominka({ issuer, subject: 'Upomínka', html: '<p>x</p>' });
    assert.equal(u.from, 'SEIL s.r.o. <noreply@seil.cz>');
    assert.equal(u.replyTo, 'info@seil.cz');
    assert.equal(u.audience, 'company');
    assert.equal(u.bcc, 'obchod@seil.cz');
    assert.deepEqual(bccFor('company', 'klient@firma.cz', u.bcc), ['obchod@seil.cz']);
    process.env.INVOICE_BCC = '';
    assert.equal(firemniUpominka({ issuer, subject: 'Upomínka', html: '' }).bcc, undefined);
  });

  it('zdvořilý text: oslovení, poděkování a podpis, bez „pravidelné“ a bez věty o dotazech', () => {
    const t = text(firemniEmailFaktury(zaklad).html);
    assert.match(t, /Dobrý den, v příloze Vám zasíláme fakturu č\. 21260027 \. Faktura.* Děkujeme Vám za důvěru a spolupráci\. S pozdravem SEIL s\.r\.o\./);
    assert.doesNotMatch(t, /pravideln|měsíční|Máte-li|odpovědět|zavolejte/);
    assert.doesNotMatch(text(firemniEmailFaktury({ ...zaklad, issuer: { name: 'SEIL s.r.o.', phone: '+420 777 000 000' } }).html), /Máte-li|zavolejte/);
  });

  it('zálohová faktura se v textu tak jmenuje', () => {
    assert.match(text(firemniEmailFaktury({ ...zaklad, invoice: { number: 'ZF1', type: 'proforma' } }).html), /zálohovou fakturu č\. ZF1/);
  });

  it('předmět: firemní jen „Faktura č. <číslo>“, e-shopová i se jménem obchodu', () => {
    assert.equal(predmetFaktury({ invoice: { number: '25260014', type: 'issued' } }), 'Faktura č. 25260014');
    assert.equal(predmetFaktury({ invoice: { number: 'ZF1', type: 'proforma' } }), 'Zálohová faktura č. ZF1');
    assert.equal(predmetFaktury({ invoice: { number: '250012', type: 'issued' }, brand: { name: 'Dílna Vlněnka' } }), 'Faktura 250012 od Dílna Vlněnka');
  });

  it('číslo faktury a název firmy se escapují', () => {
    const e = firemniEmailFaktury({ ...zaklad, invoice: { number: '<b>1</b>', type: 'issued' }, issuer: { name: 'A & B <x>' } });
    assert.ok(!e.html.includes('<b>1</b>') && e.html.includes('&lt;b&gt;1'));
    assert.ok(e.html.includes('A &amp; B &lt;x&gt;'));
  });
});
