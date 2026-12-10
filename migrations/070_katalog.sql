-- Migrace 070: katalog e-shopů v One SEILu (první uživatel Osami).
-- Rozhodnutí majitele 9. 12. 2026: katalog Osami (texty, ceny, fotky, zveřejnění) se vede v One SEILu.
-- Jen nové tabulky; shops, shop_orders, shop_order_items ani attachments se nemění.
-- Cizí klíče na users jsou inline (SHARE ROW EXCLUSIVE na users blokuje jen zápis,
-- po dobu migrace). Jediný cizí klíč na shops je poslední příkaz.
-- Hlídá test/migrace-070.test.js.
SET LOCAL lock_timeout = '2s';

-- Brána katalogu po e-shopech (1:1, vzor shop_poptavky). Chybějící řádek = katalog vypnutý.
CREATE TABLE IF NOT EXISTS shop_katalog (
  shop_id              INTEGER      PRIMARY KEY,                 -- FK na shops posledním příkazem
  aktivni              BOOLEAN      NOT NULL DEFAULT FALSE,
  aktivni_od           TIMESTAMPTZ,                              -- první zapnutí; neposouvá se
  prodej_zastaven      BOOLEAN      NOT NULL DEFAULT FALSE,      -- nouzové zastavení pokladny (503)
  verze                BIGINT       NOT NULL DEFAULT 1 CHECK (verze > 0),   -- ETag katalogu
  doprava_max_kc       INTEGER      NOT NULL DEFAULT 200 CHECK (doprava_max_kc BETWEEN 0 AND 10000),
  dobirka_max_kc       INTEGER      NOT NULL DEFAULT 100 CHECK (dobirka_max_kc BETWEEN 0 AND 10000),
  sleva_max_pct        NUMERIC(5,2) NOT NULL DEFAULT 0   CHECK (sleva_max_pct BETWEEN 0 AND 100),
  max_kusu_polozky     INTEGER      NOT NULL DEFAULT 3   CHECK (max_kusu_polozky BETWEEN 1 AND 99),
  max_kusu_objednavky  INTEGER      NOT NULL DEFAULT 5   CHECK (max_kusu_objednavky BETWEEN 1 AND 99),
  modified_by          INTEGER      REFERENCES users(id) ON DELETE SET NULL,
  modified_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT shop_katalog_aktivni_od CHECK (NOT aktivni OR aktivni_od IS NOT NULL),
  CONSTRAINT shop_katalog_kusy       CHECK (max_kusu_polozky <= max_kusu_objednavky)
);

CREATE TABLE IF NOT EXISTS katalog_kolekce (
  id           SERIAL      PRIMARY KEY,
  shop_id      INTEGER     NOT NULL REFERENCES shop_katalog(shop_id) ON DELETE CASCADE,
  slug         TEXT        NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 60),
  nazev        TEXT        NOT NULL CHECK (btrim(nazev) <> '' AND length(nazev) <= 80),
  popis        TEXT        NOT NULL DEFAULT '' CHECK (length(popis) <= 2000),
  poradi       INTEGER     NOT NULL DEFAULT 0,
  zverejneno   BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT katalog_kolekce_slug_uq    UNIQUE (shop_id, slug),
  CONSTRAINT katalog_kolekce_id_shop_uq UNIQUE (id, shop_id)
);

CREATE TABLE IF NOT EXISTS katalog_produkty (
  id                    SERIAL      PRIMARY KEY,
  shop_id               INTEGER     NOT NULL REFERENCES shop_katalog(shop_id) ON DELETE CASCADE,
  kolekce_id            INTEGER,
  sku                   TEXT        NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,39}$'
                                      AND sku NOT IN ('DOPRAVA','DOBIRKA','SLEVA-REG','PRACE')),
  slug                  TEXT        NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 80),
  nazev                 TEXT        NOT NULL CHECK (btrim(nazev) <> '' AND length(nazev) <= 120),
  nazev_na_doklad       TEXT        NOT NULL DEFAULT '' CHECK (length(nazev_na_doklad) <= 200),
  kratky_popis          TEXT        NOT NULL DEFAULT '' CHECK (length(kratky_popis) <= 300),
  popis                 TEXT        NOT NULL DEFAULT '' CHECK (length(popis) <= 20000),   -- prostý text
  cena                  INTEGER     CHECK (cena IS NULL OR cena BETWEEN 1 AND 10000000),  -- Kč s DPH
  zverejneno            BOOLEAN     NOT NULL DEFAULT FALSE,
  poprve_zverejneno_at  TIMESTAMPTZ,
  poradi                INTEGER     NOT NULL DEFAULT 0,
  created_by            INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  modified_by           INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT katalog_produkty_sku_uq  UNIQUE (shop_id, sku),
  CONSTRAINT katalog_produkty_slug_uq UNIQUE (shop_id, slug),
  CONSTRAINT katalog_produkty_zverejneni CHECK (NOT zverejneno OR (cena IS NOT NULL AND poprve_zverejneno_at IS NOT NULL)),
  CONSTRAINT katalog_produkty_kolekce_fkey FOREIGN KEY (kolekce_id, shop_id)
    REFERENCES katalog_kolekce (id, shop_id)            -- NO ACTION: kaskáda z shop_katalog projde
);
CREATE INDEX IF NOT EXISTS katalog_produkty_vypis_idx ON katalog_produkty (shop_id, zverejneno, poradi, id);

-- Historie cen (append-only): přehled změn a nejnižší cena za 30 dní (Omnibus)
CREATE TABLE IF NOT EXISTS katalog_ceny (
  id          BIGSERIAL   PRIMARY KEY,
  shop_id     INTEGER     NOT NULL REFERENCES shop_katalog(shop_id) ON DELETE CASCADE,
  produkt_id  INTEGER     NOT NULL REFERENCES katalog_produkty(id) ON DELETE CASCADE,
  sku         TEXT        NOT NULL,
  cena        INTEGER     NOT NULL CHECK (cena BETWEEN 1 AND 10000000),
  od          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  zmenil      INTEGER     REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS katalog_ceny_omnibus_idx ON katalog_ceny (shop_id, sku, od DESC);

CREATE TABLE IF NOT EXISTS katalog_parametry (
  id          BIGSERIAL PRIMARY KEY,
  produkt_id  INTEGER   NOT NULL REFERENCES katalog_produkty(id) ON DELETE CASCADE,
  poradi      INTEGER   NOT NULL DEFAULT 0,
  nazev       TEXT      NOT NULL CHECK (btrim(nazev) <> '' AND length(nazev) <= 60),
  hodnota     TEXT      NOT NULL CHECK (length(hodnota) <= 500)
);
CREATE INDEX IF NOT EXISTS katalog_parametry_produkt_idx ON katalog_parametry (produkt_id, poradi, id);

CREATE TABLE IF NOT EXISTS katalog_obsah (
  id          BIGSERIAL    PRIMARY KEY,
  produkt_id  INTEGER      NOT NULL REFERENCES katalog_produkty(id) ON DELETE CASCADE,
  poradi      INTEGER      NOT NULL DEFAULT 0,
  nazev       TEXT         NOT NULL CHECK (btrim(nazev) <> '' AND length(nazev) <= 120),
  delka_cm    NUMERIC(4,1) CHECK (delka_cm IS NULL OR delka_cm > 0),
  pocet       INTEGER      NOT NULL DEFAULT 1 CHECK (pocet > 0)
);
CREATE INDEX IF NOT EXISTS katalog_obsah_produkt_idx ON katalog_obsah (produkt_id, poradi, id);

-- Fotky: vlastní tabulka a složka data/katalog/, ne attachments ani data/media
CREATE TABLE IF NOT EXISTS katalog_fotky (
  id             SERIAL      PRIMARY KEY,
  produkt_id     INTEGER     NOT NULL REFERENCES katalog_produkty(id) ON DELETE CASCADE,
  druh           TEXT        NOT NULL DEFAULT 'sada'
                 CHECK (druh IN ('sada','cepel','rukojet','baleni','detail','jina')),
  popisek        TEXT        NOT NULL DEFAULT '' CHECK (length(popisek) <= 200),     -- alt text
  poradi         INTEGER     NOT NULL DEFAULT 0,
  zdroj_sha256   TEXT        NOT NULL CHECK (zdroj_sha256 ~ '^[0-9a-f]{64}$'),
  master         TEXT        NOT NULL CHECK (master ~ '^[0-9a-f]{32}\.jpg$'),         -- data/katalog/master/
  sirka          INTEGER     NOT NULL CHECK (sirka > 0),
  vyska          INTEGER     NOT NULL CHECK (vyska > 0),
  puvodni_nazev  TEXT        NOT NULL DEFAULT '' CHECK (length(puvodni_nazev) <= 200),
  created_by     INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT katalog_fotky_duplicita_uq UNIQUE (produkt_id, zdroj_sha256)
);
CREATE INDEX IF NOT EXISTS katalog_fotky_produkt_idx ON katalog_fotky (produkt_id, poradi, id);

CREATE TABLE IF NOT EXISTS katalog_fotky_soubory (
  id        BIGSERIAL PRIMARY KEY,
  fotka_id  INTEGER   NOT NULL REFERENCES katalog_fotky(id) ON DELETE CASCADE,
  nazev     TEXT      NOT NULL CHECK (nazev ~ '^[0-9a-f]{32}-[0-9]{3,4}\.(webp|jpg)$'),
  sirka     INTEGER   NOT NULL CHECK (sirka > 0),
  vyska     INTEGER   NOT NULL CHECK (vyska > 0),
  typ       TEXT      NOT NULL CHECK (typ IN ('image/webp','image/jpeg')),
  bajtu     INTEGER   NOT NULL CHECK (bajtu > 0),
  CONSTRAINT katalog_fotky_soubory_uq UNIQUE (fotka_id, sirka, typ)
);
CREATE INDEX IF NOT EXISTS katalog_fotky_soubory_nazev_idx ON katalog_fotky_soubory (nazev);

CREATE TABLE IF NOT EXISTS katalog_udalosti (
  id          BIGSERIAL   PRIMARY KEY,
  shop_id     INTEGER     NOT NULL REFERENCES shop_katalog(shop_id) ON DELETE CASCADE,
  produkt_id  INTEGER     REFERENCES katalog_produkty(id) ON DELETE SET NULL,
  druh        TEXT        NOT NULL CHECK (druh IN ('zalozen','uprava','cena','zverejneni','skryti','fotka','kolekce','smazan','nastaveni','sklad')),
  text        TEXT        NOT NULL DEFAULT '' CHECK (length(text) <= 500),
  detail      JSONB       NOT NULL DEFAULT '{}',
  created_by  INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS katalog_udalosti_produkt_idx ON katalog_udalosti (produkt_id, created_at, id);

-- Objednávky z pokladny POST /api/eshop/objednavky: idempotenční klíč, ověřený součet
-- a dokončení kroků po commitu. Bez FK: shops se nemaže, shop_orders záměrně bez FK.
CREATE TABLE IF NOT EXISTS pokladna_objednavky (
  shop_id       INTEGER     NOT NULL,
  klic          TEXT        NOT NULL CHECK (klic ~ '^[A-Za-z0-9_-]{8,100}$'),
  otisk         TEXT        NOT NULL CHECK (otisk ~ '^[0-9a-f]{64}$'),
  order_id      TEXT,                     -- shop_orders.id; NULL jen uvnitř zakládající transakce
  celkem        INTEGER,                  -- ověřený součet v Kč; mění ho jen POST …/platba
  dokoncuje_od  TIMESTAMPTZ,              -- výpůjčka kroků po commitu (CRM, zálohovka, push) na 2 min
  dokonceno_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (shop_id, klic),
  CONSTRAINT pokladna_objednavky_zalozena CHECK ((order_id IS NULL) = (celkem IS NULL)),
  CONSTRAINT pokladna_objednavky_celkem   CHECK (celkem IS NULL OR celkem >= 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS pokladna_objednavky_order_uq ON pokladna_objednavky (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pokladna_objednavky_nedokoncene_idx ON pokladna_objednavky (created_at)
  WHERE dokonceno_at IS NULL AND order_id IS NOT NULL;

-- Právo (defaultDeny v src/access.js) dostanou současní aktivní správci (vzor 061)
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT u.id, 'obchod.katalog', TRUE, NOW() FROM users u WHERE u.is_admin AND u.is_active
ON CONFLICT (user_id, access_key) DO NOTHING;

-- Cizí klíč na shops – POSLEDNÍ příkaz (SHARE ROW EXCLUSIVE na shops blokuje jen zápis, čtení ne)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shop_katalog_shop_fkey') THEN
    ALTER TABLE shop_katalog ADD CONSTRAINT shop_katalog_shop_fkey
      FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE;
  END IF;
END $$;
