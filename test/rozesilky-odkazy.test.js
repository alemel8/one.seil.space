// Karta produktu a UTM značky odkazů v rozesílkách (src/rozesilky.js),
// čisté funkce bez databáze:
//
//   node --test test/rozesilky-odkazy.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bloky, kampanRozesilky, nazevKampane, obalkaRozesilky, oznacOdkazy, prostyTextRozesilky, textNaHtml, textNaProstyText,
} from '../src/rozesilky.js';

const BRAND = { slug: 'dilnavlnenka', name: 'Dílna Vlněnka', url: 'https://dilnavlnenka.cz', support_email: 'info@dilnavlnenka.cz' };
const OBRAZEK = 'https://dilnavlnenka.cz/_next/image?url=https%3A%2F%2Fvlna-hep.cz%2Fa.jpg&w=640&q=75';
const KARTA = `[[produkt|Vlna-Hep Floxy|Bavlna, **106 Kč** & víc|https://dilnavlnenka.cz/produkty/vlna-hep-floxy|${OBRAZEK}]]`;
const KAMPAN = kampanRozesilky({ predmet: 'Loučíme se s Floxy!', public_id: 'abc123' });

test('karta produktu: obrázek a tlačítko vedou na produkt, text se escapuje', () => {
  const html = textNaHtml(`Úvod\n${KARTA}\nKonec`, BRAND);
  assert.equal(html.match(/href="https:\/\/dilnavlnenka\.cz\/produkty\/vlna-hep-floxy"/g).length, 3);
  assert.ok(html.includes(`src="${OBRAZEK.replace(/&/g, '&amp;')}" alt="Vlna-Hep Floxy"`));
  assert.match(html, /<strong[^>]*>106 Kč<\/strong> &amp; víc/);
  assert.match(html, /Vybrat odstín/);
  assert.match(textNaHtml(KARTA, { ...BRAND, slug: 'toneracek' }), /Zobrazit produkt/);
  assert.equal(textNaProstyText(KARTA, BRAND), 'Vlna-Hep Floxy\nBavlna, 106 Kč & víc\nhttps://dilnavlnenka.cz/produkty/vlna-hep-floxy');
});

test('karta bez mezer není tlačítko, neúplná karta zůstane textem', () => {
  assert.equal(bloky('[[produkt|Floxy||https://a.cz/x|https://a.cz/y.jpg]]')[0].druh, 'produkt');
  assert.equal(bloky('[[produkt|Jen název a kus textu]]')[0].druh, 'odstavec');
  assert.equal(bloky('[[Vybrat přízi|https://a.cz]]')[0].druh, 'tlacitko');
});

test('nebezpečná adresa a obrázek mimo https se do HTML nedostanou', () => {
  const html = textNaHtml('[[produkt|<b>X</b>|p|javascript:alert(1)|http://a.cz/"onerror=x.jpg]]', BRAND);
  assert.doesNotMatch(html, /javascript:|<img|<b>X/);
});

test('UTM jen na odkazy webu e-shopu, ne na obrázky, odhlášení, e-mail a cizí web', () => {
  const obsah = {
    predmet: 'P', nadpis: 'N', nadtitulek: '',
    text: `${KARTA}\n\n[jinam](https://example.org/a) a [vlastní](https://www.dilnavlnenka.cz/prize?utm_campaign=jezisek5&barva=modra#vyber)`,
  };
  const odhlasitUrl = 'https://dilnavlnenka.cz/odhlaseni?t=token';
  const vstup = { brand: BRAND, issuer: {}, obsah, proc: 'Proč.', odhlasitUrl };
  const { html, text } = oznacOdkazy({ html: obalkaRozesilky(vstup), text: prostyTextRozesilky(vstup) }, BRAND.url, KAMPAN);
  const znacky = 'utm_source=email&amp;utm_medium=email&amp;utm_campaign=loucime-se-s-floxy&amp;utm_content=rozesilka-abc123';
  assert.equal(html.split(`/produkty/vlna-hep-floxy?${znacky}"`).length - 1, 3);
  assert.ok(html.includes(`href="https://dilnavlnenka.cz/?${znacky}"`), 'logo v záhlaví');
  assert.ok(html.includes('utm_campaign=jezisek5&amp;barva=modra&amp;utm_source=email&amp;utm_medium=email&amp;utm_content=rozesilka-abc123#vyber'), 'vlastní kampaň zůstane');
  assert.ok(html.includes(`src="${OBRAZEK.replace(/&/g, '&amp;')}"`));
  assert.ok(html.includes(`href="${odhlasitUrl}"`));
  assert.ok(html.includes('href="https://example.org/a"') && html.includes('href="mailto:info@dilnavlnenka.cz"'));
  assert.ok(text.includes('vlna-hep-floxy?utm_source=email') && text.includes(odhlasitUrl));
});

test('název kampaně a značka testu', () => {
  assert.equal(nazevKampane('  Loučíme se s Re-cotton, Floxy a Sierrou! '), 'loucime-se-s-re-cotton-floxy-a-sierrou');
  assert.equal(nazevKampane('…'), 'rozesilka');
  assert.equal(kampanRozesilky({ predmet: 'x', public_id: 'abc' }, { test: true }).znacka, 'test-rozesilka-abc');
});
