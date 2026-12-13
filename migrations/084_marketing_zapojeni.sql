-- ============================================================
-- one.seil.space – Marketing: zapojení, noví uživatelé a zařízení z GA4
-- ============================================================
-- Etapa 2 rozšíření GA4 (plán schválený majitelem 13. 12. 2026).
-- Adaptér GA4 (src/marketing/adapters/ga4.js) stahuje nové uživatele
-- a zapojení odjakživa, ale neměl je kam uložit. Ukládají se jako počty,
-- které jde sčítat po dnech: míra zapojení v procentech se sečíst nedá,
-- z počtů se spočítá za libovolné období.
--
-- **new_users**: noví uživatelé (newUsers).
-- **engaged_sessions**: zapojené relace (engagedSessions) – GA4 tak
--   označuje návštěvu delší než 10 s, se dvěma a víc zobrazeními stránky
--   nebo s klíčovou událostí. Míra zapojení = engaged_sessions / sessions.
-- **engagement_seconds**: doba zapojení v sekundách (userEngagementDuration).
--   Průměr na návštěvu = engagement_seconds / sessions.
--
-- Nový druh rozpadu **device** (deviceCategory: desktop, mobile, tablet).
-- CHECK se vymění celý, protože PostgreSQL seznam hodnot rozšířit neumí;
-- staré řádky ho splňují (nové hodnoty jen přibývají).
--
-- Sloupce mají konstantní výchozí nulu – bez přepisu tabulky. Výměna
-- CHECK projde tabulku jednou pod krátkým zámkem (desítky tisíc řádků).
--
-- Číslo 084: 080, 082 a 083 drží větev vydane-objednavky-zbozi, 081 je
-- veřejné ID. Migrace na nich nezávisí. Hlídá test/migrace-084.test.js.

SET LOCAL lock_timeout = '2s';

ALTER TABLE marketing_daily_stats
  ADD COLUMN IF NOT EXISTS new_users INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS engaged_sessions INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS engagement_seconds INTEGER NOT NULL DEFAULT 0;

ALTER TABLE marketing_daily_stats DROP CONSTRAINT IF EXISTS marketing_daily_stats_segment_kind_check;
ALTER TABLE marketing_daily_stats ADD CONSTRAINT marketing_daily_stats_segment_kind_check
  CHECK (segment_kind IN ('', 'campaign', 'channel', 'query', 'page', 'country', 'product', 'device'));

COMMENT ON COLUMN marketing_daily_stats.new_users IS
  'GA4: noví uživatelé.';
COMMENT ON COLUMN marketing_daily_stats.engaged_sessions IS
  'GA4: zapojené relace (déle než 10 s, aspoň 2 zobrazení stránky nebo klíčová událost). Míra zapojení = engaged_sessions / sessions.';
COMMENT ON COLUMN marketing_daily_stats.engagement_seconds IS
  'GA4: doba zapojení v sekundách (userEngagementDuration). Průměr na návštěvu = engagement_seconds / sessions.';
COMMENT ON COLUMN marketing_daily_stats.segment_kind IS
  'Prázdné = denní součet platformy (jediný řádek, který jde do KPI). campaign, channel, query, page, country, product, device = rozpad podle segmentu.';
COMMENT ON COLUMN marketing_daily_stats.segment IS
  'Hodnota segmentu (název kampaně, kanál, dotaz, cesta stránky, kód země, SKU, zařízení). Prázdné u denního součtu.';
