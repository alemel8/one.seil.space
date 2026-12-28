-- ============================================================
-- one.seil.space – Podmínky spolupráce pletařek (Dílna Vlněnka)
-- ============================================================
-- Pletařka před první nabídkou odsouhlasí Podmínky spolupráce a bez IČO k nim
-- jednou za rok přidá prohlášení (bod 13.2). Text podmínek drží web e-shopu,
-- One SEIL ukládá, kdo, kdy a které znění odsouhlasil. Jádro je
-- src/pletarky-smlouva.js.
--
-- **Souhlasy** (pletarky_podminky) se jen připisují, řádek se nikdy nemění.
-- Totéž znění smí mít pletařka vícekrát, prohlášení se opakuje. Jméno, e-mail
-- a IČO jsou opis z chvíle souhlasu. Mizí s profilem.
--
-- **Archiv** (pletarky_archiv) drží smlouvy, nabídky, odmítnutí a souhlasy
-- pletařek, jejichž profil nebo poptávka už zmizely (lhůty podle bodu 14.2).
-- Nemá žádný cizí klíč: má přežít smazání profilu, poptávky i kontaktu.
--
-- **Plátce DPH** (pletarky.platce_dph): cenu práce uvádí bez daně. Zaškrtává
-- ho obsluha, jen u pletařky s IČO.
--
-- **Lhůta uchování** (pletarky.smazat_po) se nově posouvá souhlasem
-- s podmínkami a zakázkou, proto se tu mění i popis sloupce. Uložená data
-- zůstávají, jak jsou.
--
-- **Bezpečné pro souběh se starým kontejnerem:** přidává jeden sloupec
-- s výchozí hodnotou a dvě tabulky, které starý kód nezná. Profil čte i zapisuje
-- vyjmenovanými sloupci.
--
-- **Co zamyká:** jen pletařky, od prvního příkazu do konce i proti čtení
-- (ACCESS EXCLUSIVE). Sloupec s konstantní výchozí hodnotou tabulku nepřepisuje,
-- jde o milisekundy. Čeká se jen na začátku, kdy migrace sama nic nedrží,
-- proto se nezablokuje navzájem ani se smazáním a změnou profilu, ani
-- s rozesláním poptávky (to drží profil po dobu odesílání e-mailu). Cizí klíč
-- souhlasů už jen použije zámek, který migrace má, archiv na jinou tabulku
-- neodkazuje. lock_timeout jako v 066: radši ať start spadne a zkusí se znovu,
-- než aby se za migrací řadily požadavky e-shopu.
--
-- Data nezapisuje. Hlídá test/migrace-109.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Plátce DPH ────────────────────────────────────────────────
ALTER TABLE pletarky ADD COLUMN IF NOT EXISTS platce_dph BOOLEAN NOT NULL DEFAULT FALSE;

-- ── Souhlasy s podmínkami ─────────────────────────────────────
-- zapsal je uživatel One SEILu schválně bez cizího klíče: záznam o souhlasu se
-- nemění ani tehdy, když uživatel zmizí.
CREATE TABLE IF NOT EXISTS pletarky_podminky (
  id            BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id     TEXT        NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  pletarka_id   TEXT        NOT NULL REFERENCES pletarky(id) ON DELETE CASCADE,
  verze         DATE        NOT NULL,
  potvrzeno_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  zdroj         TEXT        NOT NULL CHECK (zdroj IN ('ucet', 'email')),
  zapsal        INTEGER,
  vlastnictvi   BOOLEAN     NOT NULL,
  prohlaseni    BOOLEAN     NOT NULL DEFAULT FALSE,
  ico           TEXT        NOT NULL DEFAULT '',
  jmeno         TEXT        NOT NULL DEFAULT '',
  email         TEXT        NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Archiv smluv a nabídek ────────────────────────────────────
-- shop_id stejného typu jako jinde kvůli rozsahu e-shopů. Bez cizích klíčů,
-- archiv má přežít všechno, na co ukazuje.
CREATE TABLE IF NOT EXISTS pletarky_archiv (
  id             BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id      TEXT        NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  druh           TEXT        NOT NULL CHECK (druh IN ('souhlas', 'smlouva', 'nabidka', 'odmitnuti')),
  shop_id        INTEGER     NOT NULL,
  pletarka_id    TEXT        NOT NULL,
  contact_id     TEXT,
  jmeno          TEXT        NOT NULL DEFAULT '',
  email          TEXT        NOT NULL DEFAULT '',
  ico            TEXT        NOT NULL DEFAULT '',
  poptavka_cislo TEXT        NOT NULL DEFAULT '',
  kdy            TIMESTAMPTZ NOT NULL,
  data           JSONB       NOT NULL DEFAULT '{}'::jsonb,
  uchovat_do     DATE        NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Indexy ────────────────────────────────────────────────────
-- Poslední souhlas pletařky.
CREATE INDEX IF NOT EXISTS pletarky_podminky_pletarka_idx ON pletarky_podminky (pletarka_id, potvrzeno_at DESC, id DESC);
-- Co už jde z archivu smazat a jestli k poptávce patří smlouva.
CREATE INDEX IF NOT EXISTS pletarky_archiv_uchovat_idx ON pletarky_archiv (uchovat_do);
CREATE INDEX IF NOT EXISTS pletarky_archiv_poptavka_idx ON pletarky_archiv (shop_id, poptavka_cislo) WHERE druh = 'smlouva';

-- ── Popisy sloupců ────────────────────────────────────────────
COMMENT ON COLUMN pletarky.platce_dph            IS 'Plátce DPH, cena práce je bez daně. Zaškrtává obsluha, jen s IČO. Nezaměňovat s company_settings.vat_payer (SEIL).';
COMMENT ON COLUMN pletarky.smazat_po             IS 'Lhůta uchování: registrace + 2 roky. Pletařce, která odsouhlasila podmínky spolupráce, ji souhlas, výběr a dokončení zakázky posunou na 2 roky od toho dne. Po ní obsluha profil smaže.';
COMMENT ON COLUMN pletarky_podminky.verze        IS 'Datum znění podmínek. Texty všech vydaných znění drží web e-shopu.';
COMMENT ON COLUMN pletarky_podminky.potvrzeno_at IS 'Kdy souhlas dala. U souhlasu z e-mailu den e-mailu, ne den zápisu.';
COMMENT ON COLUMN pletarky_podminky.zdroj        IS 'ucet = odsouhlasila v účtu e-shopu, email = zapsala obsluha podle e-mailu.';
COMMENT ON COLUMN pletarky_podminky.zapsal       IS 'Kdo z obsluhy souhlas zapsal (users.id, bez cizího klíče). NULL = souhlas z účtu.';
COMMENT ON COLUMN pletarky_podminky.vlastnictvi  IS 'Souhlas s tím, že příze i kus patří po celou dobu obchodu (bod 4.2).';
COMMENT ON COLUMN pletarky_podminky.prohlaseni   IS 'Roční prohlášení pletařky bez IČO (bod 13.2), platí 12 měsíců. S IČO vždy FALSE.';
COMMENT ON COLUMN pletarky_podminky.ico          IS 'IČO, jméno a e-mail jsou opis z chvíle souhlasu, pozdější změna profilu je nemění.';
COMMENT ON COLUMN pletarky_archiv.druh           IS 'souhlas, smlouva (potvrzená zakázka), nabidka nebo odmitnuti. Jeden řádek na skutečnost.';
COMMENT ON COLUMN pletarky_archiv.pletarka_id    IS 'ID smazaného profilu, jen k dohledání. Na nic neukazuje, stejně jako shop_id a contact_id.';
COMMENT ON COLUMN pletarky_archiv.poptavka_cislo IS 'Číslo poptávky. Poptávku se smlouvou v archivu nejde smazat, dokud běží lhůta. U souhlasu prázdné.';
COMMENT ON COLUMN pletarky_archiv.kdy            IS 'Kdy k tomu došlo (potvrzení smlouvy, odpověď, souhlas).';
COMMENT ON COLUMN pletarky_archiv.data           IS 'Snímek podle druhu, bez textů zpráv a bez fotek.';
COMMENT ON COLUMN pletarky_archiv.uchovat_do     IS 'Do kterého dne řádek smazat nejde: smlouva 10 let od konce roku, nabídka a odmítnutí 5 let.';
