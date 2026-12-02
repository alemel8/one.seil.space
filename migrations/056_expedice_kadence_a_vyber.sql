-- ============================================================
-- one.seil.space – kadence expedice po e-shopech a odeslání výběru
-- ============================================================
-- Automatická expedice jela pro všechny e-shopy stejně: každý všední den po
-- šesté ráno. Dílna Vlněnka posílá sklad jinak (středa a neděle večer), takže
-- se dny a čas odeslání nastavují u e-shopu.
--
-- **Dny jako ISO čísla** (1 = pondělí … 7 = neděle), stejně jako `den`
-- z `prazskyCas()`. Prázdné pole znamená, že automat neposílá nic a expedice
-- jde jen ručně (adresa skladu zůstává, tlačítka fungují dál). Výchozí
-- hodnota je dosavadní chování, takže se Toneráčku nic nemění.
--
-- **Čas je pražský**, ne čas serveru – kontejner nemá nastavené TZ. Plánovač
-- tiká po pěti minutách, e-mail tedy odejde nejpozději pár minut po něm.
-- Jeden automatický běh na e-shop a pražský den hlídá dál unikátní index
-- z migrace 037.

ALTER TABLE shops ADD COLUMN IF NOT EXISTS warehouse_dispatch_days SMALLINT[] NOT NULL DEFAULT '{1,2,3,4,5}';
ALTER TABLE shops ADD COLUMN IF NOT EXISTS warehouse_dispatch_time TIME NOT NULL DEFAULT '06:00';

ALTER TABLE shops DROP CONSTRAINT IF EXISTS shops_warehouse_dispatch_days_check;
ALTER TABLE shops ADD CONSTRAINT shops_warehouse_dispatch_days_check
  CHECK (warehouse_dispatch_days <@ '{1,2,3,4,5,6,7}'::SMALLINT[]);

COMMENT ON COLUMN shops.warehouse_dispatch_days IS
  'Dny automatické expedice, ISO čísla (1 = pondělí … 7 = neděle). Prázdné = automat neposílá, expedice jen ručně.';
COMMENT ON COLUMN shops.warehouse_dispatch_time IS
  'Pražský čas, od kterého v den expedice odejde e-mail skladu. Bez horní hranice: po výpadku serveru se pošle ještě týž den.';

-- Dílna Vlněnka: středa a neděle v 19:00 (zadání majitele 2. 12. 2026).
-- Jinde se dá změnit v Nastavení → Eshopy → Expedice do skladu.
UPDATE shops
SET warehouse_dispatch_days = '{3,7}', warehouse_dispatch_time = '19:00'
WHERE slug = 'dilnavlnenka';

-- ── Odeslání vybraných objednávek ze seznamu ──────────────────
--
-- Ruční běh se vzorkem objednávek (hromadná akce v Přijatých objednávkách).
-- Jako `order_id` z migrace 051: začátek takového běhu se nesmí stát
-- začátkem období v příštím automatickém e-mailu. Bez cizího klíče ze
-- stejného důvodu – je to záznam v historii.
ALTER TABLE warehouse_dispatches ADD COLUMN IF NOT EXISTS order_ids TEXT[];

COMMENT ON COLUMN warehouse_dispatches.order_ids IS
  'Objednávky, které obsluha vybrala v seznamu a poslala do skladu. NULL = běh celé expedice nebo jedné objednávky z detailu (order_id).';
