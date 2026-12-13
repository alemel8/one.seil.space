-- Přijaté faktury k vydaným objednávkám zboží (etapa E4, rozhodnutí
-- majitele 13. 12. 2026, .claude/plany/vydane-objednavky-dodavatelum.md
-- bod 8).
--
-- Přijaté faktury nemají položky, jen hlavičku a PDF. Přiřazením
-- k vydané objednávce (VO26-…) dostane faktura její řádky: detail faktury
-- je ukáže a porovná součet objednávek se základem faktury, příjemka
-- „Naskladnit“ se z nich předvyplní. Vazba je M:N: jedna faktura TOP bývá
-- za víc dní expedice, jedna objednávka může být fakturovaná po částech.
--
-- Druhy hlídá aplikace (src/nakupni-doklady.js, priradFakturyKNakupum):
-- jen vydaná objednávka zboží a jen přijatá faktura. Smazání faktury
-- vazbu zruší (CASCADE), objednávku s fakturou smazat nejde (aplikace).
--
-- Jen nová tabulka, starý kontejner o ní neví a nic se mu nemění.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS nakupni_doklady_faktury (
  doklad_id  TEXT NOT NULL REFERENCES nakupni_doklady(id) ON DELETE CASCADE,
  invoice_id TEXT NOT NULL REFERENCES accounting_invoices(id) ON DELETE CASCADE,
  created_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (doklad_id, invoice_id)
);

COMMENT ON TABLE nakupni_doklady_faktury IS
  'Přijaté faktury k vydaným objednávkám zboží (M:N, migrace 083). Druhy hlídá aplikace.';

CREATE INDEX IF NOT EXISTS nakupni_doklady_faktury_invoice_idx ON nakupni_doklady_faktury (invoice_id);
