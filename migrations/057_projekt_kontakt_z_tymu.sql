-- ============================================================
-- one.seil.space – kontaktní osoba projektu z týmu SEIL
-- ============================================================
-- Kontaktní osoba projektu šla vybrat jen z kontaktů firmy v CRM. U projektů,
-- kde je kontaktem někdo z nás (vlastní e-shopy, interní projekty), se teď
-- vybírá i z Lidé & Kultura → Tým (`users`).
--
-- **Vlastní sloupec, ne společný.** `primary_contact_id` je TEXT s cizím
-- klíčem na `crm_contacts`, uživatelé mají celočíselné `id`. Projekt má vždy
-- nejvýš jednu kontaktní osobu, hlídá to CHECK.
--
-- **Faktury ze šablon** berou e-mail dál jen z kontaktu v CRM
-- (`src/recurring.js`). S kontaktem z týmu jde faktura na e-mail firmy, ne
-- kolegovi.

ALTER TABLE projects ADD COLUMN IF NOT EXISTS primary_contact_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_jedna_kontaktni_osoba;
ALTER TABLE projects ADD CONSTRAINT projects_jedna_kontaktni_osoba
  CHECK (primary_contact_id IS NULL OR primary_contact_user_id IS NULL);

COMMENT ON COLUMN projects.primary_contact_user_id IS
  'Kontaktní osoba z týmu SEIL (users). Vylučuje se s primary_contact_id (kontakt firmy v CRM).';
