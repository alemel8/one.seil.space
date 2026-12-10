-- ============================================================
-- one.seil.space – Marketing: návrh rozpočtu podle cílového PNO
-- ============================================================
-- Etapa C plánu „feedy, produkty, rozpočet“ (10. 12. 2026). Stránka
-- Marketing → Návrh rozpočtu porovná PNO kampaní za posledních 28 dní
-- s cílem e-shopu a navrhne denní rozpočty. Jen radí: do reklamních účtů
-- nikdo nezapisuje, rozpočet mění člověk v platformě.
--
-- **shops.marketing_target_pno_pct**: cílové PNO. 0 = návrh se nepočítá
-- (stejná konvence jako marketing_pno_alert_pct).
-- **shops.marketing_monthly_budget**: měsíční strop součtu denních
-- rozpočtů v Kč bez DPH. 0 = bez stropu.
--
-- **marketing_kampane**: poslední stav kampaní z Google Ads, Skliku (a jeho
-- kampaní Zboží) a Mety: stav, denní rozpočet a podíl ztracený kvůli
-- rozpočtu. Statistiky po dnech zůstávají v marketing_daily_stats, sem
-- jde jen to, co platforma zná „teď“. Plní ji úspěšný běh synchronizace
-- (src/marketing/sync.js), který řádky platformy nahradí celé; kampaň
-- smazaná v platformě tak z tabulky zmizí.
--
-- Číslo 077: 075 má rozpracovaná větev sortimentu, 076 jsou Produkty.
-- Migrace na nich nezávisí. Hlídá test/migrace-077.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Kampaně ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS marketing_kampane (
  id                SERIAL PRIMARY KEY,
  shop_id           INT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  platform          TEXT NOT NULL CHECK (platform IN ('google_ads', 'sklik', 'zbozi', 'meta')),
  kampan_id         TEXT NOT NULL,
  nazev             TEXT NOT NULL DEFAULT '',
  typ               TEXT NOT NULL DEFAULT '',
  stav              TEXT NOT NULL CHECK (stav IN ('aktivni', 'pozastavena', 'jiny')),
  stav_platformy    TEXT NOT NULL DEFAULT '',
  denni_rozpocet    NUMERIC(12,2),
  sdileny_rozpocet  BOOLEAN NOT NULL DEFAULT FALSE,
  ztrata_rozpoctem  NUMERIC(6,4),
  statistiky_od     DATE,
  statistiky_do     DATE,
  aktualizovano     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (shop_id, platform, kampan_id)
);

COMMENT ON TABLE marketing_kampane IS
  'Poslední stav kampaní (Google Ads, Sklik, Zboží, Meta) pro návrh rozpočtu. Běh synchronizace platformy nahradí její řádky celé.';
COMMENT ON COLUMN marketing_kampane.nazev IS
  'Název kampaně v platformě, páruje se s marketing_daily_stats.segment (segment_kind = ''campaign'').';
COMMENT ON COLUMN marketing_kampane.stav IS
  'aktivni, pozastavena, nebo jiny (čeká na schválení, s problémem…), původní hodnota je v stav_platformy.';
COMMENT ON COLUMN marketing_kampane.denni_rozpocet IS
  'Denní rozpočet v Kč bez DPH. NULL = platforma ho nemá na kampani (Meta s rozpočtem sestav bez denního limitu, rozpočet na celé období).';
COMMENT ON COLUMN marketing_kampane.ztrata_rozpoctem IS
  'Podíl 0–1 za období statistiky_od až statistiky_do: Google search_budget_lost_impression_share, Sklik exhaustedBudgetShare (podíl dní s vyčerpaným rozpočtem). NULL = platforma to nehlásí (Meta).';

-- ── Nastavení e-shopu ─────────────────────────────────────────

ALTER TABLE shops ADD COLUMN IF NOT EXISTS marketing_target_pno_pct NUMERIC(5,2)  NOT NULL DEFAULT 0;
ALTER TABLE shops ADD COLUMN IF NOT EXISTS marketing_monthly_budget NUMERIC(12,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN shops.marketing_target_pno_pct IS
  'Cílové PNO v procentech pro návrh rozpočtu kampaní. 0 = návrh se nepočítá. PNO na hranici zisku = marže.';
COMMENT ON COLUMN shops.marketing_monthly_budget IS
  'Měsíční strop součtu denních rozpočtů kampaní v Kč bez DPH pro návrh rozpočtu. 0 = bez stropu.';

-- ── Přístup ───────────────────────────────────────────────────
-- Nový klíč bez uloženého řádku znamená „vidí“ (src/access.js). Návrh
-- ukazuje tržby a PNO jako Přehled, proto ho dostane, kdo smí na Přehled
-- marketingu; komu ho správce vědomě odebral, ten neuvidí ani návrh.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'marketing.rozpocet', allowed, NOW()
  FROM user_access
 WHERE access_key = 'marketing.prehled'
ON CONFLICT (user_id, access_key) DO NOTHING;
