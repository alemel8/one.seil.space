/**
 * Sortiment e-shopů převzatý z Airtable (migrace 075, krok 2 vypnutí
 * Airtable): katalogy Dílny a Toneráčku v One SEIL.
 *
 * Weby si katalog drží ve snímku v paměti a skládají ho ze „surových
 * tabulek“: záznam `{ id, pole }`, pole podle klíčů jejich schématu,
 * hodnoty v podobě REST API Airtable. One SEIL vydává přesně tohle
 * (GET /api/eshop/sortiment), se stejnými ID záznamů, takže se na webech
 * mění jen zdroj snímku a stránky, feedy, hledání ani pokladna ne.
 *
 *  - Schémata jsou v kódu: src/sortiment-schema-dilna.js (vygenerované ze
 *    schématu webu Dílny) a src/sortiment-schema-toneracek.js.
 *  - Do přepnutí (zdroj = 'airtable') data plní jen import
 *    (scripts/import-sortiment-airtable.js, src/sortiment-import-airtable.js).
 *  - Data pro API se skládají v jedné transakci REPEATABLE READ READ ONLY,
 *    takže verze i data jsou z jednoho snímku a ETag nikdy neoznačí stará
 *    data novou verzí. JSON skládá Postgres, server ho jen spojí.
 */

import { limityTransakce } from './katalog.js';
import { SCHEMA_DILNA } from './sortiment-schema-dilna.js';
import { SCHEMA_TONERACEK } from './sortiment-schema-toneracek.js';

export const SCHEMATA = Object.freeze({ dilna: SCHEMA_DILNA, toneracek: SCHEMA_TONERACEK });

/** ID záznamu: z Airtable, nové záznamy v One SEIL dostanou ID stejného tvaru. */
export const VZOR_ID = /^rec[A-Za-z0-9]{14}$/;
/** SKU v dotazu (po převedení na velká písmena), stejné jako BEZPECNE_SKU webu Dílny. */
export const VZOR_SKU = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
/** Nejvýš tolik SKU nebo ID v jednom dotazu. */
export const MAX_FILTRU = 100;

export function schemaWebu(nazev) {
  const schema = SCHEMATA[nazev];
  if (!schema) throw new Error(`Neznámé schéma sortimentu: ${nazev}`);
  return schema;
}

export const tabulkaSchematu = (schema, klic) => schema.tabulky.find((t) => t.klic === klic) ?? null;

export async function nastaveniSortimentu(sql, shopId) {
  const [s] = await sql`
    SELECT shop_id, schema_webu, zdroj, api, verze, import_at, prepnuto_at
      FROM sortiment_eshopu WHERE shop_id = ${shopId}`;
  return s ? { ...s, verze: Number(s.verze) } : null;
}

/** ETag dat bez filtru; s `tabulka` jen pro jednu tabulku. */
export const etagSortimentu = (shopId, verze, tabulka = null) =>
  `"s${shopId}-${verze}${tabulka ? `-${tabulka}` : ''}"`;

/**
 * Parametry GET /api/eshop/sortiment: `tabulka` (klíč tabulky schématu),
 * `sku=A,B` (velikost písmen a mezery okolo nerozhodují) nebo `id=rec…,rec…`,
 * nejvýš MAX_FILTRU hodnot. Vrací { tabulka, sku, id, filtr } nebo { chyba }.
 */
export function dotazSortimentu(schema, query = {}) {
  const dotaz = { tabulka: null, sku: [], id: [], filtr: false };
  const text = (v) => (v === undefined ? '' : typeof v === 'string' ? v : null);

  const tabulka = text(query.tabulka);
  if (tabulka === null) return { chyba: 'tabulka' };
  if (tabulka) {
    if (!tabulkaSchematu(schema, tabulka)) return { chyba: 'tabulka' };
    dotaz.tabulka = tabulka;
  }
  for (const [klic, vzor, uprav] of [['sku', VZOR_SKU, (x) => x.toUpperCase()], ['id', VZOR_ID, (x) => x]]) {
    const hodnota = text(query[klic]);
    if (hodnota === null) return { chyba: klic };
    const seznam = [...new Set(hodnota.split(',').map((x) => uprav(x.trim())).filter(Boolean))];
    if (seznam.length > MAX_FILTRU || seznam.some((x) => !vzor.test(x))) return { chyba: klic };
    dotaz[klic] = seznam;
  }
  if (dotaz.sku.length && dotaz.id.length) return { chyba: 'sku' };
  if (query.sku !== undefined && !dotaz.sku.length) return { chyba: 'sku' };
  if (query.id !== undefined && !dotaz.id.length) return { chyba: 'id' };
  dotaz.filtr = dotaz.sku.length > 0 || dotaz.id.length > 0;
  return dotaz;
}

/**
 * Data sortimentu pro API jako hotový JSON text:
 *   { verze, vygenerovano, schema, zdroj, tabulky: { <klíč>: [{ id, pole }] } }
 * Tabulky jsou vždy všechny ze schématu (s `tabulka` jen ta jedna), i prázdné;
 * záznamy v pořadí, v jakém je vrací Airtable. Vrací { verze, text }, nebo
 * null, když e-shop sortiment nevydává.
 */
export async function sortimentProApi(sql, shopId, dotaz) {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    await limityTransakce(tx);
    const [s] = await tx`SELECT schema_webu, zdroj, api, verze FROM sortiment_eshopu WHERE shop_id = ${shopId}`;
    if (!s?.api) return null;
    const schema = schemaWebu(s.schema_webu);
    const tabulky = dotaz.tabulka ? [dotaz.tabulka] : schema.tabulky.map((t) => t.klic);
    const radky = await tx`
      SELECT tabulka, json_agg(jsonb_build_object('id', id, 'pole', pole) ORDER BY poradi, id)::text AS zaznamy
        FROM sortiment_zaznamy
       WHERE shop_id = ${shopId} AND tabulka = ANY(${tabulky})
         ${dotaz.sku.length ? tx`AND pole ? 'sku' AND upper(btrim(pole->>'sku')) = ANY(${dotaz.sku})` : tx``}
         ${dotaz.id.length ? tx`AND id = ANY(${dotaz.id})` : tx``}
       GROUP BY tabulka`;
    const podle = new Map(radky.map((r) => [r.tabulka, r.zaznamy]));
    const verze = Number(s.verze);
    const casti = tabulky.map((t) => `${JSON.stringify(t)}:${podle.get(t) ?? '[]'}`);
    const hlavicka = [
      `"verze":${verze}`,
      `"vygenerovano":${JSON.stringify(new Date().toISOString())}`,
      `"schema":${JSON.stringify(s.schema_webu)}`,
      `"zdroj":${JSON.stringify(s.zdroj)}`,
    ];
    return { verze, text: `{${hlavicka.join(',')},"tabulky":{${casti.join(',')}}}` };
  });
}
