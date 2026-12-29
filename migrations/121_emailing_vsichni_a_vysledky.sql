-- ============================================================
-- one.seil.space – Emailing: segment „Všichni“ a výsledky rozesílek
-- ============================================================
-- Segment `vsichni` (src/rozesilky.js): všichni, kdo nakoupili, a všechny
-- registrované účty e-shopu včetně pletařek. Zadání majitele 29. 12. 2026.
--
-- Index na adresu příjemce: výsledky rozesílek (src/rozesilky-vysledky.js)
-- hledají k objednávce poslední e-mail, který zákazníkovi odešel.
--
-- Jen přidává: rozšířený výčet v CHECK a index, žádný UPDATE ani DELETE.
-- Hlídá test/migrace-121.test.js.

SET LOCAL lock_timeout = '2s';

ALTER TABLE rozesilky DROP CONSTRAINT IF EXISTS rozesilky_segment_check;
ALTER TABLE rozesilky ADD CONSTRAINT rozesilky_segment_check
  CHECK (segment IN ('pletarky', 'zakaznici', 'souhlas', 'zakaznici_a_ucty', 'vsichni'));

CREATE INDEX IF NOT EXISTS rozesilky_prijemci_email_idx
  ON rozesilky_prijemci (email, odeslano_at DESC) WHERE stav = 'odeslano';
