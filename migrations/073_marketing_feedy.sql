-- ============================================================
-- one.seil.space – Marketing: kontrola produktových feedů
-- ============================================================
-- Etapa A plánu „feedy, produkty, rozpočet“ (10. 12. 2026). E-shopy si
-- feedy pro Google, Metu, Heureku a Zboží.cz generují samy na
-- {shops.url}/api/feed/{kanal}. One SEIL je jednou denně (a na tlačítko)
-- stáhne, zkontroluje a uloží poslední snímek položek. Ze snímku pak
-- etapa B bere názvy a kategorie produktů.
--
-- **marketing_feedy**: který feed e-shop má a stav posledního stažení.
-- Prázdná `url` = adresa podle konvence. Nic se nezakládá samo: feed
-- zapne obsluha v Nastavení → Eshopy → e-shop → Marketing, jinak by se
-- kontrolovaly i e-shopy, které feed nemají (404 a upozornění).
--
-- **marketing_feed_behy**: jeden běh kontroly e-shopu (všechny jeho feedy
-- najednou, kvůli porovnání cen mezi feedy). Zároveň zámek jako
-- marketing_sync_runs: jeden automatický běh na e-shop a den, nejvýš jeden
-- rozběhnutý. `souhrn` drží čísla po feedech pro výpis běhů.
--
-- **marketing_feed_polozky**: poslední snímek každého feedu. Úspěšné
-- stažení řádky feedu nahradí (DELETE + INSERT v transakci), neúspěšné
-- nechá předchozí snímek. `ve_feedu = FALSE` jsou zboží prodané za
-- posledních 90 dní, které ve feedu chybí.
--
-- Jen nové tabulky, do existujících se nesahá; jediný zápis mimo ně jsou
-- práva na novou stránku Feedy (konec souboru). Hlídá test/migrace-073.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS marketing_feedy (
  id                  SERIAL PRIMARY KEY,
  shop_id             INT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  kanal               TEXT NOT NULL CHECK (kanal IN ('google', 'meta', 'heureka', 'zbozi')),
  active              BOOLEAN NOT NULL DEFAULT TRUE,
  url                 TEXT NOT NULL DEFAULT '',
  last_run_at         TIMESTAMPTZ,
  last_ok_at          TIMESTAMPTZ,
  last_error          TEXT NOT NULL DEFAULT '',
  polozek             INT,
  chyb                INT NOT NULL DEFAULT 0,
  varovani            INT NOT NULL DEFAULT 0,
  velikost            INT,
  trvani_ms           INT,
  stari_s             INT,
  merchant_zamitnuto  INT,
  merchant_omezeno    INT,
  merchant_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (shop_id, kanal)
);

COMMENT ON TABLE marketing_feedy IS
  'Produktové feedy e-shopu (Google, Meta, Heureka, Zboží) a stav posledního stažení. Prázdná url = {shops.url}/api/feed/{kanal}.';

CREATE TABLE IF NOT EXISTS marketing_feed_behy (
  id           SERIAL PRIMARY KEY,
  shop_id      INT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('auto', 'rucni')),
  run_date     DATE NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('probiha', 'hotovo', 'chyba')),
  attempt      INT NOT NULL DEFAULT 1,
  permanent    BOOLEAN NOT NULL DEFAULT FALSE,
  error        TEXT NOT NULL DEFAULT '',
  souhrn       JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_by   INT REFERENCES users(id) ON DELETE SET NULL,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at  TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS marketing_feed_behy_auto_den
  ON marketing_feed_behy (shop_id, run_date) WHERE kind = 'auto';
CREATE UNIQUE INDEX IF NOT EXISTS marketing_feed_behy_jeden_bezi
  ON marketing_feed_behy (shop_id) WHERE status = 'probiha';
CREATE INDEX IF NOT EXISTS marketing_feed_behy_shop
  ON marketing_feed_behy (shop_id, started_at DESC);

COMMENT ON TABLE marketing_feed_behy IS
  'Běhy kontroly feedů e-shopu, zároveň zámek: jeden auto běh na e-shop a den, nejvýš jeden rozběhnutý.';

CREATE TABLE IF NOT EXISTS marketing_feed_polozky (
  feed_id            INT NOT NULL REFERENCES marketing_feedy(id) ON DELETE CASCADE,
  shop_id            INT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  kanal              TEXT NOT NULL CHECK (kanal IN ('google', 'meta', 'heureka', 'zbozi')),
  sku                TEXT NOT NULL,
  ve_feedu           BOOLEAN NOT NULL DEFAULT TRUE,
  nazev              TEXT NOT NULL DEFAULT '',
  kategorie          TEXT NOT NULL DEFAULT '',
  cena               NUMERIC(12,2),
  dostupnost         TEXT NOT NULL DEFAULT '',
  ean                TEXT NOT NULL DEFAULT '',
  obrazek            TEXT NOT NULL DEFAULT '',
  odkaz              TEXT NOT NULL DEFAULT '',
  problemy           TEXT[] NOT NULL DEFAULT '{}',
  zavaznost          SMALLINT NOT NULL DEFAULT 0 CHECK (zavaznost BETWEEN 0 AND 2),
  detail             JSONB NOT NULL DEFAULT '{}'::jsonb,
  merchant_stav      TEXT NOT NULL DEFAULT '',
  merchant_problemy  JSONB NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (feed_id, sku)
);

CREATE INDEX IF NOT EXISTS marketing_feed_polozky_shop_sku
  ON marketing_feed_polozky (shop_id, lower(sku));
CREATE INDEX IF NOT EXISTS marketing_feed_polozky_problemy
  ON marketing_feed_polozky (shop_id, zavaznost DESC) WHERE zavaznost > 0;

COMMENT ON TABLE marketing_feed_polozky IS
  'Poslední snímek položek feedu s nálezy kontroly. zavaznost: 0 = nic nebo jen informace, 1 = varování, 2 = chyba. ve_feedu = FALSE: prodávané zboží, které ve feedu chybí.';

-- ── Přístup ───────────────────────────────────────────────────
-- Nový klíč bez uloženého řádku znamená „vidí“ (src/access.js). Feedy jsou
-- provozní stav dat jako Synchronizace, proto je dostane, kdo smí na
-- Synchronizaci; komu ji správce vědomě odebral, ten neuvidí ani Feedy.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'marketing.feedy', allowed, NOW()
  FROM user_access
 WHERE access_key = 'marketing.sync'
ON CONFLICT (user_id, access_key) DO NOTHING;
