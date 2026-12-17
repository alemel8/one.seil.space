-- Interní doklady: jeden pohyb v bance zlikviduje víc dokladů najednou
-- (src/interni-doklady.js). Výplata dobírek od Zásilkovny = dobírky
-- zákazníků (vydané faktury) − týdenní faktura Zásilkovny odečtená zápočtem,
-- výplata Stripe = platby kartou − poplatky. Rozhodnutí majitele 16. 12. 2026,
-- účetní interní doklady nedělá, zdrojem je One SEIL.
--
-- Číslo ID26-0001 dává dalsi_interni_cislo('ID', den pohybu) z migrace 047.
-- Zrušený doklad zůstává v historii (zrusen_at): podle něj automat pozná, že
-- pohyb už jednou člověk rozhodl jinak, a sám ho znovu nezakládá.

CREATE TABLE IF NOT EXISTS interni_doklady (
  id                  SERIAL PRIMARY KEY,
  public_id           TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  cislo               TEXT NOT NULL UNIQUE,
  -- Podle protistrany pohybu: zasilkovna, stripe, jine.
  druh                TEXT NOT NULL CHECK (druh IN ('zasilkovna', 'stripe', 'jine')),
  bank_transaction_id INTEGER REFERENCES accounting_bank_transactions(id) ON DELETE SET NULL,
  datum               DATE NOT NULL,
  -- Částka pohybu se znaménkem: příjem kladně, výdaj záporně. Součet řádků se jí rovná.
  castka              NUMERIC(12,2) NOT NULL,
  mena                TEXT NOT NULL DEFAULT 'CZK',
  popis               TEXT NOT NULL DEFAULT '',
  automaticky         BOOLEAN NOT NULL DEFAULT FALSE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  zrusen_at           TIMESTAMPTZ,
  zrusil              INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- Platný doklad pohybu je nejvýš jeden, zrušených může být víc.
CREATE UNIQUE INDEX IF NOT EXISTS interni_doklady_pohyb_idx
  ON interni_doklady (bank_transaction_id) WHERE zrusen_at IS NULL;
CREATE INDEX IF NOT EXISTS interni_doklady_datum_idx ON interni_doklady (datum DESC, id DESC);

CREATE TABLE IF NOT EXISTS interni_doklady_radky (
  id          SERIAL PRIMARY KEY,
  public_id   TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  doklad_id   INTEGER NOT NULL REFERENCES interni_doklady(id) ON DELETE CASCADE,
  poradi      INTEGER NOT NULL,
  -- vydana: faktura zákazníka (+), prijata: faktura uhrazená srážkou z pohybu (−),
  -- poplatek a jine: řádek bez dokladu.
  druh        TEXT NOT NULL CHECK (druh IN ('vydana', 'prijata', 'poplatek', 'jine')),
  invoice_id  TEXT REFERENCES accounting_invoices(id) ON DELETE SET NULL,
  -- Číslo dokladu v době založení, ať historie zrušeného dokladu přežije i smazání faktury.
  cislo_dokladu TEXT NOT NULL DEFAULT '',
  popis       TEXT NOT NULL DEFAULT '',
  castka      NUMERIC(12,2) NOT NULL,
  -- TRUE = doklad zaplatil tento interní doklad (zrušení ho vrátí na Nezaplacena);
  -- FALSE = faktura už zaplacená byla a dostala jen odkaz na pohyb.
  zaplatil    BOOLEAN NOT NULL DEFAULT FALSE,
  -- Kopie stavu dokladu: řádek zrušeného dokladu fakturu nedrží.
  platny      BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX IF NOT EXISTS interni_doklady_radky_doklad_idx ON interni_doklady_radky (doklad_id, poradi);
-- Faktura patří nejvýš do jednoho platného interního dokladu.
CREATE UNIQUE INDEX IF NOT EXISTS interni_doklady_radky_faktura_idx
  ON interni_doklady_radky (invoice_id) WHERE invoice_id IS NOT NULL AND platny;

-- Pohyb zlikvidovaný interním dokladem (vedle faktury a účtenky).
ALTER TABLE accounting_bank_transactions
  ADD COLUMN IF NOT EXISTS matched_interni_doklad_id INTEGER REFERENCES interni_doklady(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS bank_tx_interni_doklad_idx ON accounting_bank_transactions (matched_interni_doklad_id);

-- Kdy Zásilkovna hlásila zásilku jako doručenou (packetStatus „delivered“).
-- U dobírky je to den, kdy zákazník zaplatil; výplata od Zásilkovny pak bere
-- nejstarší doručené dobírky (src/interni-doklady.js).
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS doruceno_at TIMESTAMPTZ;

COMMENT ON TABLE interni_doklady IS
  'Interní doklad: jeden pohyb v bance likviduje víc dokladů (výplata dobírek Zásilkovny, výplata Stripe). Číslo ID26-0001.';
COMMENT ON COLUMN shop_orders.doruceno_at IS
  'Okamžik, kdy Zásilkovna hlásila zásilku jako doručenou (delivered). U dobírky den zaplacení zákazníkem.';
