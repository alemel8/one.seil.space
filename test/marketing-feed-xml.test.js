// Čtení produktových feedů (src/marketing/feed-xml.js): RSS Googlu a Mety,
// SHOPITEM Heureky a Zboží, entity a CDATA, vnořené bloky, kódování
// a odmítnutí poškozeného XML. Čisté funkce, bez databáze.
//
//   node --test test/marketing-feed-xml.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FeedXmlError, dekodujEntity, dekodujFeed, dostupnostRss, dostupnostSrovnavace, prectiCenu, prectiFeed, prectiPolozky,
} from '../src/marketing/feed-xml.js';

const RSS = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
<channel>
  <title>Toneráček.cz</title>
  <link>https://toneracek.cz</link>
  <item>
    <g:id>T06234</g:id>
    <g:title>Toner pro HP &amp; Canon, „Premium“</g:title>
    <g:description><![CDATA[Popis s <b>HTML</b> & ampersandem]]></g:description>
    <g:link>https://toneracek.cz/produkty/T06234</g:link>
    <g:image_link>https://toneracek.cz/img/a.jpg</g:image_link>
    <g:availability>in_stock</g:availability>
    <g:price>833.00 CZK</g:price>
    <g:identifier_exists>no</g:identifier_exists>
    <g:product_type>Tonery &gt; HP</g:product_type>
    <g:shipping>
      <g:country>CZ</g:country>
      <g:price>79.00 CZK</g:price>
    </g:shipping>
  </item>
  <item>
    <g:id>VH-1</g:id>
    <g:item_group_id>molise</g:item_group_id>
    <title>Molise</title>
    <link>https://dilnavlnenka.cz/produkty/molise</link>
    <g:image_link/>
    <g:availability>out of stock</g:availability>
    <g:price>199,00 CZK</g:price>
    <g:sale_price>159.00 CZK</g:sale_price>
    <g:gtin>8595724304395</g:gtin>
    <g:google_product_category>2669</g:google_product_category>
  </item>
</channel>
</rss>`;

const HEUREKA = `<?xml version="1.0" encoding="utf-8"?>
<SHOP>
  <SHOPITEM>
  <ITEM_ID>T06234</ITEM_ID>
  <PRODUCTNAME>Toneráček Premium HP Q6003A</PRODUCTNAME>
  <DESCRIPTION>Popis</DESCRIPTION>
  <URL>https://toneracek.cz/produkty/T06234?utm_source=heureka.cz&amp;utm_medium=cpc</URL>
  <IMGURL>https://toneracek.cz/img/a.jpg</IMGURL>
  <PRICE_VAT>833.00</PRICE_VAT>
  <CATEGORYTEXT>Heureka.cz | Elektronika | Náplně</CATEGORYTEXT>
  <DELIVERY_DATE>0</DELIVERY_DATE>
    <DELIVERY>
      <DELIVERY_ID>ZASILKOVNA</DELIVERY_ID>
      <DELIVERY_PRICE>79</DELIVERY_PRICE>
    </DELIVERY>
    <PARAM>
      <PARAM_NAME>Barva</PARAM_NAME>
      <VAL>Purpurová</VAL>
    </PARAM>
  </SHOPITEM>
  <SHOPITEM>
  <ITEM_ID>T1</ITEM_ID>
  <PRODUCT>Jen PRODUCT</PRODUCT>
  <PRICE_VAT>1 290,50</PRICE_VAT>
  <DELIVERY_DATE>3</DELIVERY_DATE>
  <EAN>1234567890123</EAN>
  </SHOPITEM>
</SHOP>`;

test('RSS: pole položky, entity, CDATA a dostupnost', () => {
  const [a, b] = prectiFeed(RSS, 'google');
  assert.equal(a.sku, 'T06234');
  assert.equal(a.nazev, 'Toner pro HP & Canon, „Premium“');
  assert.equal(a.popis, 'Popis s <b>HTML</b> & ampersandem');
  assert.equal(a.odkaz, 'https://toneracek.cz/produkty/T06234');
  assert.equal(a.cena, 833);
  assert.equal(a.mena, 'CZK');
  assert.equal(a.dostupnost, 'skladem');
  assert.equal(a.bezIdentifikatoru, true);
  assert.equal(a.kategorie, 'Tonery > HP');
  assert.equal(b.dostupnost, 'nedostupne', 'starší zápis „out of stock“ s mezerou');
  assert.equal(b.ean, '8595724304395');
  assert.equal(b.skupina, 'molise');
  assert.equal(b.obrazek, '', 'prázdný prvek <g:image_link/>');
  assert.equal(b.kategorie, '2669', 'bez product_type kategorie Googlu');
  assert.equal(b.nazev, 'Molise', 'RSS prvek bez prefixu g:');
});

test('RSS: cena dopravy ve vnořeném g:shipping nepřepíše cenu položky', () => {
  const [a] = prectiFeed(RSS, 'google');
  assert.equal(a.cena, 833);
});

test('RSS: platná akční cena má přednost před základní', () => {
  const [, b] = prectiFeed(RSS, 'meta');
  assert.equal(b.cena, 159);
});

test('Heureka a Zboží: SHOPITEM, vnořené DELIVERY a PARAM se přeskočí', () => {
  const [a, b] = prectiFeed(HEUREKA, 'heureka');
  assert.equal(a.sku, 'T06234');
  assert.equal(a.nazev, 'Toneráček Premium HP Q6003A');
  assert.equal(a.odkaz, 'https://toneracek.cz/produkty/T06234?utm_source=heureka.cz&utm_medium=cpc');
  assert.equal(a.cena, 833);
  assert.equal(a.dostupnost, 'skladem');
  assert.equal(a.kategorie, 'Heureka.cz | Elektronika | Náplně');
  assert.equal(a.ean, '');
  assert.equal(b.nazev, 'Jen PRODUCT', 'bez PRODUCTNAME se bere PRODUCT');
  assert.equal(b.cena, 1290.5);
  assert.equal(b.dostupnost, 'na_objednavku');
  assert.equal(b.ean, '1234567890123');
  assert.equal(prectiFeed(HEUREKA.replace('<SHOP>', '<SHOP xmlns="http://www.zbozi.cz/ns/offer/1.0">'), 'zbozi').length, 2);
});

test('Atom feed Googlu (entry místo item)', () => {
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:g="http://base.google.com/ns/1.0">
    <entry><g:id>A1</g:id><g:title>X</g:title><g:price>10 CZK</g:price></entry></feed>`;
  const [a] = prectiFeed(atom, 'google');
  assert.equal(a.sku, 'A1');
  assert.equal(a.cena, 10);
});

test('prázdný feed je platný výsledek, prázdné XML ne', () => {
  assert.deepEqual(prectiFeed('<?xml version="1.0"?><SHOP></SHOP>', 'heureka'), []);
  assert.deepEqual(prectiFeed('<SHOP/>', 'zbozi'), []);
  assert.throws(() => prectiFeed('', 'google'), FeedXmlError);
  assert.throws(() => prectiFeed('   ', 'google'), FeedXmlError);
});

test('poškozené XML vyhodí FeedXmlError', () => {
  const spatne = [
    '<SHOP><SHOPITEM><ITEM_ID>1</ITEM_ID></SHOP>',                     // překřížené značky
    '<SHOP><SHOPITEM><ITEM_ID>1</ITEM_ID></SHOPITEM>',                 // neuzavřený kořen
    '<SHOP><SHOPITEM><ITEM_ID>1 < 2</ITEM_ID></SHOPITEM></SHOP>',     // holé „<“ v textu
    '<SHOP></SHOP><SHOP></SHOP>',                                      // dva kořeny
    'text<SHOP></SHOP>',                                               // text před kořenem
    '<html><body>502 Bad Gateway',                                     // useknutá chybová stránka
  ];
  for (const xml of spatne) assert.throws(() => prectiFeed(xml, 'heureka'), FeedXmlError, xml);
});

test('první výskyt přímého potomka vyhrává, vnořený stejnojmenný prvek se nepočítá', () => {
  const [p] = prectiPolozky('<r><item><id>1</id><id>2</id><x><title>vnořený</title></x><title>přímý</title></item></r>', 'item');
  assert.equal(p.id, '1');
  assert.equal(p.title, 'přímý');
});

test('entity: číselné, pojmenované, neznámé zůstanou', () => {
  assert.equal(dekodujEntity('&#269;&#x161; &lt;&gt; &quot;&apos; &nbsp;'), 'čš <> "\' &nbsp;');
  assert.equal(dekodujEntity('bez entit'), 'bez entit');
  assert.equal(dekodujEntity('a&#0;b'), 'a&#0;b', 'NUL se nedekóduje');
});

test('cena: tečka, čárka, mezery, měna, nečitelná', () => {
  assert.deepEqual(prectiCenu('833.00 CZK'), { cena: 833, mena: 'CZK' });
  assert.deepEqual(prectiCenu('1 290,5'), { cena: 1290.5, mena: '' });
  assert.deepEqual(prectiCenu('99 Kč'), { cena: 99, mena: 'CZK' });
  assert.deepEqual(prectiCenu('12.5 EUR'), { cena: 12.5, mena: 'EUR' });
  assert.equal(prectiCenu('zdarma').cena, null);
  assert.equal(prectiCenu('').cena, null);
});

test('dostupnost: Google a srovnávače', () => {
  assert.equal(dostupnostRss('in_stock'), 'skladem');
  assert.equal(dostupnostRss('backorder'), 'na_objednavku');
  assert.equal(dostupnostRss('preorder'), 'predprodej');
  assert.equal(dostupnostRss(''), '');
  assert.equal(dostupnostRss('limited'), 'nezname');
  assert.equal(dostupnostSrovnavace('0'), 'skladem');
  assert.equal(dostupnostSrovnavace('7'), 'na_objednavku');
  assert.equal(dostupnostSrovnavace('2026-12-24'), 'na_objednavku');
  assert.equal(dostupnostSrovnavace(''), '');
});

test('kódování: UTF-8 s BOM i windows-1250 podle deklarace', () => {
  const utf = new TextEncoder().encode('﻿<SHOP><SHOPITEM><ITEM_ID>Ž1</ITEM_ID></SHOPITEM></SHOP>');
  assert.equal(prectiFeed(dekodujFeed(utf), 'heureka')[0].sku, 'Ž1');
  // „Příze“ ve windows-1250: P=0x50 ř=0xF8 í=0xED z=0x7A e=0x65
  const hlava = new TextEncoder().encode('<?xml version="1.0" encoding="windows-1250"?><SHOP><SHOPITEM><PRODUCTNAME>');
  const telo = new Uint8Array([0x50, 0xF8, 0xED, 0x7A, 0x65]);
  const pata = new TextEncoder().encode('</PRODUCTNAME></SHOPITEM></SHOP>');
  const bajty = new Uint8Array([...hlava, ...telo, ...pata]);
  assert.equal(prectiFeed(dekodujFeed(bajty), 'heureka')[0].nazev, 'Příze');
  assert.throws(() => dekodujFeed(new TextEncoder().encode('<?xml version="1.0" encoding="x-nesmysl"?><a/>')), FeedXmlError);
});

test('velký feed se přečte rychle (2 000 položek)', () => {
  const polozky = Array.from({ length: 2000 }, (_, i) => `<item><g:id>S${i}</g:id><g:title>Název ${i}</g:title><g:price>${i + 1}.00 CZK</g:price><g:shipping><g:price>79 CZK</g:price></g:shipping></item>`);
  const xml = `<rss xmlns:g="x"><channel>${polozky.join('\n')}</channel></rss>`;
  const t = Date.now();
  const vysledek = prectiFeed(xml, 'google');
  assert.equal(vysledek.length, 2000);
  assert.equal(vysledek[1999].cena, 2000);
  assert.ok(Date.now() - t < 2000, 'pod 2 s');
});
