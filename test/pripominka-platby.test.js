// Připomínka platby převodem: text e-mailu a řádek na detailu objednávky.
// Běží bez databáze i serveru:
//
//   node --test test/pripominka-platby.test.js
//
// Výběr objednávek, souběh a pojistky proti připomínce zaplacené objednávky
// hlídá test/pripominka-platby-db.test.js.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { castkaProZakaznika, pripominkaPlatby, sendPaymentReminderEmail } from '../src/email.js';
import { denPripominky, jeCasPripominat, popisPripominky } from '../src/pripominka-platby.js';

const brand = {
  name: 'Dílna Test', url: 'https://dilna.example.invalid', tagline: '', claim: '',
  color_primary: '#b5645a', color_primary_dark: '#8c4a42', color_primary_light: '#c97b70',
  color_on_primary_soft: '#fde8e4', support_email: 'info@dilna.example.invalid', support_phone: '',
  logo_mark_url: '', logo_wordmark_url: '', email_from_name: 'Dílna Test', email_from_address: 'noreply@dilna.example.invalid',
};
const issuer = { name: 'SEIL s.r.o.', address: 'Rybná 716/24', zip: '11000', city: 'Praha', ico: '04245610' };
const order = { order_number: '261292402', currency: 'CZK' };
const proforma = {
  number: 'ZF-2612002', total_amount: '229.00', currency: 'CZK',
  issue_date: new Date('2026-12-02T00:00:00Z'), due_date: new Date('2026-12-09T00:00:00Z'),
};
const items = [
  { name: 'Vlna-Hep Re-cotton - 81222', quantity: 10, price: '16.00' },
  { name: 'Doprava (Zásilkovna, Z-BOX)', quantity: 1, price: '69.00' },
];
const paymentDetails = { bankAccount: '2800828200/2010', iban: 'CZ5620100000002800828200', variableSymbol: '261292402', dueDate: '9. 12. 2026' };

describe('e-mail připomínky platby', () => {
  const { subject, html } = pripominkaPlatby({ brand, issuer, order, items, proforma, paymentDetails });

  test('předmět nese číslo objednávky, ne zálohovky', () => {
    assert.equal(subject, 'Připomínka platby k objednávce #261292402');
  });

  test('ukazuje položky s množstvím, celkovou částku a datum objednávky', () => {
    assert.match(html, /Vlna-Hep Re-cotton - 81222 <span[^>]*>× 10<\/span>/);
    assert.match(html, />160 Kč</);
    assert.match(html, />69 Kč</);
    assert.match(html, /Celkem<\/td>\s*<td[^>]*>229 Kč</);
    assert.match(html, /Objednávka #261292402 z 2\. 12\. 2026/);
  });

  test('platební údaje: VS objednávky, částka, splatnost a QR kód z e-shopu', () => {
    assert.match(html, /<strong>261292402<\/strong>/);
    assert.match(html, /2800828200\/2010/);
    assert.match(html, /Splatnost<\/td>\s*<td[^>]*>9\. 12\. 2026/);
    const qr = html.match(/src="(https:\/\/dilna\.example\.invalid\/api\/qr\?[^"]+)"/)?.[1];
    assert.ok(qr, 'QR kód má být obrázek z /api/qr e-shopu');
    const p = new URLSearchParams(qr.replaceAll('&amp;', '&').split('?')[1]);
    assert.equal(p.get('vs'), '261292402');
    assert.equal(p.get('amount'), '229.00');
    assert.equal(p.get('acc'), 'CZ5620100000002800828200');
  });

  test('nabízí cestu ven a počítá se zaplacením, které se minulo', () => {
    assert.match(html, /Pokud jste už zaplatili/);
    assert.match(html, /stačí odpovědět na tento e-mail a objednávku zrušíme/);
    assert.match(html, /Zálohovou fakturu ZF-2612002 přikládáme znovu v příloze/);
  });

  test('název položky se escapuje', () => {
    const { html: h } = pripominkaPlatby({
      brand, issuer, order, proforma, paymentDetails,
      items: [{ name: '<img src=x onerror=alert(1)>', quantity: 1, price: '10' }],
    });
    assert.ok(!h.includes('<img src=x'));
    assert.match(h, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  test('bez dlouhé pomlčky', () => {
    assert.ok(!html.includes('\u2014'));
  });

  test('bez značky e-shopu se neodešle', async () => {
    await assert.rejects(
      sendPaymentReminderEmail({ brand: null, email: 'a@b.cz', issuer, order, items, proforma, paymentDetails }),
      /nemá značku e-shopu/,
    );
  });
});

describe('částka pro zákazníka', () => {
  test('celé koruny bez haléřů, jinak dvě místa, cizí měna kódem', () => {
    assert.equal(castkaProZakaznika('229.00', 'CZK'), '229 Kč');
    assert.equal(castkaProZakaznika(1490, 'CZK'), '1 490 Kč');
    assert.equal(castkaProZakaznika('12.5', 'EUR'), '12,50 EUR');
  });
});

describe('kdy připomínat', () => {
  test('od 9:00 do 19:59 pražského času', () => {
    assert.equal(jeCasPripominat(new Date('2026-12-05T07:59:00Z')), false); // 8:59 v Praze
    assert.equal(jeCasPripominat(new Date('2026-12-05T08:00:00Z')), true);  // 9:00
    assert.equal(jeCasPripominat(new Date('2026-12-05T18:59:00Z')), true);  // 19:59
    assert.equal(jeCasPripominat(new Date('2026-12-05T19:00:00Z')), false); // 20:00
  });

  test('tři dny po vystavení zálohovky', () => {
    assert.equal(denPripominky('2026-12-02'), '2026-12-05');
    assert.equal(denPripominky(new Date('2026-12-30T00:00:00Z')), '2027-01-02');
  });
});

describe('řádek na detailu objednávky', () => {
  const NYNI = new Date('2026-12-04T10:00:00Z');
  const objednavka = { payment_method: 'Bankovní převod', status: 'Přijata', email: 'z@example.cz', warehouse_sent_at: null, paid_at: null };
  const zaloha = { status: 'Nezaplacena', issue_date: new Date('2026-12-02T00:00:00Z') };

  test('před termínem: kdy připomínka odejde', () => {
    const p = popisPripominky({ order: objednavka, proforma: zaloha, pripominka: null, now: NYNI });
    assert.equal(p.ton, 'neutral');
    assert.match(p.text, /5\. 12\. 2026 od 9:00/);
  });

  test('v termínu: čeká na banku nebo na okno', () => {
    const p = popisPripominky({ order: objednavka, proforma: zaloha, pripominka: null, now: new Date('2026-12-05T10:00:00Z') });
    assert.equal(p.ton, 'varovani');
  });

  test('odeslaná a neodeslaná', () => {
    const ok = popisPripominky({ order: objednavka, proforma: zaloha, now: NYNI,
      pripominka: { status: 'odeslano', email: 'z@example.cz', sent_at: new Date('2026-12-05T08:00:00Z') } });
    assert.deepEqual(ok, { ton: 'ok', text: 'Připomínka platby odeslána 5. 12. 2026 na z@example.cz.' });
    const chyba = popisPripominky({ order: objednavka, proforma: zaloha, now: NYNI,
      pripominka: { status: 'chyba', error: 'Resend error: down', sent_at: NYNI } });
    assert.equal(chyba.ton, 'chyba');
    assert.match(chyba.text, /Resend error: down/);
  });

  test('nic u zaplacené, stornované, dobírky a staré zálohovky', () => {
    assert.equal(popisPripominky({ order: objednavka, proforma: { ...zaloha, status: 'Zaplacena' }, now: NYNI }), null);
    assert.equal(popisPripominky({ order: { ...objednavka, status: 'Stornována' }, proforma: zaloha, now: NYNI }), null);
    assert.equal(popisPripominky({ order: { ...objednavka, payment_method: 'Dobírka' }, proforma: zaloha, now: NYNI }), null);
    assert.equal(popisPripominky({ order: objednavka, proforma: { ...zaloha, issue_date: new Date('2026-11-01T00:00:00Z') }, now: NYNI }), null);
  });

  test('bez e-mailu to řekne', () => {
    const p = popisPripominky({ order: { ...objednavka, email: '' }, proforma: zaloha, now: NYNI });
    assert.match(p.text, /nemá e-mail/);
  });
});
