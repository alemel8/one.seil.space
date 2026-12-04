-- ============================================================
-- one.seil.space – fakturační e-mail firmy a projektu
-- ============================================================
-- Faktury ze šablon chodily na kontaktní osobu projektu, jinak na obecný
-- e-mail firmy. Účtárna klienta ale bývá jiná adresa než obchodní kontakt
-- nebo info@, a firma s víc projekty může chtít faktury každého projektu
-- jinam. Proto dva vlastní sloupce:
--
-- **crm_companies.billing_email** – kam firma chce faktury a upomínky.
-- **projects.billing_email** – výjimka pro jeden projekt (prázdné = firma).
--
-- Pořadí při výběru adresy drží `vyberFakturacniEmail()` v
-- `src/fakturacni-email.js`: e-mail v šabloně → projekt → firma →
-- kontaktní osoba projektu → obecný e-mail firmy. Prázdný řetězec znamená
-- nevyplněno, stejně jako u ostatních textových sloupců obou tabulek.

ALTER TABLE crm_companies ADD COLUMN IF NOT EXISTS billing_email TEXT NOT NULL DEFAULT '';
ALTER TABLE projects      ADD COLUMN IF NOT EXISTS billing_email TEXT NOT NULL DEFAULT '';

COMMENT ON COLUMN crm_companies.billing_email IS
  'Fakturační e-mail firmy: faktury a upomínky přednostně sem, prázdné = obecný e-mail firmy.';
COMMENT ON COLUMN projects.billing_email IS
  'Fakturační e-mail projektu: přebíjí fakturační e-mail firmy, prázdné = podle firmy.';
