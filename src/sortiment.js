/**
 * Sortiment e-shopů (migrace 075): katalogy Dílny a Toneráčku v One SEIL.
 *
 * Weby si katalog drží ve snímku v paměti a skládají ho ze „surových
 * tabulek“: záznam `{ id, pole }`, pole podle klíčů jejich schématu.
 * Katalogy přišly z Airtable (One SEIL je vede od 18. 12. 2026), proto mají
 * záznamy ID ve tvaru rec… a hodnoty v podobě jeho REST API: prázdné pole
 * chybí, zaškrtnuté je true, vazba je pole ID. Takhle je One SEIL vydává
 * (GET /api/eshop/sortiment) a weby na tom stojí.
 *
 *  - Schémata jsou v kódu: src/sortiment-schema-dilna.js
 *    a src/sortiment-schema-toneracek.js.
 *  - Data upravuje správa (src/sortiment-sprava.js) a denní importy
 *    dodavatelů: Vlna-Hep pro Dílnu (src/sortiment-vlnahep.js), TOP pro
 *    Toneráček (src/sortiment-top.js).
 *  - Data pro API se skládají v jedné transakci REPEATABLE READ READ ONLY,
 *    takže verze i data jsou z jednoho snímku a ETag nikdy neoznačí stará
 *    data novou verzí. JSON skládá Postgres, server ho jen spojí.
 *  - Interní sklad variant Dílny vydává sklad One SEIL
 *    (src/sortiment-sklad.js): hodnota se dosadí při skládání a ETag nese
 *    otisk kusů, takže web pozná změnu stavu i beze změny verze katalogu.
 */

import { limityTransakce } from './katalog.js';
import { skladSortimentu } from './sortiment-sklad.js';
import { SCHEMA_DILNA } from './sortiment-schema-dilna.js';
import { SCHEMA_TONERACEK } from './sortiment-schema-toneracek.js';

export const SCHEMATA = Object.freeze({ dilna: SCHEMA_DILNA, toneracek: SCHEMA_TONERACEK });

/** Chyba importu do sortimentu (TOP, Vlna-Hep) s hláškou, kterou smí vidět obsluha. */
export class ChybaImportu extends Error {}

/** ID záznamu: převzaté z Airtable, nové záznamy dostanou ID stejného tvaru. */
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
    SELECT shop_id, schema_webu, api, verze
      FROM sortiment_eshopu WHERE shop_id = ${shopId}`;
  return s ? { ...s, verze: Number(s.verze) } : null;
}

/**
 * ETag dat bez filtru; s `tabulka` jen pro jednu tabulku, s `otisk` (sklad
 * One SEIL) i podle stavu kusů.
 */
export const etagSortimentu = (shopId, verze, tabulka = null, otisk = null) =>
  `"s${shopId}-${verze}${tabulka ? `-${tabulka}` : ''}${otisk ? `-k${otisk}` : ''}"`;

/** ID objednávky One SEIL v `bez_objednavky` (generateId, i starší tvary). */
export const VZOR_OBJEDNAVKY = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Parametry GET /api/eshop/sortiment: `tabulka` (klíč tabulky schématu),
 * `sku=A,B` (velikost písmen a mezery okolo nerozhodují) nebo `id=rec…,rec…`,
 * nejvýš MAX_FILTRU hodnot. `bez_objednavky=<ID>` jen se `sku`: sklad One
 * SEIL bez kusů té objednávky (odpis webu chce stav před ní). Vrací
 * { tabulka, sku, id, bezObjednavky, filtr } nebo { chyba }.
 */
export function dotazSortimentu(schema, query = {}) {
  const dotaz = { tabulka: null, sku: [], id: [], bezObjednavky: null, filtr: false };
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
  if (query.bez_objednavky !== undefined) {
    const bez = text(query.bez_objednavky);
    if (!bez || !VZOR_OBJEDNAVKY.test(bez) || !dotaz.sku.length) return { chyba: 'bez_objednavky' };
    dotaz.bezObjednavky = bez;
  }
  dotaz.filtr = dotaz.sku.length > 0 || dotaz.id.length > 0;
  return dotaz;
}

/**
 * Otisk skladu One SEIL do ETagu (null = e-shop vydává uložený sklad).
 * Pro kontrolu If-None-Match před skládáním dat.
 */
export async function otiskSkladuSortimentu(sql, shopId) {
  const [s] = await sql`SELECT schema_webu FROM sortiment_eshopu WHERE shop_id = ${shopId}`;
  if (!s) return null;
  return (await skladSortimentu(sql, shopId, schemaWebu(s.schema_webu)))?.otisk ?? null;
}

/**
 * Data sortimentu pro API jako hotový JSON text:
 *   { verze, vygenerovano, schema, zdroj, sklad, tabulky: { <klíč>: [{ id, pole }] } }
 * Tabulky jsou vždy všechny ze schématu (s `tabulka` jen ta jedna), i prázdné;
 * záznamy v pořadí `poradi` (výsledky hledání na webu Toneráčku na něm
 * závisí). `zdroj` je vždy 'one-seil' (do přepnutí webů tu bylo i
 * 'airtable'). `sklad` říká, odkud je interní sklad: 'one-seil' (spočítaný,
 * `skladRezim`, `skladOd`) nebo 'zaznamy' (uložená hodnota). Vrací
 * { verze, otisk, text }, nebo null, když e-shop sortiment nevydává.
 */
export async function sortimentProApi(sql, shopId, dotaz) {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    await limityTransakce(tx);
    const [s] = await tx`SELECT schema_webu, api, verze FROM sortiment_eshopu WHERE shop_id = ${shopId}`;
    if (!s?.api) return null;
    const schema = schemaWebu(s.schema_webu);
    const tabulky = dotaz.tabulka ? [dotaz.tabulka] : schema.tabulky.map((t) => t.klic);
    const sklad = await skladSortimentu(tx, shopId, schema, { bezObjednavky: dotaz.bezObjednavky });
    const skladSku = sklad ? [...sklad.kusy.keys()] : [];
    const skladKusu = sklad ? [...sklad.kusy.values()] : [];
    // Interní sklad ze skladu One SEIL: SKU bez vazby na kartu má 0 kusů.
    const pole = sklad
      ? tx`CASE WHEN z.tabulka = ${sklad.tabulka}
                THEN jsonb_set(z.pole, ${[sklad.pole]}::text[], to_jsonb(COALESCE(k.kusu, 0)))
                ELSE z.pole END`
      : tx`z.pole`;
    const radky = await tx`
      SELECT z.tabulka, json_agg(jsonb_build_object('id', z.id, 'pole', ${pole}) ORDER BY z.poradi, z.id)::text AS zaznamy
        FROM sortiment_zaznamy z
        ${sklad
          ? tx`LEFT JOIN unnest(${skladSku}::text[], ${skladKusu}::int[]) AS k(sku, kusu)
                 ON z.tabulka = ${sklad.tabulka} AND k.sku = upper(btrim(z.pole->>'sku'))`
          : tx``}
       WHERE z.shop_id = ${shopId} AND z.tabulka = ANY(${tabulky})
         ${dotaz.sku.length ? tx`AND z.pole ? 'sku' AND upper(btrim(z.pole->>'sku')) = ANY(${dotaz.sku})` : tx``}
         ${dotaz.id.length ? tx`AND z.id = ANY(${dotaz.id})` : tx``}
       GROUP BY z.tabulka`;
    const podle = new Map(radky.map((r) => [r.tabulka, r.zaznamy]));
    const verze = Number(s.verze);
    const casti = tabulky.map((t) => `${JSON.stringify(t)}:${podle.get(t) ?? '[]'}`);
    const hlavicka = [
      `"verze":${verze}`,
      `"vygenerovano":${JSON.stringify(new Date().toISOString())}`,
      `"schema":${JSON.stringify(s.schema_webu)}`,
      '"zdroj":"one-seil"',
      `"sklad":${JSON.stringify(sklad ? 'one-seil' : 'zaznamy')}`,
      ...(sklad ? [`"skladRezim":${JSON.stringify(sklad.rezim)}`, `"skladOd":${JSON.stringify(sklad.fakturyOd)}`] : []),
    ];
    return { verze, otisk: sklad?.otisk ?? null, text: `{${hlavicka.join(',')},"tabulky":{${casti.join(',')}}}` };
  });
}
