-- ============================================================
-- one.seil.space – Sortiment e-shopů převzatý z Airtable
-- ============================================================
-- Krok 2 vypnutí Airtable (rozhodnutí majitele 10. 12. 2026): katalogy
-- Dílny a Toneráčku se stěhují do One SEIL. Oba weby si katalog drží ve
-- snímku v paměti a skládají ho ze „surových tabulek“: záznam = ID + pole
-- podle klíčů jejich schématu, hodnoty v podobě REST API Airtable. One SEIL
-- je bude vydávat ve stejném tvaru a se stejnými ID záznamů (rec…), takže
-- se na webech mění jen zdroj snímku. Schémata jsou v kódu
-- (src/sortiment-schema-dilna.js, src/sortiment-schema-toneracek.js).
--
-- **sortiment_eshopu**: e-shop, který sortiment vede.
--   zdroj = 'airtable'  do přepnutí: import z Airtable přepisuje všechno
--                       (scripts/import-sortiment-airtable.js), v One SEIL
--                       se nic needituje;
--   zdroj = 'one-seil'  po přepnutí: zdrojem pravdy je One SEIL, import
--                       z Airtable odmítne zapisovat.
--   api = GET /api/eshop/sortiment vydává data (jinak 404 nepodporovano).
--   verze roste s každou změnou dat (ETag).
--
-- **sortiment_zaznamy**: záznamy všech tabulek sortimentu. `pole` je JSON
-- objekt podle klíčů schématu; `poradi` drží pořadí, v jakém Airtable
-- záznamy vrací (výsledky hledání na webu Toneráčku na něm závisí).
--
-- **sortiment_udalosti**: historie importů a změn (bez FK na záznam,
-- přežije jeho smazání).
--
-- Jen nové tabulky, do existujících se nesahá. Hlídá test/migrace-075.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS sortiment_eshopu (
  shop_id      INTEGER     PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  schema_webu  TEXT        NOT NULL CHECK (schema_webu IN ('dilna', 'toneracek')),
  zdroj        TEXT        NOT NULL DEFAULT 'airtable' CHECK (zdroj IN ('airtable', 'one-seil')),
  api          BOOLEAN     NOT NULL DEFAULT FALSE,
  verze        BIGINT      NOT NULL DEFAULT 1 CHECK (verze > 0),
  import_at    TIMESTAMPTZ,                         -- poslední import z Airtable
  prepnuto_at  TIMESTAMPTZ,                         -- kdy se zdrojem pravdy stal One SEIL
  modified_by  INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  modified_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT sortiment_eshopu_prepnuti CHECK (zdroj = 'airtable' OR prepnuto_at IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS sortiment_zaznamy (
  shop_id    INTEGER     NOT NULL REFERENCES sortiment_eshopu(shop_id) ON DELETE CASCADE,
  id         TEXT        NOT NULL CHECK (id ~ '^rec[A-Za-z0-9]{14}$'),
  tabulka    TEXT        NOT NULL CHECK (tabulka ~ '^[a-z][A-Za-z]{1,39}$'),
  pole       JSONB       NOT NULL CHECK (jsonb_typeof(pole) = 'object' AND length(pole::text) <= 100000),
  poradi     INTEGER     NOT NULL DEFAULT 0,
  vytvoreno  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  zmeneno    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (shop_id, id)
);
CREATE INDEX IF NOT EXISTS sortiment_zaznamy_tabulka_idx ON sortiment_zaznamy (shop_id, tabulka, poradi, id);
-- Živé dotazy webů podle SKU (objednávka): bez ohledu na velikost písmen a mezery okolo.
CREATE INDEX IF NOT EXISTS sortiment_zaznamy_sku_idx ON sortiment_zaznamy (shop_id, upper(btrim(pole->>'sku'))) WHERE pole ? 'sku';

CREATE TABLE IF NOT EXISTS sortiment_udalosti (
  id          BIGSERIAL   PRIMARY KEY,
  shop_id     INTEGER     NOT NULL REFERENCES sortiment_eshopu(shop_id) ON DELETE CASCADE,
  zaznam_id   TEXT,
  druh        TEXT        NOT NULL CHECK (druh IN ('import', 'zalozeni', 'uprava', 'smazani', 'nastaveni')),
  text        TEXT        NOT NULL DEFAULT '' CHECK (length(text) <= 500),
  detail      JSONB       NOT NULL DEFAULT '{}',
  created_by  INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS sortiment_udalosti_shop_idx ON sortiment_udalosti (shop_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sortiment_udalosti_zaznam_idx ON sortiment_udalosti (shop_id, zaznam_id, created_at) WHERE zaznam_id IS NOT NULL;
