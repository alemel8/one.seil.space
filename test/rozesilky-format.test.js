// Rozesílky bez databáze (src/rozesilky.js, src/email.js, src/email-po-objednavce.js):
// zjednodušený formát textu, escapování a bezpečné odkazy, obálka e-mailu
// s odkazem na odhlášení, kontrola obsahu, maskování adresy a hlavičky
// List-Unsubscribe.
//
//   node --test test/rozesilky-format.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  bloky, chybyObsahu, dosad, esc, jeToken, maskujEmail, nahledEmailu, normalizujEmail, obalkaRozesilky,
  obsahZFormulare, podkladNahledu, prostyTextRozesilky, radekNaHtml, radkaOdesilatele, textNaHtml, textNaProstyText, vzhledEmailu,
  LIMITY, SEGMENTY,
} from '../src/rozesilky.js';
import { zpravaRozesilky } from '../src/email.js';
import { jeCasPosilat, procPoObjednavce, vychoziPro, VYCHOZI, VYCHOZI_TONERACEK } from '../src/email-po-objednavce.js';

const BRAND = {
  id: 7, name: 'Dílna Vlněnka', url: 'https://dilnavlnenka.cz/', slug: 'dilnavlnenka',
  email_from_name: 'Dílna Vlněnka', email_from_address: 'noreply@dilnavlnenka.cz',
  email_reply_to: 'info@dilnavlnenka.cz', support_email: 'info@dilnavlnenka.cz', support_phone: '',
  claim: 'Příze a návody s láskou', logo_wordmark_url: 'https://dilnavlnenka.cz/images/brand/logo-email.png',
  color_primary: '#A85E56', color_primary_dark: '#8E4C45', color_on_primary_soft: '#FCF3F1',
};
const ISSUER = { name: 'SEIL s.r.o.', ico: '12345678', address: 'Ulice 1', zip: '110 00', city: 'Praha' };
const OBSAH = { predmet: 'Předmět', nadtitulek: 'Pro pletařky', nadpis: 'Nadpis', text: 'Dobrý den,\n\ntext.' };

describe('formát textu', () => {
  test('odstavce, seznamy, boxy a tlačítko', () => {
    const b = bloky([
      'První řádek', 'druhý řádek', '',
      '- jedna', '- dvě', '',
      '1. první', '2. druhý', '',
      '> v boxu', '> **tučně**', '',
      '!> zvýrazněný', '!> - odrážka v boxu', '',
      '[[Odpovědět|mailto:info@dilnavlnenka.cz?subject=Ahoj]]',
    ].join('\n'));
    assert.deepEqual(b.map((x) => x.druh), ['odstavec', 'odrazky', 'cisla', 'box', 'box', 'tlacitko']);
    assert.deepEqual(b[0].radky, ['První řádek', 'druhý řádek']);
    assert.deepEqual(b[1].polozky, ['jedna', 'dvě']);
    assert.deepEqual(b[2].polozky, ['první', 'druhý']);
    assert.equal(b[3].ton, 'info');
    assert.deepEqual(b[3].bloky, [{ druh: 'odstavec', radky: ['v boxu', '**tučně**'] }]);
    assert.equal(b[4].ton, 'zvyrazneny');
    assert.deepEqual(b[4].bloky.map((x) => x.druh), ['odstavec', 'odrazky']);
    assert.deepEqual(b[5], { druh: 'tlacitko', text: 'Odpovědět', adresa: 'mailto:info@dilnavlnenka.cz?subject=Ahoj' });
  });

  test('box a zvýrazněný box hned po sobě jsou dva boxy, box v boxu je text', () => {
    const b = bloky('> info\n!> pozor\n> >vnořený');
    assert.deepEqual(b.map((x) => x.ton), ['info', 'zvyrazneny', 'info']);
    assert.deepEqual(b[2].bloky[0].radky, ['>vnořený']);
  });

  test('Windows konce řádků a mezery na konci nevadí', () => {
    assert.deepEqual(bloky('a  \r\nb\r\n\r\nc').map((x) => x.radky), [['a', 'b'], ['c']]);
  });

  test('zástupné značky {web}, {email} a {eshop}', () => {
    assert.equal(dosad('{eshop}: {web}/muj-ucet, {email}', BRAND), 'Dílna Vlněnka: https://dilnavlnenka.cz/muj-ucet, info@dilnavlnenka.cz');
    assert.equal(dosad('{email}', { ...BRAND, email_reply_to: '' }), 'info@dilnavlnenka.cz', 'bez reply-to adresa podpory');
  });
});

describe('HTML a bezpečnost', () => {
  test('escapuje HTML a uvozovky', () => {
    assert.equal(esc(`<b a="1">'&`), '&lt;b a=&quot;1&quot;&gt;&#39;&amp;');
    const html = textNaHtml('<script>alert(1)</script> **<i>x</i>**', BRAND);
    assert.doesNotMatch(html, /<script|<i>/);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /<strong[^>]*>&lt;i&gt;x&lt;\/i&gt;<\/strong>/);
  });

  test('odkaz jen na https, http a mailto; javascript: zůstane textem', () => {
    assert.match(radekNaHtml('[web](https://dilnavlnenka.cz)'), /<a href="https:\/\/dilnavlnenka\.cz"[^>]*>web<\/a>/);
    assert.match(radekNaHtml('[napište](mailto:info@dilnavlnenka.cz)'), /<a href="mailto:info@dilnavlnenka\.cz"/);
    const zly = radekNaHtml('[klik](javascript:alert(1))');
    assert.doesNotMatch(zly, /<a /);
    assert.match(zly, /\[klik\]/);
    assert.doesNotMatch(radekNaHtml('[x](data:text/html,1)'), /<a /);
  });

  test('odkaz nevyskočí z atributu href', () => {
    const html = radekNaHtml('[x](https://a.cz/"onmouseover="alert(1))');
    assert.doesNotMatch(html, /" onmouseover|"onmouseover="alert/);
  });

  test('tlačítko s nebezpečnou adresou vede na #', () => {
    const html = textNaHtml('[[Klik|javascript:alert(1)]]', BRAND);
    assert.match(html, /href="#"/);
    assert.doesNotMatch(html, /javascript:/);
    assert.match(textNaHtml('[[Web|{web}/navody]]', BRAND), /href="https:\/\/dilnavlnenka\.cz\/navody"/);
  });

  test('barva akcentu jen jako hex, jinak výchozí', () => {
    const html = textNaHtml('[[A|https://a.cz]]', { ...BRAND, color_primary: 'red;background:url(x)' });
    assert.doesNotMatch(html, /url\(x\)/);
    assert.match(html, /bgcolor="#334155"/);
    assert.match(textNaHtml('[[A|https://a.cz]]', BRAND), /bgcolor="#A85E56"/);
  });
});

describe('obálka e-mailu', () => {
  test('logo, nadtitulek, nadpis, věta proč, odkaz na odhlášení a odesílatel', () => {
    const html = obalkaRozesilky({
      brand: BRAND, issuer: ISSUER, obsah: OBSAH, proc: SEGMENTY.pletarky.proc(BRAND),
      odhlasitUrl: 'https://dilnavlnenka.cz/odhlaseni?t=abc',
    });
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /<img src="https:\/\/dilnavlnenka\.cz\/images\/brand\/logo-email\.png" alt="Dílna Vlněnka"/);
    assert.match(html, />Pro pletařky</);
    assert.match(html, /<h1[^>]*>Nadpis<\/h1>/);
    assert.match(html, /Tento e-mail dostávají pletařky a pletaři, kteří spolupracují s e-shopem Dílna Vlněnka\./);
    assert.match(html, /<a href="https:\/\/dilnavlnenka\.cz\/odhlaseni\?t=abc"[^>]*>Odhlásit se z těchto e-mailů<\/a>/);
    assert.match(html, /Dílna Vlněnka · SEIL s\.r\.o\. · IČO 12345678 · Ulice 1, 110 00 Praha/);
    assert.match(html, />dilnavlnenka\.cz</, 'hostitel webu v patičce bez https');
  });

  test('bez loga název e-shopu, bez nadtitulku žádný prázdný řádek', () => {
    const html = obalkaRozesilky({ brand: { ...BRAND, logo_wordmark_url: '' }, obsah: { ...OBSAH, nadtitulek: '' } });
    assert.doesNotMatch(html, /<img /);
    assert.match(html, /<span[^>]*>Dílna Vlněnka<\/span>/);
    assert.doesNotMatch(html, /letter-spacing:0\.19em/);
  });

  test('náhled má odkaz na odhlášení #', () => {
    assert.match(nahledEmailu({ brand: BRAND, issuer: ISSUER, obsah: OBSAH, proc: 'Proč.' }), /<a href="#"[^>]*>Odhlásit se z těchto e-mailů/);
  });

  test('textová verze: odkazy jako text (adresa), tlačítko s adresou, odhlášení', () => {
    const t = textNaProstyText('Ahoj **vy**, [web]({web}).\n\n- a\n1. b\n\n> box\n\n[[Odpovědět|mailto:{email}?subject=X]]', BRAND);
    assert.equal(t, 'Ahoj vy, web (https://dilnavlnenka.cz).\n\n- a\n\n1. b\n\nbox\n\nOdpovědět: mailto:info@dilnavlnenka.cz?subject=X');
    const cely = prostyTextRozesilky({ brand: BRAND, issuer: ISSUER, obsah: OBSAH, proc: 'Proč.', odhlasitUrl: 'https://x.cz/o?t=1' });
    assert.match(cely, /^Nadpis\n\nDobrý den,\n\ntext\.\n\nProč\. Odhlásit se z těchto e-mailů: https:\/\/x\.cz\/o\?t=1/);
    assert.match(cely, /IČO 12345678/);
  });

  test('řádka odesílatele vynechá prázdné údaje', () => {
    assert.equal(radkaOdesilatele(BRAND, {}), 'Dílna Vlněnka');
    assert.equal(radkaOdesilatele(BRAND, { name: 'SEIL s.r.o.', city: 'Praha' }), 'Dílna Vlněnka · SEIL s.r.o. · Praha');
  });
});

describe('obsah z formuláře', () => {
  test('povinná pole a limity', () => {
    assert.deepEqual(chybyObsahu(OBSAH), []);
    assert.deepEqual(chybyObsahu({ predmet: ' ', nadpis: '', text: '' }), ['Vyplňte předmět.', 'Vyplňte nadpis.', 'Napište text e-mailu.']);
    assert.match(chybyObsahu({ ...OBSAH, predmet: 'x'.repeat(LIMITY.predmet + 1) }).join(), /predmet/);
  });

  test('jednořádková pole bez řídicích znaků a zalomení, text ořízne na limit', () => {
    const o = obsahZFormulare({ predmet: ' Ahoj\r\nBcc: x@y.cz ', nadtitulek: 'a\tb', nadpis: 'N', text: 'a\r\nb\u0000c' + 'x'.repeat(LIMITY.text), cizi: 'pryč' });
    assert.equal(o.predmet, 'Ahoj Bcc: x@y.cz');
    assert.equal(o.nadtitulek, 'a b');
    assert.ok(o.text.startsWith('a\nbc'));
    assert.equal(o.text.length, LIMITY.text);
    assert.deepEqual(Object.keys(o), ['predmet', 'nadtitulek', 'nadpis', 'text']);
  });
});

describe('odhlášení', () => {
  test('maskování adresy a tvar tokenu', () => {
    assert.equal(maskujEmail('jana.novakova@gmail.com'), 'j***@gmail.com');
    assert.equal(maskujEmail('bez-zavinace'), '***');
    assert.equal(normalizujEmail('  Jana@Example.CZ '), 'jana@example.cz');
    assert.ok(jeToken('A'.repeat(32)));
    assert.ok(jeToken('abc_DEF-123abc_DEF-123abc_DEF-12'));
    for (const zly of ['', 'kratky', 'x'.repeat(65), "a'; DROP TABLE x;--aaaaaaaaaa", null, 42]) assert.equal(jeToken(zly), false, String(zly));
  });

  test('hlavičky List-Unsubscribe, jeden příjemce, bez skryté kopie', () => {
    const z = zpravaRozesilky({
      brand: BRAND, to: 'jana@example.cz', subject: 'S', html: '<p>h</p>', text: 't',
      odhlasitUrl: 'https://dilnavlnenka.cz/odhlaseni?t=abc', odhlasitPost: 'https://dilnavlnenka.cz/api/odhlaseni?t=abc',
    });
    assert.equal(z.to, 'jana@example.cz');
    assert.equal(z.bcc, '', 'EMAIL_BCC se na rozesílky nepoužije');
    assert.equal(z.replyTo, 'info@dilnavlnenka.cz');
    assert.equal(z.text, 't');
    assert.equal(z.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.match(z.headers['List-Unsubscribe'], /^<https:\/\/dilnavlnenka\.cz\/api\/odhlaseni\?t=abc>, <mailto:[^>]+\?subject=Odhlasit>$/);
  });

  test('bez odkazu na odhlášení, bez značky nebo pro víc adres neodejde', () => {
    const zaklad = { brand: BRAND, to: 'a@b.cz', subject: 'S', html: 'h', odhlasitUrl: 'u', odhlasitPost: 'p' };
    assert.throws(() => zpravaRozesilky({ ...zaklad, odhlasitPost: '' }), /odhlášení/);
    assert.throws(() => zpravaRozesilky({ ...zaklad, to: 'a@b.cz, c@d.cz' }), /jedinou/);
    assert.throws(() => zpravaRozesilky({ ...zaklad, brand: { ...BRAND, email_from_address: '' } }), /značka/);
  });
});

describe('e-mail po objednávce', () => {
  test('posílá se jen od 9 do 20 pražského času', () => {
    assert.equal(jeCasPosilat(new Date('2026-12-14T07:59:00Z')), false, '8:59 v Praze');
    assert.equal(jeCasPosilat(new Date('2026-12-14T08:00:00Z')), true, '9:00 v Praze');
    assert.equal(jeCasPosilat(new Date('2026-12-14T18:59:00Z')), true, '19:59 v Praze');
    assert.equal(jeCasPosilat(new Date('2026-12-14T19:00:00Z')), false, '20:00 v Praze');
    assert.equal(jeCasPosilat(new Date('2026-07-14T07:30:00Z')), true, 'letní čas: 9:30 v Praze');
  });

  test('výchozí text projde kontrolou, je vypnutý a nemá pomlčky', () => {
    assert.deepEqual(chybyObsahu(VYCHOZI), []);
    assert.equal(VYCHOZI.zapnuto, false);
    assert.equal(VYCHOZI.dni, 30);
    for (const pole of ['predmet', 'nadtitulek', 'nadpis', 'text']) assert.doesNotMatch(VYCHOZI[pole], /[–—]/, pole);
    const html = textNaHtml(VYCHOZI.text, BRAND);
    assert.match(html, /href="mailto:info@dilnavlnenka\.cz\?subject=M%C5%AFj%20v%C3%BDtvor"/);
    assert.match(html, /href="https:\/\/dilnavlnenka\.cz"/);
    assert.match(procPoObjednavce(BRAND), /e-shopu Dílna Vlněnka jednou po nákupu/);
  });
});

// Hodnoty Toneráčku z řádku shops (migrace 030 a Nastavení → Eshopy).
const TONERACEK = {
  id: 1, name: 'Toneráček.cz', url: 'https://toneracek.cz', slug: 'toneracek',
  email_from_name: 'Toneráček.cz', email_from_address: 'noreply@toneracek.cz',
  email_reply_to: 'ahoj@toneracek.cz', support_email: 'ahoj@toneracek.cz', support_phone: '721 012 685',
  support_phone_link: '+420721012685', tagline: 'Správná náplň pro vaši tiskárnu', claim: 'Nenechte tiskárnu žíznit',
  logo_mark_url: 'https://toneracek.cz/images/logo.png', logo_wordmark_url: 'https://toneracek.cz/images/header_logo.jpeg',
  color_primary: '#0891b2', color_primary_dark: '#0e7490', color_primary_light: '#06b6d4', color_on_primary_soft: '#cffafe',
};

describe('vzhled e-mailu podle e-shopu', () => {
  test('Toneráček má vlastní vzhled, ostatní e-shopy vzhled Dílny', () => {
    assert.equal(vzhledEmailu(TONERACEK).id, 'toneracek');
    assert.equal(vzhledEmailu(BRAND).id, 'dilna');
    assert.equal(vzhledEmailu({ slug: 'osami' }).id, 'dilna');
    assert.equal(vzhledEmailu(null).id, 'dilna');
    assert.equal(podkladNahledu(TONERACEK), '#f1f5f9');
    assert.equal(podkladNahledu(BRAND), '#F7F2EA');
  });

  test('obálka Toneráčku jako e-maily webu: azurová hlavička, maskot, Inter, logo v patičce', () => {
    const html = obalkaRozesilky({
      brand: TONERACEK, issuer: ISSUER, proc: SEGMENTY.zakaznici.proc(TONERACEK), odhlasitUrl: 'https://toneracek.cz/odhlaseni?t=abc',
      obsah: { predmet: 'Nedochází vám náplň?', nadtitulek: 'Připomínka', nadpis: 'Ať vám náplň nedojde', text: 'Dobrý den,\n\n!> Expedice do 24 hodin.\n\n[[Vybrat náplň|https://toneracek.cz/]]' },
    });
    assert.match(html, /linear-gradient\(135deg,#0e7490,#0891b2,#06b6d4\)/, 'hlavička s přechodem z barev e-shopu');
    assert.match(html, /bgcolor="#0891b2"/, 'záloha bez přechodu pro Outlook');
    assert.match(html, /<img src="https:\/\/toneracek\.cz\/images\/logo\.png"[^>]*width="86"/, 'maskot v hlavičce');
    assert.match(html, /<img src="https:\/\/toneracek\.cz\/images\/header_logo\.jpeg"[^>]*alt="Toneráček\.cz"[^>]*width="240"/, 'logo v patičce');
    assert.match(html, /Správná náplň pro vaši tiskárnu/, 'podtitul z tagline');
    assert.match(html, /Nenechte tiskárnu žíznit/, 'slogan v patičce');
    assert.match(html, /font-family:Inter/);
    assert.doesNotMatch(html, /Figtree|Garamond|#F7F2EA/, 'nic ze vzhledu Dílny');
    assert.match(html, /background:#f1f5f9/);
    assert.match(html, /linear-gradient\(135deg,#0891b2,#06b6d4\)/, 'tlačítko s přechodem');
    assert.match(html, /<table role="presentation" cellpadding="0" cellspacing="0" align="center"/, 'tlačítko na střed');
    assert.match(html, /background:#ecfeff;border:1px solid #cffafe/, 'zvýrazněný box');
    assert.match(html, /href="https:\/\/toneracek\.cz\/odhlaseni\?t=abc"[^>]*>Odhlásit se z těchto e-mailů/);
    assert.match(html, /nakupovali na toneracek\.cz/);
    assert.match(html, /721 012 685/);
    assert.match(html, /Toneráček\.cz · SEIL s\.r\.o\. · IČO 12345678/);
  });

  test('vzhled Dílny se nezměnil', () => {
    const html = obalkaRozesilky({ brand: BRAND, issuer: ISSUER, obsah: OBSAH, proc: 'Proto.', odhlasitUrl: '#' });
    assert.match(html, /background:#F7F2EA/);
    assert.match(html, /Garamond/);
    assert.match(html, /border-radius:28px/);
    assert.doesNotMatch(html, /linear-gradient/);
  });

  test('Toneráček bez loga a sloganu: název textem, nic prázdného', () => {
    const html = obalkaRozesilky({ brand: { ...TONERACEK, logo_mark_url: '', logo_wordmark_url: '', tagline: '', claim: '' }, issuer: {}, obsah: OBSAH, proc: '', odhlasitUrl: '#' });
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /font-size:18px;font-weight:700;color:#0f172a">Toneráček\.cz/);
  });

  test('neplatná barva e-shopu se do HTML nedostane', () => {
    const html = obalkaRozesilky({ brand: { ...TONERACEK, color_primary_light: 'red;background:url(x)' }, issuer: {}, obsah: OBSAH, proc: '', odhlasitUrl: '#' });
    assert.doesNotMatch(html, /url\(x\)/);
    assert.match(html, /linear-gradient\(135deg,#0e7490,#0891b2,#0891b2\)/, 'místo světlé barvy akcent');
  });
});

describe('segmenty a výchozí texty', () => {
  test('segmenty mají popis, nápovědu a větu proč e-mail přišel', () => {
    assert.deepEqual(Object.keys(SEGMENTY), ['pletarky', 'zakaznici', 'zakaznici_a_ucty', 'vsichni', 'souhlas']);
    for (const [klic, seg] of Object.entries(SEGMENTY)) {
      assert.ok(seg.popis && seg.napoveda, klic);
      assert.match(seg.proc(TONERACEK), /Toneráček|toneracek\.cz/, klic);
    }
    assert.match(SEGMENTY.zakaznici.napoveda, /§ 7 odst\. 3 zákona 480\/2004 Sb\./);
    assert.match(SEGMENTY.souhlas.proc(TONERACEK), /přihlásili k odběru novinek toneracek\.cz/);
    assert.match(SEGMENTY.zakaznici_a_ucty.proc(TONERACEK), /nakupovali na toneracek\.cz nebo tam máte účet/);
    assert.match(SEGMENTY.zakaznici_a_ucty.napoveda, /bez pletařek|Bez pletařek/);
  });

  test('Toneráček má vlastní výchozí e-mail po objednávce, ostatní ten Dílny', () => {
    assert.equal(vychoziPro('toneracek'), VYCHOZI_TONERACEK);
    assert.equal(vychoziPro('dilnavlnenka'), VYCHOZI);
    assert.equal(vychoziPro(undefined), VYCHOZI);
    assert.deepEqual(chybyObsahu(VYCHOZI_TONERACEK), []);
    assert.equal(VYCHOZI_TONERACEK.zapnuto, false);
    assert.equal(VYCHOZI_TONERACEK.dni, 30);
    for (const pole of ['predmet', 'nadtitulek', 'nadpis', 'text']) assert.doesNotMatch(VYCHOZI_TONERACEK[pole], /[–—]/, pole);
    const html = textNaHtml(VYCHOZI_TONERACEK.text, TONERACEK);
    assert.match(html, /href="https:\/\/toneracek\.cz\/\?utm_source=email&amp;utm_medium=email&amp;utm_campaign=pripominka-naplne"/);
    assert.match(html, /moje-objednavky/);
    assert.doesNotMatch(html, /\{(web|eshop|email)\}/, 'všechny zástupné značky dosazené');
  });
});
