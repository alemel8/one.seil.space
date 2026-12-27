// Sortiment e-shopu pro testy (sortiment_eshopu a sortiment_zaznamy, migrace
// 075): záznamy rovnou podle klíčů schématu, v pořadí, v jakém je má API
// vydat. Smaže se s e-shopem (kaskáda).

import assert from 'node:assert/strict';
import { schemaWebu, tabulkaSchematu } from '../../src/sortiment.js';

/**
 * Založí e-shopu sortiment. `tabulky` = { <klíč tabulky>: [{ id, pole }] },
 * `api` = GET /api/eshop/sortiment vydává data. Překlep v klíči pole nebo
 * tabulky shodí test hned tady.
 */
export async function vlozSortiment(sql, shopId, schemaNazev, tabulky = {}, { api = false } = {}) {
  const schema = schemaWebu(schemaNazev);
  const radky = Object.entries(tabulky).flatMap(([tabulka, zaznamy]) => {
    const klice = new Set(tabulkaSchematu(schema, tabulka)?.pole.map((p) => p.klic));
    return zaznamy.map(({ id, pole }, i) => {
      assert.deepEqual(Object.keys(pole).filter((k) => !klice.has(k)), [], `${tabulka} ${id}: pole mimo schéma`);
      return { id, tabulka, pole, poradi: i + 1 };
    });
  });
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO sortiment_eshopu (shop_id, schema_webu, api, zdroj, prepnuto_at)
      VALUES (${shopId}, ${schemaNazev}, ${api}, 'one-seil', NOW())`;
    await tx`
      INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole, poradi)
      SELECT ${shopId}, x.id, x.tabulka, x.pole, x.poradi
        FROM jsonb_to_recordset(${tx.json(radky)}) AS x(id text, tabulka text, pole jsonb, poradi int)`;
  });
}
