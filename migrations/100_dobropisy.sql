-- Dobropisy (opravné daňové doklady) k vydaným fakturám, schváleno 17. 12. 2026.
--
-- Dobropis je vlastní druh dokladu (type = 'dobropis'), ne záporná vydaná
-- faktura: kód, který bere type = 'issued' (upomínky, Po splatnosti, párování
-- příjmů, duplikace), ho tak omylem nevezme jako pohledávku. Přehledy tržeb ho
-- odečítají výslovně. Částky dobropisu jsou záporné (o kolik se faktura snižuje).
-- Stav Nezaplacena = peníze ještě nejsou vrácené, Zaplacena = vráceno.
--
-- Opravné doklady převzaté z POHODY před touto migrací zůstávají jako vydané
-- faktury se záporným součtem (scripts/import-faktury-xlsx.js), vazbu na
-- původní fakturu nemají.

ALTER TABLE accounting_invoices DROP CONSTRAINT IF EXISTS accounting_invoices_type_check;
ALTER TABLE accounting_invoices ADD CONSTRAINT accounting_invoices_type_check
  CHECK (type IN ('issued', 'received', 'proforma', 'dobropis'));

ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS opravuje_invoice_id TEXT REFERENCES accounting_invoices(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS duvod_opravy TEXT;

ALTER TABLE accounting_invoices DROP CONSTRAINT IF EXISTS accounting_invoices_dobropis_check;
ALTER TABLE accounting_invoices ADD CONSTRAINT accounting_invoices_dobropis_check
  CHECK (type <> 'dobropis' OR (opravuje_invoice_id IS NOT NULL AND total_amount <= 0));

CREATE INDEX IF NOT EXISTS accounting_invoices_opravuje_idx
  ON accounting_invoices (opravuje_invoice_id) WHERE opravuje_invoice_id IS NOT NULL;

COMMENT ON COLUMN accounting_invoices.opravuje_invoice_id IS 'Dobropis: vydaná faktura, kterou opravuje (snižuje).';
COMMENT ON COLUMN accounting_invoices.duvod_opravy IS 'Dobropis: důvod opravy (src/dobropisy.js, DUVODY_OPRAVY).';

-- Položka dobropisu ví, kterou položku faktury vrací: dobropis po částech
-- pak nevrátí víc kusů, než faktura měla.
ALTER TABLE accounting_invoice_items
  ADD COLUMN IF NOT EXISTS opravuje_item_id INTEGER REFERENCES accounting_invoice_items(id) ON DELETE SET NULL;

-- Řada dobropisů navazuje na POHODU (RR04NNNNN, každý rok od 1). Čítač začne
-- na nejvyšším letošním čísle opravného dokladu, který už v One SEIL je
-- (převzatý z POHODY). Před prvním dobropisem ho majitel ověří s POHODOU
-- v Nastavení firmy, záložka Číselné řady.
ALTER TABLE invoice_number_series DROP CONSTRAINT IF EXISTS invoice_number_series_entity_type_check;
ALTER TABLE invoice_number_series ADD CONSTRAINT invoice_number_series_entity_type_check
  CHECK (entity_type IN ('faktura', 'objednavka', 'zalohova_faktura', 'dobropis'));

INSERT INTO invoice_number_series (name, prefix, format, current_number, start_number, padding, shop_id, entity_type, active, rok_citace)
SELECT 'Dobropisy', '', 'YY04NNNNN',
       COALESCE((
         SELECT MAX(substr(number, 5)::int) FROM accounting_invoices
          WHERE number ~ ('^' || to_char(NOW() AT TIME ZONE 'Europe/Prague', 'YY') || '04[0-9]{5}$')
       ), 0),
       1, 5, NULL, 'dobropis', TRUE,
       EXTRACT(YEAR FROM NOW() AT TIME ZONE 'Europe/Prague')::int
 WHERE NOT EXISTS (SELECT 1 FROM invoice_number_series WHERE entity_type = 'dobropis');
