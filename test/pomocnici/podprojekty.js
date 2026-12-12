// Rozsah podprojektů v testech (src/rozsah-eshopu.js, migrace 079): člověk
// omezený na e-shop dostane podprojekt s tím e-shopem. Testovací projekt
// patří testovací firmě; smazání firmy smaže kaskádou projekt, podprojekty
// i výběr lidí (user_podprojekty).

/**
 * Založí firmu `firmaId`, v ní projekt a ke každému e-shopu podprojekt.
 * Vrací { projekt, podprojekt: Map shopId → id podprojektu }.
 */
export async function projektSEshopy(sql, { firmaId, nazev, eshopy }) {
  const projekt = `${firmaId}-projekt`;
  await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${firmaId}, ${nazev}, 'Zákazník') ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO projects (id, company_id, name) VALUES (${projekt}, ${firmaId}, ${nazev}) ON CONFLICT DO NOTHING`;
  const podprojekt = new Map();
  for (const shopId of eshopy) {
    const id = `${firmaId}-pp-${shopId}`;
    await sql`
      INSERT INTO project_items (id, project_id, type, name, status, shop_id)
      VALUES (${id}, ${projekt}, 'eshop', ${`${nazev} e-shop ${shopId}`}, 'Aktivní', ${shopId})
      ON CONFLICT DO NOTHING`;
    podprojekt.set(shopId, id);
  }
  return { projekt, podprojekt };
}

/** Dá člověku podprojekty (id). */
export async function dejPodprojekty(sql, userId, ids) {
  for (const id of ids) {
    await sql`INSERT INTO user_podprojekty (user_id, project_item_id) VALUES (${userId}, ${id}) ON CONFLICT DO NOTHING`;
  }
}
