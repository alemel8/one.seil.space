-- ============================================================
-- one.seil.space – Marketing: stránka Produkty
-- ============================================================
-- Etapa B plánu „feedy, produkty, rozpočet“ (10. 12. 2026). Stránka
-- Marketing → Produkty čte jen existující tabulky: náklady po produktech
-- jsou v marketing_daily_stats (segment_kind = 'product', povolené od
-- migrace 042), názvy a kategorie ve snímku feedu (migrace 073). Nová
-- tabulka ani sloupec proto nevzniká, migrace jen převezme práva.
--
-- Číslo 076: 075 má rozpracovaná větev sortimentu. Migrace na ní
-- nezávisí, pořadí nasazení je jedno.
-- Hlídá test/migrace-076.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Přístup ───────────────────────────────────────────────────
-- Nový klíč bez uloženého řádku znamená „vidí“ (src/access.js). Produkty
-- ukazují tržby a marže jako Přehled, proto je dostane, kdo smí na Přehled
-- marketingu; komu ho správce vědomě odebral, ten neuvidí ani Produkty.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'marketing.produkty', allowed, NOW()
  FROM user_access
 WHERE access_key = 'marketing.prehled'
ON CONFLICT (user_id, access_key) DO NOTHING;
