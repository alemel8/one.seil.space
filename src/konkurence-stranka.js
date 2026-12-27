/**
 * Čtení cizího e-shopu pro ceny na trhu (src/konkurence.js), bez sítě
 * a databáze: pravidla robots.txt, adresy z mapy webu a produkt ze stránky.
 *
 * Cena, EAN a dostupnost se berou jen ze strojově označených dat (JSON-LD
 * Product, mikrodata itemprop, meta product:price:amount), nikdy odhadem
 * z textu. Stránka s víc různými cenami (varianty) cenu nemá: nevíme,
 * která patří našemu zboží.
 */

/** Naše jméno v robots.txt a v hlavičce User-Agent. */
export const ROBOT = 'price-check';

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–' };
export const dekoduj = (s) => String(s ?? '')
  .replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => (parseInt(h, 16) <= 0x10ffff ? String.fromCodePoint(parseInt(h, 16)) : m))
  .replace(/&#(\d{1,7});/g, (m, d) => (Number(d) <= 0x10ffff ? String.fromCodePoint(Number(d)) : m))
  .replace(/&([a-z]+);/gi, (m, n) => ENTITY[n.toLowerCase()] ?? m);
const cisty = (s) => dekoduj(String(s ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/* ── robots.txt ─────────────────────────────────────────────── */

/**
 * { smi(url), prodleva (s), mapy[] }. Platí skupina pro ROBOT, jinak „*“;
 * rozhoduje nejdelší shoda, při stejné délce povolení.
 */
export function ctiRobots(text) {
  const skupiny = [];
  const mapy = [];
  let s = null;
  let agenti = false;
  for (const radek of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*([a-z-]+)\s*:\s*(.*)$/i.exec(radek.replace(/#.*$/, ''));
    if (!m) continue;
    const klic = m[1].toLowerCase();
    const h = m[2].trim();
    if (klic === 'sitemap') { mapy.push(h); continue; }
    if (klic === 'user-agent') {
      if (!agenti) skupiny.push(s = { agenti: [], pravidla: [], prodleva: 0 });
      s.agenti.push(h.toLowerCase());
      agenti = true;
      continue;
    }
    agenti = false;
    if (!s) continue;
    if ((klic === 'allow' || klic === 'disallow') && h) s.pravidla.push({ smi: klic === 'allow', vzor: h, re: vzorCesty(h) });
    if (klic === 'crawl-delay') s.prodleva = Math.max(0, Number(h) || 0);
  }
  const moje = skupiny.filter((x) => x.agenti.includes(ROBOT));
  const plati = moje.length ? moje : skupiny.filter((x) => x.agenti.includes('*'));
  const pravidla = plati.flatMap((x) => x.pravidla).sort((a, b) => b.vzor.length - a.vzor.length || Number(b.smi) - Number(a.smi));
  return {
    mapy,
    prodleva: Math.max(0, ...plati.map((x) => x.prodleva)),
    smi(url) {
      const u = new URL(url);
      const cesta = u.pathname + u.search;
      return pravidla.find((p) => p.re.test(cesta))?.smi ?? true;
    },
  };
}

function vzorCesty(vzor) {
  const konec = vzor.endsWith('$');
  const telo = (konec ? vzor.slice(0, -1) : vzor).replace(/\*+/g, '*')
    .split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${telo}${konec ? '$' : ''}`);
}

/* ── Mapa webu ──────────────────────────────────────────────── */

/** { index, adresy }: index = mapa odkazuje na další mapy. */
export function ctiMapu(xml) {
  const adresy = [];
  for (const m of String(xml).matchAll(/<loc>([^<]*(?:<!\[CDATA\[[^\]]*\]\]>)?[^<]*)<\/loc>/g)) {
    adresy.push(dekoduj(m[1].replace(/<!\[CDATA\[|\]\]>/g, '')).trim());
  }
  return { index: /<sitemapindex[\s>]/.test(xml), adresy };
}

/** Doména bez www, nebo null u nesmyslné adresy. */
export function domenaAdresy(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}

/** Doména zadaná člověkem (i celá adresa); jen veřejné jméno, ne IP ani místní síť. */
export function ocistiDomenu(vstup) {
  const s = String(vstup ?? '').trim().toLowerCase();
  if (!s || s.length > 300) return null;
  const d = domenaAdresy(/^https?:\/\//.test(s) ? s : `https://${s}`);
  return d && d.length <= 100 && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(d) && !/\.(local|localhost|internal|lan|home|arpa)$/.test(d) ? d : null;
}

/* ── Produktová stránka ─────────────────────────────────────── */

function jsonLd(html) {
  const nalezene = [];
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data;
    try { data = JSON.parse(m[1].trim()); } catch { continue; }
    const fronta = [data];
    while (fronta.length && nalezene.length < 50) {
      const x = fronta.shift();
      if (Array.isArray(x)) fronta.push(...x);
      else if (x && typeof x === 'object') {
        if ([].concat(x['@type'] ?? []).includes('Product')) nalezene.push(x);
        else fronta.push(...Object.values(x).filter((v) => v && typeof v === 'object'));
      }
    }
  }
  return nalezene;
}

const cislo = (v) => {
  const n = Number(String(v ?? '').replace(/[\s\u00a0]/g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 && n < 1e7 ? Math.round(n * 100) / 100 : null;
};
const jednaCena = (ceny) => {
  const ruzne = [...new Set(ceny.filter((c) => c !== null))];
  return ruzne.length === 1 ? ruzne[0] : null;
};
const eanZ = (v) => {
  const s = String(v ?? '').replace(/\D/g, '').replace(/^0+(?=\d{12}$)/, '');
  return /^\d{8,14}$/.test(s) ? s : '';
};
const dostupnost = (v) => {
  const s = String(v ?? '');
  if (!s) return null;
  return /InStock|LimitedAvailability|OnlineOnly/i.test(s);
};

function cenaNabidky(o) {
  const spec = [].concat(o.priceSpecification ?? [])[0];
  if (![o.priceCurrency, spec?.priceCurrency].includes('CZK')) return null;
  if (/false/i.test(String(spec?.valueAddedTaxIncluded ?? ''))) return null;
  return cislo(o.price ?? spec?.price);
}

/** Obsah atributu `atribut` u značky, která nese `itemprop="<jmeno>"`. */
function mikrodata(html, jmeno) {
  return [...html.matchAll(new RegExp(`<[a-z]+\\s[^<>]*itemprop="${jmeno}"[^<>]*>`, 'gi'))]
    .map((m) => /(?:content|href)="([^"]*)"/i.exec(m[0])?.[1]).filter((x) => x !== undefined).map(dekoduj);
}

/**
 * Produkt ze stránky: { nazev, znacka, ean, cena (Kč s DPH, null = neznámá),
 * skladem (null = neuvádí) }, nebo null, když stránka produkt není.
 */
export function ctiProdukt(html) {
  const h1 = cisty(/<h1[^>]*>([\s\S]{0,2000}?)<\/h1>/i.exec(html)?.[1]);
  const produkty = jsonLd(html);
  // Víc produktů v JSON-LD = výpis kategorie.
  if (produkty.length === 1) {
    const p = produkty[0];
    const nabidky = [].concat(p.offers ?? []).filter((o) => o && typeof o === 'object');
    const cena = jednaCena(nabidky.map(cenaNabidky));
    if (cena !== null) {
      return {
        nazev: cisty(p.name) || h1,
        znacka: cisty(typeof p.brand === 'object' ? p.brand?.name : p.brand),
        ean: eanZ(p.gtin13 ?? p.gtin ?? p.gtin14 ?? p.gtin12 ?? p.gtin8),
        cena,
        skladem: dostupnost(nabidky[0].availability),
      };
    }
  }
  const mena = mikrodata(html, 'priceCurrency')[0];
  const meta = (jmeno) => new RegExp(`<meta[^>]*property="${jmeno}"[^>]*content="([^"]*)"`, 'i').exec(html)?.[1];
  const zMikrodat = mena === 'CZK' ? mikrodata(html, 'price').map(cislo) : [];
  const cena = zMikrodat.length ? jednaCena(zMikrodat) : meta('product:price:currency') === 'CZK' ? cislo(meta('product:price:amount')) : null;
  if (cena === null || !h1) return null;
  const brand = /itemprop="brand"[\s\S]{0,300}?itemprop="name"[^>]*content="([^"]*)"/i.exec(html)?.[1];
  return { nazev: h1, znacka: cisty(brand), ean: eanZ(mikrodata(html, 'gtin13')[0]), cena, skladem: dostupnost(mikrodata(html, 'availability')[0]) };
}
