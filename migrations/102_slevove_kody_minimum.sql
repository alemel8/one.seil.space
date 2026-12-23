-- ============================================================
-- one.seil.space – Slevové kódy s minimální cenou zboží a segment
-- Emailingu „Zákazníci a registrovaní“
-- ============================================================
-- Vánoční akce Dílny (23. 12. 2026, kód na 24. 12. až 8. 1.): kód platí
-- jen na objednávky, kde zboží (před slevou, bez dopravy a poplatku za
-- dobírku) stojí aspoň `min_zbozi_kc`. 0 = bez omezení, tak se chovají
-- všechny dosavadní kódy. One SEIL slevu nepočítá: hodnotu vrací API
-- GET /api/eshop/slevove-kody/:kod jako `minZbozi` a minimum hlídá web
-- (pokladna i server webu, pricing.ts).
--
-- Segment `zakaznici_a_ucty` (src/rozesilky.js): všichni, kdo nakoupili,
-- a všechny registrované účty e-shopu, bez pletařek. Registrovaní bez
-- nákupu a bez souhlasu jsou v něm na rozhodnutí majitele z 23. 12. 2026.
--
-- Jen přidává: sloupec s výchozí hodnotou a rozšířený výčet v CHECK,
-- žádný UPDATE ani DELETE. Hlídá test/migrace-102.test.js.

SET LOCAL lock_timeout = '2s';

ALTER TABLE slevove_kody ADD COLUMN IF NOT EXISTS min_zbozi_kc INT NOT NULL DEFAULT 0
  CHECK (min_zbozi_kc BETWEEN 0 AND 1000000);

COMMENT ON COLUMN slevove_kody.min_zbozi_kc IS
  'Kód platí jen od této ceny zboží v Kč (před slevou, bez dopravy a poplatku). 0 = bez omezení. Hlídá web.';

ALTER TABLE rozesilky DROP CONSTRAINT IF EXISTS rozesilky_segment_check;
ALTER TABLE rozesilky ADD CONSTRAINT rozesilky_segment_check
  CHECK (segment IN ('pletarky', 'zakaznici', 'souhlas', 'zakaznici_a_ucty'));
