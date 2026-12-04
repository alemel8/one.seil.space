// Kam poslat fakturu: jedno pořadí pro šablony (src/recurring.js), ruční
// odeslání a upomínky (src/routes/invoices.js) i pro to, co ukazují
// formuláře projektu a šablony. Sloupce billing_email přidala migrace 059.
//
// Pořadí: e-mail zadaný přímo v šabloně → fakturační e-mail projektu →
// fakturační e-mail firmy v CRM → kontaktní osoba projektu → obecný e-mail
// firmy. Fakturační adresy jdou před kontaktní osobu: účtárna klienta bývá
// jiná adresa než člověk, se kterým se projekt domlouvá.

export const ZDROJE_FAKTURACNIHO_EMAILU = {
  sablona: 'e-mail zadaný v šabloně',
  projekt: 'fakturační e-mail projektu',
  firma: 'fakturační e-mail firmy v CRM',
  kontakt: 'kontaktní osoba projektu',
  'firma-obecny': 'e-mail firmy v CRM',
};

const cisty = (e) => String(e ?? '').trim().toLowerCase();

// Jedna adresa bez mezer a oddělovačů. Víc adres se píše „a@x.cz, b@y.cz“
// a deliver() v src/email.js je rozdělí na samostatné příjemce.
const JEDEN_EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** Adresy z textu „a@x.cz, b@y.cz“ (čárka nebo středník), oříznuté, bez prázdných. */
export function rozdelAdresy(text) {
  return String(text ?? '').split(/[,;]/).map((a) => a.trim()).filter(Boolean);
}

/**
 * Fakturační e-mail z formuláře: { email } malými písmeny, víc adres jako
 * „a@x.cz, b@y.cz“ bez duplicit, nebo { chyba: true }. Prázdný je v pořádku.
 */
export function fakturacniEmailZFormulare(hodnota) {
  const adresy = [...new Set(rozdelAdresy(cisty(hodnota)))];
  return adresy.some((a) => !JEDEN_EMAIL.test(a)) ? { chyba: true } : { email: adresy.join(', ') };
}

/**
 * Vybere adresu pro fakturu z toho, co je k dispozici. Chybějící část
 * (šablona, projekt, kontakt) se předá jako null.
 * Vrací { email, zdroj } – zdroj je klíč ZDROJE_FAKTURACNIHO_EMAILU, nebo null.
 */
export function vyberFakturacniEmail({ sablona = null, projekt = null, firma = null, kontakt = null } = {}) {
  const kandidati = [
    ['sablona', sablona?.client_email],
    ['projekt', projekt?.billing_email],
    ['firma', firma?.billing_email],
    ['kontakt', kontakt?.email],
    ['firma-obecny', firma?.email],
  ];
  for (const [zdroj, email] of kandidati) {
    if (cisty(email)) return { email: cisty(email), zdroj };
  }
  return { email: '', zdroj: null };
}

/** Projekt, jeho kontaktní osoba z CRM a firma – podklady pro vyberFakturacniEmail(). */
export async function nactiPodklady(sql, { projektId = null, firmaId = null } = {}) {
  const [projekt] = projektId
    ? await sql`SELECT id, company_id, billing_email, primary_contact_id FROM projects WHERE id = ${projektId}`
    : [];
  const idFirmy = firmaId ?? projekt?.company_id ?? null;
  const [[firma], [kontakt]] = await Promise.all([
    idFirmy ? sql`SELECT id, email, billing_email FROM crm_companies WHERE id = ${idFirmy}` : [],
    projekt?.primary_contact_id
      ? sql`SELECT email FROM crm_contacts WHERE id = ${projekt.primary_contact_id}`
      : [],
  ]);
  return { projekt: projekt ?? null, firma: firma ?? null, kontakt: kontakt ?? null };
}
