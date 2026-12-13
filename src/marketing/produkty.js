/**
 * Marketing → Produkty: výkon po produktech, kategoriích a skupinách variant
 * (etapa B plánu „feedy, produkty, rozpočet“, 10. 12. 2026). Jen čte.
 *
 * ## Odkud co je
 *
 * - **Prodeje** z objednávek One SEIL za období (bez storen a neúspěšných
 *   plateb, `objednavkyZaObdobi()` v kpi.js): kusy, tržby bez DPH, marže
 *   (nákupní cena položky, jinak odhad z marže e-shopu – `marzeObjednavek()`),
 *   počet objednávek a tržby podle kanálu posledního dotyku.
 * - **Reklama** z `marketing_daily_stats`, `segment_kind = 'product'`:
 *   Google Ads (`shopping_performance_view`, Nákupy a Performance Max, každý
 *   produkt s klikem) a Heureka (jen 50 nejdražších produktů na den, segment
 *   „ID název“). Náklady jsou bez DPH. Řádek Heureky bez ID položky („karta
 *   123“, „(bez položky)“) k produktu nepatří a počítá se do „bez produktu“.
 * - **Web** z GA4 (`platform = 'ga4'`, `segment_kind = 'product'`): kolikrát
 *   se produkt na webu zobrazil a kolikrát šel do košíku. ID položky v GA4
 *   je SKU e-shopu, páruje se stejně jako reklama. GA4 vidí jen návštěvy se
 *   souhlasem, čísla jsou proto spodní odhad; objednávky jsou vždy z One SEIL.
 * - **Název, kategorie a skupina** ze snímku feedu (etapa A,
 *   `marketing_feed_polozky` zapnutých feedů): přednost má Google feed, pak
 *   Meta, Heureka, Zboží.cz. Kategorie je `g:product_type` nebo CATEGORYTEXT,
 *   skupina `item_group_id` (u Dílny příze se všemi barvami). Produkt, který
 *   ve feedu není, má kategorii „Mimo feed“ a název z objednávky nebo
 *   z Heureky.
 *
 * Páruje se podle SKU bez ohledu na velikost písmen (`klicSku()`): Google
 * vrací ID položky malými písmeny („t02007“ pro „T02007“).
 *
 * ## Štítky
 *
 * - Utrácí bez prodeje: náklady aspoň `PRAH_UTRATY` Kč a žádná objednávka.
 * - Ztrátový: objednávky jsou, marže je známá u všech prodaných kusů
 *   a náklady jsou vyšší než marže (PNO nad maržou).
 * - Prodává bez reklamy: objednávky bez nákladu po produktech. Jen když
 *   e-shop má v období nějaký náklad po produktech – jinak by štítek nesl
 *   každý prodaný produkt e-shopu bez Nákupů.
 * - Zamítnutý ve feedu: Merchant Center položku zamítl (stav ze snímku).
 * - Prohlížený, neprodává: aspoň `PRAH_ZOBRAZENI` zobrazení na webu (GA4)
 *   a žádná objednávka – zájem je, ale něco brání koupi (cena, dostupnost,
 *   popis). Práh schválil majitel 13. 12. 2026.
 *
 * Výpočet je čistá funkce `sestavProdukty()` nad řádky z databáze, ať se dá
 * testovat bez databáze; SQL je v `dataProduktu()`.
 */

import { klicSku } from './feed-kontroly.js';
import {
  KANALY_PLACENE, jePseudoPolozka, kanalObjednavky, marzeObjednavek, objednavkyZaObdobi, polozkyObjednavek,
} from './kpi.js';
import { zaokrouhli2 } from './normalizace.js';

/** Platformy, které ukládají náklady po produktech. */
export const PLATFORMY_PRODUKTU = ['google_ads', 'heureka'];

export const PLATFORMA_POPIS = { google_ads: 'Google Ads', heureka: 'Heureka' };

/** Od kolika Kč bez DPH bez jediné objednávky je produkt „Utrácí bez prodeje“. */
export const PRAH_UTRATY = 100;

/** Od kolika zobrazení na webu (GA4) za období bez objednávky je produkt „Prohlížený, neprodává“. */
export const PRAH_ZOBRAZENI = 30;

export const MIMO_FEED = 'Mimo feed';
export const BEZ_KATEGORIE = 'Bez kategorie';
export const BEZ_SKUPINY = 'Bez skupiny';

/** Pořadí feedů pro název a kategorii produktu. */
export const PORADI_FEEDU = ['google', 'meta', 'heureka', 'zbozi'];

export const STITKY = {
  utraci_bez_prodeje: {
    popis: 'Utrácí bez prodeje', zavazny: true,
    vysvetleni: `Náklady na reklamu aspoň ${PRAH_UTRATY} Kč bez DPH a v období žádná objednávka.`,
  },
  ztratovy: {
    popis: 'Ztrátový', zavazny: true,
    vysvetleni: 'Náklady na reklamu jsou vyšší než marže z objednávek (PNO nad maržou).',
  },
  bez_reklamy: {
    popis: 'Prodává bez reklamy', zavazny: false,
    vysvetleni: 'Objednávky v období, ale žádný náklad na reklamu po produktech.',
  },
  zamitnuty: {
    popis: 'Zamítnutý ve feedu', zavazny: true,
    vysvetleni: 'Merchant Center položku zamítl, v Nákupech Googlu se nezobrazuje.',
  },
  prohlizeny_neprodava: {
    popis: 'Prohlížený, neprodává', zavazny: false, ton: 'varovani',
    vysvetleni: `Na webu aspoň ${PRAH_ZOBRAZENI} zobrazení produktu (GA4) a v období žádná objednávka.`,
  },
};

/** Pohledy stránky; skupiny jen u e-shopu, jehož feed skupiny má. */
export const POHLEDY = ['produkty', 'kategorie', 'skupiny'];

/** Řazení: klíč → směr (1 vzestupně, −1 sestupně). PNO bez tržeb jde vždy na konec. */
export const RAZENI = new Map([
  ['naklady', -1], ['trzby', -1], ['marze', -1], ['pno', -1], ['kusy', -1], ['objednavky', -1], ['kliky', -1], ['zobrazeniWebu', -1], ['nazev', 1],
]);

/** Klíč produktu z řádku Heureky „ID název“; bez ID položky null. */
export function klicHeureky(segment) {
  const s = String(segment ?? '').trim();
  if (!s || s.startsWith('(') || /^karta \d+$/.test(s)) return null;
  const mezera = s.indexOf(' ');
  const id = mezera < 0 ? s : s.slice(0, mezera);
  return { klic: klicSku(id), sku: id, nazev: mezera < 0 ? '' : s.slice(mezera + 1).trim() };
}

/**
 * Společný začátek názvů skupiny bez koncového oddělovače: „Molise - Black
 * Beauty“, „Molise - Beige“ → „Molise“. Kratší než 3 znaky → null.
 */
export function nazevSkupiny(nazvy) {
  const seznam = (nazvy ?? []).map(n => String(n ?? '').trim()).filter(Boolean);
  if (!seznam.length) return null;
  let prefix = seznam[0];
  for (const n of seznam.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < n.length && prefix[i] === n[i]) i += 1;
    prefix = prefix.slice(0, i);
  }
  if (seznam.length > 1) {
    // Uříznout rozdělené slovo a koncové oddělovače („ - “, „ (č.“, „,“).
    if (!seznam.every(n => n.length === prefix.length || /[\s\-–(,]/.test(n[prefix.length]))) {
      prefix = prefix.replace(/\S*$/, '');
    }
    prefix = prefix.replace(/(?:\s|[-–(,]|\(č\.?)+$/u, '').trim();
  }
  return prefix.length >= 3 ? prefix : null;
}

const prazdnyRadek = (klic, sku) => ({
  klic, sku: String(sku ?? klic), nazev: '', kategorie: '', skupina: '', veFeedu: false, zamitnuty: false,
  kusy: 0, trzby: 0, marze: 0, trzbyBezMarze: 0, odhadMarze: false, objednavky: new Set(), kanaly: {},
  naklady: 0, nakladyPlatforem: {}, kliky: 0, zobrazeni: 0, konverze: 0, hodnotaKonverzi: 0,
  zobrazeniWebu: 0, doKosiku: 0, nakupyWebu: 0,
});

/** PNO v % (náklady / tržby bez DPH), bez tržeb null. */
export function pno(naklady, trzby) {
  return trzby > 0 ? zaokrouhli2((naklady / trzby) * 100) : null;
}

/** Štítky řádku (produkt i skupina) podle sečtených čísel. */
export function stitkyRadku(r, { maReklamuPoProduktech }) {
  const stitky = [];
  const objednavek = r.objednavky instanceof Set ? r.objednavky.size : Number(r.objednavky) || 0;
  if (r.zamitnuty) stitky.push('zamitnuty');
  if (r.naklady >= PRAH_UTRATY && objednavek === 0) stitky.push('utraci_bez_prodeje');
  if (objednavek > 0 && r.naklady > 0 && r.trzbyBezMarze === 0 && r.naklady > r.marze) stitky.push('ztratovy');
  if (objednavek > 0 && r.naklady === 0 && maReklamuPoProduktech) stitky.push('bez_reklamy');
  if ((Number(r.zobrazeniWebu) || 0) >= PRAH_ZOBRAZENI && objednavek === 0) stitky.push('prohlizeny_neprodava');
  return stitky;
}

/** Hotový řádek pro šablonu a CSV: čísla zaokrouhlená, Set → počet, PNO, tržby z placených kanálů. */
function dokonci(r, kontext) {
  const trzbyPlacene = KANALY_PLACENE.reduce((s, k) => s + (r.kanaly[k] ?? 0), 0);
  const hotovy = {
    ...r,
    trzby: zaokrouhli2(r.trzby),
    marze: zaokrouhli2(r.marze),
    marzeZnama: r.trzbyBezMarze === 0,
    trzbyPlacene: zaokrouhli2(trzbyPlacene),
    naklady: zaokrouhli2(r.naklady),
    hodnotaKonverzi: zaokrouhli2(r.hodnotaKonverzi),
    konverze: zaokrouhli2(r.konverze),
    nakladyPlatforem: Object.fromEntries(Object.entries(r.nakladyPlatforem).map(([k, v]) => [k, zaokrouhli2(v)])),
    kanaly: Object.fromEntries(Object.entries(r.kanaly).map(([k, v]) => [k, zaokrouhli2(v)]).sort((a, b) => b[1] - a[1])),
    objednavky: r.objednavky.size,
    pno: pno(r.naklady, r.trzby),
    // Objednávky One SEIL na zobrazení v GA4 v %; GA4 nevidí všechny návštěvy, poměr je proto horní odhad.
    objNaZobrazeni: r.zobrazeniWebu > 0 ? zaokrouhli2((r.objednavky.size / r.zobrazeniWebu) * 100) : null,
  };
  hotovy.stitky = stitkyRadku({ ...r, objednavky: r.objednavky }, kontext);
  return hotovy;
}

/**
 * Řádky z databáze → produkty, kategorie, skupiny a souhrn. Čistá funkce.
 *
 * - `objednavky`: řádky `objednavkyZaObdobi()` (id a atribuční sloupce),
 * - `polozky`: `polozkyObjednavek()` (order_id, sku, name, quantity, price s DPH, cost_price…),
 * - `reklama`: `{ platform, segment, naklady, kliky, zobrazeni, konverze, hodnota }` po produktech,
 * - `feed`: `{ sku, nazev, kategorie, skupina, kanal, ve_feedu }` – jeden řádek na SKU (už vybraný),
 * - `zamitnute`: klíče SKU zamítnuté v Merchant Center,
 * - `web`: `{ segment, zobrazeni, kosik, nakupy }` po produktech z GA4,
 * - `platformy`: `{ platform, naklady }` denní součty platforem (pokrytí nákladů),
 * - `marzePct`: odhad marže e-shopu pro položky bez nákupní ceny.
 */
export function sestavProdukty({ objednavky = [], polozky = [], reklama = [], web = [], feed = [], zamitnute = [], platformy = [], marzePct = null } = {}) {
  const produkty = new Map();
  const radek = (klic, sku) => {
    if (!produkty.has(klic)) produkty.set(klic, prazdnyRadek(klic, sku));
    return produkty.get(klic);
  };
  const kanalPodleObjednavky = new Map(objednavky.map(o => [String(o.id), kanalObjednavky(o)]));

  for (const p of polozky) {
    if (jePseudoPolozka(p.sku)) continue;
    const klic = klicSku(p.sku);
    if (!klic) continue;
    const kanal = kanalPodleObjednavky.get(String(p.order_id));
    if (!kanal) continue;  // položka objednávky mimo období nebo stornované
    const r = radek(klic, String(p.sku).trim());
    if (!r.nazevObjednavky && p.name) r.nazevObjednavky = String(p.name).trim();
    const m = marzeObjednavek([p], marzePct);
    r.kusy += Number(p.quantity) || 0;
    r.trzby += m.trzbyZbozi;
    r.marze += m.marze;
    r.trzbyBezMarze += m.bezMarze;
    if (m.odhadnute !== 0) r.odhadMarze = true;
    r.objednavky.add(String(p.order_id));
    r.kanaly[kanal] = (r.kanaly[kanal] ?? 0) + m.trzbyZbozi;
  }

  const bezProduktu = {};
  const zProduktu = {};
  for (const a of reklama) {
    const platform = String(a.platform);
    let klic = null;
    let sku = null;
    let nazev = '';
    if (platform === 'heureka') {
      const h = klicHeureky(a.segment);
      if (h?.klic) ({ klic, sku, nazev } = h);
    } else {
      sku = String(a.segment ?? '').trim();
      klic = klicSku(sku);
    }
    const naklady = Number(a.naklady) || 0;
    if (!klic) {
      bezProduktu[platform] = (bezProduktu[platform] ?? 0) + naklady;
      continue;
    }
    zProduktu[platform] = (zProduktu[platform] ?? 0) + naklady;
    const r = radek(klic, sku);
    if (!r.nazevReklamy && nazev) r.nazevReklamy = nazev;
    r.naklady += naklady;
    r.nakladyPlatforem[platform] = (r.nakladyPlatforem[platform] ?? 0) + naklady;
    r.kliky += Number(a.kliky) || 0;
    r.zobrazeni += Number(a.zobrazeni) || 0;
    r.konverze += Number(a.konverze) || 0;
    r.hodnotaKonverzi += Number(a.hodnota) || 0;
  }

  for (const w of web) {
    const sku = String(w.segment ?? '').trim();
    const klic = klicSku(sku);
    if (!klic || jePseudoPolozka(sku)) continue;
    const r = radek(klic, sku);
    r.zobrazeniWebu += Number(w.zobrazeni) || 0;
    r.doKosiku += Number(w.kosik) || 0;
    r.nakupyWebu += Number(w.nakupy) || 0;
  }

  const feedPodleKlice = new Map();
  // Názvy všech položek skupiny ve feedu, i neprodaných: název skupiny
  // z jediného prodaného produktu by byl název produktu („Bambule - 6“).
  const nazvySkupin = new Map();
  for (const f of feed) {
    const klic = klicSku(f.sku);
    if (klic && !feedPodleKlice.has(klic)) feedPodleKlice.set(klic, f);
    const skupina = String(f.skupina ?? '').trim();
    if (f.ve_feedu && skupina) {
      if (!nazvySkupin.has(skupina)) nazvySkupin.set(skupina, []);
      nazvySkupin.get(skupina).push(f.nazev);
    }
  }
  const zamitnuteKlice = new Set([...zamitnute].map(klicSku));
  const maFeed = feedPodleKlice.size > 0;

  for (const r of produkty.values()) {
    const f = feedPodleKlice.get(r.klic);
    r.veFeedu = Boolean(f?.ve_feedu);
    if (f?.ve_feedu && f.sku) r.sku = String(f.sku).trim();
    r.nazev = (f?.ve_feedu && String(f.nazev ?? '').trim()) || r.nazevObjednavky || r.nazevReklamy || String(f?.nazev ?? '').trim() || r.sku;
    r.kategorie = f?.ve_feedu ? (String(f.kategorie ?? '').trim() || BEZ_KATEGORIE) : MIMO_FEED;
    r.skupina = f?.ve_feedu ? String(f.skupina ?? '').trim() : '';
    r.zamitnuty = zamitnuteKlice.has(r.klic);
    delete r.nazevObjednavky;
    delete r.nazevReklamy;
  }

  const maReklamuPoProduktech = Object.values(zProduktu).some(v => v > 0);
  const kontext = { maReklamuPoProduktech };
  const hotove = [...produkty.values()].map(r => dokonci(r, kontext));

  const skupinyZeVsech = (klicRadku, popisRadku) => {
    const skupiny = new Map();
    for (const r of produkty.values()) {
      const k = klicRadku(r);
      if (!skupiny.has(k)) skupiny.set(k, { ...prazdnyRadek(k, k), produktu: 0, nazvy: [], zamitnutych: 0 });
      const s = skupiny.get(k);
      s.produktu += 1;
      s.nazvy.push(r.nazev);
      if (r.zamitnuty) s.zamitnutych += 1;
      for (const pole of ['kusy', 'trzby', 'marze', 'trzbyBezMarze', 'naklady', 'kliky', 'zobrazeni', 'konverze', 'hodnotaKonverzi', 'zobrazeniWebu', 'doKosiku', 'nakupyWebu']) s[pole] += r[pole];
      if (r.odhadMarze) s.odhadMarze = true;
      for (const o of r.objednavky) s.objednavky.add(o);
      for (const [kk, v] of Object.entries(r.kanaly)) s.kanaly[kk] = (s.kanaly[kk] ?? 0) + v;
      for (const [kk, v] of Object.entries(r.nakladyPlatforem)) s.nakladyPlatforem[kk] = (s.nakladyPlatforem[kk] ?? 0) + v;
    }
    return [...skupiny.values()].map((s) => {
      const nazev = popisRadku(s);
      const { nazvy, ...bezNazvu } = s;
      return { ...dokonci({ ...bezNazvu, zamitnuty: false }, kontext), nazev };
    });
  };

  const kategorie = skupinyZeVsech((r) => r.kategorie, (s) => s.klic);
  const maSkupiny = [...produkty.values()].some(r => r.skupina);
  const skupiny = maSkupiny
    ? skupinyZeVsech((r) => r.skupina || BEZ_SKUPINY, (s) => (s.klic === BEZ_SKUPINY ? BEZ_SKUPINY : nazevSkupiny(nazvySkupin.get(s.klic) ?? s.nazvy) ?? s.klic))
    : [];

  const vsechnyObjednavky = new Set();
  for (const r of produkty.values()) for (const o of r.objednavky) vsechnyObjednavky.add(o);
  const soucet = (pole) => zaokrouhli2(hotove.reduce((s, r) => s + (Number(r[pole]) || 0), 0));
  const nakladyPlatforem = Object.fromEntries(platformy.map(p => [p.platform, zaokrouhli2(Number(p.naklady) || 0)]));
  const souhrn = {
    produktu: hotove.length,
    kusy: soucet('kusy'),
    trzby: soucet('trzby'),
    marze: soucet('marze'),
    naklady: soucet('naklady'),
    objednavky: vsechnyObjednavky.size,
    pno: pno(soucet('naklady'), soucet('trzby')),
    stitky: Object.fromEntries(Object.keys(STITKY).map(k => [k, hotove.filter(r => r.stitky.includes(k)).length])),
    // Pokrytí: kolik z nákladů platformy (denní součet) je rozepsáno po produktech.
    pokryti: PLATFORMY_PRODUKTU
      .filter(p => (nakladyPlatforem[p] ?? 0) > 0 || (zProduktu[p] ?? 0) > 0)
      .map(p => ({
        platform: p,
        celkem: nakladyPlatforem[p] ?? 0,
        poProduktech: zaokrouhli2(zProduktu[p] ?? 0),
        bezProduktu: zaokrouhli2(bezProduktu[p] ?? 0),
      })),
    maFeed,
    maSkupiny,
    maReklamuPoProduktech,
    zobrazeniWebu: soucet('zobrazeniWebu'),
    doKosiku: soucet('doKosiku'),
    maWeb: web.some(w => (Number(w.zobrazeni) || 0) > 0 || (Number(w.kosik) || 0) > 0),
  };
  return { produkty: hotove, kategorie, skupiny, souhrn };
}

/**
 * Snímek feedů e-shopu: jeden řádek na SKU (bez ohledu na velikost), přednost
 * položka ve feedu před „prodané mimo feed“ a pak pořadí `PORADI_FEEDU`.
 * Jen zapnuté feedy, jako stránka Feedy.
 */
async function snimekFeedu(sql, shopId) {
  return sql`
    SELECT DISTINCT ON (lower(p.sku)) p.sku, p.nazev, p.kategorie, COALESCE(p.detail->>'skupina', '') AS skupina, p.kanal, p.ve_feedu
      FROM marketing_feed_polozky p
      JOIN marketing_feedy f ON f.id = p.feed_id AND f.active
     WHERE p.shop_id = ${shopId}
     ORDER BY lower(p.sku), p.ve_feedu DESC, array_position(${PORADI_FEEDU}::text[], p.kanal), p.nazev = ''`;
}

/** Data stránky Produkty pro e-shop a období [od, do]. */
export async function dataProduktu(sql, { shop, od, do: do_ }) {
  const [objednavky, reklama, web, feed, zamitnute, platformy] = await Promise.all([
    objednavkyZaObdobi(sql, { shopId: shop.id, od, do: do_ }),
    sql`
      SELECT platform, segment, SUM(cost)::float8 AS naklady, SUM(clicks)::int AS kliky, SUM(impressions)::int AS zobrazeni,
             SUM(conversions)::float8 AS konverze, SUM(conversion_value)::float8 AS hodnota
        FROM marketing_daily_stats
       WHERE shop_id = ${shop.id} AND segment_kind = 'product' AND platform IN ${sql(PLATFORMY_PRODUKTU)}
         AND date BETWEEN ${od} AND ${do_}
       GROUP BY platform, segment`,
    sql`
      SELECT segment, SUM(view_item)::int AS zobrazeni, SUM(add_to_cart)::int AS kosik, SUM(purchase)::int AS nakupy
        FROM marketing_daily_stats
       WHERE shop_id = ${shop.id} AND platform = 'ga4' AND segment_kind = 'product' AND date BETWEEN ${od} AND ${do_}
       GROUP BY segment`,
    snimekFeedu(sql, shop.id),
    sql`
      SELECT DISTINCT p.sku
        FROM marketing_feed_polozky p
        JOIN marketing_feedy f ON f.id = p.feed_id AND f.active
       WHERE p.shop_id = ${shop.id} AND p.merchant_stav = 'zamitnuto'`,
    sql`
      SELECT platform, SUM(cost)::float8 AS naklady
        FROM marketing_daily_stats
       WHERE shop_id = ${shop.id} AND segment_kind = '' AND platform IN ${sql(PLATFORMY_PRODUKTU)}
         AND date BETWEEN ${od} AND ${do_}
       GROUP BY platform`,
  ]);
  const polozky = await polozkyObjednavek(sql, objednavky.map(o => o.id));
  return sestavProdukty({
    objednavky, polozky, reklama, web, feed, platformy,
    zamitnute: zamitnute.map(z => z.sku),
    marzePct: shop.marketing_margin_pct,
  });
}

/** Bez diakritiky a malými písmeny – hledání „priz“ najde „Příze“. */
export function proHledani(text) {
  return String(text ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

/** Filtr (hledaný text, štítek) a řazení řádků pohledu. Vrací nové pole. */
export function filtrujARad(radky, { hledat = '', stitek = '', razeni = 'naklady' } = {}) {
  const hledany = proHledani(hledat).trim();
  const smer = RAZENI.get(razeni) ?? -1;
  const klic = RAZENI.has(razeni) ? razeni : 'naklady';
  const vybrane = (radky ?? []).filter((r) => {
    if (stitek && !r.stitky.includes(stitek)) return false;
    if (!hledany) return true;
    return [r.sku, r.nazev, r.kategorie, r.skupina].some(t => proHledani(t).includes(hledany));
  });
  return vybrane.sort((a, b) => {
    if (klic === 'nazev') return String(a.nazev).localeCompare(String(b.nazev), 'cs');
    const x = a[klic];
    const y = b[klic];
    if (x == null && y == null) return String(a.nazev).localeCompare(String(b.nazev), 'cs');
    if (x == null) return 1;
    if (y == null) return -1;
    return (x - y) * smer || (b.naklady - a.naklady) || (b.trzby - a.trzby) || String(a.nazev).localeCompare(String(b.nazev), 'cs');
  });
}
