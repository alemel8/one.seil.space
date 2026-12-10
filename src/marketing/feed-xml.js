/**
 * Čtení produktových feedů (Google/Meta RSS, Heureka, Zboží.cz) do
 * jednotného tvaru položky. Čisté funkce bez sítě a databáze.
 *
 * ## Proč vlastní čtení XML
 *
 * Feedy generují naše e-shopy samy a mají plochou stavbu: položka
 * (`<item>` v RSS, `<SHOPITEM>` u Heureky a Zboží) a v ní jednoduché
 * prvky s textem. Vnořené bloky (`g:shipping`, `DELIVERY`, `PARAM`) se
 * přeskakují. Na to stačí jeden průchod regulárním výrazem přes značky
 * se zásobníkem, který zároveň hlídá, že je XML správně uzavřené – nová
 * závislost by nic navíc nepřinesla. Neuzavřená nebo překřížená značka,
 * text s holým `<` nebo nic po kořeni je `FeedXmlError`: feed, který
 * nejde přečíst, nepřečtou ani Google a Heureka.
 *
 * ## Tvar položky
 *
 * `{ sku, nazev, popis, odkaz, obrazek, cena, mena, dostupnost, ean,
 *    bezIdentifikatoru, kategorie, skupina }`
 *
 * - `cena` je číslo s DPH (u Googlu akční `sale_price`, je-li platná),
 *   `null`, když chybí nebo nejde přečíst.
 * - `dostupnost`: `skladem` / `na_objednavku` / `predprodej` /
 *   `nedostupne` / `''` (neuvedeno).
 * - `bezIdentifikatoru`: Google `identifier_exists` = no – zboží bez EAN
 *   záměrně (kompatibilní tonery), chybějící EAN pak není chyba.
 */

export const KANALY_FEEDU = ['google', 'meta', 'heureka', 'zbozi'];

/** Formát feedu podle kanálu: RSS s prefixem g: nebo SHOPITEM srovnávačů. */
export const FORMAT_KANALU = { google: 'rss', meta: 'rss', heureka: 'shop', zbozi: 'shop' };

export class FeedXmlError extends Error {
  constructor(message) { super(message); this.name = 'FeedXmlError'; }
}

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Převede XML entity na znaky; neznámá pojmenovaná entita zůstane, jak je. */
export function dekodujEntity(text) {
  if (!text || !text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z]+);/g, (cela, kod) => {
    if (kod[0] === '#') {
      const cislo = kod[1] === 'x' || kod[1] === 'X' ? parseInt(kod.slice(2), 16) : parseInt(kod.slice(1), 10);
      // NUL do XML nepatří a Postgres ho v textu odmítne – entita zůstane, jak je.
      if (!Number.isFinite(cislo) || cislo < 1 || cislo > 0x10FFFF) return cela;
      try { return String.fromCodePoint(cislo); } catch { return cela; }
    }
    return ENTITY[kod] ?? cela;
  });
}

// Jedna značka nebo zvláštní blok. Skupiny: 1 CDATA, 2 „/“ zavírací,
// 3 název, 4 „/“ prázdného prvku. Atributy se jen přeskočí (hodnoty
// v uvozovkách smí obsahovat „>“).
const ZNACKA = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>|<(\/?)([A-Za-z_][\w.:-]*)(?:\s+[^\s=>\/]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*(\/?)>/g;

/** Místní název prvku malými písmeny: `g:ID` → `id`, `SHOPITEM` → `shopitem`. */
function mistniNazev(nazev) {
  const i = nazev.indexOf(':');
  return (i >= 0 ? nazev.slice(i + 1) : nazev).toLowerCase();
}

/** Řádek a sloupec znaku – jen do chybové hlášky. */
function pozice(xml, index) {
  const pred = xml.slice(0, index);
  const radek = (pred.match(/\n/g)?.length ?? 0) + 1;
  return `řádek ${radek}`;
}

/**
 * Projde XML a vrátí položky jako objekty `{ místníNázev: text }` (první
 * výskyt přímého potomka; vnořené bloky se vynechají) a počet položek.
 * `polozka` je místní název prvku položky (`item`, `shopitem`).
 */
export function prectiPolozky(xml, polozka) {
  if (typeof xml !== 'string' || !xml.trim()) throw new FeedXmlError('Feed je prázdný (žádné XML)');
  const zasobnik = [];
  const polozky = [];
  let aktualni = null;      // rozpracovaná položka
  let hloubkaPolozky = -1;  // hloubka zásobníku, na které položka začala
  let text = '';            // text přímého potomka položky
  let koren = false;
  let konecKorene = false;
  let posledni = 0;

  const textMezi = (od, do_) => {
    if (od >= do_) return;
    const kus = xml.slice(od, do_);
    if (kus.includes('<')) throw new FeedXmlError(`Neplatné XML: neuzavřená nebo poškozená značka (${pozice(xml, od + kus.indexOf('<'))})`);
    if (!zasobnik.length) {
      if (kus.trim()) throw new FeedXmlError(`Neplatné XML: text mimo kořenový prvek (${pozice(xml, od)})`);
      return;
    }
    if (aktualni && zasobnik.length === hloubkaPolozky + 2) text += dekodujEntity(kus);
  };

  ZNACKA.lastIndex = 0;
  let m;
  while ((m = ZNACKA.exec(xml)) !== null) {
    textMezi(posledni, m.index);
    posledni = ZNACKA.lastIndex;
    if (m[1] !== undefined) {  // CDATA
      if (!zasobnik.length) throw new FeedXmlError(`Neplatné XML: CDATA mimo kořenový prvek (${pozice(xml, m.index)})`);
      if (aktualni && zasobnik.length === hloubkaPolozky + 2) text += m[1];
      continue;
    }
    const nazev = m[3];
    if (!nazev) continue;  // komentář, deklarace, DOCTYPE
    const zaviraci = m[2] === '/';
    const prazdny = m[4] === '/';

    if (zaviraci) {
      const otevreny = zasobnik.pop();
      if (otevreny !== nazev) {
        const co = otevreny ? `zavírá <${otevreny}>` : 'nemá otevírací značku';
        throw new FeedXmlError(`Neplatné XML: </${nazev}> ${co} (${pozice(xml, m.index)})`);
      }
      if (aktualni && zasobnik.length === hloubkaPolozky + 1) {
        // Konec přímého potomka položky: první výskyt vyhrává.
        const klic = mistniNazev(nazev);
        if (!(klic in aktualni)) aktualni[klic] = text.trim();
        text = '';
      } else if (aktualni && zasobnik.length === hloubkaPolozky) {
        polozky.push(aktualni);
        aktualni = null;
        hloubkaPolozky = -1;
      }
      if (!zasobnik.length) konecKorene = true;
      continue;
    }

    if (konecKorene) throw new FeedXmlError(`Neplatné XML: další prvek po konci kořene (${pozice(xml, m.index)})`);
    if (!zasobnik.length) koren = true;
    if (prazdny) {
      if (aktualni && zasobnik.length === hloubkaPolozky + 1) {
        const klic = mistniNazev(nazev);
        if (!(klic in aktualni)) aktualni[klic] = '';
      } else if (!zasobnik.length) {
        konecKorene = true;  // <SHOP/> – prázdný kořen
      }
      continue;
    }
    if (!aktualni && mistniNazev(nazev) === polozka) {
      aktualni = {};
      hloubkaPolozky = zasobnik.length;
    }
    if (aktualni && zasobnik.length === hloubkaPolozky + 1) text = '';
    zasobnik.push(nazev);
  }
  textMezi(posledni, xml.length);
  if (!koren) throw new FeedXmlError('Neplatné XML: chybí kořenový prvek');
  if (zasobnik.length) throw new FeedXmlError(`Neplatné XML: neuzavřený prvek <${zasobnik[zasobnik.length - 1]}>`);
  return polozky;
}

/** Cena z feedu: „833.00 CZK“, „833,5“, „1 290 Kč“ → { cena, mena }; nečitelná → null. */
export function prectiCenu(hodnota) {
  const s = String(hodnota ?? '').replace(/ /g, ' ').trim();
  if (!s) return { cena: null, mena: '' };
  const m = s.match(/^([0-9][0-9 ]*(?:[.,][0-9]+)?)\s*([A-Za-zKč]{0,3})$/);
  if (!m) return { cena: null, mena: '' };
  const cena = Number(m[1].replace(/ /g, '').replace(',', '.'));
  const mena = (m[2] || '').toUpperCase().replace('KČ', 'CZK');
  return Number.isFinite(cena) ? { cena: Math.round(cena * 100) / 100, mena } : { cena: null, mena };
}

const DOSTUPNOST_GOOGLE = {
  in_stock: 'skladem', out_of_stock: 'nedostupne', preorder: 'predprodej', backorder: 'na_objednavku',
};

/** Dostupnost RSS (`in_stock`, starší `in stock`) → jednotný tvar. */
export function dostupnostRss(hodnota) {
  const s = String(hodnota ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  return DOSTUPNOST_GOOGLE[s] ?? (s ? 'nezname' : '');
}

/**
 * Heureka/Zboží `DELIVERY_DATE`: 0 = skladem, počet dní nebo datum = na
 * objednávku, prázdné = neuvedeno. Zboží.cz bere -1 jako „neznámé“ –
 * u nás to nikdo neposílá, ale čte se jako na objednávku, ne jako chyba.
 */
export function dostupnostSrovnavace(hodnota) {
  const s = String(hodnota ?? '').trim();
  if (!s) return '';
  if (/^0+$/.test(s)) return 'skladem';
  return 'na_objednavku';
}

/** `identifier_exists` = no/false → true (zboží bez EAN záměrně). */
function bezIdentifikatoru(hodnota) {
  const s = String(hodnota ?? '').trim().toLowerCase();
  return s === 'no' || s === 'false' || s === 'n';
}

function polozkaRss(p) {
  const zakladni = prectiCenu(p.price);
  const akcni = prectiCenu(p.sale_price);
  const cena = akcni.cena != null && akcni.cena > 0 ? akcni : zakladni;
  return {
    sku: p.id ?? '',
    nazev: p.title ?? '',
    popis: p.description ?? '',
    odkaz: p.link ?? '',
    obrazek: p.image_link ?? '',
    cena: cena.cena,
    mena: cena.mena,
    dostupnost: dostupnostRss(p.availability),
    ean: p.gtin ?? '',
    bezIdentifikatoru: bezIdentifikatoru(p.identifier_exists),
    kategorie: p.product_type || p.google_product_category || '',
    skupina: p.item_group_id ?? '',
  };
}

function polozkaSrovnavace(p) {
  const { cena, mena } = prectiCenu(p.price_vat);
  return {
    sku: p.item_id ?? '',
    nazev: p.productname || p.product || '',
    popis: p.description ?? '',
    odkaz: p.url ?? '',
    obrazek: p.imgurl ?? '',
    cena,
    mena: mena || 'CZK',
    dostupnost: dostupnostSrovnavace(p.delivery_date),
    ean: p.ean ?? '',
    bezIdentifikatoru: false,
    kategorie: p.categorytext ?? '',
    skupina: p.itemgroup_id ?? '',
  };
}

/**
 * Přečte feed kanálu do jednotných položek. Vyhodí FeedXmlError, když XML
 * nejde přečíst. Prázdný feed (0 položek) je platný výsledek – rozhodne
 * o něm volající.
 */
export function prectiFeed(xml, kanal) {
  const format = FORMAT_KANALU[kanal];
  if (!format) throw new Error(`Neznámý kanál feedu: ${kanal}`);
  if (format === 'rss') {
    let surove = prectiPolozky(xml, 'item');
    if (!surove.length) surove = prectiPolozky(xml, 'entry');  // Atom varianta Google feedu
    return surove.map(polozkaRss);
  }
  return prectiPolozky(xml, 'shopitem').map(polozkaSrovnavace);
}

/**
 * Dekóduje bajty feedu podle deklarace kódování (výchozí UTF-8). Starší
 * feedy srovnávačů bývaly ve windows-1250; TextDecoder ho v Node umí.
 */
export function dekodujFeed(bajty) {
  const buf = bajty instanceof Uint8Array ? bajty : new Uint8Array(bajty);
  const hlava = new TextDecoder('latin1').decode(buf.subarray(0, 200));
  const deklarace = hlava.match(/<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9_.-]+)["']/i);
  const kodovani = (deklarace?.[1] || 'utf-8').toLowerCase();
  try {
    return new TextDecoder(kodovani).decode(buf).replace(/^﻿/, '');
  } catch {
    throw new FeedXmlError(`Feed má nepodporované kódování „${deklarace?.[1]}“`);
  }
}
