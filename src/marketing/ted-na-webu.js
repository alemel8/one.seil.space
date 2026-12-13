/**
 * Teď na webu: kolik lidí je na e-shopech posledních 30 minut (GA4
 * Realtime API), na jakých zařízeních a stránkách. Jen karta na stránce
 * Marketing → Návštěvnost (rozhodnutí 13. 12. 2026), domovská stránka ji
 * nemá. Nic se neukládá do databáze.
 *
 * Realtime kvóta je vlastní a drahá (kolem 50 tokenů za volání, hlavička
 * ./adapters/ga4.js), proto se výsledek každého e-shopu drží v paměti
 * `TTL_MS`: všichni, kdo mají stránku otevřenou, sdílí jedno volání za
 * minutu. V paměti je slib, ne hotová data – souběžné dotazy během
 * načítání nezavolají Google dvakrát. Chyba se pamatuje stejně dlouho,
 * ať nefunkční property nebombarduje Google každým obnovením.
 *
 * Bez `eshop` (nebo s neznámým) jsou to všechny e-shopy v rozsahu člověka
 * dohromady: součty se sčítají (property jsou různé, uživatel jednoho webu
 * není uživatelem druhého) a stránky nesou e-shop.
 */

import * as ga4 from './adapters/ga4.js';
import { nactiEshopy, nazevZarizeni } from './stranka.js';

export const TTL_MS = 60_000;
const POCET_STRANEK = 10;

const mezipamet = new Map();

/** Jen pro testy: prázdná mezipaměť. */
export function vyprazdniMezipamet() {
  mezipamet.clear();
}

/** Realtime jednoho e-shopu z paměti, nebo nové volání. Nevyhodí: chyba je `{ chyba }`. */
function realtimeEshopu(shopId, source, { ted, nacti, log }) {
  const klic = `${shopId}:${source.external_id}`;
  const v = mezipamet.get(klic);
  if (v && ted - v.cas < TTL_MS) return v.slib;
  const slib = Promise.resolve()
    .then(() => nacti({ source, log }))
    .then(data => ({ data, cas: ted }), (err) => {
      log?.warn?.({ err, shopId }, `Teď na webu: GA4 realtime e-shopu ${shopId} selhalo`);
      return { chyba: err?.message || String(err), cas: ted };
    });
  mezipamet.set(klic, { cas: ted, slib });
  return slib;
}

/**
 * Data karty. `eshop` = slug, `rozsah` = ID e-shopů člověka (null = všechny).
 * `nacti` a `ted` jen pro testy.
 */
export async function tedNaWebu(sql, { eshop = '', rozsah = null } = {}, { nacti = ga4.realtime, ted = Date.now(), log } = {}) {
  const aktivni = await nactiEshopy(sql);
  const vsechny = rozsah ? aktivni.filter(e => rozsah.includes(e.id)) : aktivni;
  const slug = typeof eshop === 'string' ? eshop.trim().toLowerCase() : '';
  const zvoleny = vsechny.find(e => e.slug === slug);
  const eshopy = zvoleny ? [zvoleny] : vsechny;
  if (!eshopy.length) return { ma: false, duvod: 'Žádný e-shop' };

  const zdroje = await sql`
    SELECT shop_id, external_id FROM marketing_sources
     WHERE platform = 'ga4' AND active = TRUE AND external_id <> '' AND shop_id = ANY(${eshopy.map(e => e.id)})`;
  const zdrojEshopu = new Map(zdroje.map(z => [z.shop_id, z]));
  const sGa4 = eshopy.filter(e => zdrojEshopu.has(e.id));
  if (!sGa4.length) return { ma: false, duvod: 'GA4 není u e-shopu napojené' };

  const vysledky = await Promise.all(sGa4.map(async e => ({ e, ...(await realtimeEshopu(e.id, zdrojEshopu.get(e.id), { ted, nacti, log })) })));
  const ok = vysledky.filter(v => v.data);
  const chyby = vysledky.filter(v => !v.data).map(v => v.e.name);
  if (!ok.length) return { ma: false, duvod: 'GA4 teď neodpovídá', chyby };
  return { ma: true, ...sloucit(ok, { viceEshopu: eshopy.length > 1 }), chyby, cas: new Date(Math.min(...ok.map(v => v.cas))).toISOString() };
}

/** Výsledky e-shopů `[{ e, data }]` do jedné karty. */
export function sloucit(vysledky, { viceEshopu = false } = {}) {
  const zarizeni = new Map();
  const stranky = [];
  for (const { e, data } of vysledky) {
    for (const z of data.zarizeni) zarizeni.set(z.kod, (zarizeni.get(z.kod) || 0) + z.uzivatele);
    for (const s of data.stranky) stranky.push({ nazev: s.nazev, uzivatele: s.uzivatele, eshop: viceEshopu ? e.slug : null, barva: viceEshopu ? e.barva : null });
  }
  return {
    celkem: vysledky.reduce((s, v) => s + v.data.celkem, 0),
    zarizeni: [...zarizeni].map(([kod, uzivatele]) => ({ kod, nazev: nazevZarizeni(kod), uzivatele }))
      .sort((a, b) => b.uzivatele - a.uzivatele || a.kod.localeCompare(b.kod)),
    stranky: stranky.sort((a, b) => b.uzivatele - a.uzivatele).slice(0, POCET_STRANEK),
    eshopy: viceEshopu ? vysledky.map(({ e, data }) => ({ slug: e.slug, nazev: e.name, barva: e.barva, uzivatele: data.celkem })) : [],
  };
}
