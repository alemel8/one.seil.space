-- ============================================================
-- one.seil.space – Obchod: slevové kódy e-shopů
-- ============================================================
-- Obchod → Slevové kódy (10. 12. 2026, první je Dílna Vlněnka). Obsluha
-- vygeneruje pro e-shop společný kód s procentem slevy a platností. Web
-- se na kód ptá přes GET /api/eshop/slevove-kody/:kod, slevu počítá sám
-- (jen ze zboží, se slevou účtu se nesčítá, platí vyšší) a do objednávky
-- ji píše řádkem SLEVA-REG jako slevu pro registrované.
--
-- **slevove_kody**: kód je unikátní v e-shopu, i po ukončení a vypršení,
-- ať jeden kód v historii objednávek neznamená dvě různé akce. Platí od
-- `platnost_od` do `platnost_do` včetně (pražské dny). `ukonceno_at` =
-- obsluha kód ukončila dřív; nic se nemaže, objednávky na kód odkazují.
--
-- **slevove_kody_objednavky**: objednávka, kterou web poslal s kódem
-- (POST /api/eshop/orders, pole `slevovyKod`). Podle ní stránka počítá
-- použití. Schválně ne sloupec v shop_orders: objednávky vrací
-- /api/toneracek jako `SELECT o.*` a nový sloupec by změnil odpovědi
-- e-shopu, který jede. Bez cizího klíče na objednávku (vzor 073); smazaná
-- objednávka v počtech nevadí, spojuje se přes shop_orders.
--
-- Jen nové tabulky, do existujících se nesahá; jediný zápis mimo ně jsou
-- práva na novou stránku převzatá z Nastavení obchodu. Hlídá
-- test/migrace-074.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS slevove_kody (
  id            SERIAL PRIMARY KEY,
  shop_id       INT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  kod           TEXT NOT NULL CHECK (kod ~ '^[A-Z0-9][A-Z0-9-]{2,28}[A-Z0-9]$'),
  procent       INT NOT NULL CHECK (procent BETWEEN 1 AND 50),
  platnost_od   DATE NOT NULL,
  platnost_do   DATE NOT NULL,
  poznamka      TEXT NOT NULL DEFAULT '' CHECK (length(poznamka) <= 200),
  ukonceno_at   TIMESTAMPTZ,
  ukoncil       INT REFERENCES users(id) ON DELETE SET NULL,
  created_by    INT REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (shop_id, kod),
  CHECK (platnost_do >= platnost_od)
);

COMMENT ON TABLE slevove_kody IS
  'Slevové kódy e-shopů (Obchod → Slevové kódy). Platí od–do včetně (pražské dny), dokud nejsou ukončené. Procento jen ze zboží.';

CREATE TABLE IF NOT EXISTS slevove_kody_objednavky (
  order_id        TEXT PRIMARY KEY,
  slevovy_kod_id  INT NOT NULL REFERENCES slevove_kody(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS slevove_kody_objednavky_kod_idx ON slevove_kody_objednavky (slevovy_kod_id);

COMMENT ON TABLE slevove_kody_objednavky IS
  'Objednávky e-shopu poslané se slevovým kódem (pole slevovyKod v POST /api/eshop/orders). order_id = shop_orders.id bez cizího klíče.';

INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'obchod.slevy', allowed, NOW()
  FROM user_access
 WHERE access_key = 'obchod.nastaveni'
ON CONFLICT (user_id, access_key) DO NOTHING;
