-- ============================================================
-- one.seil.space – Vydaná objednávka z expedice do skladu (etapa E3)
-- ============================================================
-- Rozhodnutí majitele 13. 12. 2026: Toneráček dál posílá expedici do skladu
-- TOP Distribution (ranní automat, tlačítko na detailu objednávky, výběr ze
-- seznamu) a ke každému odeslání vznikne vydaná objednávka zboží (migrace
-- 080) s položkami odeslaných objednávek: kód TOP, počet, nákupní cena.
-- E-mail skladu je u Toneráčku objednávka u dodavatele, proto vzniká rovnou
-- ve stavu Objednaná.
--
-- **shops.expedice_objednavka**: e-shop, jehož sklad je dodavatel zboží.
-- Dílna má sklad vlastní, objednávky Vlna-Hep budou vznikat hromadnou akcí
-- (etapa E2), proto výchozí FALSE a zapnutý jen Toneráček.
--
-- **warehouse_dispatches.s_objednavkou**: přepínač e-shopu v okamžiku, kdy
-- běh vznikl. Objednávka se zakládá až po zápisu email_sent_at (pořadí
-- expedice se nemění) a jen u běhů s příznakem; staré běhy a běhy
-- e-shopů bez přepínače žádnou nedostanou ani tlačítkem v Nastavení.
--
-- **nakupni_doklady.warehouse_dispatch_id**: běh, ze kterého objednávka
-- vznikla. Částečný UNIQUE drží jednu objednávku na běh, i když ji založí
-- automat po restartu a obsluha tlačítkem naráz.
--
-- **nakupni_doklady_objednavky**: které přijaté objednávky e-shopu vydaná
-- objednávka pokrývá (M:N, objednávka Dílny se může objednávat po
-- částech). Bez vlastního id, záznam s adresou to není.
--
-- Starý kontejner běží nad novým schématem: jen přidané sloupce (výchozí
-- FALSE a NULL) a nová tabulka.
--
-- Hlídá test/migrace-082.test.js.

SET LOCAL lock_timeout = '2s';

ALTER TABLE shops ADD COLUMN IF NOT EXISTS expedice_objednavka BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN shops.expedice_objednavka IS 'Sklad je dodavatel zboží: ke každé expedici do skladu vznikne vydaná objednávka (Objednaná) s položkami odeslaných objednávek. Toneráček → TOP.';

ALTER TABLE warehouse_dispatches ADD COLUMN IF NOT EXISTS s_objednavkou BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN warehouse_dispatches.s_objednavkou IS 'shops.expedice_objednavka v okamžiku vzniku běhu: po odeslání e-mailu vznikne vydaná objednávka.';

ALTER TABLE nakupni_doklady ADD COLUMN IF NOT EXISTS warehouse_dispatch_id INT REFERENCES warehouse_dispatches(id) ON DELETE SET NULL;
COMMENT ON COLUMN nakupni_doklady.warehouse_dispatch_id IS 'Jen vydaná objednávka: běh expedice do skladu, ze kterého vznikla. Nejvýš jedna na běh.';
CREATE UNIQUE INDEX IF NOT EXISTS nakupni_doklady_expedice_idx ON nakupni_doklady (warehouse_dispatch_id) WHERE warehouse_dispatch_id IS NOT NULL;

ALTER TABLE nakupni_doklady DROP CONSTRAINT IF EXISTS nakupni_doklady_expedice_jen_objednavka;
ALTER TABLE nakupni_doklady ADD CONSTRAINT nakupni_doklady_expedice_jen_objednavka
  CHECK (warehouse_dispatch_id IS NULL OR druh = 'vydana_objednavka');

CREATE TABLE IF NOT EXISTS nakupni_doklady_objednavky (
  doklad_id  TEXT NOT NULL REFERENCES nakupni_doklady(id) ON DELETE CASCADE,
  order_id   TEXT NOT NULL REFERENCES shop_orders(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (doklad_id, order_id)
);
COMMENT ON TABLE nakupni_doklady_objednavky IS 'Přijaté objednávky e-shopu, které vydaná objednávka zboží pokrývá (z expedice do skladu nebo hromadné akce).';
CREATE INDEX IF NOT EXISTS nakupni_doklady_objednavky_order_idx ON nakupni_doklady_objednavky (order_id);

UPDATE shops SET expedice_objednavka = TRUE WHERE slug = 'toneracek' AND NOT expedice_objednavka;
