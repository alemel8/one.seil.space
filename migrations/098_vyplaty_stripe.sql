-- Výplaty Stripe interním dokladem (src/stripe-vyplaty.js). Rozhodnutí
-- majitele 17. 12. 2026: Toneráček a Dílna mají každý svůj Stripe účet,
-- One SEIL je čte omezenými klíči STRIPE_READ_KEY_<E-SHOP>.
--
-- Doklad nese výplatu Stripe (po_…) a účet (acct_…): podle výplaty automat
-- pozná, že ji už jednou zpracoval, podle účtu přiřadí měsíční fakturu
-- Stripe za poplatky (číslo <posledních 8 znaků účtu>-RRRR-MM).
-- Řádek poplatku nese měsíc, do kterého poplatek patří, a po úhradě
-- odkaz na tu fakturu: faktura je zaplacená, když řádky jejího měsíce
-- dají přesně její částku (poplatky jednoho měsíce bývají ve víc výplatách).

ALTER TABLE interni_doklady
  ADD COLUMN IF NOT EXISTS stripe_payout_id TEXT,
  ADD COLUMN IF NOT EXISTS stripe_ucet      TEXT;

-- Jedna výplata Stripe v nejvýš jednom platném dokladu.
CREATE UNIQUE INDEX IF NOT EXISTS interni_doklady_stripe_payout_idx
  ON interni_doklady (stripe_payout_id) WHERE stripe_payout_id IS NOT NULL AND zrusen_at IS NULL;

ALTER TABLE interni_doklady_radky
  ADD COLUMN IF NOT EXISTS obdobi              TEXT CHECK (obdobi ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  ADD COLUMN IF NOT EXISTS faktura_poplatku_id TEXT REFERENCES accounting_invoices(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS interni_doklady_radky_faktura_poplatku_idx
  ON interni_doklady_radky (faktura_poplatku_id) WHERE faktura_poplatku_id IS NOT NULL;

COMMENT ON COLUMN interni_doklady.stripe_payout_id IS 'Výplata Stripe (po_…), kterou doklad rozepisuje.';
COMMENT ON COLUMN interni_doklady.stripe_ucet IS 'Stripe účet výplaty (acct_…); konec čísla účtu je předpona měsíční faktury za poplatky.';
COMMENT ON COLUMN interni_doklady_radky.obdobi IS 'Měsíc RRRR-MM, do kterého poplatek Stripe patří (měsíční faktura za poplatky).';
COMMENT ON COLUMN interni_doklady_radky.faktura_poplatku_id IS 'Měsíční faktura Stripe za poplatky, kterou řádek spolu s ostatními řádky téhož měsíce uhradil.';
