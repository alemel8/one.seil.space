/**
 * Účty kontaktu po e-shopech: karta Účty v e-shopech na detailu kontaktu
 * a filtr „Registrovaný v e-shopu…“ na seznamu kontaktů (src/routes/crm.js).
 *
 * Kontakt v CRM je jeden na e-mail pro všechny e-shopy (crm_contacts.email je
 * UNIQUE). Kdo se zaregistruje na Toneráčku a pak na Dílně, zůstane jedním
 * kontaktem, ale každý e-shop má pod ním vlastní účet: registraci, heslo,
 * souhlasy, profil a poslední přihlášení (docs/druhy-eshop.md, Jak to funguje).
 *
 *  - Účet Toneráčku leží historicky přímo na kontaktu: is_registered, active,
 *    last_login, marketing_consent, notifications_consent, gdpr_consent_at
 *    a notes, kam e-shop ukládá záložní hash hesla ('PWDHASH:…'). Datum
 *    registrace Toneráček neukládá, „Od“ je proto vznik kontaktu. Řádek
 *    crm_contact_shops u Toneráčku se nečte, Toneráček do něj nepíše.
 *  - Účty dalších e-shopů jsou řádky crm_contact_shops. Host z objednávky má
 *    řádek s is_registered = FALSE.
 *
 * Heslo se pozná jen podle zálohy v One SEIL (e-shop drží hesla u sebe),
 * stejně jako u pletařek.
 */

/** E-shop, jehož účet je zapsaný přímo na kontaktu (crm_contacts). */
export const ESHOP_S_UCTEM_NA_KONTAKTU = 'toneracek';

/**
 * E-shopy pro filtr seznamu kontaktů, Toneráček první.
 * Vrací [{ id, name, slug }].
 */
export async function eshopyKontaktu(sql) {
  return sql`
    SELECT id, name, slug FROM shops
     ORDER BY (slug = ${ESHOP_S_UCTEM_NA_KONTAKTU}) DESC, id
  `;
}

/**
 * Podmínka WHERE nad aliasem c (crm_contacts): kontakt má registrovaný účet
 * v e-shopu se slugem `slug`. U Toneráčku příznak kontaktu, jinde řádek
 * crm_contact_shops s is_registered.
 */
export function registraceVEshopu(sql, slug) {
  if (slug === ESHOP_S_UCTEM_NA_KONTAKTU) return sql`c.is_registered`;
  return sql`EXISTS (
    SELECT 1 FROM crm_contact_shops cs JOIN shops s ON s.id = cs.shop_id
     WHERE cs.contact_id = c.id AND cs.is_registered AND s.slug = ${slug})`;
}

/**
 * Účty kontaktu po e-shopech pro kartu na detailu: řádek za každý e-shop, kde
 * má kontakt účet (i hosta z objednávky) nebo aspoň jednu objednávku.
 * Toneráček první, pak podle id e-shopu.
 *
 * Vrací [{ shop_id, eshop, slug, ucet, registrovany, aktivni, od, heslo,
 * prihlaseni, souhlas_gdpr_at, newsletter, notifikace, objednavek }];
 * `ucet` = kontakt má v e-shopu řádek účtu (host nebo registrovaný).
 */
export async function uctyKontaktu(sql, contactId) {
  const ton = ESHOP_S_UCTEM_NA_KONTAKTU;
  return sql`
    WITH obj AS (
      SELECT shop_id, COUNT(*)::int AS objednavek
        FROM shop_orders WHERE crm_contact_id = ${contactId}
       GROUP BY shop_id
    ), u AS (
      SELECT s.id AS shop_id, s.name AS eshop, s.slug,
             CASE WHEN s.slug = ${ton} THEN c.is_registered ELSE cs.contact_id IS NOT NULL END AS ucet,
             CASE WHEN s.slug = ${ton} THEN c.is_registered ELSE COALESCE(cs.is_registered, FALSE) END AS registrovany,
             CASE WHEN s.slug = ${ton} THEN c.active ELSE COALESCE(cs.active, TRUE) END AS aktivni,
             CASE WHEN s.slug = ${ton} THEN c.created_at ELSE cs.registered_at END AS od,
             CASE WHEN s.slug = ${ton} THEN c.notes LIKE 'PWDHASH:%'
                  ELSE COALESCE(cs.password_backup, '') <> '' END AS heslo,
             CASE WHEN s.slug = ${ton} THEN c.last_login ELSE cs.last_login END AS prihlaseni,
             CASE WHEN s.slug = ${ton} THEN c.gdpr_consent_at ELSE cs.gdpr_consent_at END AS souhlas_gdpr_at,
             CASE WHEN s.slug = ${ton} THEN c.marketing_consent ELSE COALESCE(cs.marketing_consent, FALSE) END AS newsletter,
             CASE WHEN s.slug = ${ton} THEN c.notifications_consent ELSE COALESCE(cs.notifications_consent, FALSE) END AS notifikace,
             COALESCE(obj.objednavek, 0) AS objednavek
        FROM crm_contacts c
        CROSS JOIN shops s
        LEFT JOIN crm_contact_shops cs ON cs.contact_id = c.id AND cs.shop_id = s.id AND s.slug <> ${ton}
        LEFT JOIN obj ON obj.shop_id = s.id
       WHERE c.id = ${contactId}
    )
    SELECT * FROM u
     WHERE ucet OR objednavek > 0
     ORDER BY (slug = ${ton}) DESC, shop_id
  `;
}

/**
 * Stav účtu pro odznak: Registrovaný, Neaktivní (registrovaný, e-shop účet
 * vypnul), jinak Host (účet z objednávky bez registrace, nebo jen objednávky).
 * Vrací [popisek, tón odznaku].
 */
export function stavUctu(u) {
  if (u.registrovany && u.aktivni) return ['Registrovaný', 'ok'];
  if (u.registrovany) return ['Neaktivní', 'varovani'];
  return ['Host', 'neutral'];
}
