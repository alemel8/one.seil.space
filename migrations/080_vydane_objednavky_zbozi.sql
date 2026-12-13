-- ============================================================
-- one.seil.space – Vydané objednávky zboží dodavatelům (etapa E1)
-- ============================================================
-- Rozhodnutí majitele 13. 12. 2026: ve Vydaných objednávkách jsou dva
-- druhy, „buď objednám práci, nebo zboží“. Práce zůstává v hr_work_reports
-- (migrace 026 a 054, jen správce). Zboží je třetí druh nákupního dokladu
-- (migrace 068):
--
--   vydaná poptávka VP26-… → přijatá nabídka PN26-… → vydaná objednávka VO26-…
--
-- **Druh vydana_objednavka**: stavy Rozpracovaná → Objednaná → Dodaná,
-- nebo Zrušená. Objednávku odesílá majitel sám (One SEIL dodavateli nic
-- neposílá), stav se přepíná ručně. Číslo dává dalsi_interni_cislo('VO', den)
-- z migrace 047, roční řada.
--
-- **Navázání**: predchozi_id teď smí mít i vydaná objednávka (přijatá
-- nabídka, podle které se objednává); nejvýš jedna objednávka na nabídku
-- drží dosavadní částečný UNIQUE nakupni_doklady_predchozi_idx. Druh
-- předchůdce hlídá kód (src/nakupni-doklady.js), CHECK jiný řádek nevidí.
-- Vydaná nabídka zákazníkovi (Q26-…), ze které práce nebo zboží vychází:
-- nabidka_id u vydané objednávky zboží i u objednávky práce. Smazaná
-- nabídka vazbu jen uvolní (SET NULL).
--
-- **Dodavatel zboží e-shopu**: shops.dodavatel_crm_company_id (firma
-- z CRM). Nová objednávka zboží pro e-shop ho převezme, hromadná akce
-- v Přijatých objednávkách (etapa E2) podle něj vybere dodavatele. Výchozí
-- podle rozhodnutí majitele: Dílna → VLNA - HEP s.r.o. (IČO 18383254),
-- Toneráček → TOP Distribution s.r.o. (IČO 01546449), stejná IČO jako
-- PRAVIDLA_CILE v src/cil-prijate-faktury.js. Firma s tím IČO v CRM
-- chybí = zůstane prázdné, vybere se v Nastavení → Eshopy.
--
-- **Práva**: zboží má vlastní klíč ucetnictvi.vydane-objednavky-zbozi
-- (adresa /ucetnictvi/vydane-objednavky/zbozi), řídí se rozsahem e-shopů.
-- Výchozí hodnoty převezme z Přijatých faktur jako Vydané poptávky
-- a Přijaté nabídky v migraci 068: ceny dodavatelů vidí, kdo vidí jejich
-- faktury. Uložený řádek se nepřepíše.
--
-- Starý kontejner běží nad novým schématem: jen přidané sloupce s NULL,
-- CHECK druhů a stavů je nadmnožinou původního.
--
-- Hlídá test/migrace-080.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Druh a stavy ──────────────────────────────────────────────
ALTER TABLE nakupni_doklady DROP CONSTRAINT IF EXISTS nakupni_doklady_druh_check;
ALTER TABLE nakupni_doklady ADD CONSTRAINT nakupni_doklady_druh_check
  CHECK (druh IN ('vydana_poptavka', 'prijata_nabidka', 'vydana_objednavka'));

ALTER TABLE nakupni_doklady DROP CONSTRAINT IF EXISTS nakupni_doklady_stav_podle_druhu;
ALTER TABLE nakupni_doklady ADD CONSTRAINT nakupni_doklady_stav_podle_druhu CHECK (
     (druh = 'vydana_poptavka'   AND stav IN ('rozpracovana', 'odeslana', 'zodpovezena', 'zrusena'))
  OR (druh = 'prijata_nabidka'   AND stav IN ('nova', 'schvalena', 'odmitnuta'))
  OR (druh = 'vydana_objednavka' AND stav IN ('rozpracovana', 'objednana', 'dodana', 'zrusena'))
);

ALTER TABLE nakupni_doklady DROP CONSTRAINT IF EXISTS nakupni_doklady_predchozi_jen_nabidka;
ALTER TABLE nakupni_doklady DROP CONSTRAINT IF EXISTS nakupni_doklady_predchozi_druh;
ALTER TABLE nakupni_doklady ADD CONSTRAINT nakupni_doklady_predchozi_druh
  CHECK (predchozi_id IS NULL OR druh IN ('prijata_nabidka', 'vydana_objednavka'));

-- ── Vydaná objednávka: termín dodání a vydaná nabídka zákazníkovi ─
ALTER TABLE nakupni_doklady ADD COLUMN IF NOT EXISTS dodat_do DATE;
ALTER TABLE nakupni_doklady ADD COLUMN IF NOT EXISTS nabidka_id TEXT REFERENCES nabidky(id) ON DELETE SET NULL;

ALTER TABLE nakupni_doklady DROP CONSTRAINT IF EXISTS nakupni_doklady_jen_objednavka;
ALTER TABLE nakupni_doklady ADD CONSTRAINT nakupni_doklady_jen_objednavka
  CHECK (druh = 'vydana_objednavka' OR (dodat_do IS NULL AND nabidka_id IS NULL));

COMMENT ON COLUMN nakupni_doklady.druh         IS 'vydana_poptavka (VP), prijata_nabidka (PN) nebo vydana_objednavka (VO, zboží dodavateli). Každý dotaz podle id filtruje druh.';
COMMENT ON COLUMN nakupni_doklady.predchozi_id IS 'Přijatá nabídka: vydaná poptávka, na kterou odpovídá. Vydaná objednávka: přijatá nabídka, podle které se objednává. Nejvýš jeden následník.';
COMMENT ON COLUMN nakupni_doklady.dodat_do     IS 'Jen vydaná objednávka: požadovaný termín dodání.';
COMMENT ON COLUMN nakupni_doklady.nabidka_id   IS 'Jen vydaná objednávka: vydaná nabídka zákazníkovi (Q), ze které zboží vychází.';

CREATE INDEX IF NOT EXISTS nakupni_doklady_nabidka_idx ON nakupni_doklady (nabidka_id) WHERE nabidka_id IS NOT NULL;

-- ── Objednávka práce: vydaná nabídka zákazníkovi ──────────────
ALTER TABLE hr_work_reports ADD COLUMN IF NOT EXISTS nabidka_id TEXT REFERENCES nabidky(id) ON DELETE SET NULL;
COMMENT ON COLUMN hr_work_reports.nabidka_id IS 'Vydaná nabídka zákazníkovi (Q), ze které práce vychází. Další krok je vydaná faktura (invoice_id).';
CREATE INDEX IF NOT EXISTS hr_work_reports_nabidka_idx ON hr_work_reports (nabidka_id) WHERE nabidka_id IS NOT NULL;

-- ── Dodavatel zboží e-shopu ───────────────────────────────────
ALTER TABLE shops ADD COLUMN IF NOT EXISTS dodavatel_crm_company_id TEXT REFERENCES crm_companies(id) ON DELETE SET NULL;
COMMENT ON COLUMN shops.dodavatel_crm_company_id IS 'Dodavatel zboží (firma z CRM): nová vydaná objednávka zboží pro e-shop ho převezme, hromadná objednávka podle něj vybírá.';

-- Nejstarší firma s IČO, kdyby jich v CRM bylo víc. Vyplněného dodavatele nepřepíše.
UPDATE shops s
   SET dodavatel_crm_company_id = (
         SELECT co.id FROM crm_companies co
          WHERE regexp_replace(COALESCE(co.ico, ''), '\s', '', 'g') = v.ico
          ORDER BY co.created_at, co.id
          LIMIT 1)
  FROM (VALUES ('dilnavlnenka', '18383254'), ('toneracek', '01546449')) AS v(slug, ico)
 WHERE s.slug = v.slug AND s.dodavatel_crm_company_id IS NULL;

-- ── Přístup ───────────────────────────────────────────────────
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'ucetnictvi.vydane-objednavky-zbozi', allowed, NOW()
  FROM user_access
 WHERE access_key = 'ucetnictvi.prijate-faktury'
ON CONFLICT (user_id, access_key) DO NOTHING;
