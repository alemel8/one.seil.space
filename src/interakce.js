// Interakce s klientem: ručně zapsané schůzky, telefonáty, e-maily a poznámky
// (crm_interactions) a k nim automaticky to, co klientovi odešlo ze systému –
// faktury a upomínky (invoice_emails). Časovou osu ukazuje detail projektu
// i detail firmy v CRM (views/includes/interakce.ejs).

import { generateId } from './db.js';
import { jenDatum } from './prazsky-cas.js';

export const DRUHY_INTERAKCI = [
  ['schuzka',   'Schůzka'],
  ['telefonat', 'Telefonát'],
  ['email',     'E-mail'],
  ['zprava',    'Zpráva / chat'],
  ['poznamka',  'Poznámka'],
];
const DRUHY = new Map(DRUHY_INTERAKCI);
export const popisDruhu = (k) => DRUHY.get(k) ?? 'Poznámka';

/**
 * Okamžik z formuláře (datetime-local „2026-11-29T14:30“ v pražském čase).
 * Do dotazu jde jako text (`::text::timestamp AT TIME ZONE 'Europe/Prague'`):
 * u parametru typu timestamp by ho postgres.js převedl přes `new Date()`
 * v pásmu procesu a na Macu s pražským pásmem by se posunul o hodinu.
 * Neplatná hodnota → null (= teď).
 */
export function okamzikZFormulare(hodnota) {
  const s = String(hodnota ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return null;
  return jenDatum(s.slice(0, 10)) ? `${s}:00` : null;
}

/** Ověřená data interakce z formuláře, nebo { chyba }. */
export function interakceZFormulare(b = {}) {
  const subject = String(b.subject ?? '').trim();
  const body = String(b.body ?? '').trim();
  if (!subject && !body) return { chyba: 'prazdna' };
  return {
    kind: DRUHY.has(b.kind) ? b.kind : 'poznamka',
    subject: subject.slice(0, 300),
    body,
    occurredAt: okamzikZFormulare(b.occurred_at),
    followUp: jenDatum(b.follow_up_date),
    contactId: String(b.contact_id ?? '').trim() || null,
    projectId: String(b.project_id ?? '').trim() || null,
  };
}

export async function zapsatInterakci(sql, { companyId, projectId = null, data, userId = null }) {
  const id = generateId();
  await sql`
    INSERT INTO crm_interactions
      (id, company_id, project_id, contact_id, kind, occurred_at, subject, body, follow_up_date, created_by)
    VALUES (
      ${id}, ${companyId}, ${projectId}, ${data.contactId}, ${data.kind},
      COALESCE((${data.occurredAt}::text::timestamp AT TIME ZONE 'Europe/Prague'), NOW()),
      ${data.subject}, ${data.body}, ${data.followUp}, ${userId}
    )
  `;
  return id;
}

/**
 * Časová osa: ruční interakce a odeslané faktury/upomínky, nejnovější nahoře.
 *   projektId  osa projektu: jeho interakce, interakce firmy bez projektu
 *              a e-maily k fakturám projektu
 *   firmaId    osa firmy: všechny její interakce a e-maily k jejím fakturám
 */
export async function casovaOsa(sql, { firmaId, projektId = null, limit = 50 }) {
  const ruc = projektId
    ? sql`i.company_id = ${firmaId} AND (i.project_id = ${projektId} OR i.project_id IS NULL)`
    : sql`i.company_id = ${firmaId}`;
  const fak = projektId ? sql`f.project_id = ${projektId}` : sql`f.crm_company_id = ${firmaId}`;
  return sql`
    SELECT * FROM (
      SELECT 'interakce' AS zdroj, i.id::text AS id, i.kind, i.occurred_at AS kdy, i.subject, i.body,
             i.follow_up_date, i.follow_up_done, i.project_id, p.name AS projekt,
             k.first_name AS kontakt_jmeno, k.last_name AS kontakt_prijmeni,
             u.first_name AS autor_jmeno, u.last_name AS autor_prijmeni,
             NULL::text AS faktura_id, NULL::text AS faktura_cislo, NULL::text AS email, NULL::text AS stav
        FROM crm_interactions i
        LEFT JOIN projects p ON p.id = i.project_id
        LEFT JOIN crm_contacts k ON k.id = i.contact_id
        LEFT JOIN users u ON u.id = i.created_by
       WHERE ${ruc}
      UNION ALL
      SELECT 'email' AS zdroj, e.id::text, e.kind, e.sent_at, e.subject, e.error,
             NULL, NULL, f.project_id, NULL, NULL, NULL,
             u.first_name, u.last_name,
             f.id, f.number, e.email, e.status
        FROM invoice_emails e
        JOIN accounting_invoices f ON f.id = e.invoice_id
        LEFT JOIN users u ON u.id = e.sent_by
       WHERE ${fak}
    ) osa
    ORDER BY kdy DESC, id DESC
    LIMIT ${limit}
  `;
}

/** Nejbližší nesplněný další krok (follow-up) firmy nebo projektu. */
export async function dalsiKrok(sql, { firmaId, projektId = null }) {
  const kde = projektId
    ? sql`company_id = ${firmaId} AND (project_id = ${projektId} OR project_id IS NULL)`
    : sql`company_id = ${firmaId}`;
  const [r] = await sql`
    SELECT id, kind, subject, body, follow_up_date
      FROM crm_interactions
     WHERE ${kde} AND follow_up_date IS NOT NULL AND NOT follow_up_done
     ORDER BY follow_up_date, occurred_at
     LIMIT 1
  `;
  return r ?? null;
}

/** Další krok splněn / interakce smazána. Jen v rámci firmy, ať cizí id z formuláře nic nezmění. */
export async function splnitKrok(sql, { id, firmaId }) {
  await sql`UPDATE crm_interactions SET follow_up_done = TRUE WHERE id = ${id} AND company_id = ${firmaId}`;
}

export async function smazatInterakci(sql, { id, firmaId }) {
  await sql`DELETE FROM crm_interactions WHERE id = ${id} AND company_id = ${firmaId}`;
}
