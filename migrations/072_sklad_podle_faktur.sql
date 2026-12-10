-- Migrace 072: sklad podle faktur (rozhodnutí majitele 10. 12. 2026).
-- Příjem podle přijatých faktur, výdejky podle vystavených faktur k objednávkám
-- e-shopů napojených na sklad. Nový režim skladu Evidence: objednávky se nemění,
-- nic se nerezervuje ani neodmítá, zásobu hýbou jen doklady (Toneráček, Dílna).
--
-- Mění jen tabulky z migrace 071 (shop_sklad, sklad_polozky, sklad_doklady,
-- obchod_problemy). Na produkci v nich jsou jednotky řádků, nic z provozu
-- Toneráčku ani Dílny je nečte. Na faktury vede faktura_id záměrně bez FK
-- (jako order_id): migrace tak nezamkne accounting_invoices a smazanou
-- fakturu pozná dorovnání. Hlídá test/migrace-072.test.js.
SET LOCAL lock_timeout = '2s';

-- Režim Evidence a den, od kterého se počítají faktury (vystavené i přijaté)
ALTER TABLE shop_sklad DROP CONSTRAINT IF EXISTS shop_sklad_rezim_check;
ALTER TABLE shop_sklad ADD CONSTRAINT shop_sklad_rezim_check CHECK (rezim IN ('vypnuto','evidence','soubeh','ostry'));
ALTER TABLE shop_sklad ADD COLUMN IF NOT EXISTS faktury_od DATE;
UPDATE shop_sklad SET faktury_od = (sledovat_od AT TIME ZONE 'Europe/Prague')::date
 WHERE rezim <> 'vypnuto' AND faktury_od IS NULL AND sledovat_od IS NOT NULL;
ALTER TABLE shop_sklad DROP CONSTRAINT IF EXISTS shop_sklad_faktury_od;
-- Evidence bez data nedává smysl; Souběh a Ostrý bez data jen nevystavují výdejky.
ALTER TABLE shop_sklad ADD CONSTRAINT shop_sklad_faktury_od CHECK (rezim <> 'evidence' OR faktury_od IS NOT NULL);

-- Kód zboží u dodavatele (párování řádků přijaté faktury s kartou)
ALTER TABLE sklad_polozky ADD COLUMN IF NOT EXISTS kod_dodavatele TEXT NOT NULL DEFAULT '';
ALTER TABLE sklad_polozky DROP CONSTRAINT IF EXISTS sklad_polozky_kod_dodavatele_check;
ALTER TABLE sklad_polozky ADD CONSTRAINT sklad_polozky_kod_dodavatele_check CHECK (length(kod_dodavatele) <= 60);
CREATE INDEX IF NOT EXISTS sklad_polozky_kod_dodavatele_idx ON sklad_polozky (upper(kod_dodavatele)) WHERE kod_dodavatele <> '';

-- Výdejka VY a vazba dokladu na fakturu (příjemka → přijatá, výdejka → vystavená)
ALTER TABLE sklad_doklady DROP CONSTRAINT IF EXISTS sklad_doklady_druh_check;
ALTER TABLE sklad_doklady ADD CONSTRAINT sklad_doklady_druh_check CHECK (druh IN ('prijem','vydej','inventura','vratka','oprava'));
ALTER TABLE sklad_doklady ADD COLUMN IF NOT EXISTS faktura_id TEXT;
ALTER TABLE sklad_doklady DROP CONSTRAINT IF EXISTS sklad_doklady_objednavka;
ALTER TABLE sklad_doklady ADD CONSTRAINT sklad_doklady_objednavka CHECK (order_id IS NULL OR druh IN ('vratka','vydej'));
ALTER TABLE sklad_doklady DROP CONSTRAINT IF EXISTS sklad_doklady_faktura;
ALTER TABLE sklad_doklady ADD CONSTRAINT sklad_doklady_faktura CHECK (faktura_id IS NULL OR druh IN ('prijem','vydej'));
ALTER TABLE sklad_doklady DROP CONSTRAINT IF EXISTS sklad_doklady_vydejka;
ALTER TABLE sklad_doklady ADD CONSTRAINT sklad_doklady_vydejka CHECK (druh <> 'vydej' OR (order_id IS NOT NULL AND faktura_id IS NOT NULL));
-- Jedna výdejka na objednávku: opravná faktura ke stejné objednávce nic nevydá podruhé.
CREATE UNIQUE INDEX IF NOT EXISTS sklad_doklady_vydejka_uq ON sklad_doklady (order_id) WHERE druh = 'vydej';
CREATE INDEX IF NOT EXISTS sklad_doklady_faktura_idx ON sklad_doklady (faktura_id) WHERE faktura_id IS NOT NULL;

-- Problém: faktura, ke které je doklad skladu, zmizela
ALTER TABLE obchod_problemy DROP CONSTRAINT IF EXISTS obchod_problemy_druh_check;
ALTER TABLE obchod_problemy ADD CONSTRAINT obchod_problemy_druh_check CHECK (druh IN (
  'nekryta-rezervace','zaplaceno-bez-zbozi','storno-po-vydeji','vracena-z-vyrizene',
  'objednavka-mimo-pokladnu','soucet-nesouhlasi','neznamy-sku','zaporny-stav',
  'invarianty','dorovnani-selhalo','faktura-smazana'));
