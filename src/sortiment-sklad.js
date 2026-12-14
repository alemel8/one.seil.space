/**
 * Interní sklad v sortimentu e-shopu ze skladu One SEIL (P5 vypnutí
 * Airtable, rozhodnutí majitele 10. 12. 2026, bod 4a).
 *
 * Do přepnutí vede pole „Skladem (ks)“ variant Dílny Airtable a web ho po
 * zaplacení sám odepisuje. Po přepnutí web nezapisuje nic a One SEIL ho
 * počítá ze skladových karet:
 *
 *   skladem SKU = ⌊(na skladě − otevřené rezervace − nevyfakturováno
 *                   + zbytek na cestě) / počet⌋,
 *                 nejmenší přes vazby SKU, nejméně 0; SKU bez vazby = 0.
 *
 *  - Na skladě = Σ pohybů karty: inventura, příjem z faktur Vlna-Hep (po
 *    celých baleních, takže zbytek balení je skladem sám), výdejky podle
 *    vystavených faktur objednávek, vratky, opravy.
 *  - Nevyfakturováno = kusy objednávek e-shopu, které už prodaly zboží
 *    a ještě nemají výdejku: ne storno, smazané ani čekající na platbu kartou
 *    (NEPOCITANE_STAVY), bez vystavené faktury z doby před „faktury od“
 *    (ty jsou v inventuře) a nejvýš 30 dní před „faktury od“ (starší
 *    nevyfakturované objednávky jsou chyba v evidenci, ne prodané zboží).
 *    Objednávka se sledováním (Souběh, Ostrý) drží kusy rezervací, proto se
 *    nepočítá podruhé. Kusy, které objednávce kryje vydaná objednávka zboží
 *    (rozpad, migrace 093: vydané při kontrole dodávky, nebo čekající
 *    v rozpadu nezrušené VO, po VO a kartě větší z obou, jako výdejka
 *    S.krytoNakupem), se neodečítají: přijdou s dodávkou a hned se vydají.
 *  - Zbytek na cestě (rozhodnutí majitele 14. 12. 2026): zbytek balení do
 *    skladu z VO ve stavu Objednaná, který ještě nedorazil (řádky rozpadu
 *    bez objednávky a zaniklých objednávek minus to, co z VO přišlo do
 *    skladu). Web ho ukazuje jako Skladem, bez počtu.
 *
 * Platí jen pro schéma s `skladZeSkladu` (Dílna), po přepnutí zdroje na
 * One SEIL a se skladem e-shopu v režimu Evidence, Souběh nebo Ostrý
 * s datem „faktury od“ (inventura). Jinak API vydává uloženou hodnotu.
 */

import { createHash } from 'node:crypto';
import { NEPOCITANE_STAVY } from './slevove-kody.js';
import { STAV_SMAZANA } from './sklad.js';

/** Stav vydané objednávky zboží, jejíž zbytek balení je na cestě (src/rozpad-nakupu.js). */
const STAV_NA_CESTE = 'objednana';

/** Objednávky starší než tolik dní před „faktury od“ se od stavu neodečítají. */
export const OBJEDNAVKY_PRED_FAKTURAMI_DNI = 30;

/** Stavy objednávek, které zboží neprodaly (nebo ho už vrátily). */
export const STAVY_BEZ_PRODEJE = Object.freeze([...NEPOCITANE_STAVY, STAV_SMAZANA]);

/** Pole, které sklad One SEIL počítá: { tabulka, pole } ze schématu, nebo null. */
export const poleSkladu = (schema) => schema?.skladZeSkladu ?? null;

/** Proč sklad One SEIL nejde použít pro web (null = jde). */
export function procNeniSklad(sklad) {
  if (!sklad || sklad.rezim === 'vypnuto') return 'vypnuto';
  if (!sklad.faktury_od) return 'bez-data';
  return null;
}

/**
 * Jestli e-shop vydává interní sklad ze skladu One SEIL: { rezim, fakturyOd }
 * (datum jako YYYY-MM-DD) nebo null. `s` je řádek sortiment_eshopu (schema_webu, zdroj).
 */
export async function skladProSortiment(db, shopId, s, schema) {
  if (!poleSkladu(schema) || s?.zdroj !== 'one-seil') return null;
  const [k] = await db`SELECT rezim, to_char(faktury_od, 'YYYY-MM-DD') AS faktury_od FROM shop_sklad WHERE shop_id = ${shopId}`;
  if (procNeniSklad(k)) return null;
  return { rezim: k.rezim, fakturyOd: k.faktury_od };
}

/**
 * Kusy SKU e-shopu ze skladu One SEIL: Map SKU → kusů (≥ 0), jen SKU
 * s vazbou. `bezObjednavky` = ID objednávky, která se do nevyfakturovaného
 * nepočítá (odpis webu se ptá na stav „před“ svou objednávkou).
 */
export async function kusySkladu(db, shopId, fakturyOd, { bezObjednavky = null } = {}) {
  const radky = await db`
    WITH vazby AS (
      SELECT sku, sklad_polozka_id, pocet FROM sklad_vazby WHERE shop_id = ${shopId}
    ), karty AS (
      SELECT DISTINCT sklad_polozka_id AS id FROM vazby
    ), pohyby AS (
      SELECT sklad_polozka_id AS id, SUM(mnozstvi) AS n FROM sklad_pohyby
       WHERE sklad_polozka_id IN (SELECT id FROM karty) GROUP BY 1
    ), rezervace AS (
      SELECT sklad_polozka_id AS id, SUM(mnozstvi) AS n FROM sklad_rezervace
       WHERE stav IN ('aktivni', 'chybi') AND sklad_polozka_id IN (SELECT id FROM karty) GROUP BY 1
    ), objednavky AS (
      SELECT o.id FROM shop_orders o
       WHERE o.shop_id = ${shopId}
         AND o.status <> ALL(${STAVY_BEZ_PRODEJE}::text[])
         AND o.created_at >= ${fakturyOd}::date - ${OBJEDNAVKY_PRED_FAKTURAMI_DNI}::int
         ${bezObjednavky ? db`AND o.id <> ${bezObjednavky}` : db``}
         AND NOT EXISTS (SELECT 1 FROM sklad_doklady d WHERE d.druh = 'vydej' AND d.order_id = o.id)
         AND NOT EXISTS (SELECT 1 FROM sklad_objednavky so WHERE so.order_id = o.id)
         AND NOT EXISTS (SELECT 1 FROM accounting_invoices f
                          WHERE f.order_id = o.id AND f.type = 'issued' AND f.issue_date < ${fakturyOd}::date)
    ), potreby AS (
      SELECT o.id AS order_id, v.sklad_polozka_id AS id, SUM(i.quantity * v.pocet) AS n
        FROM objednavky o
        JOIN shop_order_items i ON i.order_id = o.id AND i.quantity > 0
        JOIN vazby v ON v.sku = upper(btrim(i.sku))
       GROUP BY 1, 2
    ), vydano_vo AS (
      SELECT d.nakupni_doklad_id AS vo, p.order_id, p.sklad_polozka_id AS id, -SUM(p.mnozstvi) AS n
        FROM sklad_pohyby p JOIN sklad_doklady d ON d.id = p.doklad_id AND d.druh = 'prijem' AND d.nakupni_doklad_id IS NOT NULL
       WHERE p.druh = 'vydej' AND p.order_id IN (SELECT id FROM objednavky)
       GROUP BY 1, 2, 3
    ), rozpad_vo AS (
      SELECT z.doklad_id AS vo, z.order_id, z.sklad_polozka_id AS id, SUM(z.pocet) AS n
        FROM nakupni_doklady_rozpad z
        JOIN nakupni_doklady nd ON nd.id = z.doklad_id AND nd.stav <> 'zrusena'
       WHERE z.order_id IN (SELECT id FROM objednavky)
       GROUP BY 1, 2, 3
    ), kryto AS (
      SELECT COALESCE(a.order_id, b.order_id) AS order_id, COALESCE(a.id, b.id) AS id,
             SUM(GREATEST(COALESCE(a.n, 0), COALESCE(b.n, 0))) AS n
        FROM vydano_vo a FULL JOIN rozpad_vo b ON b.vo = a.vo AND b.order_id = a.order_id AND b.id = a.id
       GROUP BY 1, 2
    ), prodano AS (
      SELECT x.id, SUM(GREATEST(0, x.n - COALESCE(k.n, 0))) AS n
        FROM potreby x LEFT JOIN kryto k ON k.order_id = x.order_id AND k.id = x.id
       GROUP BY 1
    ), vo_na_ceste AS (
      SELECT nd.id FROM nakupni_doklady nd
       WHERE nd.druh = 'vydana_objednavka' AND nd.stav = ${STAV_NA_CESTE}
         AND EXISTS (SELECT 1 FROM nakupni_doklady_rozpad z WHERE z.doklad_id = nd.id AND z.sklad_polozka_id IN (SELECT id FROM karty))
    ), do_skladu AS (
      SELECT z.doklad_id AS vo, z.sklad_polozka_id AS id, SUM(z.pocet) AS n
        FROM nakupni_doklady_rozpad z LEFT JOIN shop_orders o ON o.id = z.order_id
       WHERE z.doklad_id IN (SELECT id FROM vo_na_ceste) AND z.sklad_polozka_id IN (SELECT id FROM karty)
         AND (z.order_id IS NULL OR o.status = ANY(${STAVY_BEZ_PRODEJE}::text[]))
       GROUP BY 1, 2
    ), dorazilo AS (
      SELECT d.nakupni_doklad_id AS vo, p.sklad_polozka_id AS id,
             SUM(p.mnozstvi) FILTER (WHERE p.druh = 'prijem') AS prijato,
             -SUM(p.mnozstvi) FILTER (WHERE p.druh = 'vydej' AND p.order_id IS NOT NULL) AS vydano
        FROM sklad_pohyby p JOIN sklad_doklady d ON d.id = p.doklad_id AND d.druh = 'prijem'
       WHERE d.nakupni_doklad_id IN (SELECT id FROM vo_na_ceste)
       GROUP BY 1, 2
    ), na_ceste AS (
      SELECT s.id, SUM(GREATEST(0, s.n - GREATEST(0, COALESCE(x.prijato, 0) - COALESCE(x.vydano, 0)))) AS n
        FROM do_skladu s LEFT JOIN dorazilo x ON x.vo = s.vo AND x.id = s.id
       GROUP BY 1
    )
    SELECT v.sku,
           MIN(FLOOR(GREATEST(0, COALESCE(p.n, 0) - COALESCE(r.n, 0) - COALESCE(x.n, 0) + COALESCE(c.n, 0)) / v.pocet))::int AS kusu
      FROM vazby v
      LEFT JOIN pohyby p ON p.id = v.sklad_polozka_id
      LEFT JOIN rezervace r ON r.id = v.sklad_polozka_id
      LEFT JOIN prodano x ON x.id = v.sklad_polozka_id
      LEFT JOIN na_ceste c ON c.id = v.sklad_polozka_id
     GROUP BY v.sku`;
  return new Map(radky.map((r) => [r.sku, r.kusu]));
}

/** Krátký otisk stavu do ETagu: změní se s každým kusem kteréhokoli SKU. */
export function otiskKusu(kusy) {
  const text = [...kusy].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([s, n]) => `${s}:${n}`).join(',');
  return createHash('sha1').update(text).digest('base64url').slice(0, 12);
}

/**
 * Sklad pro API sortimentu: { pole, rezim, fakturyOd, kusy, otisk } nebo null
 * (e-shop vydává uloženou hodnotu). Čte v transakci volajícího.
 */
export async function skladSortimentu(db, shopId, s, schema, volby = {}) {
  const k = await skladProSortiment(db, shopId, s, schema);
  if (!k) return null;
  const kusy = await kusySkladu(db, shopId, k.fakturyOd, volby);
  return { ...poleSkladu(schema), rezim: k.rezim, fakturyOd: k.fakturyOd, kusy, otisk: otiskKusu(kusy) };
}
