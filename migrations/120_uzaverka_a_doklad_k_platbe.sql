-- Měsíční uzávěrka pro POHODU, daňový doklad k přijaté platbě a zápočet
-- dobropisu (zadání majitele 29. 12. 2026).

-- Daňový doklad k přijaté platbě (src/doklad-k-platbe.js): objednávka
-- zaplacená předem a zrušená dřív, než dostala fakturu. Daň vznikla přijetím
-- úplaty (§ 20a odst. 2 ZDPH), vrácení ji opravuje (§ 42 odst. 1 písm. c).
-- Je to vydaná faktura (type = 'issued') s číslem z řady e-shopu, příznak mění
-- jen název dokladu a předkontaci.
ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS doklad_k_platbe BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN accounting_invoices.doklad_k_platbe IS
  'Vydaná faktura je daňový doklad k přijaté platbě (zrušená objednávka, plnění neproběhlo).';

-- Kontrolní hlášení chce u dokladu nad 10 000 Kč DIČ dodavatele.
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS vendor_dic TEXT;

-- Předkontace vydaných faktur (bez vzoru z předchozího dokladu partnera)
-- a dokladů k přijaté platbě (zálohy, typicky 311/324).
ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS pohoda_predkontace_vydane TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pohoda_predkontace_zalohy TEXT NOT NULL DEFAULT '';

-- Zápočet nezaplacené faktury s dobropisem: interní doklad bez pohybu v bance.
ALTER TABLE interni_doklady DROP CONSTRAINT IF EXISTS interni_doklady_druh_check;
ALTER TABLE interni_doklady ADD CONSTRAINT interni_doklady_druh_check
  CHECK (druh IN ('zasilkovna', 'stripe', 'jine', 'zapocet'));
ALTER TABLE interni_doklady_radky DROP CONSTRAINT IF EXISTS interni_doklady_radky_druh_check;
ALTER TABLE interni_doklady_radky ADD CONSTRAINT interni_doklady_radky_druh_check
  CHECK (druh IN ('vydana', 'prijata', 'dobropis', 'poplatek', 'jine'));

-- Uzávěrka = jeden soubor XML za měsíc. Soubor se ukládá, aby šel stáhnout
-- znovu přesně tak, jak odešel účetní. Další uzávěrka téhož měsíce nese jen
-- doklady, které přibyly.
CREATE TABLE IF NOT EXISTS uzaverky (
  id          SERIAL PRIMARY KEY,
  public_id   TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  mesic       DATE NOT NULL CHECK (EXTRACT(DAY FROM mesic) = 1),
  poradi      INTEGER NOT NULL,
  xml         TEXT NOT NULL,
  pocet       INTEGER NOT NULL,
  -- Kontroly, se kterými člověk soubor vytvořil (co věděl a přesto potvrdil).
  kontroly    JSONB NOT NULL DEFAULT '[]',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  zrusena_at  TIMESTAMPTZ,
  zrusil      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (mesic, poradi)
);

CREATE TABLE IF NOT EXISTS uzaverky_doklady (
  uzaverka_id INTEGER NOT NULL REFERENCES uzaverky(id) ON DELETE CASCADE,
  -- Bez cizího klíče: smazaný doklad musí v uzávěrce zůstat vidět.
  invoice_id  TEXT,
  receipt_id  INTEGER,
  druh        TEXT NOT NULL,
  cislo       TEXT NOT NULL DEFAULT '',
  -- Otisk údajů, které jdou do POHODY: podle něj uzávěrka pozná pozdější změnu.
  otisk       TEXT NOT NULL,
  CHECK ((invoice_id IS NULL) <> (receipt_id IS NULL))
);
CREATE INDEX IF NOT EXISTS uzaverky_doklady_uzaverka_idx ON uzaverky_doklady (uzaverka_id);
CREATE INDEX IF NOT EXISTS uzaverky_doklady_invoice_idx ON uzaverky_doklady (invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS uzaverky_doklady_receipt_idx ON uzaverky_doklady (receipt_id) WHERE receipt_id IS NOT NULL;

-- Nový klíč bez uloženého řádku znamená „vidí“ (src/access.js). Soubor nese
-- všechny faktury a účtenky firmy: kdo nevidí některý z těch seznamů, nesmí
-- je dostat uzávěrkou.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT DISTINCT user_id, 'ucetnictvi.uzaverka', FALSE, NOW()
  FROM user_access
 WHERE access_key IN ('ucetnictvi.vydane-faktury', 'ucetnictvi.prijate-faktury', 'ucetnictvi.uctenky')
   AND NOT allowed
ON CONFLICT (user_id, access_key) DO NOTHING;
