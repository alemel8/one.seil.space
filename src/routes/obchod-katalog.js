// Obchod → Katalog (právo obchod.katalog): katalog e-shopů v One SEILu
// (migrace 070). Seznam produktů se záložkami a náhledem fotky, kolekce,
// karta produktu se záložkami (Základ, Parametry a obsah, Fotky, Zveřejnění
// a sklad, Historie) v režimu úprav, zveřejnění s kontrolním seznamem,
// skrytí, smazání konceptu a ruční vyřešení problémů katalogu.
//
// Adresa produktu a kolekce nese veřejné ID (public_id, migrace 081), ne
// pořadové číslo: /obchod/katalog/<32 hex>. Stará číselná adresa GET
// přesměruje, POST ze staré otevřené stránky projde.
//
// Pravidla zápisu (src/katalog.js):
//  - každý zápis je jedna transakce s limityTransakce();
//  - pořadí zámků: řádek shop_katalog (zamkniKatalog) → produkt nebo
//    kolekce → jejich řádky; dvě založení tak nedostanou stejné SKU;
//  - každá změna ve stejné transakci zvýší verzi katalogu (ETag pro web);
//  - v transakci se nevolá push, fetch ani nic mimo `tx`.
//
// Strážce rout (src/server.js) pustí /obchod/katalog* jen s právem
// obchod.katalog, a to dřív než preHandler níž: kdo právo nemá, z 404
// nepozná, který produkt existuje. Založit katalog pro e-shop smí jen
// správce a Toneráček ho nedostane (má vlastní /api/toneracek). Žádná
// routa tu není pod /api (test/routy-api-eshopu.test.js). Cesty rout jsou
// zapsané doslova: strážce i test katalogu přístupů je hledají v registracích.

import { getDb } from '../db.js';
import { ACCESS_SECTIONS, visibleItems } from '../access.js';
import { rezimUprav } from '../upravy.js';
import { parametr } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import { radek, text as viceRadku } from '../poptavky.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { vidiEshop } from '../rozsah-eshopu.js';
import { jeVerejneId, dotazAdresy } from '../verejne-id.js';
import {
  jeSku, jeSlug, limityTransakce, zamkniKatalog, zvysVerziKatalogu,
  navrhSku, navrhSlug, predponaSku, volnaVarianta, cenaZFormulare,
  stavProduktu, POPISY_STAVU_PRODUKTU, kontrolniSeznam, VYCHOZI_PARAMETRY,
} from '../katalog.js';
import {
  DRUHY_FOTEK, MAX_FOTEK_PRODUKTU, MAX_BAJTU_FOTKY, pridejFotku, smazFotku, posliFotku,
  souboryProduktu, uklidSouboryPoSmazani,
} from '../katalog-fotky.js';
import { stavKaret } from '../sklad.js';
import { eshopySortimentu } from '../sortiment-sprava.js';

const CESTA = '/obchod/katalog';
const OBCHOD_CSS = '<link rel="stylesheet" href="/static/css/obchod.css">';
const OBCHOD_JS = '<script src="/static/js/obchod.js" defer></script>';

/** Toneráček jede přes /api/toneracek; katalog v One SEILu nedostane (src/routes/settings.js). */
const ESHOP_S_VLASTNIM_API = 'toneracek';

/** Problémy, které hlásí katalog (ostatní druhy patří skladu). */
export const DRUHY_PROBLEMU_KATALOGU = Object.freeze(['objednavka-mimo-pokladnu', 'soucet-nesouhlasi']);

const ZALOZKY = Object.freeze([['vse', 'Všechny'], ['zverejnene', 'Zveřejněné'], ['koncepty', 'Koncepty'], ['problemy', 'Problémy']]);

/** Záložky karty produktu; první se otevře bez ?tab. */
const ZALOZKY_PRODUKTU = Object.freeze([
  ['zaklad', 'Základ'], ['parametry', 'Parametry a obsah'], ['fotky', 'Fotky'],
  ['zverejneni', 'Zveřejnění a sklad'], ['historie', 'Historie'],
]);

/**
 * Části karty, které ukládá formulář záložky (skryté pole `cast`): každá
 * záložka zapisuje jen své sloupce. Bez `cast` (starší stránka) se ukládá
 * všechno naráz jako dřív.
 */
export const CASTI_PRODUKTU = Object.freeze(['zaklad', 'parametry', 'fotky']);

const MAX_PARAMETRU = 30;
const MAX_OBSAHU = 30;
/** Nejvyšší index řádku z formuláře; víc řádků editor nevykreslí. */
const MAX_INDEXU = 99;

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = Object.freeze({
  __proto__: null,
  eshop: 'Vyberte e-shop, který má katalog.',
  nazev: 'Vyplňte název.',
  dlouhe: 'Některý údaj je příliš dlouhý.',
  cena: 'Cena musí být celé číslo v korunách s DPH, od 1 do 10 000 000 Kč.',
  kolekce: 'Vybraná kolekce už není, nebo patří jinému e-shopu.',
  sku: 'Kód produktu (SKU) smí mít jen velká písmena bez diakritiky, číslice a pomlčky, 2 až 40 znaků. DOPRAVA, DOBIRKA, SLEVA-REG a PRACE jsou vyhrazené.',
  slug: 'Adresa smí mít jen malá písmena bez diakritiky, číslice a pomlčky mezi slovy.',
  skuObsazene: 'Tento kód produktu (SKU) už v katalogu e-shopu je.',
  slugObsazeny: 'Tuto adresu už má jiný produkt e-shopu.',
  slugKolekce: 'Tuto adresu už má jiná kolekce e-shopu.',
  zamceno: 'Kód a adresa se po prvním zveřejnění nemění: web, objednávky i sklad se na ně odkazují.',
  skuVazba: 'Produkt se vede skladem pod tímto kódem. Než kód změníte, zrušte „Vést skladem“.',
  poradi: 'Pořadí musí být celé číslo.',
  parametr: 'Parametr s hodnotou musí mít název (nejvýš 60 znaků), hodnota může mít nejvýš 500 znaků.',
  obsah: 'Řádek obsahu sady potřebuje název nože. Délka je v cm (např. 21 nebo 16,5), počet je celé číslo od 1 do 99.',
  radku: `Produkt může mít nejvýš ${MAX_PARAMETRU} parametrů a ${MAX_OBSAHU} řádků obsahu sady.`,
  bezCeny: 'Zveřejněný produkt musí mít cenu. Když ho nechcete prodávat, skryjte ho.',
  nelzeZverejnit: 'Produkt zatím nejde zveřejnit: nejsou splněné všechny body kontrolního seznamu.',
  zverejnenyNelzeSmazat: 'Produkt, který už byl zveřejněný, nejde smazat: mohou na něj odkazovat objednávky a vyhledávače. Skryjte ho.',
  vazbaNelzeSmazat: 'Produkt se vede skladem. Nejdřív zrušte „Vést skladem“.',
  kolekceNeprazdna: 'Kolekci s produkty nejde smazat. Produkty nejdřív přesuňte do jiné kolekce.',
  spravce: 'Katalog pro e-shop zakládá jen správce.',
  toneracek: 'Toneráček má vlastní napojení, katalog v One SEILu nedostane.',
  sortiment: 'E-shop má sortiment převzatý z Airtable, spravuje se na vlastní stránce katalogu.',
  problem: 'Problém už je vyřešený, nebo neexistuje.',
  fotka: 'Popisek fotky může mít nejvýš 200 znaků, druh vyberte ze seznamu a pořadí je celé číslo.',
  // Nahrání fotek (src/katalog-fotky.js)
  soubor: 'Vyberte aspoň jednu fotku.',
  typ: 'Fotka musí být JPEG, PNG nebo WebP.',
  mala: 'Fotka je příliš malá: kratší strana musí mít aspoň 800 px.',
  velka: 'Fotka je příliš velká: nejvýš 20 MB a 40 megapixelů.',
  poskozena: 'Soubor se nepodařilo přečíst jako obrázek.',
  duplicita: 'Tahle fotka už u produktu je.',
  fotek: `Produkt může mít nejvýš ${MAX_FOTEK_PRODUKTU} fotek.`,
  'sharp-chybi': 'Fotky teď nejde zpracovat: na serveru chybí knihovna pro obrázky. Dejte vědět správci.',
  smazaniFotky: 'Fotka už u produktu není.',
  // Vést skladem (sklad_vazby, migrace 071)
  skladPravo: 'Vést produkt skladem smí jen ten, kdo má právo Obchod → Sklad.',
  skladKod: 'Kód produktu nejde použít jako kód skladové karty (musí začínat písmenem nebo číslicí).',
  skladPohyby: 'Skladová karta produktu už má pohyby nebo rezervace objednávek. Vést skladem už nejde zrušit; když produkt nechcete prodávat, skryjte ho.',
  skladOstry: 'Sklad e-shopu je v ostrém provozu a produkt je zveřejněný: bez skladu by ho web prodával naslepo. Nejdřív ho skryjte.',
});

const ULOZENO = Object.freeze({
  __proto__: null,
  1: 'Uloženo',
  zalozen: 'Produkt založen. Doplňte popis, parametry, obsah sady a fotky, pak ho zveřejněte.',
  zverejnen: 'Produkt je zveřejněný. Web ho ukáže, až si příště načte katalog.',
  skryt: 'Produkt je skrytý. Web ho přestane ukazovat, až si příště načte katalog.',
  smazan: 'Koncept produktu smazán.',
  katalog: 'Katalog e-shopu založen. Je zatím vypnutý, web ho uvidí až po zapnutí v Obchod → Nastavení.',
  kolekce: 'Kolekce uložena.',
  kolekceZalozena: 'Kolekce založena.',
  kolekceSmazana: 'Kolekce smazána.',
  problem: 'Problém označen jako vyřešený.',
  fotky: 'Fotky nahrány. Doplňte jim tužkou popisky, bez nich produkt nejde zveřejnit.',
  fotkaSmazana: 'Fotka smazána. Z webu zmizí do 24 hodin.',
  skladem: 'Produkt se vede skladem. Zásobu naskladníte příjmem v Obchod → Sklad.',
  sklademExistujici: 'Produkt se vede skladem na existující kartě se stejným kódem; zásobu sdílí s ní.',
  bezSkladu: 'Produkt se už skladem nevede.',
});

/** Celé kladné číslo z adresy nebo formuláře, jinak null. */
function celeCislo(hodnota) {
  const s = parametr(hodnota);
  return /^\d{1,9}$/.test(s) && Number(s) > 0 ? Number(s) : null;
}

/** Pořadí z formuláře: prázdné = 0, jinak celé číslo; NaN = chyba. */
function poradiZFormulare(hodnota) {
  const s = parametr(hodnota);
  if (s === '') return 0;
  return /^-?\d{1,6}$/.test(s) ? Number(s) : NaN;
}

const zaskrtnuto = (hodnota) => ['1', 'on', 'true'].includes(parametr(hodnota));

/** Indexy řádků editoru (parametr_3_nazev → 3), seřazené, nejvýš MAX_INDEXU. */
function indexyRadku(b, predpona) {
  const vzor = new RegExp(`^${predpona}_(\\d{1,3})_`);
  const indexy = new Set();
  for (const k of Object.keys(b)) {
    const m = vzor.exec(k);
    if (m) indexy.add(Number(m[1]));
  }
  return [...indexy].sort((a, c) => a - c);
}

/**
 * Formulář karty produktu → data, nebo { chyba }. `casti` říká, které části
 * formulář posílá (CASTI_PRODUKTU): co v nich není, se vůbec nečte a zůstane
 * beze změny. SKU a adresu formulář posílá jen u nikdy nezveřejněného
 * produktu; chybějící pole = beze změny.
 */
export function formularProduktu(b, casti = CASTI_PRODUKTU) {
  const v = {};
  if (casti.includes('zaklad')) {
    const z = zakladZFormulare(b);
    if (z.chyba) return z;
    Object.assign(v, z);
  }
  if (casti.includes('parametry')) {
    const r = radkyZFormulare(b);
    if (r.chyba) return r;
    Object.assign(v, r);
  }
  if (casti.includes('fotky')) {
    const f = fotkyZFormulare(b);
    if (f.chyba) return f;
    Object.assign(v, f);
  }
  return v;
}

/** Záložka Základ: název, popisy, cena, kolekce, pořadí, SKU a adresa. */
function zakladZFormulare(b) {
  const nazev = radek(b.nazev);
  if (!nazev) return { chyba: 'nazev' };
  const nazevNaDoklad = radek(b.nazev_na_doklad);
  const kratkyPopis = radek(b.kratky_popis);
  const popis = viceRadku(b.popis);
  if (nazev.length > 120 || nazevNaDoklad.length > 200 || kratkyPopis.length > 300 || popis.length > 20000) return { chyba: 'dlouhe' };

  const c = cenaZFormulare(b.cena);
  if (c.chyba) return { chyba: c.chyba };

  const kolekceText = parametr(b.kolekce);
  const kolekceId = kolekceText ? celeCislo(kolekceText) : null;
  if (kolekceText && !kolekceId) return { chyba: 'kolekce' };

  const poradi = poradiZFormulare(b.poradi);
  if (Number.isNaN(poradi)) return { chyba: 'poradi' };

  let sku;
  if (b.sku !== undefined) {
    sku = parametr(b.sku).toUpperCase();
    if (!jeSku(sku)) return { chyba: 'sku' };
  }
  let slug;
  if (b.slug !== undefined) {
    slug = parametr(b.slug).toLowerCase();
    if (!jeSlug(slug)) return { chyba: 'slug' };
  }
  return { nazev, nazevNaDoklad, kratkyPopis, popis, cena: c.cena, kolekceId, poradi, sku, slug };
}

/** Záložka Parametry a obsah: řádky parametrů a obsahu sady. */
function radkyZFormulare(b) {
  const ip = indexyRadku(b, 'parametr');
  const io = indexyRadku(b, 'obsah');
  if (ip.some((i) => i > MAX_INDEXU) || io.some((i) => i > MAX_INDEXU)) return { chyba: 'radku' };

  // Parametr bez hodnoty se neukládá: editor u nového produktu předvyplní
  // jen názvy a nevyplněné řádky mají zmizet.
  const parametry = [];
  for (const i of ip) {
    const n = radek(b[`parametr_${i}_nazev`]);
    const h = radek(b[`parametr_${i}_hodnota`]);
    if (!h) continue;
    if (!n || n.length > 60 || h.length > 500) return { chyba: 'parametr' };
    parametry.push({ nazev: n, hodnota: h });
  }

  const obsah = [];
  for (const i of io) {
    const n = radek(b[`obsah_${i}_nazev`]);
    const d = parametr(b[`obsah_${i}_delka`]).replace(',', '.');
    const p = parametr(b[`obsah_${i}_pocet`]);
    if (!n && !d && !p) continue;
    if (!n || n.length > 120) return { chyba: 'obsah' };
    let delka = null;
    if (d) {
      if (!/^\d{1,3}(\.\d)?$/.test(d) || Number(d) <= 0) return { chyba: 'obsah' };
      delka = d;
    }
    let pocet = 1;
    if (p) {
      if (!/^\d{1,2}$/.test(p) || Number(p) < 1) return { chyba: 'obsah' };
      pocet = Number(p);
    }
    obsah.push({ nazev: n, delka_cm: delka, pocet });
  }
  if (parametry.length > MAX_PARAMETRU || obsah.length > MAX_OBSAHU) return { chyba: 'radku' };
  return { parametry, obsah };
}

/** Záložka Fotky: popisek, druh a pořadí fotek (fotka_<id>_popisek); id ověří routa proti produktu. */
function fotkyZFormulare(b) {
  const fotky = [];
  for (const k of Object.keys(b)) {
    const m = /^fotka_(\d{1,9})_popisek$/.exec(k);
    if (!m) continue;
    const id = Number(m[1]);
    const popisek = radek(b[k]);
    const druh = parametr(b[`fotka_${id}_druh`]) || 'sada';
    const poradiFotky = poradiZFormulare(b[`fotka_${id}_poradi`]);
    if (popisek.length > 200 || !(druh in DRUHY_FOTEK) || Number.isNaN(poradiFotky)) return { chyba: 'fotka' };
    fotky.push({ id, popisek, druh, poradi: poradiFotky });
  }
  if (fotky.length > MAX_FOTEK_PRODUKTU) return { chyba: 'fotka' };
  return { fotky };
}

/** Formulář kolekce → data, nebo { chyba }. Prázdná adresa se navrhne z názvu. */
export function formularKolekce(b) {
  const nazev = radek(b.nazev);
  if (!nazev) return { chyba: 'nazev' };
  const popis = viceRadku(b.popis);
  if (nazev.length > 80 || popis.length > 2000) return { chyba: 'dlouhe' };
  const slug = parametr(b.slug).toLowerCase() || navrhSlug(nazev, 60);
  if (!jeSlug(slug, 60)) return { chyba: 'slug' };
  const poradi = poradiZFormulare(b.poradi);
  if (Number.isNaN(poradi)) return { chyba: 'poradi' };
  return { nazev, slug, popis, poradi, zverejneno: zaskrtnuto(b.zverejneno) };
}

const kc = (n) => `${Number(n).toLocaleString('cs-CZ')} Kč`;

/** Popisky polí karty pro historii („Upraveno: název, popis“). */
const POPISY_POLI = Object.freeze({
  __proto__: null,
  nazev: 'název', nazev_na_doklad: 'název na doklad', kratky_popis: 'krátký popis', popis: 'popis',
  cena: 'cena', kolekce_id: 'kolekce', poradi: 'pořadí', sku: 'kód (SKU)', slug: 'adresa',
  parametry: 'parametry', obsah: 'obsah sady', fotky: 'popisky fotek',
});
const popisPoli = (pole) => pole.map((k) => POPISY_POLI[k] ?? k).join(', ');

export default async function obchodKatalogRoutes(fastify) {
  const sql = getDb();

  const udalost = (tx, shopId, produktId, druh, popis, detail, uzivatelId) => tx`
    INSERT INTO katalog_udalosti (shop_id, produkt_id, druh, text, detail, created_by)
    VALUES (${shopId}, ${produktId}, ${druh}, ${String(popis).slice(0, 500)}, ${tx.json(detail)}, ${uzivatelId})`;

  /** E-shopy s katalogem (pro přepínač), seřazené podle názvu. */
  const katalogyEshopu = async () => (await sql`
    SELECT s.id, s.slug, s.name, s.url, s.active, s.logo_mark_url, s.color_primary,
           k.aktivni, k.prodej_zastaven
      FROM shop_katalog k JOIN shops s ON s.id = k.shop_id
     ORDER BY s.name, s.id`).map(sVzhledem);

  const vyberEshop = (eshopy, query) => {
    const slug = parametr(query?.eshop).toLowerCase();
    return eshopy.find((e) => e.slug === slug) ?? eshopy[0] ?? null;
  };

  const adresaSeznamu = (slug, dotaz = '') => `${CESTA}?eshop=${encodeURIComponent(slug)}${dotaz ? '&' + dotaz : ''}`;
  const adresaKolekci = (slug, dotaz = '') => `${CESTA}/kolekce?eshop=${encodeURIComponent(slug)}${dotaz ? '&' + dotaz : ''}`;
  /** Karta produktu podle veřejného ID; záložka Základ je bez ?tab. */
  const adresaProduktu = (p, tab = 'zaklad', dotaz = '') => {
    const q = [tab !== 'zaklad' ? `tab=${tab}` : '', dotaz].filter(Boolean).join('&');
    return `${CESTA}/${p.public_id}${q ? `?${q}` : ''}`;
  };

  /** Body kontrolního seznamu produktu; `db` je sql, nebo tx pod zámkem produktu. */
  async function kontrolaProduktu(db, p) {
    const [fotky, kolekce, sklad, vazba] = await Promise.all([
      db`SELECT popisek FROM katalog_fotky WHERE produkt_id = ${p.id}`,
      p.kolekce_id ? db`SELECT nazev, zverejneno FROM katalog_kolekce WHERE id = ${p.kolekce_id}` : [],
      db`SELECT rezim FROM shop_sklad WHERE shop_id = ${p.shop_id}`,
      db`SELECT 1 FROM sklad_vazby WHERE shop_id = ${p.shop_id} AND sku = ${p.sku} LIMIT 1`,
    ]);
    return kontrolniSeznam({
      cena: p.cena, fotky, kolekce: kolekce[0] ?? null,
      rezimSkladu: sklad[0]?.rezim ?? null, maVazbu: vazba.length > 0,
    });
  }

  /** Podmínka na řádek z adresy: veřejné ID, nebo pořadové číslo staré adresy; jinak null. */
  const podleAdresy = (sloupce, hodnota) => {
    const s = String(hodnota ?? '');
    if (jeVerejneId(s)) return sql`${sql(sloupce.verejne)} = ${s}`;
    const n = celeCislo(s);
    return n ? sql`${sql(sloupce.id)} = ${n}` : null;
  };

  // Produkt a kolekce z adresy. Strážce matice běží dřív (src/server.js).
  // Starou číselnou adresu produktu GET přesměruje na veřejné ID.
  fastify.addHook('preHandler', async (request, reply) => {
    const { id, kid } = request.params ?? {};
    if (id !== undefined) {
      const kde = podleAdresy({ verejne: 'p.public_id', id: 'p.id' }, id);
      const [p] = kde ? await sql`
        SELECT p.*, s.slug AS eshop_slug, s.name AS eshop_nazev
          FROM katalog_produkty p JOIN shops s ON s.id = p.shop_id
         WHERE ${kde}` : [];
      if (!p) return reply.code(404).send('Produkt nenalezen');
      if (!jeVerejneId(String(id)) && (request.method === 'GET' || request.method === 'HEAD')) {
        return reply.redirect(`${CESTA}/${p.public_id}${dotazAdresy(request.url)}`);
      }
      request.produktKatalogu = p;
    }
    if (kid !== undefined) {
      const kde = podleAdresy({ verejne: 'k.public_id', id: 'k.id' }, kid);
      const [k] = kde ? await sql`
        SELECT k.*, s.slug AS eshop_slug
          FROM katalog_kolekce k JOIN shops s ON s.id = k.shop_id
         WHERE ${kde}` : [];
      if (!k) return reply.code(404).send('Kolekce nenalezena');
      request.kolekceKatalogu = k;
    }
  });

  // ── Sekce Obchod: první stránka, kterou uživatel smí ─────────
  fastify.get('/obchod', async (request, reply) => {
    const sekce = ACCESS_SECTIONS.find((s) => s.key === 'obchod');
    const [prvni] = sekce ? visibleItems(request.user, sekce) : [];
    // Bez práva na kteroukoli stránku vrátí 403 strážce na katalogu.
    return reply.redirect(prvni?.path ?? CESTA);
  });

  // ── Seznam produktů ──────────────────────────────────────────
  fastify.get('/obchod/katalog', async (request, reply) => {
    const eshopy = (await katalogyEshopu()).filter((e) => vidiEshop(request.user, e.id));
    // E-shopy se sortimentem převzatým z Airtable (Dílna, Toneráček) mají
    // vlastní stránku katalogu (src/routes/obchod-sortiment.js, etapa P3).
    const sortimenty = (await eshopySortimentu(sql)).map(sVzhledem).filter((e) => vidiEshop(request.user, e.id));
    const slugEshopu = parametr(request.query.eshop).toLowerCase();
    const sortimentEshopu = sortimenty.find((e) => e.slug === slugEshopu && !eshopy.some((k) => k.id === e.id));
    // Bez katalogu jde rovnou na sortiment; správce zůstane, může katalog založit.
    if (sortimentEshopu || (!eshopy.length && sortimenty.length && !request.user.is_admin)) {
      return reply.redirect(`${CESTA}/sortiment?eshop=${encodeURIComponent((sortimentEshopu ?? sortimenty[0]).slug)}`);
    }
    const prepinac = [
      ...eshopy,
      ...sortimenty.filter((e) => !eshopy.some((k) => k.id === e.id)).map((e) => ({ ...e, href: `${CESTA}/sortiment?eshop=${encodeURIComponent(e.slug)}` })),
    ].sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    const shop = vyberEshop(eshopy, request.query);
    const kZalozeni = request.user.is_admin ? await sql`
      SELECT id, slug, name, active FROM shops
       WHERE slug <> ${ESHOP_S_VLASTNIM_API}
         AND NOT EXISTS (SELECT 1 FROM shop_katalog k WHERE k.shop_id = shops.id)
         AND NOT EXISTS (SELECT 1 FROM sortiment_eshopu se WHERE se.shop_id = shops.id)
       ORDER BY name, id` : [];
    const tab = zalozka(ZALOZKY, parametr(request.query.tab));
    const q = parametr(request.query.q).slice(0, 100);

    let produkty = [];
    let problemy = [];
    let kolekce = [];
    let pocty = { vse: 0, zverejnene: 0, koncepty: 0, problemy: 0 };
    if (shop) {
      const vzor = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;
      // Fragment pro každý dotaz zvlášť: jde do dvou souběžných dotazů.
      const hledani = () => (vzor ? sql`AND (p.nazev ILIKE ${vzor} OR p.sku ILIKE ${vzor})` : sql``);
      const filtr = tab === 'zverejnene' ? sql`AND p.zverejneno` : tab === 'koncepty' ? sql`AND NOT p.zverejneno` : sql``;
      [[pocty], kolekce, produkty, problemy] = await Promise.all([
        sql`
          SELECT count(*)::int AS vse,
                 (count(*) FILTER (WHERE p.zverejneno))::int AS zverejnene,
                 (count(*) FILTER (WHERE NOT p.zverejneno))::int AS koncepty,
                 (SELECT count(*)::int FROM obchod_problemy op
                   WHERE op.shop_id = ${shop.id} AND op.druh = ANY(${DRUHY_PROBLEMU_KATALOGU}) AND op.vyresen_at IS NULL) AS problemy
            FROM katalog_produkty p WHERE p.shop_id = ${shop.id} ${hledani()}`,
        sql`SELECT id, nazev, zverejneno FROM katalog_kolekce WHERE shop_id = ${shop.id} ORDER BY poradi, id`,
        tab === 'problemy' ? [] : sql`
          SELECT p.id, p.public_id, p.sku, p.slug, p.nazev, p.cena, p.zverejneno, p.poprve_zverejneno_at, p.kolekce_id,
                 kk.nazev AS kolekce, kk.zverejneno AS kolekce_zverejnena,
                 (SELECT count(*)::int FROM katalog_fotky f WHERE f.produkt_id = p.id) AS fotek,
                 -- Náhled hlavní fotky (první podle pořadí): nejmenší WebP.
                 (SELECT s.nazev FROM katalog_fotky f JOIN katalog_fotky_soubory s ON s.fotka_id = f.id AND s.typ = 'image/webp'
                   WHERE f.produkt_id = p.id ORDER BY f.poradi, f.id, s.sirka LIMIT 1) AS nahled
            FROM katalog_produkty p
            LEFT JOIN katalog_kolekce kk ON kk.id = p.kolekce_id
           WHERE p.shop_id = ${shop.id} ${filtr} ${hledani()}
           ORDER BY kk.poradi NULLS LAST, kk.id NULLS LAST, p.poradi, p.id
           LIMIT 1000`,
        tab !== 'problemy' ? [] : sql`
          SELECT id, druh, text, order_id, vznikl_at FROM obchod_problemy
           WHERE shop_id = ${shop.id} AND druh = ANY(${DRUHY_PROBLEMU_KATALOGU}) AND vyresen_at IS NULL
           ORDER BY vznikl_at DESC, id DESC LIMIT 200`,
      ]);
    }

    return reply.view('pages/obchod/katalog.ejs', {
      pageTitle: 'Katalog', currentPath: CESTA, user: request.user,
      eshopy, prepinac, shop, kZalozeni, tab, zalozky: ZALOZKY, pocty, q, produkty, problemy, kolekce,
      stavProduktu, POPISY_STAVU_PRODUKTU,
      ulozeno: ULOZENO[parametr(request.query.saved)] || null,
      error: CHYBY[parametr(request.query.error)] || null,
      extraCss: OBCHOD_CSS, extraJs: OBCHOD_JS,
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Založení katalogu pro e-shop (jen správce) ───────────────
  // Katalog vznikne vypnutý: web ho nevidí, dokud ho správce nezapne.
  fastify.post('/obchod/katalog/zalozit', async (request, reply) => {
    if (!request.user.is_admin) return reply.code(403).send(CHYBY.spravce);
    const shopId = celeCislo(request.body?.eshop);
    const [shop] = shopId ? await sql`SELECT id, slug FROM shops WHERE id = ${shopId}` : [];
    if (!shop) return reply.redirect(`${CESTA}?error=eshop`);
    if (shop.slug === ESHOP_S_VLASTNIM_API) return reply.redirect(`${CESTA}?error=toneracek`);
    const [sortiment] = await sql`SELECT 1 FROM sortiment_eshopu WHERE shop_id = ${shop.id}`;
    if (sortiment) return reply.redirect(`${CESTA}?error=sortiment`);
    await sql.begin(async (tx) => {
      await limityTransakce(tx);
      const [k] = await tx`
        INSERT INTO shop_katalog (shop_id, modified_by) VALUES (${shop.id}, ${request.user.id})
        ON CONFLICT (shop_id) DO NOTHING RETURNING shop_id`;
      if (k) await udalost(tx, shop.id, null, 'nastaveni', 'Katalog e-shopu založen (vypnutý)', {}, request.user.id);
    });
    request.log.info({ shopId: shop.id, userId: request.user.id }, 'katalog e-shopu založen');
    return reply.redirect(adresaSeznamu(shop.slug, 'saved=katalog'));
  });

  // ── Nový produkt (modál seznamu) ─────────────────────────────
  // Název, kolekce a cena; SKU a adresa se navrhnou z názvu, zbytek se
  // doplní na kartě, která se otevře v úpravách.
  fastify.post('/obchod/katalog/vytvorit', async (request, reply) => {
    const b = request.body || {};
    const shopId = celeCislo(b.eshop);
    const [shop] = shopId ? await sql`
      SELECT s.id, s.slug FROM shop_katalog k JOIN shops s ON s.id = k.shop_id WHERE k.shop_id = ${shopId}` : [];
    if (!shop) return reply.redirect(`${CESTA}?error=eshop`);
    const zpet = (kod) => reply.redirect(adresaSeznamu(shop.slug, `error=${kod}`));
    const nazev = radek(b.nazev);
    if (!nazev) return zpet('nazev');
    if (nazev.length > 120) return zpet('dlouhe');
    const c = cenaZFormulare(b.cena);
    if (c.chyba) return zpet(c.chyba);
    const kolekceText = parametr(b.kolekce);
    const kolekceId = kolekceText ? celeCislo(kolekceText) : null;
    if (kolekceText && !kolekceId) return zpet('kolekce');
    const uid = request.user.id;

    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, shop.id))) return { chyba: 'eshop' };
      if (kolekceId) {
        const [k] = await tx`SELECT 1 FROM katalog_kolekce WHERE id = ${kolekceId} AND shop_id = ${shop.id}`;
        if (!k) return { chyba: 'kolekce' };
      }
      const pouzite = await tx`SELECT sku, slug FROM katalog_produkty WHERE shop_id = ${shop.id}`;
      const sku = volnaVarianta(navrhSku(predponaSku(shop.slug), nazev), new Set(pouzite.map((p) => p.sku)), 40);
      const slug = volnaVarianta(navrhSlug(nazev) || 'produkt', new Set(pouzite.map((p) => p.slug)), 80);
      if (!jeSku(sku) || !jeSlug(slug)) return { chyba: 'nazev' };
      const [p] = await tx`
        INSERT INTO katalog_produkty (shop_id, kolekce_id, sku, slug, nazev, cena, poradi, created_by, modified_by)
        VALUES (${shop.id}, ${kolekceId}, ${sku}, ${slug}, ${nazev}, ${c.cena},
                (SELECT COALESCE(max(poradi), 0) + 10 FROM katalog_produkty WHERE shop_id = ${shop.id}),
                ${uid}, ${uid})
        RETURNING id, public_id`;
      if (c.cena !== null) {
        await tx`INSERT INTO katalog_ceny (shop_id, produkt_id, sku, cena, zmenil) VALUES (${shop.id}, ${p.id}, ${sku}, ${c.cena}, ${uid})`;
      }
      await udalost(tx, shop.id, p.id, 'zalozen', `Produkt založen (${sku})`, { sku, slug, cena: c.cena }, uid);
      await zvysVerziKatalogu(tx, shop.id);
      return { id: p.id, public_id: p.public_id, sku };
    });
    if (v.chyba) return zpet(v.chyba);
    request.log.info({ produkt: v.id, sku: v.sku, shopId: shop.id, userId: uid }, 'produkt katalogu založen');
    return reply.redirect(adresaProduktu(v, 'zaklad', 'upravit=1&saved=zalozen'));
  });

  // ── Kolekce ──────────────────────────────────────────────────
  fastify.get('/obchod/katalog/kolekce', async (request, reply) => {
    const eshopy = (await katalogyEshopu()).filter((e) => vidiEshop(request.user, e.id));
    const shop = vyberEshop(eshopy, request.query);
    const kolekce = shop ? await sql`
      SELECT k.id, k.public_id, k.slug, k.nazev, k.popis, k.poradi, k.zverejneno,
             (SELECT count(*)::int FROM katalog_produkty p WHERE p.kolekce_id = k.id) AS produktu,
             (SELECT count(*)::int FROM katalog_produkty p WHERE p.kolekce_id = k.id AND p.zverejneno) AS zverejnenych
        FROM katalog_kolekce k WHERE k.shop_id = ${shop.id}
       ORDER BY k.poradi, k.id` : [];
    return reply.view('pages/obchod/kolekce.ejs', {
      pageTitle: 'Kolekce katalogu', currentPath: CESTA, user: request.user,
      eshopy, shop, kolekce,
      // Upravovaná kolekce podle veřejného ID (nebo čísla ze staré adresy).
      upravuje: kolekce.find((k) => [k.public_id, String(k.id)].includes(parametr(request.query.upravit)))?.public_id ?? null,
      ulozeno: ULOZENO[parametr(request.query.saved)] || null,
      error: CHYBY[parametr(request.query.error)] || null,
      extraCss: OBCHOD_CSS,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/obchod/katalog/kolekce', async (request, reply) => {
    const b = request.body || {};
    const shopId = celeCislo(b.eshop);
    const [shop] = shopId ? await sql`
      SELECT s.id, s.slug FROM shop_katalog k JOIN shops s ON s.id = k.shop_id WHERE k.shop_id = ${shopId}` : [];
    if (!shop) return reply.redirect(`${CESTA}/kolekce?error=eshop`);
    const f = formularKolekce(b);
    if (f.chyba) return reply.redirect(adresaKolekci(shop.slug, `error=${f.chyba}`));
    const uid = request.user.id;
    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, shop.id))) return { chyba: 'eshop' };
      const [obsazena] = await tx`SELECT 1 FROM katalog_kolekce WHERE shop_id = ${shop.id} AND slug = ${f.slug}`;
      if (obsazena) return { chyba: 'slugKolekce' };
      const [k] = await tx`
        INSERT INTO katalog_kolekce (shop_id, slug, nazev, popis, poradi, zverejneno)
        VALUES (${shop.id}, ${f.slug}, ${f.nazev}, ${f.popis}, ${f.poradi}, ${f.zverejneno})
        RETURNING id`;
      await udalost(tx, shop.id, null, 'kolekce', `Kolekce ${f.nazev} založena`, { kolekce: k.id, slug: f.slug }, uid);
      await zvysVerziKatalogu(tx, shop.id);
      return { id: k.id };
    });
    if (v.chyba) return reply.redirect(adresaKolekci(shop.slug, `error=${v.chyba}`));
    return reply.redirect(adresaKolekci(shop.slug, 'saved=kolekceZalozena'));
  });

  fastify.post('/obchod/katalog/kolekce/:kid', async (request, reply) => {
    const k0 = request.kolekceKatalogu;
    const f = formularKolekce(request.body || {});
    if (f.chyba) return reply.redirect(adresaKolekci(k0.eshop_slug, `error=${f.chyba}&upravit=${k0.public_id}`));
    const uid = request.user.id;
    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, k0.shop_id))) return { nenalezena: true };
      const [k] = await tx`SELECT * FROM katalog_kolekce WHERE id = ${k0.id} FOR UPDATE`;
      if (!k) return { nenalezena: true };
      if (f.slug !== k.slug) {
        const [obsazena] = await tx`SELECT 1 FROM katalog_kolekce WHERE shop_id = ${k.shop_id} AND slug = ${f.slug} AND id <> ${k.id}`;
        if (obsazena) return { chyba: 'slugKolekce' };
      }
      await tx`
        UPDATE katalog_kolekce SET ${tx({ nazev: f.nazev, slug: f.slug, popis: f.popis, poradi: f.poradi, zverejneno: f.zverejneno })},
               modified_at = NOW()
         WHERE id = ${k.id}`;
      const popis = f.zverejneno !== k.zverejneno
        ? `Kolekce ${f.nazev} ${f.zverejneno ? 'zveřejněna' : 'skryta'}`
        : `Kolekce ${f.nazev} upravena`;
      await udalost(tx, k.shop_id, null, 'kolekce', popis, { kolekce: k.id, slug: f.slug, zverejneno: f.zverejneno }, uid);
      await zvysVerziKatalogu(tx, k.shop_id);
      return { ok: true };
    });
    if (v.nenalezena) return reply.code(404).send('Kolekce nenalezena');
    if (v.chyba) return reply.redirect(adresaKolekci(k0.eshop_slug, `error=${v.chyba}&upravit=${k0.public_id}`));
    return reply.redirect(adresaKolekci(k0.eshop_slug, 'saved=kolekce'));
  });

  fastify.post('/obchod/katalog/kolekce/:kid/smazat', async (request, reply) => {
    const k0 = request.kolekceKatalogu;
    const uid = request.user.id;
    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, k0.shop_id))) return { nenalezena: true };
      const [k] = await tx`SELECT * FROM katalog_kolekce WHERE id = ${k0.id} FOR UPDATE`;
      if (!k) return { nenalezena: true };
      const [produkt] = await tx`SELECT 1 FROM katalog_produkty WHERE kolekce_id = ${k.id} LIMIT 1`;
      if (produkt) return { chyba: 'kolekceNeprazdna' };
      await tx`DELETE FROM katalog_kolekce WHERE id = ${k.id}`;
      await udalost(tx, k.shop_id, null, 'kolekce', `Kolekce ${k.nazev} smazána`, { kolekce: k.id, slug: k.slug }, uid);
      await zvysVerziKatalogu(tx, k.shop_id);
      return { ok: true };
    });
    if (v.nenalezena) return reply.code(404).send('Kolekce nenalezena');
    if (v.chyba) return reply.redirect(adresaKolekci(k0.eshop_slug, `error=${v.chyba}`));
    return reply.redirect(adresaKolekci(k0.eshop_slug, 'saved=kolekceSmazana'));
  });

  // ── Problémy katalogu: ruční vyřešení ────────────────────────
  fastify.post('/obchod/katalog/problemy/:pid/vyresit', async (request, reply) => {
    const pid = celeCislo(request.params.pid);
    const [p] = pid ? await sql`
      UPDATE obchod_problemy SET vyresen_at = NOW(), vyresil = ${request.user.id}, jak_vyreseno = 'rucne'
       WHERE id = ${pid} AND druh = ANY(${DRUHY_PROBLEMU_KATALOGU}) AND vyresen_at IS NULL
         AND shop_id IN (SELECT shop_id FROM shop_katalog)
      RETURNING shop_id` : [];
    const [shop] = p ? await sql`SELECT slug FROM shops WHERE id = ${p.shop_id}` : [];
    const zpet = parametr(request.body?.eshop);
    if (!p) return reply.redirect(`${CESTA}?${zpet ? `eshop=${encodeURIComponent(zpet)}&` : ''}tab=problemy&error=problem`);
    request.log.info({ problem: pid, userId: request.user.id }, 'problém katalogu vyřešen ručně');
    return reply.redirect(adresaSeznamu(shop?.slug ?? '', 'tab=problemy&saved=problem'));
  });

  // ── Fotky ────────────────────────────────────────────────────
  // Náhled pro administraci: jen soubor, který v katalogu je (kteréhokoli
  // e-shopu – právo obchod.katalog platí pro všechny).
  fastify.get('/obchod/katalog/fotky/:nazev', async (request, reply) => {
    const nazev = String(request.params.nazev ?? '');
    const [s] = await sql`SELECT nazev, typ, bajtu FROM katalog_fotky_soubory WHERE nazev = ${nazev} LIMIT 1`;
    if (!s) return reply.code(404).send('Fotka nenalezena');
    return posliFotku(request, reply, s);
  });

  // Nahrání víc fotek najednou: soubory se čtou proudem a zpracují po
  // jednom (pridejFotku drží zámek), další se čte až po uložení předchozího.
  fastify.post('/obchod/katalog/:id/fotky', async (request, reply) => {
    const p = request.produktKatalogu;
    const zpet = (dotaz) => reply.redirect(adresaProduktu(p, 'fotky', dotaz));
    if (!request.isMultipart()) return zpet('error=soubor');
    let nahrano = 0;
    const chyby = [];
    try {
      for await (const part of request.parts({ limits: { files: MAX_FOTEK_PRODUKTU, fileSize: MAX_BAJTU_FOTKY } })) {
        if (part.type !== 'file') continue;
        let buf;
        try {
          buf = await part.toBuffer();
        } catch (err) {
          if (err.code === 'FST_REQ_FILE_TOO_LARGE') { chyby.push('velka'); continue; }
          throw err;
        }
        if (!buf.length) continue;
        const v = await pridejFotku(sql, p.id, buf, { uzivatelId: request.user.id, puvodniNazev: part.filename, log: request.log });
        if (v.chyba) chyby.push(v.chyba);
        else nahrano++;
        await new Promise(setImmediate);
      }
    } catch (err) {
      if (err.code !== 'FST_FILES_LIMIT') throw err;
      chyby.push('fotek');
    }
    request.log.info({ produkt: p.id, nahrano, chyby, userId: request.user.id }, 'fotky katalogu nahrány');
    if (!nahrano && !chyby.length) return zpet('error=soubor');
    if (chyby.length) return zpet(`error=${chyby[0]}&nahrano=${nahrano}`);
    return zpet(`saved=fotky&nahrano=${nahrano}`);
  });

  fastify.post('/obchod/katalog/:id/fotky/:fid/smazat', async (request, reply) => {
    const p = request.produktKatalogu;
    const fid = celeCislo(request.params.fid);
    const v = fid ? await smazFotku(sql, p.id, fid, { uzivatelId: request.user.id, log: request.log }) : { chyba: 'fotka' };
    if (v.chyba) return reply.redirect(adresaProduktu(p, 'fotky', 'error=smazaniFotky'));
    request.log.info({ produkt: p.id, fotka: fid, userId: request.user.id }, 'fotka katalogu smazána');
    return reply.redirect(adresaProduktu(p, 'fotky', 'saved=fotkaSmazana'));
  });

  // ── Karta produktu ───────────────────────────────────────────
  // Záložky (?tab=): Základ, Parametry a obsah a Fotky mají každá vlastní
  // formulář režimu úprav, Zveřejnění a sklad a Historie jen zobrazují.
  // Před názvem je miniatura hlavní fotky, klik ji zvětší (public/js/obchod.js).
  fastify.get('/obchod/katalog/:id', async (request, reply) => {
    const p = request.produktKatalogu;
    const [parametry, obsah, fotky, kolekce, ceny, udalosti, [katalog], [sklad], vazby, seznam, nazvyParametru] = await Promise.all([
      sql`SELECT nazev, hodnota FROM katalog_parametry WHERE produkt_id = ${p.id} ORDER BY poradi, id`,
      sql`SELECT nazev, delka_cm, pocet FROM katalog_obsah WHERE produkt_id = ${p.id} ORDER BY poradi, id`,
      sql`
        SELECT f.id, f.druh, f.popisek, f.poradi, f.sirka, f.vyska, f.puvodni_nazev,
               (SELECT s.nazev FROM katalog_fotky_soubory s
                 WHERE s.fotka_id = f.id AND s.typ = 'image/webp' ORDER BY s.sirka LIMIT 1) AS nahled,
               (SELECT s.nazev FROM katalog_fotky_soubory s
                 WHERE s.fotka_id = f.id AND s.typ = 'image/webp' ORDER BY s.sirka DESC LIMIT 1) AS velka
          FROM katalog_fotky f WHERE f.produkt_id = ${p.id} ORDER BY f.poradi, f.id`,
      sql`SELECT id, nazev, zverejneno FROM katalog_kolekce WHERE shop_id = ${p.shop_id} ORDER BY poradi, id`,
      sql`
        SELECT c.cena, c.od, u.first_name, u.last_name
          FROM katalog_ceny c LEFT JOIN users u ON u.id = c.zmenil
         WHERE c.produkt_id = ${p.id} ORDER BY c.od DESC, c.id DESC LIMIT 20`,
      sql`
        SELECT e.druh, e.text, e.created_at, u.first_name, u.last_name
          FROM katalog_udalosti e LEFT JOIN users u ON u.id = e.created_by
         WHERE e.produkt_id = ${p.id} ORDER BY e.created_at DESC, e.id DESC LIMIT 100`,
      sql`SELECT aktivni, prodej_zastaven FROM shop_katalog WHERE shop_id = ${p.shop_id}`,
      sql`SELECT rezim FROM shop_sklad WHERE shop_id = ${p.shop_id}`,
      sql`
        SELECT v.sklad_polozka_id AS id, v.pocet, k.kod, k.nazev, k.aktivni
          FROM sklad_vazby v JOIN sklad_polozky k ON k.id = v.sklad_polozka_id
         WHERE v.shop_id = ${p.shop_id} AND v.sku = ${p.sku} ORDER BY k.kod`,
      kontrolaProduktu(sql, p),
      // Názvy parametrů ostatních produktů e-shopu: nový produkt je dostane předvyplněné.
      sql`
        SELECT kp.nazev FROM katalog_parametry kp JOIN katalog_produkty x ON x.id = kp.produkt_id
         WHERE x.shop_id = ${p.shop_id} AND x.id <> ${p.id}
         GROUP BY kp.nazev ORDER BY min(kp.poradi), count(*) DESC, kp.nazev LIMIT 12`,
    ]);
    const kolekceProduktu = kolekce.find((k) => k.id === p.kolekce_id) ?? null;
    // Zásobu vidí jen ten, kdo smí do skladu (nákupní ceny ne, ale i počty patří skladu).
    const vidiSklad = request.user.can('obchod.sklad');
    const stavSkladu = vidiSklad && vazby.length ? await stavKaret(sql, vazby.map((v) => v.id)) : new Map();
    const predvyplnene = parametry.length ? [] : (nazvyParametru.length ? nazvyParametru.map((r) => r.nazev) : [...VYCHOZI_PARAMETRY]);
    const tab = zalozka(ZALOZKY_PRODUKTU, parametr(request.query.tab));
    const lzeZverejnit = seznam.every((x) => x.splneno);
    const pocty = { parametry: parametry.length + obsah.length || null, fotky: fotky.length || null };

    return reply.view('pages/obchod/katalog-detail.ejs', {
      pageTitle: p.nazev, currentPath: CESTA, user: request.user,
      p, stav: stavProduktu(p), POPISY_STAVU_PRODUKTU,
      tab, zalozky: ZALOZKY_PRODUKTU.map(([klic, popisek]) => ({ klic, popisek, pocet: pocty[klic] ?? null })),
      url: adresaProduktu(p), naZalozku: (k, dotaz = '') => adresaProduktu(p, k, dotaz),
      hlavniFotka: fotky.find((f) => f.nahled) ?? null,
      parametry, predvyplnene, obsah, fotky, kolekce, kolekceProduktu, ceny, udalosti,
      katalog: katalog ?? null, rezimSkladu: sklad?.rezim ?? null, veSkladu: vazby.length > 0,
      vazby, stavSkladu, vidiSklad,
      seznam, lzeZverejnit,
      DRUHY_FOTEK, MAX_FOTEK_PRODUKTU, nahrano: celeCislo(request.query.nahrano),
      zamceno: p.poprve_zverejneno_at !== null,
      naWebu: Boolean(katalog?.aktivni && p.zverejneno && (!kolekceProduktu || kolekceProduktu.zverejneno)),
      kc,
      ulozeno: ULOZENO[parametr(request.query.saved)] || null,
      error: CHYBY[parametr(request.query.error)] || null,
      rezimUprav: CASTI_PRODUKTU.includes(tab) && rezimUprav(request.query),
      extraCss: OBCHOD_CSS, extraJs: OBCHOD_JS,
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Uložení karty ────────────────────────────────────────────
  // Formulář záložky pošle `cast` a uloží se jen ta část (základ, parametry
  // s obsahem sady, popisky fotek); bez `cast` všechno naráz.
  fastify.post('/obchod/katalog/:id', async (request, reply) => {
    const p0 = request.produktKatalogu;
    const b = request.body || {};
    const cast = parametr(b.cast);
    const casti = CASTI_PRODUKTU.includes(cast) ? [cast] : CASTI_PRODUKTU;
    const tab = casti.length === 1 ? cast : 'zaklad';
    const chyba = (kod) => reply.redirect(adresaProduktu(p0, tab, `error=${kod}&upravit=1`));
    const f = formularProduktu(b, casti);
    if (f.chyba) return chyba(f.chyba);
    const uid = request.user.id;

    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, p0.shop_id))) return { nenalezen: true };
      const [p] = await tx`SELECT * FROM katalog_produkty WHERE id = ${p0.id} FOR UPDATE`;
      if (!p) return { nenalezen: true };

      const zmenene = [];
      let novaCena = false;
      if (casti.includes('zaklad')) {
        const sku = f.sku ?? p.sku;
        const slug = f.slug ?? p.slug;
        if (p.poprve_zverejneno_at && (sku !== p.sku || slug !== p.slug)) return { chyba: 'zamceno' };
        if (p.zverejneno && f.cena === null) return { chyba: 'bezCeny' };
        if (f.kolekceId !== null && f.kolekceId !== p.kolekce_id) {
          const [k] = await tx`SELECT 1 FROM katalog_kolekce WHERE id = ${f.kolekceId} AND shop_id = ${p.shop_id}`;
          if (!k) return { chyba: 'kolekce' };
        }
        if (sku !== p.sku) {
          const [obsazene] = await tx`SELECT 1 FROM katalog_produkty WHERE shop_id = ${p.shop_id} AND sku = ${sku} AND id <> ${p.id}`;
          if (obsazene) return { chyba: 'skuObsazene' };
          const [vazba] = await tx`SELECT 1 FROM sklad_vazby WHERE shop_id = ${p.shop_id} AND sku = ${p.sku} LIMIT 1`;
          if (vazba) return { chyba: 'skuVazba' };
        }
        if (slug !== p.slug) {
          const [obsazeny] = await tx`SELECT 1 FROM katalog_produkty WHERE shop_id = ${p.shop_id} AND slug = ${slug} AND id <> ${p.id}`;
          if (obsazeny) return { chyba: 'slugObsazeny' };
        }

        const nove = {
          nazev: f.nazev, nazev_na_doklad: f.nazevNaDoklad, kratky_popis: f.kratkyPopis, popis: f.popis,
          cena: f.cena, kolekce_id: f.kolekceId, poradi: f.poradi, sku, slug,
        };
        zmenene.push(...Object.keys(nove).filter((k) => String(nove[k] ?? '') !== String(p[k] ?? '')));
        await tx`
          UPDATE katalog_produkty SET ${tx({ ...nove, modified_by: uid })}, modified_at = NOW()
           WHERE id = ${p.id}`;
        // Nová cena jde do historie cen (nejnižší cena za 30 dní) a má vlastní
        // událost; smazaná cena (jen u konceptu) je obyčejná úprava.
        novaCena = f.cena !== null && f.cena !== p.cena;
        if (novaCena) {
          await tx`INSERT INTO katalog_ceny (shop_id, produkt_id, sku, cena, zmenil) VALUES (${p.shop_id}, ${p.id}, ${sku}, ${f.cena}, ${uid})`;
          await udalost(tx, p.shop_id, p.id, 'cena', p.cena === null ? `Cena ${kc(f.cena)}` : `Cena ${kc(p.cena)} → ${kc(f.cena)}`,
            { z: p.cena, na: f.cena }, uid);
        }
      } else {
        await tx`UPDATE katalog_produkty SET modified_by = ${uid}, modified_at = NOW() WHERE id = ${p.id}`;
      }

      if (casti.includes('parametry')) {
        const stareParametry = await tx`SELECT nazev, hodnota FROM katalog_parametry WHERE produkt_id = ${p.id} ORDER BY poradi, id`;
        const stareObsah = await tx`SELECT nazev, delka_cm, pocet FROM katalog_obsah WHERE produkt_id = ${p.id} ORDER BY poradi, id`;
        await tx`DELETE FROM katalog_parametry WHERE produkt_id = ${p.id}`;
        if (f.parametry.length) {
          await tx`INSERT INTO katalog_parametry ${tx(f.parametry.map((r, i) => ({ produkt_id: p.id, poradi: (i + 1) * 10, ...r })), 'produkt_id', 'poradi', 'nazev', 'hodnota')}`;
        }
        await tx`DELETE FROM katalog_obsah WHERE produkt_id = ${p.id}`;
        if (f.obsah.length) {
          await tx`INSERT INTO katalog_obsah ${tx(f.obsah.map((r, i) => ({ produkt_id: p.id, poradi: (i + 1) * 10, ...r })), 'produkt_id', 'poradi', 'nazev', 'delka_cm', 'pocet')}`;
        }
        const otisk = (radky) => JSON.stringify(radky.map((r) => Object.values(r).map((x) => (x === null ? '' : String(Number.isNaN(Number(x)) ? x : Number(x))))));
        if (otisk(stareParametry) !== otisk(f.parametry)) zmenene.push('parametry');
        if (otisk(stareObsah) !== otisk(f.obsah)) zmenene.push('obsah');
      }

      // Fotky jen tohoto produktu; smazaná mezi načtením a uložením se přeskočí.
      if (casti.includes('fotky') && f.fotky.length) {
        const stare = new Map((await tx`SELECT id, popisek, druh, poradi FROM katalog_fotky WHERE produkt_id = ${p.id} FOR UPDATE`).map((x) => [x.id, x]));
        let fotkyZmeneny = false;
        for (const x of f.fotky) {
          const s = stare.get(x.id);
          if (!s || (s.popisek === x.popisek && s.druh === x.druh && s.poradi === x.poradi)) continue;
          await tx`UPDATE katalog_fotky SET popisek = ${x.popisek}, druh = ${x.druh}, poradi = ${x.poradi} WHERE id = ${x.id} AND produkt_id = ${p.id}`;
          fotkyZmeneny = true;
        }
        if (fotkyZmeneny) zmenene.push('fotky');
      }

      const upravene = zmenene.filter((k) => k !== 'cena' || !novaCena);
      if (upravene.length) {
        await udalost(tx, p.shop_id, p.id, 'uprava', `Upraveno: ${popisPoli(upravene)}`, { pole: upravene }, uid);
      }
      await zvysVerziKatalogu(tx, p.shop_id);
      return { ok: true };
    });
    if (v.nenalezen) return reply.code(404).send('Produkt nenalezen');
    if (v.chyba) return chyba(v.chyba);
    return reply.redirect(adresaProduktu(p0, tab, 'saved=1'));
  });

  // ── Zveřejnění a skrytí ──────────────────────────────────────
  // Kontrolní seznam se před zveřejněním počítá znovu pod zámkem produktu:
  // co ukazovala stránka, mezitím mohl někdo změnit.
  fastify.post('/obchod/katalog/:id/zverejnit', async (request, reply) => {
    const p0 = request.produktKatalogu;
    const uid = request.user.id;
    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, p0.shop_id))) return { nenalezen: true };
      const [p] = await tx`SELECT * FROM katalog_produkty WHERE id = ${p0.id} FOR UPDATE`;
      if (!p) return { nenalezen: true };
      if (p.zverejneno) return { ok: true };
      const seznam = await kontrolaProduktu(tx, p);
      if (!seznam.every((x) => x.splneno)) return { chyba: 'nelzeZverejnit' };
      await tx`
        UPDATE katalog_produkty
           SET zverejneno = TRUE, poprve_zverejneno_at = COALESCE(poprve_zverejneno_at, NOW()),
               modified_by = ${uid}, modified_at = NOW()
         WHERE id = ${p.id}`;
      await udalost(tx, p.shop_id, p.id, 'zverejneni', p.poprve_zverejneno_at ? 'Znovu zveřejněn' : 'Zveřejněn', {}, uid);
      await zvysVerziKatalogu(tx, p.shop_id);
      return { ok: true };
    });
    if (v.nenalezen) return reply.code(404).send('Produkt nenalezen');
    if (v.chyba) return reply.redirect(adresaProduktu(p0, 'zverejneni', `error=${v.chyba}`));
    request.log.info({ produkt: p0.id, sku: p0.sku, userId: uid }, 'produkt katalogu zveřejněn');
    return reply.redirect(adresaProduktu(p0, 'zverejneni', 'saved=zverejnen'));
  });

  fastify.post('/obchod/katalog/:id/skryt', async (request, reply) => {
    const p0 = request.produktKatalogu;
    const uid = request.user.id;
    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, p0.shop_id))) return { nenalezen: true };
      const [p] = await tx`SELECT * FROM katalog_produkty WHERE id = ${p0.id} FOR UPDATE`;
      if (!p) return { nenalezen: true };
      if (!p.zverejneno) return { ok: true };
      await tx`UPDATE katalog_produkty SET zverejneno = FALSE, modified_by = ${uid}, modified_at = NOW() WHERE id = ${p.id}`;
      await udalost(tx, p.shop_id, p.id, 'skryti', 'Skryt', {}, uid);
      await zvysVerziKatalogu(tx, p.shop_id);
      return { ok: true };
    });
    if (v.nenalezen) return reply.code(404).send('Produkt nenalezen');
    request.log.info({ produkt: p0.id, sku: p0.sku, userId: uid }, 'produkt katalogu skryt');
    return reply.redirect(adresaProduktu(p0, 'zverejneni', 'saved=skryt'));
  });

  // ── Vést skladem ─────────────────────────────────────────────
  // Zapnutí založí (nebo převezme) skladovou kartu s kódem = SKU a vazbu
  // 1 kus produktu = 1 kus karty. Sklad e-shopu se tím jen připraví
  // (shop_sklad s režimem Vypnuto), režim mění Obchod → Nastavení.
  // Vypnutí jen smaže vazbu, a jen dokud karta nemá pohyby ani objednávky:
  // potom by zásoba a rezervace visely bez produktu. Karta zůstane.
  // Zámky: shop_katalog → produkt → shop_sklad/karta; žádný zámek objednávky.
  fastify.post('/obchod/katalog/:id/sklad', async (request, reply) => {
    const p0 = request.produktKatalogu;
    if (!request.user.can('obchod.sklad')) return reply.redirect(adresaProduktu(p0, 'zverejneni', 'error=skladPravo'));
    const vest = zaskrtnuto(request.body?.vest);
    const uid = request.user.id;
    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, p0.shop_id))) return { nenalezen: true };
      const [p] = await tx`SELECT * FROM katalog_produkty WHERE id = ${p0.id} FOR UPDATE`;
      if (!p) return { nenalezen: true };
      const vazby = await tx`
        SELECT sklad_polozka_id FROM sklad_vazby WHERE shop_id = ${p.shop_id} AND sku = ${p.sku}`;

      if (vest) {
        if (vazby.length) return { ok: 'skladem' };
        if (!/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(p.sku)) return { chyba: 'skladKod' };
        await tx`INSERT INTO shop_sklad (shop_id, modified_by) VALUES (${p.shop_id}, ${uid}) ON CONFLICT (shop_id) DO NOTHING`;
        const [nova] = await tx`
          INSERT INTO sklad_polozky (kod, nazev, created_by)
          VALUES (${p.sku}, ${p.nazev.slice(0, 200)}, ${uid})
          ON CONFLICT (kod) DO NOTHING RETURNING id`;
        const [karta] = nova ? [nova] : await tx`SELECT id FROM sklad_polozky WHERE kod = ${p.sku}`;
        await tx`
          INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id, pocet)
          VALUES (${p.shop_id}, ${p.sku}, ${karta.id}, 1)`;
        await udalost(tx, p.shop_id, p.id, 'sklad',
          nova ? `Vede se skladem (nová karta ${p.sku})` : `Vede se skladem (existující karta ${p.sku})`,
          { karta: karta.id, nova: Boolean(nova) }, uid);
        await zvysVerziKatalogu(tx, p.shop_id);
        return { ok: nova ? 'skladem' : 'sklademExistujici' };
      }

      if (!vazby.length) return { ok: 'bezSkladu' };
      const [sklad] = await tx`SELECT rezim FROM shop_sklad WHERE shop_id = ${p.shop_id}`;
      if (p.zverejneno && sklad?.rezim === 'ostry') return { chyba: 'skladOstry' };
      const karty = vazby.map((r) => r.sklad_polozka_id);
      const [pouzita] = await tx`
        SELECT 1 WHERE EXISTS (SELECT 1 FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${karty}))
                    OR EXISTS (SELECT 1 FROM sklad_potreby WHERE sklad_polozka_id = ANY(${karty}))
                    OR EXISTS (SELECT 1 FROM sklad_rezervace WHERE sklad_polozka_id = ANY(${karty}))`;
      if (pouzita) return { chyba: 'skladPohyby' };
      await tx`DELETE FROM sklad_vazby WHERE shop_id = ${p.shop_id} AND sku = ${p.sku}`;
      await udalost(tx, p.shop_id, p.id, 'sklad', 'Už se nevede skladem', { karty }, uid);
      await zvysVerziKatalogu(tx, p.shop_id);
      return { ok: 'bezSkladu' };
    });
    if (v.nenalezen) return reply.code(404).send('Produkt nenalezen');
    if (v.chyba) return reply.redirect(adresaProduktu(p0, 'zverejneni', `error=${v.chyba}`));
    request.log.info({ produkt: p0.id, sku: p0.sku, vest, userId: uid }, 'vést skladem změněno');
    return reply.redirect(adresaProduktu(p0, 'zverejneni', `saved=${v.ok}`));
  });

  // ── Smazání konceptu ─────────────────────────────────────────
  // Jen produkt, který nikdy nebyl zveřejněný a nevede se skladem. Ceny,
  // parametry, obsah a řádky fotek smaže kaskáda, historie zůstane
  // u e-shopu bez odkazu na produkt.
  fastify.post('/obchod/katalog/:id/smazat', async (request, reply) => {
    const p0 = request.produktKatalogu;
    const uid = request.user.id;
    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, p0.shop_id))) return { nenalezen: true };
      const [p] = await tx`SELECT * FROM katalog_produkty WHERE id = ${p0.id} FOR UPDATE`;
      if (!p) return { nenalezen: true };
      if (p.poprve_zverejneno_at) return { chyba: 'zverejnenyNelzeSmazat' };
      const [vazba] = await tx`SELECT 1 FROM sklad_vazby WHERE shop_id = ${p.shop_id} AND sku = ${p.sku} LIMIT 1`;
      if (vazba) return { chyba: 'vazbaNelzeSmazat' };
      const jmena = await souboryProduktu(tx, p.id);
      await tx`DELETE FROM katalog_produkty WHERE id = ${p.id}`;
      await udalost(tx, p.shop_id, null, 'smazan', `Smazán koncept ${p.nazev} (${p.sku})`, { produkt: p.id, sku: p.sku }, uid);
      await zvysVerziKatalogu(tx, p.shop_id);
      return { ok: true, jmena };
    });
    if (v.nenalezen) return reply.code(404).send('Produkt nenalezen');
    if (v.chyba) return reply.redirect(adresaProduktu(p0, 'zverejneni', `error=${v.chyba}`));
    // Soubory až po commitu, pod zámkem fotek a jen ty, na které nic neukazuje.
    await uklidSouboryPoSmazani(sql, v.jmena, request.log).catch((err) =>
      request.log.warn({ err: { code: err.code, message: err.message }, produkt: p0.id }, 'soubory fotek smazaného produktu zůstaly na disku'));
    request.log.info({ produkt: p0.id, sku: p0.sku, userId: uid }, 'koncept produktu smazán');
    return reply.redirect(adresaSeznamu(p0.eshop_slug, 'saved=smazan'));
  });
}

