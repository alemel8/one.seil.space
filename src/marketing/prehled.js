/**
 * Společné kousky sekce Marketing: názvy platforem, platforma → kanál
 * objednávek a varování ke zdrojům (napojení platforem). Čísla stránky
 * /marketing skládá src/marketing/stranka.js, definice KPI jsou v hlavičce
 * kpi.js.
 *
 * ## Kanál × platforma
 *
 * Náklady leží po platformách (`marketing_daily_stats.platform`), objednávky
 * po kanálech (`kanalObjednavky`). Placená platforma odpovídá jednomu kanálu
 * 1:1 (google_ads → google_ads, …); ruční náklad „ostatni“ padá do
 * „placené ostatní“. GA4, Search Console, Merchant a e-shop náklady nemají,
 * v tabulce kanálů tedy nefigurují.
 */

import { jenDatum, pridejDny } from '../prazsky-cas.js';

export const PLATFORMA_POPIS = {
  ga4: 'Google Analytics 4', google_ads: 'Google Ads', search_console: 'Search Console',
  merchant: 'Merchant Center', sklik: 'Sklik', zbozi: 'Zboží.cz', heureka: 'Heureka',
  meta: 'Meta (Facebook, Instagram)', eshop: 'E-shop', ostatni: 'Ostatní',
};

/** Platforma nákladů → kanál objednávek. Platformy bez nákladů tu nejsou. */
export const PLATFORMA_KANAL = {
  google_ads: 'google_ads', sklik: 'sklik', zbozi: 'zbozi', heureka: 'heureka', meta: 'meta', ostatni: 'placene_jine',
};

/** Po kolika dnech bez úspěšného stažení se zdroj hlásí jako zastaralý. */
export const ZASTARALY_PO_DNECH = 2;

/**
 * Varování nad zdroji: chyba posledního běhu, data starší než 2 dny
 * u aktivního zdroje, žádný aktivní zdroj. `dnes` je pražské datum.
 */
export function varovaniZdroju(zdroje, dnes) {
  const varovani = [];
  const aktivni = (zdroje ?? []).filter(z => z.zdroj && z.zdroj.active);
  if (!aktivni.length) {
    varovani.push({ typ: 'nenastaveno', text: 'Žádná platforma není napojená – čísla jsou jen z objednávek, ručních nákladů a faktur.' });
    return varovani;
  }
  const hranice = pridejDny(dnes, -ZASTARALY_PO_DNECH);
  for (const z of aktivni) {
    const okDen = z.zdroj.last_ok_at ? jenDatum(z.zdroj.last_ok_at) : null;
    if (z.zdroj.last_error) {
      varovani.push({ typ: 'chyba', platform: z.platform, text: `${z.popis}: poslední stažení selhalo – ${String(z.zdroj.last_error).slice(0, 160)}` });
    } else if (!okDen) {
      varovani.push({ typ: 'bez-dat', platform: z.platform, text: `${z.popis}: zatím nic nestaženo (první běh proběhne v noci, nebo spusťte ručně v Synchronizaci).` });
    } else if (okDen < hranice) {
      varovani.push({ typ: 'zastarale', platform: z.platform, text: `${z.popis}: poslední data z ${okDen}.` });
    }
  }
  return varovani;
}
