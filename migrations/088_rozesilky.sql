-- Rozesílky e-shopů (Marketing → Rozesílky) a automatický e-mail po
-- objednávce (src/rozesilky.js, src/email-po-objednavce.js).
--
-- Číslo 088: 080, 082 a 083 drží rozpracované vydané objednávky dodavatelům,
-- 085 až 087 zůstávají volné pro ně. Migrace jen přidává tabulky a jedno
-- právo, nic existujícího nemění.
--
-- Cizí klíče na shops, shop_orders a users berou zámek odkazované tabulky:
-- radši spadnout a zkusit to při dalším nasazení, než čekat za dlouhým
-- dotazem a blokovat objednávky.
SET LOCAL lock_timeout = '2s';

-- ── Adresy a odhlášení ──────────────────────────────────────────
-- Jeden řádek na e-shop a adresu, které kdy odešel marketingový e-mail
-- nebo která obchodní sdělení odmítla. `token` je náhodný klíč do odkazu
-- „Odhlásit“ (stránka e-shopu /odhlaseni volá POST /api/eshop/odhlaseni),
-- stejný pro všechny e-maily téže adrese, takže odkaz ze starého e-mailu
-- funguje pořád. `odhlaseno_at` vyplněné = rozesílky ani e-mail po
-- objednávce na adresu nechodí. Transakční pošty (potvrzení, faktury,
-- poptávky pletařkám) se odhlášení netýká.
CREATE TABLE IF NOT EXISTS rozesilky_adresy (
  shop_id      INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  email        TEXT NOT NULL CHECK (email <> '' AND email = lower(email)),
  token        TEXT NOT NULL UNIQUE,
  odhlaseno_at TIMESTAMPTZ,
  zdroj        TEXT NOT NULL DEFAULT '' CHECK (zdroj IN ('', 'odkaz', 'pokladna', 'rucne')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (shop_id, email)
);

COMMENT ON TABLE rozesilky_adresy IS
  'Adresy marketingových e-mailů e-shopu: token odkazu na odhlášení a čas odhlášení (NULL = přihlášená).';

-- ── Rozesílky ───────────────────────────────────────────────────
-- Text je ve zjednodušeném formátu (odstavce, **tučně**, odkazy, seznamy,
-- boxy, tlačítka), HTML z něj skládá textNaHtml() v src/rozesilky.js.
-- V adrese je public_id (migrace 081), id drží jen vazby.
CREATE TABLE IF NOT EXISTS rozesilky (
  id               SERIAL PRIMARY KEY,
  public_id        TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  shop_id          INTEGER NOT NULL REFERENCES shops(id),
  segment          TEXT NOT NULL CHECK (segment IN ('pletarky')),
  predmet          TEXT NOT NULL DEFAULT '',
  nadtitulek       TEXT NOT NULL DEFAULT '',
  nadpis           TEXT NOT NULL DEFAULT '',
  text             TEXT NOT NULL DEFAULT '',
  stav             TEXT NOT NULL DEFAULT 'koncept' CHECK (stav IN ('koncept', 'odesila_se', 'odeslana')),
  vytvoril         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  upraveno_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  posledni_test_at TIMESTAMPTZ,
  posledni_test_na TEXT NOT NULL DEFAULT '',
  rozeslal         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  rozeslano_at     TIMESTAMPTZ,
  dokonceno_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS rozesilky_shop_idx ON rozesilky (shop_id, created_at DESC);

-- Příjemci se zapíšou najednou při spuštění (snímek segmentu bez
-- odhlášených), každý řádek pak odešle plánovač právě jednou.
CREATE TABLE IF NOT EXISTS rozesilky_prijemci (
  id           SERIAL PRIMARY KEY,
  public_id    TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  rozesilka_id INTEGER NOT NULL REFERENCES rozesilky(id) ON DELETE CASCADE,
  email        TEXT NOT NULL CHECK (email <> '' AND email = lower(email)),
  stav         TEXT NOT NULL DEFAULT 'ceka' CHECK (stav IN ('ceka', 'odeslano', 'chyba', 'vynechano')),
  chyba        TEXT NOT NULL DEFAULT '',
  resend_id    TEXT NOT NULL DEFAULT '',
  odeslano_at  TIMESTAMPTZ,
  UNIQUE (rozesilka_id, email)
);

CREATE INDEX IF NOT EXISTS rozesilky_prijemci_ceka_idx ON rozesilky_prijemci (rozesilka_id, id) WHERE stav = 'ceka';

-- ── Automatický e-mail po objednávce ────────────────────────────
-- Řádek vznikne prvním uložením nastavení; do té doby platí výchozí texty
-- z kódu a e-mail je vypnutý. `zapnuto_od` = poslední zapnutí: e-mail jde
-- jen k objednávkám vytvořeným potom, ať zapnutí nerozešle e-maily
-- k objednávkám, u kterých zákazník v pokladně ještě nemohl odmítnout.
CREATE TABLE IF NOT EXISTS automaticke_emaily (
  shop_id     INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  druh        TEXT NOT NULL CHECK (druh IN ('po_objednavce')),
  zapnuto     BOOLEAN NOT NULL DEFAULT FALSE,
  zapnuto_od  TIMESTAMPTZ,
  dni         INTEGER NOT NULL DEFAULT 30 CHECK (dni BETWEEN 7 AND 120),
  predmet     TEXT NOT NULL DEFAULT '',
  nadtitulek  TEXT NOT NULL DEFAULT '',
  nadpis      TEXT NOT NULL DEFAULT '',
  text        TEXT NOT NULL DEFAULT '',
  upraveno_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  upravil     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (shop_id, druh)
);

-- Jeden řádek na objednávku: odeslaný e-mail i chyba (chyba se znovu
-- nezkouší, stejně jako připomínka platby).
CREATE TABLE IF NOT EXISTS emaily_po_objednavce (
  order_id   TEXT PRIMARY KEY REFERENCES shop_orders(id) ON DELETE CASCADE,
  shop_id    INTEGER NOT NULL REFERENCES shops(id),
  email      TEXT NOT NULL,
  stav       TEXT NOT NULL CHECK (stav IN ('odeslano', 'chyba')),
  chyba      TEXT NOT NULL DEFAULT '',
  resend_id  TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS emaily_po_objednavce_adresa_idx
  ON emaily_po_objednavce (shop_id, lower(email), created_at DESC);

-- ── Přístup ─────────────────────────────────────────────────────
-- Nový klíč bez uloženého řádku znamená „vidí“ (src/access.js). Rozesílky
-- dostane, kdo smí na Přehled marketingu; komu ho správce vědomě odebral,
-- ten neuvidí ani rozesílky.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'marketing.rozesilky', allowed, NOW()
  FROM user_access
 WHERE access_key = 'marketing.prehled'
ON CONFLICT (user_id, access_key) DO NOTHING;
