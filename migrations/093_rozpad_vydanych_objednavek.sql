-- ============================================================
-- one.seil.space – Rozpad vydané objednávky zboží (etapa R1)
-- ============================================================
-- Rozhodnutí majitele 14. 12. 2026 (.claude/plany/sklad-dilny-z-vydanych-
-- objednavek.md): interní sklad Dílny i Toneráčku se řídí vydanými
-- objednávkami zboží (VO) a přijatými fakturami k nim. Už při založení VO
-- má být vidět, kolik kusů každého řádku patří které přijaté objednávce
-- a kolik zbude do skladu (A 4 ks + B 2 ks, balení 10 → 4 zůstanou).
--
-- **nakupni_doklady_rozpad**: kusy skladové karty, které řádek VO nese pro
-- přijatou objednávku e-shopu (order_id), nebo do skladu (order_id NULL,
-- zbytek balení). Řádky VO se při každém uložení přepisují
-- (zapisRadkyNakupu), rozpad proto nevisí na id řádku, ale na kódu řádku
-- (`kod`, velkými písmeny); zbytek do skladu se po úpravě řádků přepočítá.
-- Kusy objednávky, která mezitím zanikla (storno, smazání), se počítají do
-- zbytku samy, proto storno před naskladněním nic přepisovat nemusí. Karta
-- se ukládá, protože kód TOP sdílí víc karet Toneráčku (karta jde přes SKU
-- položky objednávky a vazby). Bez vlastního id: záznam s adresou to není.
--
-- **nakupni_doklady.rozpad_at**: kdy VO dostala rozpad (i prázdný). VO
-- založené před touto migrací (E2, E3) ho dostanou dodatečně z navázaných
-- objednávek (src/rozpad-nakupu.js) a podle sloupce se pozná, že už ho mají.
--
-- **obchod_problemy, druh dodavka-chybi** (etapa R2): při kontrole dodávky
-- k přijaté faktuře (Dorazilo) majitel uzavře VO, i když něco nedorazilo.
-- Chybějící kusy se uberou nejdřív zbytku do skladu, pak nejmladší
-- objednávce, a problém řekne, které objednávce co chybí.
--
-- Starý kontejner běží nad novým schématem: jen nová tabulka, přidaný
-- sloupec s NULL a CHECK druhů problémů jako nadmnožina původního.
--
-- Hlídá test/migrace-093.test.js.
SET LOCAL lock_timeout = '2s';

ALTER TABLE nakupni_doklady ADD COLUMN IF NOT EXISTS rozpad_at TIMESTAMPTZ;
COMMENT ON COLUMN nakupni_doklady.rozpad_at IS 'Jen vydaná objednávka zboží: kdy dostala rozpad řádků na přijaté objednávky (i prázdný).';

CREATE TABLE IF NOT EXISTS nakupni_doklady_rozpad (
  doklad_id        TEXT        NOT NULL REFERENCES nakupni_doklady(id) ON DELETE CASCADE,
  kod              TEXT        NOT NULL CHECK (length(kod) BETWEEN 1 AND 100),
  sklad_polozka_id INT         NOT NULL REFERENCES sklad_polozky(id) ON DELETE RESTRICT,
  order_id         TEXT        REFERENCES shop_orders(id) ON DELETE CASCADE,
  pocet            INT         NOT NULL CHECK (pocet > 0 AND pocet <= 100000),
  created_by       INT         REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT nakupni_doklady_rozpad_uq UNIQUE NULLS NOT DISTINCT (doklad_id, kod, sklad_polozka_id, order_id)
);

COMMENT ON TABLE nakupni_doklady_rozpad IS
  'Rozpad vydané objednávky zboží: kusy karty pro přijatou objednávku e-shopu, nebo do skladu (order_id NULL). Migrace 093.';

CREATE INDEX IF NOT EXISTS nakupni_doklady_rozpad_order_idx ON nakupni_doklady_rozpad (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS nakupni_doklady_rozpad_karta_idx ON nakupni_doklady_rozpad (sklad_polozka_id);

ALTER TABLE obchod_problemy DROP CONSTRAINT IF EXISTS obchod_problemy_druh_check;
ALTER TABLE obchod_problemy ADD CONSTRAINT obchod_problemy_druh_check CHECK (druh IN (
  'nekryta-rezervace','zaplaceno-bez-zbozi','storno-po-vydeji','vracena-z-vyrizene',
  'objednavka-mimo-pokladnu','soucet-nesouhlasi','neznamy-sku','zaporny-stav',
  'invarianty','dorovnani-selhalo','faktura-smazana','dodavka-chybi'));
