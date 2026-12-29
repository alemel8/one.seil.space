/**
 * Výsledky rozesílek (Marketing → Emailing): které objednávky přišly
 * z kterého e-mailu.
 *
 * Objednávka patří nejvýš jedné rozesílce, takže součty přes rozesílky
 * nikdy nepočítají tutéž objednávku dvakrát. Dvě cesty, v tomhle pořadí:
 *
 *  1. `proklik`: poslední dotyk objednávky nese značku rozesílky
 *     (utm_content = rozesilka-<public_id>, přidává ji oznacOdkazy()
 *     při odeslání). Zákazník na odkaz v e-mailu opravdu klikl. Funguje
 *     jen u e-shopu, který s objednávkou posílá `marketing` (docs/api.md).
 *  2. `prijemce`: objednávka z adresy, na kterou e-mail odešel, nejvýš
 *     OKNO_DNI po odeslání. Kdo dostal víc e-mailů, tomu se počítá poslední
 *     před objednávkou. Je to souvislost, ne důkaz: zákazník mohl
 *     objednat i bez e-mailu. Zato platí i zpětně a bez změny webu.
 *
 * Nepočítají se stavy mimo tržby (STAVY_MIMO_TRZBY: stornované a nezaplacené
 * kartou), stejně jako v Přehledu marketingu. Tržby jsou s DPH a dopravou.
 */

import { STAVY_MIMO_TRZBY } from './marketing/kpi.js';
import { ZNACKA_ROZESILKY } from './rozesilky.js';

/** Do kolika dnů po odeslání se objednávka příjemce počítá k rozesílce. */
export const OKNO_DNI = 14;

/**
 * Přiřazení objednávek k rozesílkám jako dotaz: order_id, rozesilka_id, zpusob.
 * `jen` zúží objednávky (fragment s aliasem o).
 */
function prirazeni(sql, jen) {
  return sql`
    SELECT o.id AS order_id, COALESCE(k.id, p.rozesilka_id) AS rozesilka_id,
           CASE WHEN k.id IS NOT NULL THEN 'proklik' ELSE 'prijemce' END AS zpusob
      FROM shop_orders o
      LEFT JOIN rozesilky k ON k.shop_id = o.shop_id AND o.utm_content_last = ${ZNACKA_ROZESILKY} || k.public_id
      LEFT JOIN LATERAL (
        SELECT rp.rozesilka_id
          FROM rozesilky_prijemci rp
          JOIN rozesilky r ON r.id = rp.rozesilka_id AND r.shop_id = o.shop_id
         WHERE rp.email = LOWER(TRIM(o.email)) AND rp.stav = 'odeslano'
           AND rp.odeslano_at <= o.created_at
           AND rp.odeslano_at > o.created_at - make_interval(days => ${OKNO_DNI})
         ORDER BY rp.odeslano_at DESC, rp.id DESC
         LIMIT 1
      ) p ON k.id IS NULL
     WHERE COALESCE(k.id, p.rozesilka_id) IS NOT NULL AND ${jen}`;
}

const prazdny = () => ({ objednavek: 0, trzby: 0, proklik: 0, trzbyProklik: 0, prijemce: 0, trzbyPrijemce: 0 });

/** Souhrn všech rozesílek e-shopu: Map rozesilka_id → { objednavek, trzby, proklik, trzbyProklik, prijemce, trzbyPrijemce }. */
export async function vysledkyRozesilek(sql, shopId) {
  const radky = await sql`
    SELECT a.rozesilka_id, a.zpusob, COUNT(*)::int AS pocet, SUM(o.total_price)::float8 AS trzby
      FROM (${prirazeni(sql, sql`o.shop_id = ${shopId} AND o.status NOT IN ${sql(STAVY_MIMO_TRZBY)}`)}) a
      JOIN shop_orders o ON o.id = a.order_id
     GROUP BY a.rozesilka_id, a.zpusob`;
  const mapa = new Map();
  for (const r of radky) {
    const v = mapa.get(r.rozesilka_id) ?? prazdny();
    v[r.zpusob] = r.pocet;
    v[r.zpusob === 'proklik' ? 'trzbyProklik' : 'trzbyPrijemce'] = r.trzby;
    v.objednavek += r.pocet;
    v.trzby += r.trzby;
    mapa.set(r.rozesilka_id, v);
  }
  return mapa;
}

/** Výsledek jedné rozesílky: souhrn a její objednávky od nejnovější. */
export async function vysledekRozesilky(sql, { id, shopId }) {
  const objednavky = await sql`
    SELECT o.id, o.order_number, o.created_at, o.status, o.total_price::float8 AS castka, a.zpusob,
           COALESCE(NULLIF(TRIM(o.first_name || ' ' || o.last_name), ''), o.email) AS zakaznik
      FROM (${prirazeni(sql, sql`o.shop_id = ${shopId} AND o.status NOT IN ${sql(STAVY_MIMO_TRZBY)}`)}) a
      JOIN shop_orders o ON o.id = a.order_id
     WHERE a.rozesilka_id = ${id}
     ORDER BY o.created_at DESC, o.id`;
  const souhrn = prazdny();
  for (const o of objednavky) {
    souhrn.objednavek += 1;
    souhrn.trzby += o.castka;
    souhrn[o.zpusob] += 1;
    souhrn[o.zpusob === 'proklik' ? 'trzbyProklik' : 'trzbyPrijemce'] += o.castka;
  }
  return { souhrn, objednavky };
}

/** Rozesílka, ze které objednávka přišla: { public_id, predmet, zpusob }, nebo null. Platí i pro stornovanou. */
export async function rozesilkaObjednavky(sql, orderId) {
  const [r] = await sql`
    SELECT r.public_id, r.predmet, a.zpusob
      FROM (${prirazeni(sql, sql`o.id = ${orderId}`)}) a
      JOIN rozesilky r ON r.id = a.rozesilka_id`;
  return r ?? null;
}
