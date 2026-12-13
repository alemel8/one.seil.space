/**
 * Adaptér Google Analytics 4 (Data API v1beta) pro sekci Marketing.
 *
 * GA4 je jediná platforma, která vidí trychtýř návštěvy (relace → zobrazení
 * produktu → košík → pokladna → nákup) a zdroj návštěv po kanálech; náklady
 * nemá a tržby z ní jsou jen pro porovnání – bez souhlasu s analytikou
 * nákup nevidí (hlavička ../kpi.js). Reporty jsou v seznamu `REPORTY`
 * a stahují se v tomto pořadí:
 *
 *  A. součty po dnech: dimenze `date`, metriky sessions, totalUsers,
 *     newUsers, engagedSessions, userEngagementDuration, itemsViewed,
 *     addToCarts, checkouts, ecommercePurchases, purchaseRevenue → řádek
 *     `segment_kind = ''`. Zapojení se ukládá jako počty (zapojené relace,
 *     sekundy), ne jako engagementRate: procenta se po dnech sečíst nedají,
 *     míra zapojení = engaged_sessions / sessions za libovolné období
 *     (sloupce z migrace 084);
 *  B. kanály: `date` × `sessionSourceMedium` → `segment_kind = 'channel'`,
 *     segment doslova „google / cpc“, jak ho GA4 vrací; na kanál Seilu ho
 *     překládá `kanalZeSegmentuGa4()` v ../kpi.js;
 *  C. kampaně: `date` × `sessionCampaignName` × `sessionSourceMedium` →
 *     `'campaign'`, segment „název · zdroj / médium“ (`segmentKampane()`),
 *     ať jde poznat, odkud kampaň je (Google Ads „Campaign #1 · google /
 *     cpc“, Meta z UTM „katalog · facebook / cpc“). Názvy v závorkách
 *     („(direct)“, „(organic)“, „(referral)“, „(not set)“) GA4 dává
 *     návštěvám bez kampaně – ty už jsou v kanálech, proto se vynechají;
 *  D. produkty: `date` × `itemId` → `'product'`, metriky na úrovni položky
 *     (itemsViewed, itemsAddedToCart, itemsPurchased, itemRevenue) do
 *     sloupců trychtýře. ID položky je SKU e-shopu („C03100“,
 *     „VH-ANGORA5724“), stránka Produkty ho páruje s objednávkami podle
 *     kódu bez ohledu na velikost písmen;
 *  E. vstupní stránky: `date` × `landingPage` (cesta bez domény a query)
 *     → `'page'`, jen `TOP_STRANEK` nejnavštěvovanějších na den;
 *  F. země: `date` × `countryId` (ISO kód, „CZ“) → `'country'`;
 *  G. zařízení: `date` × `deviceCategory` (desktop, mobile, tablet) →
 *     `'device'` (druh z migrace 084) se zapojením a dobou zapojení – tady
 *     je vidět provoz robotů z počítačů s nulovým zapojením.
 *
 * Mimo noční sync je tu `realtime()` pro kartu Teď na webu (Realtime API,
 * posledních 30 minut, nic se neukládá). Realtime má vlastní kvótu
 * (200 000 tokenů na property a den, 14 000 na projekt a hodinu) a jedno
 * volání stojí kolem 50 tokenů i bez řádků – proto jen dvě volání na
 * obnovení a mezipaměť v ../ted-na-webu.js.
 *
 * Kanály, kampaně a vstupní stránky nesou i zapojené relace, ať jde míra
 * zapojení porovnat po zdrojích.
 *
 * Rozpady (B–G) jsou doplňkové: do KPI jde jen součet dne, ostatní
 * stránky je čtou s filtrem `platform = 'ga4'` a druhem segmentu.
 *
 * Reporty se volají jeden po druhém, ne batchRunReports: stránkují se každý
 * zvlášť (limit/offset platí na jeden report) a kvóta tokenů je stejná.
 * Souběžně ne – GA4 povoluje 10 souběžných požadavků na property a noční
 * sync může běžet pro víc e-shopů. Sedm reportů za okno stojí desítky
 * tokenů z 200 000 na den.
 *
 * ## Datum a pásmo
 *
 * Dimenze `date` chodí jako YYYYMMDD v pásmu property (u Toneráčku
 * Europe/Prague; `overit()` pásmo vypisuje, ať se dá zkontrolovat). Data
 * jsou definitivní po 24–48 h, atribuce klíčových událostí se mění až
 * 12 dní → `prepisDni = 14`.
 *
 * ## Součet je povinný
 *
 * Když má den řádky kanálů, ale v reportu A chybí (GA4 prahuje a vzorkuje,
 * nemělo by se to stát), součet se dopočítá z kanálů, aby KPI o den
 * nepřišlo – trychtýř (view_item…) v něm pak chybí, relace a nákupy ne,
 * a běh to ohlásí varováním.
 */

import { AdapterError, zpravaOvereni } from './chyby.js';
import { googleVolani } from './google.js';
import { cislo, datumZOdpovedi, jenCislice, normalizujRadky, souctyPoDnech, topNaDen } from './spolecne.js';

export const platform = 'ga4';
export const popis = 'Google Analytics 4';
export const zapisujePlatformy = ['ga4'];
export const potrebujeTajemstvi = false;
export const popisExternalId = 'ID property (číslo, ne G-…)';
export const popisParentId = '';
export const maxDniNaDotaz = 31;
export const prepisDni = 14;

export const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
export const DATA_API = 'https://analyticsdata.googleapis.com/v1beta';
export const ADMIN_API = 'https://analyticsadmin.googleapis.com/v1beta';

/** Strop řádků na jeden runReport (maximum API); víc se stránkuje přes offset. */
export const LIMIT_RADKU = 250_000;
const MAX_STRANEK = 20;

/** Součty dne: přesně 10 metrik, víc runReport nedovolí. */
export const METRIKY_SOUCTU = [
  'sessions', 'totalUsers', 'newUsers', 'engagedSessions', 'userEngagementDuration',
  'itemsViewed', 'addToCarts', 'checkouts', 'ecommercePurchases', 'purchaseRevenue',
];
export const METRIKY_KANALU = ['sessions', 'totalUsers', 'engagedSessions', 'ecommercePurchases', 'purchaseRevenue'];
export const METRIKY_KAMPANI = ['sessions', 'totalUsers', 'engagedSessions', 'ecommercePurchases', 'purchaseRevenue'];
export const METRIKY_PRODUKTU = ['itemsViewed', 'itemsAddedToCart', 'itemsPurchased', 'itemRevenue'];
export const METRIKY_STRANEK = ['sessions', 'totalUsers', 'engagedSessions', 'ecommercePurchases'];
export const METRIKY_ZEMI = ['sessions', 'totalUsers', 'ecommercePurchases'];
export const METRIKY_ZARIZENI = [
  'sessions', 'totalUsers', 'newUsers', 'engagedSessions', 'userEngagementDuration', 'ecommercePurchases', 'purchaseRevenue',
];

/** Kolik řádků rozpadu se na den nejvýš uloží (pojistka pro velký katalog nebo web). */
export const TOP_KAMPANI = 100;
export const TOP_PRODUKTU = 500;
export const TOP_STRANEK = 50;
export const TOP_ZEMI = 50;
export const TOP_ZARIZENI = 10;

/** Oddělovač názvu kampaně a zdroje / média v segmentu („katalog · facebook / cpc“). */
export const ODDELOVAC_KAMPANE = ' · ';

/** Nejdelší název kampaně v segmentu – zbytek z 300 znaků segmentu zůstane zdroji. */
const MAX_DELKA_KAMPANE = 200;

/**
 * Metrika GA4 → sloupec marketing_daily_stats. Metriky na úrovni položky
 * (report produktů) jdou do týchž sloupců trychtýře jako metriky události
 * v součtu dne. Každá stahovaná metrika tu má sloupec.
 */
export const SLOUPEC_METRIKY = {
  sessions: 'sessions',
  totalUsers: 'total_users',
  newUsers: 'new_users',
  engagedSessions: 'engaged_sessions',
  userEngagementDuration: 'engagement_seconds',
  itemsViewed: 'view_item',
  addToCarts: 'add_to_cart',
  checkouts: 'begin_checkout',
  ecommercePurchases: 'purchase',
  purchaseRevenue: 'purchase_revenue',
  itemsAddedToCart: 'add_to_cart',
  itemsPurchased: 'purchase',
  itemRevenue: 'purchase_revenue',
};

/**
 * Hodnota dimenze jako segment: chybějící dimenze (odpověď bez ní) → null,
 * řádek se zahodí; prázdná hodnota → „(not set)“, jak ji GA4 jinde píše.
 */
function hodnotaDimenze(dimenze, nazev) {
  if (!dimenze || dimenze[nazev] === undefined) return null;
  return String(dimenze[nazev] ?? '').trim() || '(not set)';
}

/**
 * Segment kampaně „název · zdroj / médium“; název v závorkách (návštěva
 * bez kampaně) nebo chybějící → null. Název se zkrátí, ať se zdroj vejde
 * do 300 znaků segmentu.
 */
export function segmentKampane(nazev, zdroj) {
  const kampan = String(nazev ?? '').trim().slice(0, MAX_DELKA_KAMPANE).trim();
  if (!kampan || /^\(.*\)$/.test(kampan)) return null;
  const sm = String(zdroj ?? '').trim();
  return sm ? `${kampan}${ODDELOVAC_KAMPANE}${sm}` : kampan;
}

/** Segment kampaně zpět na `{ nazev, zdroj }` (oddělovač poslední v textu). */
export function rozlozKampan(segment) {
  const s = String(segment ?? '');
  const i = s.lastIndexOf(ODDELOVAC_KAMPANE);
  return i < 0 ? { nazev: s, zdroj: '' } : { nazev: s.slice(0, i), zdroj: s.slice(i + ODDELOVAC_KAMPANE.length) };
}

/**
 * Reporty v pořadí volání (hlavička). `druh` je segment_kind řádků,
 * `segment(dimenze)` text segmentu (null = řádek se zahodí), `top` ořízne
 * každý den na nejvýš tolik řádků podle metrik v `poradi`.
 */
export const REPORTY = [
  { klic: 'soucty', nazev: 'součty', dimenze: ['date'], metriky: METRIKY_SOUCTU, druh: '', segment: () => '' },
  {
    klic: 'kanaly', nazev: 'kanály', dimenze: ['date', 'sessionSourceMedium'], metriky: METRIKY_KANALU, druh: 'channel',
    segment: (d) => hodnotaDimenze(d, 'sessionSourceMedium'),
  },
  {
    klic: 'kampane', nazev: 'kampaně', dimenze: ['date', 'sessionCampaignName', 'sessionSourceMedium'], metriky: METRIKY_KAMPANI, druh: 'campaign',
    segment: (d) => (d?.sessionCampaignName === undefined ? null : segmentKampane(d.sessionCampaignName, d.sessionSourceMedium)),
    top: TOP_KAMPANI, poradi: ['sessions', 'purchase'],
  },
  {
    klic: 'produkty', nazev: 'produkty', dimenze: ['date', 'itemId'], metriky: METRIKY_PRODUKTU, druh: 'product',
    segment: (d) => { const id = hodnotaDimenze(d, 'itemId'); return id === '(not set)' ? null : id; },
    top: TOP_PRODUKTU, poradi: ['view_item', 'add_to_cart', 'purchase'],
  },
  {
    klic: 'stranky', nazev: 'vstupní stránky', dimenze: ['date', 'landingPage'], metriky: METRIKY_STRANEK, druh: 'page',
    segment: (d) => hodnotaDimenze(d, 'landingPage'),
    top: TOP_STRANEK, poradi: ['sessions', 'purchase'],
  },
  {
    klic: 'zeme', nazev: 'země', dimenze: ['date', 'countryId'], metriky: METRIKY_ZEMI, druh: 'country',
    segment: (d) => hodnotaDimenze(d, 'countryId'),
    top: TOP_ZEMI, poradi: ['sessions'],
  },
  {
    klic: 'zarizeni', nazev: 'zařízení', dimenze: ['date', 'deviceCategory'], metriky: METRIKY_ZARIZENI, druh: 'device',
    segment: (d) => hodnotaDimenze(d, 'deviceCategory'),
    top: TOP_ZARIZENI, poradi: ['sessions'],
  },
];

const REPORT = Object.fromEntries(REPORTY.map(r => [r.klic, r]));

/**
 * Nejvíc číslic, které ID property může mít. Property mají 9 číslic
 * (Toneráček 318467224, Dílna Vlněnka 564413361, rok 2026), číselné ID
 * webového datového streamu 11 (16346658592). Admin API na ID streamu
 * vrací 403 „The caller does not have permission“ – stejně jako na
 * chybějícího čtenáře – a operátor pak hledá chybu v přístupech.
 */
export const MAX_CISLIC_PROPERTY = 10;

/** ID property z napojení; G-… ani číselné ID streamu ani text neprojdou – API by vrátilo 400/403 a sync by hlásil trvalou chybu bez vysvětlení. */
export function propertyId(source) {
  const id = jenCislice(source?.external_id);
  if (!id) {
    throw new AdapterError(
      `GA4: ID property musí být číslo (např. 318467224), ne „${String(source?.external_id ?? '').trim()}“ – G-… je ID datového streamu, property je v GA4 → Správa → Nastavení vlastnosti`,
      { permanent: true, platform },
    );
  }
  if (id.length > MAX_CISLIC_PROPERTY) {
    throw new AdapterError(
      `GA4: ${id} vypadá jako ID datového streamu (${id.length} číslic), ne ID property (9 číslic, např. 318467224) – property je v GA4 → Správa → Nastavení vlastnosti → ID vlastnosti`,
      { permanent: true, platform },
    );
  }
  return id;
}

/** Tělo runReportu pro report ze seznamu `REPORTY`. */
export function dotazReportu(report, from, to, offset = 0) {
  return {
    dateRanges: [{ startDate: from, endDate: to }],
    dimensions: report.dimenze.map(name => ({ name })),
    metrics: report.metriky.map(name => ({ name })),
    limit: LIMIT_RADKU,
    offset,
    keepEmptyRows: false,
    returnPropertyQuota: true,
  };
}

/** Tělo reportu A (součty po dnech). */
export function dotazSoucty(from, to, offset = 0) {
  return dotazReportu(REPORT.soucty, from, to, offset);
}

/** Tělo reportu B (den × zdroj / médium). */
export function dotazKanaly(from, to, offset = 0) {
  return dotazReportu(REPORT.kanaly, from, to, offset);
}

/**
 * Řádky runReportu (jedné odpovědi nebo pole stránek) jako
 * `{ dimenze: { date: '20261005', … }, metriky: { sessions: '142', … } }`
 * – podle názvů v hlavičkách, ne podle pořadí, ať změna pořadí metrik
 * nepřehodí sloupce.
 */
export function radkyReportu(odpoved) {
  const stranky = Array.isArray(odpoved) ? odpoved : odpoved ? [odpoved] : [];
  const vysledek = [];
  for (const s of stranky) {
    const dim = (s?.dimensionHeaders ?? []).map(h => h?.name);
    const met = (s?.metricHeaders ?? []).map(h => h?.name);
    for (const r of s?.rows ?? []) {
      const dimenze = {};
      const metriky = {};
      dim.forEach((n, i) => { dimenze[n] = r?.dimensionValues?.[i]?.value; });
      met.forEach((n, i) => { metriky[n] = r?.metricValues?.[i]?.value; });
      vysledek.push({ dimenze, metriky });
    }
  }
  return vysledek;
}

/** Řádky jednoho reportu: datum, druh, segment a metriky podle `SLOUPEC_METRIKY`. */
function radkyZReportu(report, odpoved) {
  const radky = [];
  for (const { dimenze, metriky } of radkyReportu(odpoved)) {
    const segment = report.segment(dimenze);
    if (segment == null) continue;
    const r = { platform, date: datumZOdpovedi(dimenze.date), segment_kind: report.druh, segment };
    for (const [nazev, hodnota] of Object.entries(metriky)) {
      const sloupec = SLOUPEC_METRIKY[nazev];
      if (sloupec) r[sloupec] = cislo(hodnota);
    }
    radky.push(r);
  }
  return report.top ? topNaDen(radky, report.poradi, report.top) : radky;
}

/**
 * Odpovědi reportů `{ soucty, kanaly, kampane, … }` (každá odpověď
 * runReportu nebo pole stránek; chybějící = report bez řádků) → řádky:
 * denní součet z reportu A, chybějící součty dopočítané z kanálů (viz
 * hlavička), pak rozpady. Čistá funkce; `ctx.varovani` sbírá varování ze
 * součtů.
 */
export function parsuj(odpoved, ctx = {}) {
  const podleReportu = Object.fromEntries(REPORTY.map(r => [r.klic, radkyZReportu(r, odpoved?.[r.klic])]));
  const { soucty, kanaly } = podleReportu;

  const dnySouctu = new Set(soucty.map(r => r.date));
  const dopocitane = souctyPoDnech(kanaly.filter(r => r.date && !dnySouctu.has(r.date)), ctx);
  if (dopocitane.length && Array.isArray(ctx.varovani)) {
    ctx.varovani.push(`GA4: součet dne ${dopocitane.map(r => r.date).join(', ')} v reportu A chybí, dopočítán z kanálů (bez trychtýře)`);
  }
  const rozpady = REPORTY.filter(r => r.klic !== 'soucty').flatMap(r => podleReportu[r.klic]);
  return [...soucty, ...dopocitane, ...rozpady];
}

async function stahniReport(id, report, { from, to, log, sleep, googleJsonImpl }) {
  const stranky = [];
  let offset = 0;
  for (let i = 0; i < MAX_STRANEK; i++) {
    const odpoved = await googleVolani(`${DATA_API}/properties/${id}:runReport`, {
      method: 'POST', body: dotazReportu(report, from, to, offset), scopes: [SCOPE], platform,
      nazev: `GA4 runReport (${report.nazev})`, log, sleep, googleJsonImpl,
    });
    stranky.push(odpoved);
    const n = odpoved?.rows?.length ?? 0;
    offset += n;
    if (n < LIMIT_RADKU || offset >= (Number(odpoved?.rowCount) || 0)) break;
  }
  return stranky;
}

/** Normalizované řádky GA4 za okno [from, to]. `googleJsonImpl` a `sleep` jen pro testy. */
export async function fetchDaily({ source, from, to, log, sleep, googleJsonImpl } = {}) {
  const id = propertyId(source);
  const odpovedi = {};
  for (const report of REPORTY) {
    odpovedi[report.klic] = await stahniReport(id, report, { from, to, log, sleep, googleJsonImpl });
  }
  const varovani = [];
  const radky = parsuj(odpovedi, { from, to, varovani });
  return normalizujRadky(radky, { from, to, platform, log, nazev: `GA4 ${from}–${to}`, varovani });
}

/** Property přes Admin API: název, pásmo, měna. Nikdy nevyhodí. */
export async function overit({ source, log, googleJsonImpl } = {}) {
  try {
    const id = propertyId(source);
    const p = await googleVolani(`${ADMIN_API}/properties/${id}`, {
      scopes: [SCOPE], platform, nazev: 'GA4 property', log, googleJsonImpl, timeoutMs: 20_000,
    });
    const nazev = p?.displayName ? ` (${p.displayName})` : '';
    const mena = p?.currencyCode && p.currencyCode !== 'CZK' ? ` – pozor, měna property je ${p.currencyCode}, tržby se čekají v CZK` : '';
    return { ok: true, zprava: `Property ${id}${nazev}, pásmo ${p?.timeZone || 'neznámé'}${mena}` };
  } catch (err) {
    return { ok: false, zprava: zpravaOvereni(err, { platform }) };
  }
}

// ── Teď na webu (Realtime API) ─────────────────────────────────

export const TOP_REALTIME_STRANEK = 10;
/** Realtime je pro obrazovku, ne pro noční běh: krátký čas a bez opakování. */
const REALTIME_TIMEOUT_MS = 10_000;

/**
 * Těla dvou dotazů runRealtimeReport: aktivní uživatelé podle zařízení se
 * součtem (TOTAL počítá uživatele jednou, i když přešel z mobilu na počítač)
 * a nejčtenější stránky. Realtime nezná cestu stránky, jen titulek
 * (`unifiedScreenName`).
 */
export function dotazyRealtime() {
  return {
    zarizeni: {
      dimensions: [{ name: 'deviceCategory' }], metrics: [{ name: 'activeUsers' }],
      metricAggregations: ['TOTAL'],
    },
    stranky: {
      dimensions: [{ name: 'unifiedScreenName' }], metrics: [{ name: 'activeUsers' }],
      orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }], limit: TOP_REALTIME_STRANEK,
    },
  };
}

/** Odpovědi realtime → `{ celkem, zarizeni: [{ kod, uzivatele }], stranky: [{ nazev, uzivatele }] }`. */
export function parsujRealtime({ zarizeni, stranky } = {}) {
  const radky = (o) => (o?.rows ?? [])
    .map(r => ({ klic: String(r?.dimensionValues?.[0]?.value ?? '').trim(), uzivatele: Math.round(Number(r?.metricValues?.[0]?.value) || 0) }))
    .filter(r => r.uzivatele > 0)
    .sort((a, b) => b.uzivatele - a.uzivatele);
  const podleZarizeni = radky(zarizeni);
  const soucet = Number(zarizeni?.totals?.[0]?.metricValues?.[0]?.value);
  return {
    celkem: Number.isFinite(soucet) ? Math.round(soucet) : podleZarizeni.reduce((s, r) => s + r.uzivatele, 0),
    zarizeni: podleZarizeni.map(r => ({ kod: r.klic.toLowerCase(), uzivatele: r.uzivatele })),
    stranky: radky(stranky).slice(0, TOP_REALTIME_STRANEK).map(r => ({ nazev: r.klic || '(bez titulku)', uzivatele: r.uzivatele })),
  };
}

/** Kdo je na webu posledních 30 minut. Chyba = AdapterError, volající ji ukáže jako „GA4 neodpovídá“. */
export async function realtime({ source, log, googleJsonImpl } = {}) {
  const id = propertyId(source);
  const dotazy = dotazyRealtime();
  const volani = (body, nazev) => googleVolani(`${DATA_API}/properties/${id}:runRealtimeReport`, {
    method: 'POST', body, scopes: [SCOPE], platform, nazev, log, googleJsonImpl,
    timeoutMs: REALTIME_TIMEOUT_MS, pokusy: 1,
  });
  const [zarizeni, stranky] = await Promise.all([
    volani(dotazy.zarizeni, 'GA4 realtime (zařízení)'),
    volani(dotazy.stranky, 'GA4 realtime (stránky)'),
  ]);
  return parsujRealtime({ zarizeni, stranky });
}
