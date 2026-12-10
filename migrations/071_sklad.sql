-- Migrace 071: sklad e-shopů a dorovnání obchodu (první uživatel Osami).
-- Rozhodnutí majitele 9. 12. 2026: sklad se vede v One SEILu pro všechny e-shopy,
-- bez ohrožení Toneráčku a Dílny. Jen nové tabulky, žádný FK na shop_orders/shop_order_items
-- (order_id je TEXT, smazanou objednávku pozná dorovnání). FK na shops posledním příkazem.
-- Hlídá test/migrace-071.test.js.
SET LOCAL lock_timeout = '2s';

-- Přepínač po e-shopech (1:1; chybějící řádek = vypnuto)
CREATE TABLE IF NOT EXISTS shop_sklad (
  shop_id             INTEGER     PRIMARY KEY,                  -- FK na shops posledním příkazem
  rezim               TEXT        NOT NULL DEFAULT 'vypnuto' CHECK (rezim IN ('vypnuto','soubeh','ostry')),
  sledovat_od         TIMESTAMPTZ,      -- první zapnutí; NIKDY se neposouvá (po Vypnuto se dorovná vše od něj)
  vypnuto_od          TIMESTAMPTZ,      -- poslední přepnutí na Vypnuto (informace pro administraci)
  lhuta_karty_min     INTEGER     NOT NULL DEFAULT 120 CHECK (lhuta_karty_min BETWEEN 90 AND 1440),
  max_drzeni_karty_h  INTEGER     NOT NULL DEFAULT 24  CHECK (max_drzeni_karty_h BETWEEN 2 AND 72),
  lhuta_prevodu_dni   INTEGER              DEFAULT 7   CHECK (lhuta_prevodu_dni IS NULL OR lhuta_prevodu_dni BETWEEN 3 AND 60),
  modified_by         INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  modified_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT shop_sklad_sledovat_od CHECK (rezim = 'vypnuto' OR sledovat_od IS NOT NULL),
  CONSTRAINT shop_sklad_strop       CHECK (lhuta_karty_min <= max_drzeni_karty_h * 60)
);

-- Skladová karta (to, co fyzicky počítáme)
CREATE TABLE IF NOT EXISTS sklad_polozky (
  id           SERIAL      PRIMARY KEY,
  kod          TEXT        NOT NULL UNIQUE CHECK (kod ~ '^[A-Z0-9][A-Z0-9._-]{0,39}$'),
  nazev        TEXT        NOT NULL CHECK (btrim(nazev) <> '' AND length(nazev) <= 200),
  jednotka     TEXT        NOT NULL DEFAULT 'ks' CHECK (jednotka = 'ks'),
  aktivni      BOOLEAN     NOT NULL DEFAULT TRUE,
  poznamka     TEXT        NOT NULL DEFAULT '' CHECK (length(poznamka) <= 2000),
  created_by   INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- SKU e-shopu → karta × počet (Osami 1:1; multipack Toneráčku později víc řádků)
CREATE TABLE IF NOT EXISTS sklad_vazby (
  shop_id           INTEGER     NOT NULL REFERENCES shop_sklad(shop_id) ON DELETE CASCADE,
  sku               TEXT        NOT NULL CHECK (sku <> '' AND sku = upper(btrim(sku))),
  sklad_polozka_id  INTEGER     NOT NULL REFERENCES sklad_polozky(id) ON DELETE RESTRICT,
  pocet             INTEGER     NOT NULL DEFAULT 1 CHECK (pocet BETWEEN 1 AND 1000),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (shop_id, sku, sklad_polozka_id)
);
CREATE INDEX IF NOT EXISTS sklad_vazby_polozka_idx ON sklad_vazby (sklad_polozka_id);

-- Hlavička ručních pohybů: příjemka PR26-0001, inventura IV26-…, vratka VR26-…, oprava OP26-…
CREATE TABLE IF NOT EXISTS sklad_doklady (
  id                 SERIAL        PRIMARY KEY,
  cislo              TEXT          NOT NULL UNIQUE,      -- dalsi_interni_cislo('PR'|'IV'|'VR'|'OP', den), migrace 047
  druh               TEXT          NOT NULL CHECK (druh IN ('prijem','inventura','vratka','oprava')),
  order_id           TEXT,                               -- jen vratka: shop_orders.id, záměrně bez FK
  nakupni_doklad_id  TEXT          REFERENCES nakupni_doklady(id) ON DELETE SET NULL,
  dodavatel          TEXT          NOT NULL DEFAULT '' CHECK (length(dodavatel) <= 200),
  vedlejsi_naklady   NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (vedlejsi_naklady >= 0 AND vedlejsi_naklady < 10000000),
  poznamka           TEXT          NOT NULL DEFAULT '' CHECK (length(poznamka) <= 2000),
  idempotentni_klic  TEXT          UNIQUE CHECK (idempotentni_klic IS NULL OR length(idempotentni_klic) BETWEEN 8 AND 100),
  created_by         INTEGER       REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT sklad_doklady_objednavka CHECK (order_id IS NULL OR druh = 'vratka')
);

-- Kniha pohybů: jediný způsob, jak se mění zásoba (append-only)
CREATE TABLE IF NOT EXISTS sklad_pohyby (
  id                 BIGSERIAL     PRIMARY KEY,
  sklad_polozka_id   INTEGER       NOT NULL REFERENCES sklad_polozky(id) ON DELETE RESTRICT,
  druh               TEXT          NOT NULL CHECK (druh IN ('prijem','vydej','vratka','inventura','oprava')),
  mnozstvi           INTEGER       NOT NULL CHECK (mnozstvi <> 0),
  nakupni_cena       NUMERIC(14,4) CHECK (nakupni_cena IS NULL OR (nakupni_cena >= 0 AND nakupni_cena < 1000000)),
                                   -- Kč bez DPH za kus vč. podílu vedlejších nákladů
  doklad_id          INTEGER       REFERENCES sklad_doklady(id) ON DELETE RESTRICT,
  order_id           TEXT,                                 -- záměrně bez FK
  rezervace_id       BIGINT,                               -- jen informace (FK vede opačně)
  idempotentni_klic  TEXT          UNIQUE,                 -- 'vydej:rez:<id>', 'vratka:<doklad>:rez:<id>'
  poznamka           TEXT          NOT NULL DEFAULT '' CHECK (length(poznamka) <= 500),
  created_by         INTEGER       REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT sklad_pohyby_znamenko CHECK (
       (druh IN ('prijem','vratka') AND mnozstvi > 0)
    OR (druh = 'vydej' AND mnozstvi < 0)
    OR  druh IN ('inventura','oprava')),
  CONSTRAINT sklad_pohyby_cena  CHECK (nakupni_cena IS NULL OR druh = 'prijem'),
  CONSTRAINT sklad_pohyby_puvod CHECK (doklad_id IS NOT NULL OR rezervace_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS sklad_pohyby_polozka_idx ON sklad_pohyby (sklad_polozka_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sklad_pohyby_order_idx   ON sklad_pohyby (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sklad_pohyby_doklad_idx  ON sklad_pohyby (doklad_id) WHERE doklad_id IS NOT NULL;

-- Objednávky, které sklad sleduje
CREATE TABLE IF NOT EXISTS sklad_objednavky (
  order_id          TEXT        PRIMARY KEY,                -- shop_orders.id, záměrně bez FK
  shop_id           INTEGER     NOT NULL REFERENCES shop_sklad(shop_id) ON DELETE CASCADE,
  zdroj             TEXT        NOT NULL CHECK (zdroj IN ('pokladna','dorovnani')),
  objednavka_at     TIMESTAMPTZ NOT NULL,                   -- shop_orders.created_at (pořadí přidělování)
  videny_stav       TEXT,                                   -- NULL = ještě nesrovnaná; '(smazána)'
  drzet_do          TIMESTAMPTZ,                            -- jen nezaplacená karta nebo převod
  uvolneno_lhutou   BOOLEAN     NOT NULL DEFAULT FALSE,     -- rezervace pustila lhůta; platba ji obnoví
  zkontrolovano_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS sklad_objednavky_cas_idx   ON sklad_objednavky (objednavka_at DESC);
CREATE INDEX IF NOT EXISTS sklad_objednavky_drzet_idx ON sklad_objednavky (drzet_do) WHERE drzet_do IS NOT NULL;
CREATE INDEX IF NOT EXISTS sklad_objednavky_lhuta_idx ON sklad_objednavky (order_id) WHERE uvolneno_lhutou;

-- Potřeba objednávky po kartách (z položek × vazby, zapíše se jednou)
CREATE TABLE IF NOT EXISTS sklad_potreby (
  order_id          TEXT    NOT NULL REFERENCES sklad_objednavky(order_id) ON DELETE CASCADE,
  sklad_polozka_id  INTEGER NOT NULL REFERENCES sklad_polozky(id) ON DELETE RESTRICT,
  pocet             INTEGER NOT NULL CHECK (pocet > 0),
  PRIMARY KEY (order_id, sklad_polozka_id)
);

CREATE TABLE IF NOT EXISTS sklad_rezervace (
  id                BIGSERIAL   PRIMARY KEY,
  order_id          TEXT        NOT NULL REFERENCES sklad_objednavky(order_id) ON DELETE CASCADE,
  sklad_polozka_id  INTEGER     NOT NULL REFERENCES sklad_polozky(id) ON DELETE RESTRICT,
  kolo              SMALLINT    NOT NULL DEFAULT 1 CHECK (kolo BETWEEN 1 AND 100),
  mnozstvi          INTEGER     NOT NULL CHECK (mnozstvi > 0),
  vraceno           INTEGER     NOT NULL DEFAULT 0 CHECK (vraceno >= 0 AND vraceno <= mnozstvi),
  stav              TEXT        NOT NULL CHECK (stav IN ('aktivni','chybi','vydana','uvolnena')),
  uvolneno_duvod    TEXT        CHECK (uvolneno_duvod IN ('storno','smazana','lhuta')),
  vydej_pohyb_id    BIGINT      REFERENCES sklad_pohyby(id) ON DELETE RESTRICT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  zmeneno_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT sklad_rezervace_kolo_uq UNIQUE (order_id, sklad_polozka_id, kolo),
  CONSTRAINT sklad_rezervace_vydej   CHECK ((stav = 'vydana') = (vydej_pohyb_id IS NOT NULL)),
  CONSTRAINT sklad_rezervace_vraceno CHECK (vraceno = 0 OR stav = 'vydana'),
  CONSTRAINT sklad_rezervace_duvod   CHECK ((stav = 'uvolnena') = (uvolneno_duvod IS NOT NULL))
);
-- nejvýš jeden nevydaný řádek na objednávku × kartu (nové kolo vzniká jen bez něj)
CREATE UNIQUE INDEX IF NOT EXISTS sklad_rezervace_otevrena_uq ON sklad_rezervace (order_id, sklad_polozka_id) WHERE stav <> 'vydana';
CREATE INDEX IF NOT EXISTS sklad_rezervace_otevrene_idx ON sklad_rezervace (sklad_polozka_id) WHERE stav IN ('aktivni','chybi');

-- Řádky inventury (audit)
CREATE TABLE IF NOT EXISTS sklad_inventury_radky (
  doklad_id         INTEGER NOT NULL REFERENCES sklad_doklady(id) ON DELETE RESTRICT,
  sklad_polozka_id  INTEGER NOT NULL REFERENCES sklad_polozky(id) ON DELETE RESTRICT,
  na_sklade_pred    INTEGER NOT NULL,
  vydano_odeslane   INTEGER NOT NULL DEFAULT 0 CHECK (vydano_odeslane >= 0),  -- výdeje zapsané touto inventurou
  napocitano        INTEGER NOT NULL CHECK (napocitano >= 0),
  PRIMARY KEY (doklad_id, sklad_polozka_id)
);

-- Problémy katalogu i skladu pro člověka; push přes outbox až po commitu
CREATE TABLE IF NOT EXISTS obchod_problemy (
  id                BIGSERIAL   PRIMARY KEY,
  druh              TEXT        NOT NULL CHECK (druh IN (
                      'nekryta-rezervace','zaplaceno-bez-zbozi','storno-po-vydeji','vracena-z-vyrizene',
                      'objednavka-mimo-pokladnu','soucet-nesouhlasi','neznamy-sku','zaporny-stav',
                      'invarianty','dorovnani-selhalo')),
  predmet           TEXT        NOT NULL,      -- 'rez:<id>' | 'obj:<order_id>' | 'karta:<id>' | 'sku:<shop>:<sku>' | 'den:<datum>'
  shop_id           INTEGER,
  order_id          TEXT,
  sklad_polozka_id  INTEGER     REFERENCES sklad_polozky(id) ON DELETE CASCADE,
  text              TEXT        NOT NULL CHECK (length(text) <= 1000),
  detail            JSONB       NOT NULL DEFAULT '{}',
  push              BOOLEAN     NOT NULL DEFAULT FALSE,      -- poslat upozornění
  push_odeslan_at   TIMESTAMPTZ,                             -- outbox: odesílá se až po commitu
  vznikl_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  vyresen_at        TIMESTAMPTZ,
  vyresil           INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  jak_vyreseno      TEXT        NOT NULL DEFAULT '' CHECK (jak_vyreseno IN ('','automaticky','vratka','rucne'))
);
CREATE UNIQUE INDEX IF NOT EXISTS obchod_problemy_otevreny_uq ON obchod_problemy (druh, predmet) WHERE vyresen_at IS NULL;
CREATE INDEX IF NOT EXISTS obchod_problemy_predmet_idx  ON obchod_problemy (druh, predmet);
CREATE INDEX IF NOT EXISTS obchod_problemy_otevrene_idx ON obchod_problemy (vznikl_at DESC) WHERE vyresen_at IS NULL;
CREATE INDEX IF NOT EXISTS obchod_problemy_push_idx     ON obchod_problemy (id) WHERE push AND push_odeslan_at IS NULL;

-- Puls dorovnání pro patičku administrace
CREATE TABLE IF NOT EXISTS obchod_dorovnani_beh (
  id                  SMALLINT    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  posledni_at         TIMESTAMPTZ,
  posledni_ok_at      TIMESTAMPTZ,
  posledni_chyba      TEXT        NOT NULL DEFAULT '',
  denni_kontrola_den  DATE,
  souhrn_den          DATE
);
INSERT INTO obchod_dorovnani_beh (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT u.id, 'obchod.sklad', TRUE, NOW() FROM users u WHERE u.is_admin AND u.is_active
ON CONFLICT (user_id, access_key) DO NOTHING;

-- Obchod → Nastavení (zapnutí katalogu, zastavení prodeje, režim skladu): jen správci
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT u.id, 'obchod.nastaveni', TRUE, NOW() FROM users u WHERE u.is_admin AND u.is_active
ON CONFLICT (user_id, access_key) DO NOTHING;

-- Cizí klíč na shops – POSLEDNÍ příkaz
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shop_sklad_shop_fkey') THEN
    ALTER TABLE shop_sklad ADD CONSTRAINT shop_sklad_shop_fkey
      FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE;
  END IF;
END $$;
