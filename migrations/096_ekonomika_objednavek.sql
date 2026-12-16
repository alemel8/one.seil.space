-- ============================================================
-- one.seil.space – Ekonomika objednávky
-- ============================================================
-- Záložka Ekonomika na detailu přijaté objednávky (požadavek majitele
-- 16. 12. 2026): nákup a prodej zboží, doprava, marže a čistý zisk.
-- Počítá se při zobrazení; uložený je jen ručně zadaný nákup dopravy.
--
-- **ekonomika_objednavek**: 1:1 k shop_orders. doprava_nakup = Kč bez
-- DPH za dopravu a dobírku, NULL = stejně jako prodej. Schválně ne
-- sloupec v shop_orders: objednávky vrací /api/toneracek i /api/eshop
-- jako SELECT o.* a nový sloupec by změnil odpovědi e-shopu, který jede
-- (vzor 074). Bez vlastního id: záznam s adresou to není.
--
-- Jen nová tabulka, do existujících se nesahá; starý kontejner o ní
-- neví. Hlídá test/migrace-096.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ekonomika_objednavek (
  order_id       TEXT PRIMARY KEY REFERENCES shop_orders(id) ON DELETE CASCADE,
  doprava_nakup  NUMERIC(10,2) CHECK (doprava_nakup IS NULL OR (doprava_nakup >= 0 AND doprava_nakup < 1000000)),
  upravil        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  upraveno_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE ekonomika_objednavek IS
  'Ruční údaje záložky Ekonomika na detailu přijaté objednávky. Migrace 096.';
COMMENT ON COLUMN ekonomika_objednavek.doprava_nakup IS
  'Nákup dopravy vč. dobírky v Kč bez DPH, zadaný ručně. NULL = stejně jako prodej dopravy.';
