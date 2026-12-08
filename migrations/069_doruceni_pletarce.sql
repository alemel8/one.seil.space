-- ============================================================
-- one.seil.space – Vydané nabídky: balík pletařce a odpis skladu
-- ============================================================
-- Zakázka Dílny (rozhodnutí majitele 6. a 7. 12. 2026): po zaplacení
-- zálohovky jde příze pletařce a ta pošle hotový výrobek zákazníkovi.
-- Balík z objednávky tedy nejde zákazníkovi, ale pletařce vybrané v kartě
-- Pletařky na poptávce (poptavky_pletarky ve stavu vybrana, migrace 066).
--
-- **shop_poptavky.zakazky_z_nabidky**: web e-shopu umí balík jinému
-- příjemci (pole prijemce v API objednávek) a odpis skladu po zaplacení
-- (POST /api/orders/odepsat-sklad). Zapíná se v Nastavení → Eshopy →
-- e-shop → Poptávky až po nasazení takového webu, do té doby se doručení
-- pletařce nenabízí a sklad se neodepisuje.
--
-- **nabidky.doruceni**: zakaznik (výchozí, jako dnes) nebo prijemce.
-- U příjemce je snímek jména, příjmení, telefonu a e-mailu (CHECK: první
-- tři vyplněné), takže zásilka drží své údaje, i když se profil pletařky
-- později změní nebo smaže. prijemce_pletarka_id říká, kterou pletařku
-- obsluha poslala; řádek pletařky zmizí jen úplným smazáním profilu
-- (ON DELETE SET NULL).
--
-- **nabidky.sklad_vyzadan_at**: web e-shopu potvrdil odpis skladu
-- (src/nabidky-po-zaplaceni.js). Nastaví se jednou; bez něj to další běh
-- zkusí znovu.
--
-- Do shops, shop_orders, attachments ani tabulek pletařek se nesahá.
-- Cizí klíč na pletarky (čte je API e-shopu u slevy) a sloupec shop_poptavky
-- jdou až na konec, ať jejich zámky trvají co nejkratší dobu; lock_timeout
-- jako v 058. Hlídá test/migrace-069.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Doručení a snímek příjemce na nabídce ─────────────────────
ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS doruceni TEXT NOT NULL DEFAULT 'zakaznik';
ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS prijemce_jmeno    TEXT NOT NULL DEFAULT '';
ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS prijemce_prijmeni TEXT NOT NULL DEFAULT '';
ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS prijemce_telefon  TEXT NOT NULL DEFAULT '';
ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS prijemce_email    TEXT NOT NULL DEFAULT '';
ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS sklad_vyzadan_at  TIMESTAMPTZ;

ALTER TABLE nabidky DROP CONSTRAINT IF EXISTS nabidky_doruceni_check;
ALTER TABLE nabidky ADD CONSTRAINT nabidky_doruceni_check CHECK (doruceni IN ('zakaznik', 'prijemce'));
ALTER TABLE nabidky DROP CONSTRAINT IF EXISTS nabidky_prijemce_check;
ALTER TABLE nabidky ADD CONSTRAINT nabidky_prijemce_check CHECK (
  doruceni <> 'prijemce' OR (prijemce_jmeno <> '' AND prijemce_prijmeni <> '' AND prijemce_telefon <> '')
);

COMMENT ON COLUMN nabidky.doruceni          IS 'Komu jde balík objednávky: zakaznik (fakturace), nebo prijemce (pletařka vybraná k poptávce, snímek níž).';
COMMENT ON COLUMN nabidky.prijemce_jmeno    IS 'Snímek příjemce balíku při schválení (jméno). Jen u doruceni = prijemce.';
COMMENT ON COLUMN nabidky.prijemce_email    IS 'Volitelný: oznámení Zásilkovny pak dostane příjemce místo zákazníka. Prázdný = Zásilkovna jen s telefonem.';
COMMENT ON COLUMN nabidky.sklad_vyzadan_at  IS 'Kdy web e-shopu potvrdil odpis skladu k objednávce (u převodu po zaplacení, u dobírky po schválení).';

-- ── Pletařka, které balík šel (zámek pletarky) ────────────────
ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS prijemce_pletarka_id TEXT REFERENCES pletarky(id) ON DELETE SET NULL;
COMMENT ON COLUMN nabidky.prijemce_pletarka_id IS 'Kterou pletařku obsluha poslala. NULL u doručení zákazníkovi, nebo po úplném smazání profilu (snímek zůstává).';

-- ── Přepínač e-shopu (zámek shop_poptavky) ────────────────────
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS zakazky_z_nabidky BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN shop_poptavky.zakazky_z_nabidky IS 'Web e-shopu umí balík jinému příjemci (prijemce v API objednávek) a odpis skladu po zaplacení (POST /api/orders/odepsat-sklad). Zapnout až po nasazení takového webu.';
