-- ============================================================
-- one.seil.space – Ceny konkurence (cena na trhu v Katalogu)
-- ============================================================
-- Požadavek majitele 27. 12. 2026: přehled produktů Dílny a Toneráčku má
-- ukazovat rozsah cen u 3–5 konkurenčních e-shopů. Čte src/konkurence.js.
--
-- **konkurence_eshopy**: konkurenti e-shopu a stav čtení jejich mapy webu.
-- **konkurence_stranky**: produktové stránky, které podle adresy můžou být
-- naše zboží, s posledním přečteným názvem, EAN a cenou s DPH.
-- `zkuseno_at` = poslední pokus, `precteno_at` = poslední přečtená cena.
-- **konkurence_vazby**: který záznam sortimentu stránka prodává a podle
-- čeho se to pozná (EAN, kód originální náplně, název s číslem odstínu).
--
-- Výchozí konkurenti se založí jen e-shopům, které sortiment už mají.
-- Jen nové tabulky, do existujících se nesahá. Hlídá test/migrace-105.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS konkurence_eshopy (
  id          INTEGER     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id   TEXT        NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  shop_id     INTEGER     NOT NULL REFERENCES sortiment_eshopu(shop_id) ON DELETE CASCADE,
  domena      TEXT        NOT NULL CHECK (domena ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$' AND length(domena) <= 100),
  mapa_at     TIMESTAMPTZ,
  zkuseno_at  TIMESTAMPTZ,
  chyba       TEXT        NOT NULL DEFAULT '' CHECK (length(chyba) <= 300),
  created_by  INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shop_id, domena)
);

CREATE TABLE IF NOT EXISTS konkurence_stranky (
  id           BIGINT        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id    TEXT          NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  konkurent_id INTEGER       NOT NULL REFERENCES konkurence_eshopy(id) ON DELETE CASCADE,
  url          TEXT          NOT NULL CHECK (url ~ '^https?://' AND length(url) <= 1000),
  poradi       SMALLINT      NOT NULL DEFAULT 1,
  nazev        TEXT          NOT NULL DEFAULT '',
  znacka       TEXT          NOT NULL DEFAULT '',
  ean          TEXT          NOT NULL DEFAULT '',
  cena         NUMERIC(12,2) CHECK (cena > 0),
  skladem      BOOLEAN,
  zkuseno_at   TIMESTAMPTZ,
  precteno_at  TIMESTAMPTZ,
  UNIQUE (konkurent_id, url)
);

CREATE INDEX IF NOT EXISTS konkurence_stranky_fronta_idx ON konkurence_stranky (konkurent_id, zkuseno_at NULLS FIRST, poradi);

CREATE TABLE IF NOT EXISTS konkurence_vazby (
  stranka_id  BIGINT  NOT NULL REFERENCES konkurence_stranky(id) ON DELETE CASCADE,
  shop_id     INTEGER NOT NULL,
  zaznam_id   TEXT    NOT NULL,
  zpusob      TEXT    NOT NULL CHECK (zpusob IN ('ean', 'kod', 'nazev')),
  PRIMARY KEY (stranka_id, zaznam_id),
  FOREIGN KEY (shop_id, zaznam_id) REFERENCES sortiment_zaznamy(shop_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS konkurence_vazby_zaznam_idx ON konkurence_vazby (shop_id, zaznam_id);

INSERT INTO konkurence_eshopy (shop_id, domena)
SELECT s.shop_id, v.domena
  FROM sortiment_eshopu s
  JOIN (VALUES
    ('dilna', 'klubkovlny.cz'), ('dilna', 'prizealize.cz'), ('dilna', 'nasegalanterie.cz'),
    ('dilna', 'mamincinohackovani.cz'),
    ('toneracek', 'tisknulevne.cz'), ('toneracek', 'kvalitni-tonery.cz'), ('toneracek', 'levnetonery.cz'),
    ('toneracek', 'naplne.cz'), ('toneracek', 'tonershop.cz')
  ) AS v(schema_webu, domena) ON v.schema_webu = s.schema_webu
ON CONFLICT (shop_id, domena) DO NOTHING;
