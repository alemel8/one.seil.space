/**
 * Data stránky Marketing ve stejném rámci jako domovská stránka
 * (views/pages/marketing/prehled.ejs, kreslí public/js/domov.js).
 *
 * Jedno volání dataMarketingu() vrátí všechno pro čtyři stránky přehledu
 * (Výkon, Kampaně, Návštěvnost, Náklady) za zvolené období a e-shop:
 * souhrny, řady po krocích grafu, srovnání s předchozím obdobím, kanály
 * objednávek, platformy a kampaně, GA4, Search Console, Merchant, statistiky
 * e-shopu a náklady z přijatých faktur. Stránka ho dostane vložené v HTML,
 * po změně období nebo e-shopu z /api/marketing/prehled.
 *
 * Období, srovnání a kroky grafu jsou tytéž jako na domovské stránce
 * (src/prehled-domu.js), definice KPI jsou v hlavičce src/marketing/kpi.js,
 * náklady z faktur v src/marketing/faktury.js. E-shop: `?eshop=<slug>` jeden,
 * bez parametru všechny aktivní dohromady – součty se dělají v SQL přes
 * `shop_id = ANY(…)`, nic se nepočítá z procent jednotlivých e-shopů.
 *
 * ## Reklama, návštěvnost, organika
 *
 * - **Reklama** = placené platformy (Google Ads, Sklik, Zboží.cz, Heureka,
 *   Meta): zobrazení, kliky, konverze a hodnota podle platforem. CTR se
 *   počítá jen z platforem, které zobrazení posílají (Heureka je nemá),
 *   CPC z nákladů těchže platforem z API.
 * - **Návštěvnost** = GA4 (relace a uživatelé); konverzní poměr =
 *   objednávky Seilu / relace GA4. GA4 vidí jen návštěvy se souhlasem, číslo
 *   je proto horní odhad. Rozpady GA4 (kanály, kampaně, vstupní stránky,
 *   země) čtou jen řádky `platform = 'ga4'` svého druhu; kampaně GA4 nemají
 *   náklady a do tabulky kampaní placených platforem nepatří.
 * - **Organika** = Search Console (kliky, zobrazení, pozice), Merchant
 *   Center zvlášť – jeho reklamní část je už v Google Ads.
 */

import * as kpi from './kpi.js';
import { KANAL_POPIS, KANALY, bezDph, kanalZeSegmentuGa4, marzeObjednavek, rozdelPodleKanalu, rozpoctiManualniNakladPoDnech, seskupKanalyGa4, spoctiKpi, STAVY_MIMO_TRZBY } from './kpi.js';
import { rozlozKampan } from './adapters/ga4.js';
import { PLATFORMA_KANAL, PLATFORMA_POPIS as POPIS_PLATFORMY, varovaniZdroju } from './prehled.js';
import { nactiZdroje } from './zdroje.js';
import { fakturaProVyber, fakturyReklamy, nakladFakturyPoDnech, pokrytiFaktur, vyhodnotFaktury } from './faktury.js';
import { zaokrouhli2 } from './normalizace.js';
import { posledniDenMesice, rozsahCesky } from './obdobi.js';
import { krokyObdobi, obdobiPrehledu, predchoziObdobi } from '../prehled-domu.js';
import { prazskyCas, pridejDny } from '../prazsky-cas.js';
import { sVzhledem } from '../eshop-vzhled.js';

/** Názvy platforem v tabulkách a grafech; Meta bez závorky, ať se vejde do sloupce. */
const PLATFORMA_POPIS = { ...POPIS_PLATFORMY, meta: 'Meta' };

/** Placené platformy (mají náklady a reklamní metriky). */
export const PLACENE_PLATFORMY = ['google_ads', 'sklik', 'zbozi', 'heureka', 'meta'];

/** Pořadí platforem v tabulkách (graf nákladů má vlastní pořadí vrstev v domov.js); `ostatni` jen z ručních nákladů. */
export const PORADI_PLATFOREM = ['google_ads', 'sklik', 'zbozi', 'heureka', 'meta', 'ostatni'];

/**
 * Skupiny kanálů objednávek pro kartu „Odkud chodí objednávky“. Pořadí
 * je pořadí barev ověřené validátorem palety (sousední dvojice čitelné
 * i pro barvoslepé, světlý i tmavý režim), barvy v public/css/domov.css
 * (--k-<id>). Kanál drží svou barvu i v grafu nákladů po platformách.
 */
export const SKUPINY_KANALU = [
  { id: 'google_ads', nazev: 'Google Ads', kanaly: ['google_ads'] },
  { id: 'sklik', nazev: 'Sklik', kanaly: ['sklik'] },
  { id: 'organic', nazev: 'Organické hledání', kanaly: ['organic'] },
  { id: 'heureka', nazev: 'Heureka', kanaly: ['heureka'] },
  { id: 'meta', nazev: 'Meta', kanaly: ['meta'] },
  { id: 'direct', nazev: 'Přímý přístup', kanaly: ['direct'] },
  { id: 'zbozi', nazev: 'Zboží.cz', kanaly: ['zbozi'] },
  { id: 'ostatni', nazev: 'Ostatní', kanaly: ['email', 'social', 'referral', 'placene_jine'] },
  { id: 'neznamy', nazev: 'Bez atribuce', kanaly: ['neznamy'] },
];

const SKUPINA_KANALU = Object.fromEntries(SKUPINY_KANALU.flatMap(s => s.kanaly.map(k => [k, s.id])));


const POCET_KAMPANI = 40;
const POCET_DOTAZU = 25;
const POCET_KAMPANI_GA4 = 30;
const POCET_STRANEK = 25;
const POCET_ZEMI = 15;
const POCET_ZARIZENI = 10;

const NAZVY_ZEMI = new Intl.DisplayNames(['cs'], { type: 'region' });

/** Česky název země z ISO kódu GA4 („CZ“ → „Česko“); „(not set)“ a nesmysl → „Neurčeno“. */
export function nazevZeme(kod) {
  const k = String(kod ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(k)) return 'Neurčeno';
  try {
    return NAZVY_ZEMI.of(k) || k;
  } catch {
    return k;
  }
}

const cislo = (v) => Number(v) || 0;
const podil = (a, b) => (b > 0 ? zaokrouhli2((a / b) * 100) : null);
const deleno = (a, b) => (b > 0 ? zaokrouhli2(a / b) : null);

/** Klíč kroku grafu pro den: den, pondělí jeho týdne, nebo první den měsíce (jako date_trunc). */
/** Zařízení z GA4 (`deviceCategory`) česky; neznámé tak, jak přišlo. */
const ZARIZENI = { desktop: 'Počítač', mobile: 'Mobil', tablet: 'Tablet', smart_tv: 'Televize' };
export function nazevZarizeni(kod) {
  const k = String(kod ?? '').trim().toLowerCase();
  if (!k || k === '(not set)') return 'Neurčeno';
  return ZARIZENI[k] ?? String(kod).trim();
}

/**
 * Noví uživatelé, míra zapojení a průměrná doba z denních součtů GA4.
 * Míry jen ze dnů s měřením (`measured_*`, viz statistikyPoDnech);
 * `zapojeniPokryti` = podíl návštěv, u kterých měření je (100 = všechny).
 */
export function zapojeniSouhrnu(r) {
  const navstevy = cislo(r.sessions);
  const mereno = cislo(r.measured_sessions);
  const uzivateleMereno = cislo(r.measured_users);
  return {
    noviUzivatele: cislo(r.new_users),
    podilNovych: podil(cislo(r.new_users), uzivateleMereno),
    zapojeneNavstevy: cislo(r.engaged_sessions),
    zapojeni: podil(cislo(r.engaged_sessions), mereno),
    prumernaDoba: mereno > 0 ? Math.round(cislo(r.engagement_seconds) / mereno) : null,
    zapojeniPokryti: navstevy > 0 ? podil(mereno, navstevy) : null,
  };
}

export function klicKroku(den, krok) {
  if (krok === 'day') return den;
  if (krok === 'month') return `${den.slice(0, 7)}-01`;
  const denVTydnu = (new Date(`${den}T00:00:00Z`).getUTCDay() + 6) % 7;
  return pridejDny(den, -denVTydnu);
}

/** Mapa `{ den: hodnota }` sečtená do kroků → pole podle `kroky`, na haléře. */
function radaZDnu(poDnech, kroky, krok) {
  const podleKroku = {};
  for (const [den, v] of Object.entries(poDnech)) {
    const k = klicKroku(den, krok);
    podleKroku[k] = (podleKroku[k] || 0) + v;
  }
  return kroky.map(k => zaokrouhli2(podleKroku[k.klic] || 0));
}

const pricti = (mapa, klic, v) => { mapa[klic] = (mapa[klic] || 0) + v; };

// ── SQL ────────────────────────────────────────────────────────

/** Aktivní e-shopy s barvou a logem, Toneráček první (i pro Teď na webu, ./ted-na-webu.js). */
export async function nactiEshopy(sql) {
  const rows = await sql`
    SELECT id, slug, name, url, logo_mark_url, color_primary,
           marketing_margin_pct::float8 AS marketing_margin_pct,
           marketing_pno_alert_pct::float8 AS marketing_pno_alert_pct
      FROM shops WHERE active = TRUE
     ORDER BY (slug = 'toneracek') DESC, name`;
  return rows.map(sVzhledem);
}

/**
 * Denní součty platforem po dnech a platformách (jen `segment_kind = ''`).
 *
 * Noví uživatelé a zapojení (migrace 084) chodí jen ze synchronizací po ní:
 * starší dny GA4 mají nuly, dokud je nedoplní ruční synchronizace historie.
 * Míry se proto počítají jen ze dnů, kde už měření je (`measured_*`) –
 * jinak by stará data míru zapojení i podíl nových stáhla k nule.
 */
function statistikyPoDnech(sql, ids, od, do_) {
  return sql`
    SELECT date::text AS den, platform,
           SUM(cost)::float8 AS cost,
           SUM(impressions)::int AS impressions,
           SUM(clicks)::int AS clicks,
           (SUM(clicks) FILTER (WHERE impressions > 0))::int AS clicks_imp,
           (SUM(cost) FILTER (WHERE clicks > 0))::float8 AS cost_clicks,
           SUM(conversions)::float8 AS conversions,
           SUM(conversion_value)::float8 AS conversion_value,
           SUM(sessions)::int AS sessions,
           SUM(total_users)::int AS total_users,
           SUM(new_users)::int AS new_users,
           SUM(engaged_sessions)::int AS engaged_sessions,
           SUM(engagement_seconds)::int AS engagement_seconds,
           (SUM(sessions) FILTER (WHERE new_users + engaged_sessions + engagement_seconds > 0))::int AS measured_sessions,
           (SUM(total_users) FILTER (WHERE new_users + engaged_sessions + engagement_seconds > 0))::int AS measured_users,
           SUM(view_item)::int AS view_item,
           SUM(add_to_cart)::int AS add_to_cart,
           SUM(begin_checkout)::int AS begin_checkout,
           SUM(purchase)::int AS purchase,
           SUM(position_sum)::float8 AS position_sum,
           SUM(searches)::int AS searches,
           SUM(searches_no_result)::int AS searches_no_result,
           SUM(carts_abandoned)::int AS carts_abandoned,
           SUM(carts_value)::float8 AS carts_value
      FROM marketing_daily_stats
     WHERE shop_id = ANY(${ids}) AND segment_kind = '' AND date BETWEEN ${od} AND ${do_}
     GROUP BY 1, 2`;
}

/** Totéž jen po platformách (srovnání s předchozím obdobím). */
function statistikyPlatforem(sql, ids, od, do_) {
  return sql`
    SELECT platform,
           SUM(cost)::float8 AS cost, SUM(impressions)::int AS impressions, SUM(clicks)::int AS clicks,
           (SUM(clicks) FILTER (WHERE impressions > 0))::int AS clicks_imp,
           SUM(conversions)::float8 AS conversions, SUM(sessions)::int AS sessions, SUM(total_users)::int AS total_users,
           SUM(new_users)::int AS new_users, SUM(engaged_sessions)::int AS engaged_sessions,
           SUM(engagement_seconds)::int AS engagement_seconds,
           (SUM(sessions) FILTER (WHERE new_users + engaged_sessions + engagement_seconds > 0))::int AS measured_sessions,
           (SUM(total_users) FILTER (WHERE new_users + engaged_sessions + engagement_seconds > 0))::int AS measured_users
      FROM marketing_daily_stats
     WHERE shop_id = ANY(${ids}) AND segment_kind = '' AND date BETWEEN ${od} AND ${do_}
     GROUP BY 1`;
}

function rucniNakladyEshopu(sql, ids, od, do_) {
  return sql`
    SELECT id, shop_id, platform, date_from::text AS date_from, date_to::text AS date_to,
           amount::float8 AS amount, invoice_id
      FROM marketing_manual_costs
     WHERE shop_id = ANY(${ids}) AND date_from <= ${do_} AND date_to >= ${od}`;
}

function objednavkySouhrn(sql, ids, od, do_) {
  return sql`
    SELECT COUNT(*)::int AS pocet, COALESCE(SUM(o.total_price), 0)::float8 AS trzby_s_dph
      FROM shop_orders o
     WHERE o.shop_id = ANY(${ids}) AND ${kpi.podminkaObdobi(sql, od, do_)}
       AND o.status NOT IN ${sql(STAVY_MIMO_TRZBY)}`;
}

function kampane(sql, ids, od, do_) {
  return sql`
    SELECT s.slug AS eshop, m.platform, m.segment AS nazev,
           SUM(m.cost)::float8 AS cost, SUM(m.impressions)::int AS impressions, SUM(m.clicks)::int AS clicks,
           SUM(m.conversions)::float8 AS conversions, SUM(m.conversion_value)::float8 AS conversion_value
      FROM marketing_daily_stats m JOIN shops s ON s.id = m.shop_id
     WHERE m.shop_id = ANY(${ids}) AND m.segment_kind = 'campaign' AND m.platform = ANY(${PLACENE_PLATFORMY})
       AND m.date BETWEEN ${od} AND ${do_}
     GROUP BY 1, 2, 3
     ORDER BY 4 DESC, 6 DESC, 3
     LIMIT ${POCET_KAMPANI}`;
}

/**
 * Rozpadové řádky GA4 se spojí s denním součtem téhož e-shopu a dne: návštěvy
 * dne, který už má měření zapojení (migrace 084), jdou do `measured_sessions`.
 * Podle součtu, ne podle řádku rozpadu – kanál samých odskoků má zapojení
 * opravdu nulové, ne neznámé.
 */
function dnyMereniGa4(sql) {
  return sql`
      LEFT JOIN marketing_daily_stats d
        ON d.shop_id = m.shop_id AND d.platform = 'ga4' AND d.date = m.date AND d.segment_kind = '' AND d.segment = ''
       AND d.new_users + d.engaged_sessions + d.engagement_seconds > 0`;
}

function kanalyGa4(sql, ids, od, do_) {
  return sql`
    SELECT m.segment, SUM(m.sessions)::int AS sessions, SUM(m.total_users)::int AS total_users,
           SUM(m.engaged_sessions)::int AS engaged_sessions,
           (SUM(m.sessions) FILTER (WHERE d.id IS NOT NULL))::int AS measured_sessions,
           SUM(m.purchase)::int AS purchase, SUM(m.purchase_revenue)::float8 AS purchase_revenue
      FROM marketing_daily_stats m
      ${dnyMereniGa4(sql)}
     WHERE m.shop_id = ANY(${ids}) AND m.platform = 'ga4' AND m.segment_kind = 'channel' AND m.date BETWEEN ${od} AND ${do_}
     GROUP BY 1`;
}

/**
 * Rozpad GA4 jednoho druhu (kampaně, vstupní stránky, země, zařízení): nejvíc
 * návštěv první. Zapojení a doba jsou součty (migrace 084), míra se počítá
 * až z nich – průměr měr po dnech by vážil malé dny stejně jako velké.
 */
function rozpadGa4(sql, ids, od, do_, druh, limit) {
  return sql`
    SELECT m.segment, SUM(m.sessions)::int AS sessions, SUM(m.purchase)::int AS purchase,
           SUM(m.purchase_revenue)::float8 AS purchase_revenue,
           SUM(m.total_users)::int AS total_users, SUM(m.new_users)::int AS new_users,
           SUM(m.engaged_sessions)::int AS engaged_sessions, SUM(m.engagement_seconds)::int AS engagement_seconds,
           (SUM(m.sessions) FILTER (WHERE d.id IS NOT NULL))::int AS measured_sessions
      FROM marketing_daily_stats m
      ${dnyMereniGa4(sql)}
     WHERE m.shop_id = ANY(${ids}) AND m.platform = 'ga4' AND m.segment_kind = ${druh} AND m.date BETWEEN ${od} AND ${do_}
     GROUP BY 1
     ORDER BY 2 DESC, 3 DESC, 1
     LIMIT ${limit}`;
}

function dotazySearchConsole(sql, ids, od, do_) {
  return sql`
    SELECT segment AS dotaz, SUM(clicks)::int AS clicks, SUM(impressions)::int AS impressions,
           SUM(position_sum)::float8 AS position_sum
      FROM marketing_daily_stats
     WHERE shop_id = ANY(${ids}) AND platform = 'search_console' AND segment_kind = 'query' AND date BETWEEN ${od} AND ${do_}
     GROUP BY 1
     ORDER BY 2 DESC, 3 DESC, 1
     LIMIT ${POCET_DOTAZU}`;
}

/** Stav položek Merchant Center: poslední den s daty v období, za každý e-shop zvlášť a sečtený. */
async function stavMerchantu(sql, ids, od, do_) {
  const rows = await sql`
    SELECT DISTINCT ON (shop_id) shop_id, date::text AS den, approved_items, disapproved_items
      FROM marketing_daily_stats
     WHERE shop_id = ANY(${ids}) AND platform = 'merchant' AND segment_kind = '' AND date BETWEEN ${od} AND ${do_}
     ORDER BY shop_id, date DESC`;
  return {
    den: rows.map(r => r.den).sort().pop() ?? null,
    schvalene: rows.reduce((s, r) => s + cislo(r.approved_items), 0),
    zamitnute: rows.reduce((s, r) => s + cislo(r.disapproved_items), 0),
  };
}

/** Dny s nákladem z API po e-shopech a platformách (varování o překryvu s ručním nákladem). */
function dnyNakladuApi(sql, ids, od, do_) {
  return sql`
    SELECT shop_id, platform, date::text AS den
      FROM marketing_daily_stats
     WHERE shop_id = ANY(${ids}) AND segment_kind = '' AND cost > 0 AND date BETWEEN ${od} AND ${do_}
     GROUP BY 1, 2, 3`;
}

/** Měsíční náklady z API po platformách pro srovnání s fakturami (celé měsíce). */
function apiPoMesicich(sql, ids, od, do_) {
  return sql`
    SELECT to_char(date, 'YYYY-MM') AS mesic, platform, SUM(cost)::float8 AS cost
      FROM marketing_daily_stats
     WHERE shop_id = ANY(${ids}) AND segment_kind = '' AND cost > 0 AND date BETWEEN ${od} AND ${do_}
     GROUP BY 1, 2`;
}

// ── Skládání ───────────────────────────────────────────────────

/** Ruční náklady a započtené faktury jako `{ den: Kč }` celkem a po platformách. */
function nakladyMimoApi(rucni, faktury, od, do_) {
  const rucniDny = {};
  const fakturyDny = {};
  const platformy = {};
  for (const n of rucni) {
    for (const [den, v] of Object.entries(rozpoctiManualniNakladPoDnech(n, od, do_))) {
      pricti(rucniDny, den, v);
      const p = (platformy[n.platform] ??= { rucni: 0, faktury: 0, dny: {} });
      p.rucni += v;
      pricti(p.dny, den, v);
    }
  }
  for (const f of faktury) {
    for (const [den, v] of Object.entries(nakladFakturyPoDnech(f, od, do_))) {
      pricti(fakturyDny, den, v);
      const p = (platformy[f.platform] ??= { rucni: 0, faktury: 0, dny: {} });
      p.faktury += v;
      pricti(p.dny, den, v);
    }
  }
  const soucet = (m) => Object.values(m).reduce((s, v) => s + v, 0);
  return { rucniDny, fakturyDny, platformy, rucni: zaokrouhli2(soucet(rucniDny)), faktury: zaokrouhli2(soucet(fakturyDny)) };
}

function prazdnySouhrn() {
  return {
    trzby: 0, trzbySDph: 0, objednavky: 0, zaplaceno: 0,
    naklady: 0, nakladyApi: 0, nakladyRucni: 0, nakladyFaktury: 0,
    pno: null, roas: null, cpa: null, prumerna: null, marze: null, podilOdhadu: 0, zisk: null, roi: null,
    reklama: { zobrazeni: 0, kliky: 0, ctr: null, cpc: null, konverze: 0, hodnota: 0 },
    navstevy: 0, uzivatele: 0, konverzniPomer: null, ...zapojeniSouhrnu({}),
    organika: { kliky: 0, zobrazeni: 0, ctr: null, pozice: null },
  };
}

/**
 * Všechno pro stránku Marketing. `query`: obdobi (jako domovská stránka),
 * od, do, eshop (slug; jiný nebo prázdný = všechny aktivní e-shopy).
 */
export async function dataMarketingu(sql, query = {}, ted = new Date(), { rozsah = null } = {}) {
  const dnes = prazskyCas(ted).datum;
  const obdobi = obdobiPrehledu(query, dnes);
  const predchozi = predchoziObdobi(obdobi.od, obdobi.do, dnes);
  const { krok, kroky } = krokyObdobi(obdobi.od, obdobi.do, dnes);
  const { od, do: do_ } = obdobi;

  // Rozsah e-shopů uživatele (src/rozsah-eshopu.js): „všechny“ jsou jen ty
  // jeho. Komu faktura patří, se ale určuje přes všechny e-shopy.
  const aktivni = await nactiEshopy(sql);
  const vsechny = rozsah ? aktivni.filter(e => rozsah.includes(e.id)) : aktivni;
  const slug = typeof query.eshop === 'string' ? query.eshop.trim().toLowerCase() : '';
  const zvoleny = vsechny.find(e => e.slug === slug) ?? null;
  const eshopy = zvoleny ? [zvoleny] : vsechny;
  const ids = eshopy.map(e => e.id);

  const zaklad = {
    obdobi: { ...obdobi, dnes }, predchozi, krok, kroky,
    eshopy: vsechny.map(e => ({ id: e.id, slug: e.slug, nazev: e.name, barva: e.barva, logo: e.logo, iniciala: e.iniciala })),
    eshop: zvoleny?.slug ?? null,
    prahPno: zvoleny && zvoleny.marketing_pno_alert_pct > 0 ? zvoleny.marketing_pno_alert_pct : null,
  };
  if (!ids.length) {
    return {
      ...zaklad, souhrn: prazdnySouhrn(), pred: {}, rady: {}, nakladyPlatforem: [], kanaly: [], skupiny: [], pokryti: 0,
      platformy: [], kampane: [], ga4: { ma: false, kroky: [], kanaly: [], kampane: [], stranky: [], zeme: [], zarizeni: [] }, organika: { ma: false, dotazy: [] },
      merchant: { ma: false }, eshopStat: { ma: false }, faktury: { polozky: [], zapocteno: 0, kontrola: 0, nepriradene: 0, rozpoctene: 0 },
      mesice: [], varovani: [], upozorneni: {},
    };
  }

  // Faktury a ruční náklady se berou za celé měsíce od začátku předchozího
  // období do konce tohoto: faktura patří celému měsíci DUZP.
  const sirokeOd = predchozi.od < od ? predchozi.od : od;
  const mesiceOd = `${od.slice(0, 7)}-01`;
  const mesiceDo = posledniDenMesice(do_);

  const [
    statDny, statPred, rucni, rucniPred, objPred, kampaneRows, ga4Rows, dotazyRows, merchant,
    fakturyRows, pokryti, apiMesice, rucniMesice, zdrojeEshopu, objednavkyEshopu, apiDny,
    ga4KampaneRows, ga4StrankyRows, ga4ZemeRows, ga4ZarizeniRows,
  ] = await Promise.all([
    statistikyPoDnech(sql, ids, od, do_),
    statistikyPlatforem(sql, ids, predchozi.od, predchozi.do),
    rucniNakladyEshopu(sql, ids, od, do_),
    rucniNakladyEshopu(sql, ids, predchozi.od, predchozi.do),
    objednavkySouhrn(sql, ids, predchozi.od, predchozi.do),
    kampane(sql, ids, od, do_),
    kanalyGa4(sql, ids, od, do_),
    dotazySearchConsole(sql, ids, od, do_),
    stavMerchantu(sql, ids, od, do_),
    fakturyReklamy(sql, sirokeOd < mesiceOd ? sirokeOd : mesiceOd, mesiceDo),
    pokrytiFaktur(sql, sirokeOd < mesiceOd ? sirokeOd : mesiceOd, mesiceDo),
    apiPoMesicich(sql, ids, mesiceOd, mesiceDo),
    rucniNakladyEshopu(sql, ids, mesiceOd, mesiceDo),
    Promise.all(eshopy.map(async e => ({ e, zdroje: await nactiZdroje(sql, e.id) }))),
    Promise.all(eshopy.map(async e => ({ e, objednavky: await kpi.objednavkyZaObdobi(sql, { shopId: e.id, od, do: do_ }) }))),
    dnyNakladuApi(sql, ids, od, do_),
    rozpadGa4(sql, ids, od, do_, 'campaign', POCET_KAMPANI_GA4),
    rozpadGa4(sql, ids, od, do_, 'page', POCET_STRANEK),
    rozpadGa4(sql, ids, od, do_, 'country', POCET_ZEMI),
    rozpadGa4(sql, ids, od, do_, 'device', POCET_ZARIZENI),
  ]);

  // ── Objednávky, tržby, marže ──
  const objednavky = objednavkyEshopu.flatMap(x => x.objednavky.map(o => ({ ...o, shopId: x.e.id })));
  const polozky = await kpi.polozkyObjednavek(sql, objednavky.map(o => o.id));
  const shopObjednavky = new Map(objednavky.map(o => [o.id, o.shopId]));
  // Marže po e-shopech (každý má svůj odhad v procentech). Zisk po reklamě
  // jen když marži znají všechny vybrané e-shopy s objednávkami: náklady
  // e-shopu bez marže by zisk stáhly bez protiváhy.
  let marze = 0;
  let maMarzi = false;
  let trzbyOdhadu = 0;
  let trzbySMarzi = 0;
  const bezMarze = [];
  for (const e of eshopy) {
    const vlastni = polozky.filter(p => shopObjednavky.get(p.order_id) === e.id);
    const m = marzeObjednavek(vlastni, e.marketing_margin_pct);
    if (m.trzbyZbozi - m.bezMarze > 0) {
      maMarzi = true;
      marze += m.marze;
      trzbySMarzi += m.trzbyZbozi - m.bezMarze;
      trzbyOdhadu += (m.trzbyZbozi - m.bezMarze) * (m.podilOdhadu || 0);
    }
    if (m.bezMarze > 0) bezMarze.push(e.name);
  }
  const trzbySDph = objednavky.reduce((s, o) => s + cislo(o.total_price), 0);
  const trzby = bezDph(trzbySDph);
  const zaplaceno = bezDph(objednavky.filter(o => o.zaplaceno === true).reduce((s, o) => s + cislo(o.total_price), 0));

  const trzbyDny = {};
  const objednavkyDny = {};
  for (const o of objednavky) {
    const den = prazskyCas(new Date(o.created_at)).datum;
    pricti(trzbyDny, den, bezDph(o.total_price));
    pricti(objednavkyDny, den, 1);
  }

  // ── Faktury: komu patří a co se počítá ──
  // Ve výběru všech e-shopů celé, u jednoho e-shopu jeho podíl (faktura víc
  // e-shopů se rozpočítá podle nákladů z API, src/marketing/faktury.js).
  const vyhodnocene = vyhodnotFaktury(fakturyRows, pokryti, aktivni.map(e => e.id));
  const vsechnyEshopy = !zvoleny && !rozsah;
  const fakturyVyberu = vyhodnocene.map(f => fakturaProVyber(f, ids, vsechnyEshopy)).filter(Boolean);
  const mimoApi = nakladyMimoApi(rucni, fakturyVyberu, od, do_);
  const mimoApiPred = nakladyMimoApi(rucniPred, fakturyVyberu, predchozi.od, predchozi.do);

  // ── Denní statistiky: platformy, řady ──
  const platformy = {};
  const dny = {
    naklady: {}, api: {}, zobrazeni: {}, kliky: {}, klikyZ: {}, konverze: {}, navstevy: {}, uzivatele: {},
    zapojene: {}, navstevyMereno: {}, orgKliky: {}, orgZobrazeni: {},
  };
  const funnel = {
    sessions: 0, total_users: 0, new_users: 0, engaged_sessions: 0, engagement_seconds: 0, measured_sessions: 0, measured_users: 0,
    view_item: 0, add_to_cart: 0, begin_checkout: 0, purchase: 0, dni: 0,
  };
  const organika = { clicks: 0, impressions: 0, position_sum: 0, dni: 0 };
  const merchantSoucet = { clicks: 0, impressions: 0, dni: 0 };
  const eshopStat = { searches: 0, searches_no_result: 0, carts_abandoned: 0, carts_value: 0, dni: 0 };
  let klikySeZobrazenim = 0;
  let nakladySKliky = 0;

  for (const r of statDny) {
    const p = r.platform;
    pricti(dny.naklady, r.den, cislo(r.cost));
    pricti(dny.api, r.den, cislo(r.cost));
    if (PLACENE_PLATFORMY.includes(p)) {
      const x = (platformy[p] ??= { zobrazeni: 0, kliky: 0, api: 0, konverze: 0, hodnota: 0, klikySeZobrazenim: 0, nakladySKliky: 0, dny: {} });
      x.zobrazeni += cislo(r.impressions);
      x.kliky += cislo(r.clicks);
      x.api += cislo(r.cost);
      x.konverze += cislo(r.conversions);
      x.hodnota += cislo(r.conversion_value);
      x.klikySeZobrazenim += cislo(r.clicks_imp);
      x.nakladySKliky += cislo(r.cost_clicks);
      pricti(x.dny, r.den, cislo(r.cost));
      pricti(dny.zobrazeni, r.den, cislo(r.impressions));
      pricti(dny.kliky, r.den, cislo(r.clicks));
      pricti(dny.klikyZ, r.den, cislo(r.clicks_imp));
      pricti(dny.konverze, r.den, cislo(r.conversions));
      klikySeZobrazenim += cislo(r.clicks_imp);
      nakladySKliky += cislo(r.cost_clicks);
    } else if (p === 'ga4') {
      for (const k of Object.keys(funnel)) if (k !== 'dni') funnel[k] += cislo(r[k]);
      funnel.dni += 1;
      pricti(dny.navstevy, r.den, cislo(r.sessions));
      pricti(dny.uzivatele, r.den, cislo(r.total_users));
      pricti(dny.zapojene, r.den, cislo(r.engaged_sessions));
      pricti(dny.navstevyMereno, r.den, cislo(r.measured_sessions));
    } else if (p === 'search_console') {
      organika.clicks += cislo(r.clicks);
      organika.impressions += cislo(r.impressions);
      organika.position_sum += cislo(r.position_sum);
      organika.dni += 1;
      pricti(dny.orgKliky, r.den, cislo(r.clicks));
      pricti(dny.orgZobrazeni, r.den, cislo(r.impressions));
    } else if (p === 'merchant') {
      merchantSoucet.clicks += cislo(r.clicks);
      merchantSoucet.impressions += cislo(r.impressions);
      merchantSoucet.dni += 1;
    } else if (p === 'eshop') {
      for (const k of ['searches', 'searches_no_result', 'carts_abandoned', 'carts_value']) eshopStat[k] += cislo(r[k]);
      eshopStat.dni += 1;
    }
  }
  for (const [den, v] of Object.entries(mimoApi.rucniDny)) pricti(dny.naklady, den, v);
  for (const [den, v] of Object.entries(mimoApi.fakturyDny)) pricti(dny.naklady, den, v);

  const nakladyApi = zaokrouhli2(Object.values(platformy).reduce((s, x) => s + x.api, 0));
  const naklady = zaokrouhli2(nakladyApi + mimoApi.rucni + mimoApi.faktury);
  const reklama = {
    zobrazeni: Object.values(platformy).reduce((s, x) => s + x.zobrazeni, 0),
    kliky: Object.values(platformy).reduce((s, x) => s + x.kliky, 0),
    konverze: zaokrouhli2(Object.values(platformy).reduce((s, x) => s + x.konverze, 0)),
    hodnota: zaokrouhli2(Object.values(platformy).reduce((s, x) => s + x.hodnota, 0)),
  };
  reklama.ctr = podil(klikySeZobrazenim, reklama.zobrazeni);
  reklama.cpc = deleno(nakladySKliky, reklama.kliky);

  const k = spoctiKpi({ trzbyBezDph: trzby, pocetObjednavek: objednavky.length, naklady, marze: maMarzi ? zaokrouhli2(marze) : null });
  const souhrn = {
    trzby, trzbySDph: zaokrouhli2(trzbySDph), objednavky: objednavky.length, zaplaceno,
    naklady, nakladyApi, nakladyRucni: mimoApi.rucni, nakladyFaktury: mimoApi.faktury,
    pno: k.pno, roas: k.roas, cpa: k.cpa, prumerna: k.prumerna,
    marze: maMarzi ? zaokrouhli2(marze) : null,
    podilOdhadu: trzbySMarzi > 0 ? zaokrouhli2(trzbyOdhadu / trzbySMarzi) : 0,
    zisk: bezMarze.length ? null : k.zisk, roi: bezMarze.length ? null : k.roi, bezMarze,
    reklama,
    navstevy: funnel.sessions, uzivatele: funnel.total_users,
    konverzniPomer: funnel.sessions > 0 ? podil(objednavky.length, funnel.sessions) : null,
    ...zapojeniSouhrnu(funnel),
    organika: {
      kliky: organika.clicks, zobrazeni: organika.impressions,
      ctr: podil(organika.clicks, organika.impressions),
      pozice: organika.impressions > 0 ? zaokrouhli2(organika.position_sum / organika.impressions) : null,
    },
  };

  // ── Předchozí období ──
  const predPlat = Object.fromEntries(statPred.map(r => [r.platform, r]));
  const predPlacene = PLACENE_PLATFORMY.map(p => predPlat[p]).filter(Boolean);
  const predNaklady = statPred.reduce((s, r) => s + cislo(r.cost), 0) + mimoApiPred.rucni + mimoApiPred.faktury;
  const pred = {
    rozsah: predchozi.rozsah,
    trzby: bezDph(objPred[0]?.trzby_s_dph), objednavky: cislo(objPred[0]?.pocet),
    naklady: zaokrouhli2(predNaklady),
    nakladyApi: zaokrouhli2(statPred.reduce((s, r) => s + cislo(r.cost), 0)),
    nakladyRucni: mimoApiPred.rucni, nakladyFaktury: mimoApiPred.faktury,
    zobrazeni: predPlacene.reduce((s, r) => s + cislo(r.impressions), 0),
    kliky: predPlacene.reduce((s, r) => s + cislo(r.clicks), 0),
    klikyZ: predPlacene.reduce((s, r) => s + cislo(r.clicks_imp), 0),
    konverze: zaokrouhli2(predPlacene.reduce((s, r) => s + cislo(r.conversions), 0)),
    navstevy: cislo(predPlat.ga4?.sessions), uzivatele: cislo(predPlat.ga4?.total_users),
    ...zapojeniSouhrnu(predPlat.ga4 ?? {}),
    orgKliky: cislo(predPlat.search_console?.clicks), orgZobrazeni: cislo(predPlat.search_console?.impressions),
  };
  pred.pno = pred.trzby > 0 && pred.naklady > 0 ? zaokrouhli2((pred.naklady / pred.trzby) * 100) : null;

  // ── Řady po krocích ──
  const rada = (m) => radaZDnu(m, kroky, krok);
  const rady = {
    trzby: rada(trzbyDny), objednavky: rada(objednavkyDny), naklady: rada(dny.naklady),
    nakladyApi: rada(dny.api), nakladyRucni: rada(mimoApi.rucniDny), nakladyFaktury: rada(mimoApi.fakturyDny),
    zobrazeni: rada(dny.zobrazeni), kliky: rada(dny.kliky), klikyZ: rada(dny.klikyZ), konverze: rada(dny.konverze),
    navstevy: rada(dny.navstevy), uzivatele: rada(dny.uzivatele),
    zapojene: rada(dny.zapojene), navstevyMereno: rada(dny.navstevyMereno),
    orgKliky: rada(dny.orgKliky), orgZobrazeni: rada(dny.orgZobrazeni),
  };

  // ── Kanály objednávek ──
  const { kanaly: poKanalech, pokrytiAtribuce } = rozdelPodleKanalu(objednavky);
  const nakladyKanalu = {};
  const platformyNakladu = new Set([...Object.keys(platformy), ...Object.keys(mimoApi.platformy)]);
  const radkyPlatforem = [...platformyNakladu]
    .map(p => {
      const x = platformy[p] ?? { zobrazeni: 0, kliky: 0, api: 0, konverze: 0, hodnota: 0, klikySeZobrazenim: 0, nakladySKliky: 0, dny: {} };
      const m = mimoApi.platformy[p] ?? { rucni: 0, faktury: 0, dny: {} };
      const kanal = PLATFORMA_KANAL[p];
      const nakladyP = zaokrouhli2(x.api + m.rucni + m.faktury);
      if (kanal) pricti(nakladyKanalu, kanal, nakladyP);
      const obj = kanal ? poKanalech[kanal] : { pocet: 0, trzbyBezDph: 0 };
      return {
        platform: p, popis: PLATFORMA_POPIS[p] ?? p,
        zobrazeni: x.zobrazeni, kliky: x.kliky,
        ctr: podil(x.klikySeZobrazenim, x.zobrazeni), cpc: deleno(x.nakladySKliky, x.kliky),
        naklady: nakladyP, api: zaokrouhli2(x.api), rucni: zaokrouhli2(m.rucni), faktury: zaokrouhli2(m.faktury),
        konverze: zaokrouhli2(x.konverze), hodnota: zaokrouhli2(x.hodnota),
        roasPlatformy: deleno(x.hodnota, x.api),
        objednavky: obj.pocet, trzby: obj.trzbyBezDph,
        pno: obj.trzbyBezDph > 0 && nakladyP > 0 ? podil(nakladyP, obj.trzbyBezDph) : null,
        cpa: obj.pocet > 0 && nakladyP > 0 ? deleno(nakladyP, obj.pocet) : null,
        rada: rada(Object.entries(x.dny).concat(Object.entries(m.dny)).reduce((acc, [d, v]) => (pricti(acc, d, v), acc), {})),
      };
    })
    .filter(r => r.naklady > 0 || r.zobrazeni > 0 || r.kliky > 0 || r.konverze > 0)
    .sort((a, b) => PORADI_PLATFOREM.indexOf(a.platform) - PORADI_PLATFOREM.indexOf(b.platform));

  const kanaly = KANALY
    .map(kanal => ({
      kanal, popis: KANAL_POPIS[kanal], skupina: SKUPINA_KANALU[kanal],
      pocet: poKanalech[kanal].pocet, trzby: poKanalech[kanal].trzbyBezDph,
      naklady: zaokrouhli2(nakladyKanalu[kanal] || 0),
    }))
    .filter(r => r.pocet > 0 || r.naklady > 0);
  for (const r of kanaly) r.pno = r.trzby > 0 && r.naklady > 0 ? podil(r.naklady, r.trzby) : null;
  const skupiny = SKUPINY_KANALU.map(s => {
    const radky = kanaly.filter(r => r.skupina === s.id);
    return {
      id: s.id, nazev: s.nazev,
      popis: s.kanaly.map(kk => KANAL_POPIS[kk]).join(', '),
      pocet: radky.reduce((a, r) => a + r.pocet, 0),
      trzby: zaokrouhli2(radky.reduce((a, r) => a + r.trzby, 0)),
      naklady: zaokrouhli2(radky.reduce((a, r) => a + r.naklady, 0)),
    };
  });

  // ── GA4 ──
  const ga4Kanaly = seskupKanalyGa4(ga4Rows);
  const ga4 = {
    ma: funnel.dni > 0,
    kroky: [
      ['Návštěvy', funnel.sessions], ['Zobrazení produktu', funnel.view_item], ['Přidání do košíku', funnel.add_to_cart],
      ['Pokladna', funnel.begin_checkout], ['Nákup (GA4)', funnel.purchase],
    ].map(([nazev, hodnota]) => ({ nazev, hodnota })),
    nakupyGa4: funnel.purchase,
    kanaly: KANALY
      .map(kk => ({
        kanal: kk, popis: KANAL_POPIS[kk], skupina: SKUPINA_KANALU[kk],
        navstevy: ga4Kanaly[kk].sessions, uzivatele: ga4Kanaly[kk].total_users, nakupy: ga4Kanaly[kk].purchase, trzby: ga4Kanaly[kk].purchase_revenue,
        zapojeni: podil(ga4Kanaly[kk].engaged_sessions, ga4Kanaly[kk].measured_sessions),
      }))
      .filter(r => r.navstevy > 0 || r.nakupy > 0)
      .map(r => ({ ...r, konverzniPomer: podil(r.nakupy, r.navstevy) }))
      .sort((a, b) => b.navstevy - a.navstevy),
    // Kampaně podle GA4 (UTM a automatické značení Google Ads), barva podle kanálu zdroje.
    kampane: ga4KampaneRows.map((r) => {
      const { nazev, zdroj } = rozlozKampan(r.segment);
      const kanal = kanalZeSegmentuGa4(zdroj);
      return {
        nazev, zdroj, skupina: SKUPINA_KANALU[kanal] ?? 'ostatni',
        navstevy: cislo(r.sessions), nakupy: cislo(r.purchase), trzby: zaokrouhli2(cislo(r.purchase_revenue)),
        konverzniPomer: podil(cislo(r.purchase), cislo(r.sessions)),
        zapojeni: podil(cislo(r.engaged_sessions), cislo(r.measured_sessions)),
      };
    }),
    stranky: ga4StrankyRows.map(r => ({
      stranka: r.segment, navstevy: cislo(r.sessions), nakupy: cislo(r.purchase),
      konverzniPomer: podil(cislo(r.purchase), cislo(r.sessions)),
      zapojeni: podil(cislo(r.engaged_sessions), cislo(r.measured_sessions)),
    })),
    zeme: ga4ZemeRows.map(r => ({
      kod: r.segment, nazev: nazevZeme(r.segment), navstevy: cislo(r.sessions), nakupy: cislo(r.purchase),
      konverzniPomer: podil(cislo(r.purchase), cislo(r.sessions)),
    })),
    zarizeni: ga4ZarizeniRows.map(r => ({
      kod: r.segment, nazev: nazevZarizeni(r.segment),
      navstevy: cislo(r.sessions), uzivatele: cislo(r.total_users), noviUzivatele: cislo(r.new_users),
      zapojeni: podil(cislo(r.engaged_sessions), cislo(r.measured_sessions)),
      prumernaDoba: cislo(r.measured_sessions) > 0 ? Math.round(cislo(r.engagement_seconds) / cislo(r.measured_sessions)) : null,
      nakupy: cislo(r.purchase), trzby: zaokrouhli2(cislo(r.purchase_revenue)),
      konverzniPomer: podil(cislo(r.purchase), cislo(r.sessions)),
    })),
  };

  // ── Faktury do tabulky a srovnání po měsících ──
  const slugEshopu = new Map(vsechny.map(e => [e.id, e.slug]));
  const polozkyFaktur = fakturyVyberu
    .filter(f => f.do >= od && f.od <= do_)
    .map(f => ({
      // url přepíše vrstva src/verejne-adresy.js na veřejné ID faktury.
      id: f.id, url: `/ucetnictvi/prijate-faktury/${f.id}`, cislo: f.number || f.internal_number || '', interni: f.internal_number || '',
      dodavatel: f.supplier, platform: f.platform, popis: PLATFORMA_POPIS[f.platform] ?? f.platform,
      eshop: f.eshopId == null ? null : slugEshopu.get(f.eshopId) ?? null,
      podily: (f.podily ?? []).map(x => ({ eshop: slugEshopu.get(x.eshopId) ?? null, podil: x.podil })),
      rozpocet: f.rozpocet, bezEshopu: f.bezEshopu ?? null, podil: f.podil,
      duzp: f.duzp, mesic: f.mesic, mena: f.currency || 'CZK',
      zaklad: f.zaklad == null ? null : zaokrouhli2(f.zaklad), zakladMena: zaokrouhli2(f.zaklad_mena),
      zakladCely: f.zakladCely == null ? null : zaokrouhli2(f.zakladCely),
      stav: f.stav,
      vObdobi: zaokrouhli2(Object.values(nakladFakturyPoDnech(f, od, do_)).reduce((s, v) => s + v, 0)),
    }))
    .sort((a, b) => (a.duzp < b.duzp ? 1 : a.duzp > b.duzp ? -1 : 0));

  const mesice = {};
  const radekMesice = (mesic, platform) => (mesice[`${mesic}|${platform}`] ??= { mesic, platform, popis: PLATFORMA_POPIS[platform] ?? platform, api: 0, rucni: 0, faktury: 0 });
  for (const r of apiMesice) {
    if (!PLACENE_PLATFORMY.includes(r.platform)) continue;
    // Zboží.cz je na faktuře Seznamu spolu se Sklikem – srovnává se v jednom řádku.
    radekMesice(r.mesic, r.platform === 'zbozi' ? 'sklik' : r.platform).api += cislo(r.cost);
  }
  for (const n of rucniMesice) {
    for (const [den, v] of Object.entries(rozpoctiManualniNakladPoDnech(n, mesiceOd, mesiceDo))) {
      radekMesice(den.slice(0, 7), n.platform === 'zbozi' ? 'sklik' : n.platform).rucni += v;
    }
  }
  for (const f of fakturyVyberu) {
    if (f.mesic < mesiceOd.slice(0, 7) || f.mesic > mesiceDo.slice(0, 7) || f.zaklad == null) continue;
    radekMesice(f.mesic, f.platform).faktury += f.zaklad;
  }
  const radkyMesicu = Object.values(mesice)
    .map(r => ({ ...r, api: zaokrouhli2(r.api), rucni: zaokrouhli2(r.rucni), faktury: zaokrouhli2(r.faktury) }))
    .map(r => ({ ...r, rozdil: r.faktury > 0 && (r.api > 0 || r.rucni > 0) ? zaokrouhli2(r.faktury - r.api - r.rucni) : null }))
    .sort((a, b) => (a.mesic === b.mesic ? PORADI_PLATFOREM.indexOf(a.platform) - PORADI_PLATFOREM.indexOf(b.platform) : a.mesic < b.mesic ? 1 : -1));

  // ── Varování a upozornění ──
  const varovani = [];
  let chybyZdroju = 0;
  for (const { e, zdroje } of zdrojeEshopu) {
    for (const v of varovaniZdroju(zdroje, dnes)) {
      if (v.typ !== 'nenastaveno') chybyZdroju += 1;
      varovani.push({ ...v, eshop: e.slug, eshopNazev: e.name });
    }
  }
  // Ruční náklad i data z API pro tutéž platformu a den: v součtu je obojí,
  // proto to má být vidět (po e-shopech, každý má své náklady).
  for (const e of eshopy) {
    const prekryvy = kpi.prekryvRucnichNakladu(
      rucni.filter(r => Number(r.shop_id) === e.id), apiDny.filter(r => Number(r.shop_id) === e.id), od, do_);
    for (const p of prekryvy) {
      const dny = p.dny.length;
      varovani.push({
        typ: 'prekryv', platform: p.platform, eshop: e.slug, eshopNazev: e.name,
        text: `${PLATFORMA_POPIS[p.platform] ?? p.platform}: ruční náklad i data z API pro ${dny} ${dny === 1 ? 'den' : dny <= 4 ? 'dny' : 'dní'} (${rozsahCesky(p.dny[0], p.dny[dny - 1])}) – v součtu je obojí.`,
      });
    }
  }
  const bezKurzu = polozkyFaktur.filter(f => f.stav === 'bez-kurzu').length;
  if (bezKurzu) varovani.push({ typ: 'bez-kurzu', text: `${bezKurzu} ${bezKurzu === 1 ? 'faktura v cizí měně nemá' : 'faktury v cizí měně nemají'} kurz ČNB a v nákladech chybí.` });

  return {
    ...zaklad,
    souhrn, pred, rady,
    kanaly, skupiny, pokryti: zaokrouhli2(pokrytiAtribuce),
    platformy: radkyPlatforem,
    kampane: kampaneRows.map(r => ({
      eshop: r.eshop, platform: r.platform, popis: PLATFORMA_POPIS[r.platform] ?? r.platform, nazev: r.nazev,
      naklady: zaokrouhli2(r.cost), zobrazeni: cislo(r.impressions), kliky: cislo(r.clicks),
      ctr: podil(cislo(r.clicks), cislo(r.impressions)), cpc: deleno(cislo(r.cost), cislo(r.clicks)),
      konverze: zaokrouhli2(r.conversions), hodnota: zaokrouhli2(r.conversion_value),
      roas: deleno(cislo(r.conversion_value), cislo(r.cost)),
    })),
    ga4,
    organika: {
      ma: organika.dni > 0,
      dotazy: dotazyRows.map(r => ({
        dotaz: r.dotaz, kliky: cislo(r.clicks), zobrazeni: cislo(r.impressions),
        ctr: podil(cislo(r.clicks), cislo(r.impressions)),
        pozice: cislo(r.impressions) > 0 ? zaokrouhli2(cislo(r.position_sum) / cislo(r.impressions)) : null,
      })),
    },
    merchant: { ma: merchantSoucet.dni > 0, kliky: merchantSoucet.clicks, zobrazeni: merchantSoucet.impressions, ...merchant },
    eshopStat: {
      ma: eshopStat.dni > 0, hledani: eshopStat.searches, bezVysledku: eshopStat.searches_no_result,
      kosiky: eshopStat.carts_abandoned, kosikyHodnota: zaokrouhli2(eshopStat.carts_value),
    },
    faktury: {
      polozky: polozkyFaktur,
      zapocteno: zaokrouhli2(polozkyFaktur.filter(f => f.stav === 'zapocteno').reduce((s, f) => s + f.vObdobi, 0)),
      kontrola: zaokrouhli2(polozkyFaktur.filter(f => f.stav === 'api' || f.stav === 'rucne').reduce((s, f) => s + (f.zaklad || 0), 0)),
      // Jen v součtu všech e-shopů: víc e-shopů a žádný náklad z API k rozpočítání.
      nepriradene: polozkyFaktur.filter(f => !f.podily.length).length,
      rozpoctene: polozkyFaktur.filter(f => f.rozpocet === 'mesic' || f.rozpocet === 'historie').length,
    },
    mesice: radkyMesicu,
    varovani,
    upozorneni: {
      chybyZdroju,
      zamitnute: merchant.zamitnute,
      bezVysledku: eshopStat.searches_no_result,
      kosiky: eshopStat.carts_abandoned,
    },
  };
}
