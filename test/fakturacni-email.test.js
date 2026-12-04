// Fakturační e-mail a firemní e-mail s fakturou – běží bez databáze i serveru:
//
//   node --test test/fakturacni-email.test.js
//
// Pořadí adres (src/fakturacni-email.js) a hlavičky e-mailu s fakturou
// (firemniEmailFaktury v src/email.js): odesílatel no-reply@seil.cz, skrytá
// kopie na invoice@seil.cz, zdvořilý text a pravidelná faktura ze šablony.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fakturacniEmailZFormulare, vyberFakturacniEmail, ZDROJE_FAKTURACNIHO_EMAILU } from '../src/fakturacni-email.js';
import { firemniEmailFaktury, bccFor } from '../src/email.js';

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

  it('z formuláře bere jednu adresu, prázdné pole je v pořádku', () => {
    assert.deepEqual(fakturacniEmailZFormulare(' Fakturace@Firma.cz '), { email: 'fakturace@firma.cz' });
    assert.deepEqual(fakturacniEmailZFormulare(''), { email: '' });
    assert.deepEqual(fakturacniEmailZFormulare(undefined), { email: '' });
    for (const spatne of ['a@b.cz, c@d.cz', 'a@b.cz;c@d.cz', 'Jana <a@b.cz>', 'bez-zavinace', 'a@b', 'a b@c.cz']) {
      assert.deepEqual(fakturacniEmailZFormulare(spatne), { chyba: true }, spatne);
    }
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
  const zaklad = { invoice: { number: '21260027', type: 'issued' }, issuer, subject: 'Faktura 21260027 od SEIL s.r.o.', summary: '' };
  const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  it('odchází z no-reply@seil.cz se jménem firmy, odpovědi jdou na e-mail firmy', () => {
    const e = firemniEmailFaktury(zaklad);
    assert.equal(e.from, 'SEIL s.r.o. <no-reply@seil.cz>');
    assert.equal(e.replyTo, 'info@seil.cz');
    assert.equal(e.audience, 'company');
  });

  it('skrytá kopie jde na invoice@seil.cz, INVOICE_BCC ji změní nebo vypne', () => {
    assert.equal(firemniEmailFaktury(zaklad).bcc, 'invoice@seil.cz');
    assert.deepEqual(bccFor('company', 'klient@firma.cz', firemniEmailFaktury(zaklad).bcc), ['invoice@seil.cz']);
    process.env.INVOICE_BCC = 'a@seil.cz, b@seil.cz';
    assert.deepEqual(bccFor('company', 'klient@firma.cz', firemniEmailFaktury(zaklad).bcc), ['a@seil.cz', 'b@seil.cz']);
    process.env.INVOICE_BCC = '';
    assert.equal(firemniEmailFaktury(zaklad).bcc, undefined);
  });

  it('zdvořilý text: oslovení, poděkování, kam s dotazem a podpis', () => {
    const t = text(firemniEmailFaktury(zaklad).html);
    assert.match(t, /Dobrý den, v příloze Vám zasíláme fakturu č\. 21260027 \./);
    assert.match(t, /Děkujeme Vám za důvěru a spolupráci\./);
    assert.match(t, /stačí odpovědět na tento e-mail/);
    assert.match(t, /S pozdravem SEIL s\.r\.o\./);
  });

  it('faktura ze šablony je pravidelná měsíční, zálohová se tak jmenuje', () => {
    assert.match(text(firemniEmailFaktury({ ...zaklad, frekvence: 'monthly' }).html), /pravidelnou měsíční fakturu č\. 21260027/);
    assert.match(text(firemniEmailFaktury({ ...zaklad, frekvence: 'quarterly' }).html), /pravidelnou čtvrtletní fakturu/);
    assert.match(text(firemniEmailFaktury({ ...zaklad, invoice: { number: 'ZF1', type: 'proforma' } }).html), /zálohovou fakturu č\. ZF1/);
    assert.match(text(firemniEmailFaktury({ ...zaklad, frekvence: 'constructor' }).html), /zasíláme fakturu č\./, 'neznámá frekvence = obyčejná faktura');
  });

  it('bez e-mailu firmy nenabízí odpověď, ale telefon', () => {
    const e = firemniEmailFaktury({ ...zaklad, issuer: { name: 'SEIL s.r.o.', phone: '+420 777 000 000' } });
    assert.equal(e.replyTo, undefined);
    assert.match(text(e.html), /zavolejte nám na \+420 777 000 000/);
    assert.doesNotMatch(text(e.html), /odpovědět na tento e-mail/);
  });

  it('číslo faktury a název firmy se escapují', () => {
    const e = firemniEmailFaktury({ ...zaklad, invoice: { number: '<b>1</b>', type: 'issued' }, issuer: { name: 'A & B <x>' } });
    assert.ok(!e.html.includes('<b>1</b>') && e.html.includes('&lt;b&gt;1'));
    assert.ok(e.html.includes('A &amp; B &lt;x&gt;'));
  });
});
