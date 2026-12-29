-- ============================================================
-- one.seil.space – Odměny pletařkám (Dílna Vlněnka)
-- ============================================================
-- Pletařka dostane za hotový kus odměnu převodem na účet. Kam ji poslat a co
-- patří na doklad, si vyplní v účtu e-shopu, nebo to za ni zapíše obsluha.
-- Pravidla jsou v src/pletarky-vyplata.js, zápisy v src/pletarky-odmeny.js.
--
-- **Údaje k výplatě** (pletarky_vyplatni_udaje) jsou jeden řádek na profil
-- a mizí s ním. Souhlas s vyúčtováním platí, jen dokud je vyplněné
-- vyuctovani_at: znění i den zrušení tu zůstávají i potom.
--
-- **Odměna** (pletarky_odmeny) je jeden řádek na zakázku: jedna částka, jeden
-- doklad, jedna platba. Doklad se drží deset let a má přežít profil i poptávku,
-- proto na ně řádek neukazuje cizím klíčem a nese opis všeho, co na dokladu
-- stojí. Zrušená odměna (storno) zůstává a zakázka pak může dostat novou.
-- Klíče na účtenku a přijatou fakturu přidají migrace 115 a 116, každá zamyká
-- jinou tabulku.
--
-- **Zaplaceno tu není.** Čte se z dokladu a pohybu v bance (vyplacenoSql()),
-- vyplaceno_dne je jen pro platbu, kterou s dokladem spárovat nejde.
--
-- **Bezpečné pro souběh se starým kontejnerem:** jen zakládá dvě tabulky
-- a řadu, které starý kód nezná.
--
-- **Co zamyká:** jen pletařky a jen proti zápisu (SHARE ROW EXCLUSIVE, cizí
-- klíč údajů k výplatě), do konce migrace. Čtení i zámky řádků běží dál, takže
-- se nečeká ani na rozeslání poptávky, které profil drží po dobu odesílání
-- e-mailu. Na rozjetou změnu nebo smazání profilu migrace počká hned na
-- začátku, kdy sama nic nedrží. lock_timeout jako v 066: radši ať start spadne
-- a zkusí se znovu, než aby se za migrací řadily požadavky e-shopu.
--
-- Data nezapisuje. Hlídá test/migrace-114.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Údaje k výplatě ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pletarky_vyplatni_udaje (
  pletarka_id           TEXT        PRIMARY KEY REFERENCES pletarky(id) ON DELETE CASCADE,
  jmeno                 TEXT        NOT NULL DEFAULT '',
  ulice                 TEXT        NOT NULL DEFAULT '',
  mesto                 TEXT        NOT NULL DEFAULT '',
  psc                   TEXT        NOT NULL DEFAULT '',
  narozeni              DATE,
  ucet                  TEXT        NOT NULL DEFAULT '',
  iban                  TEXT        NOT NULL DEFAULT '',
  vyuctovani_at         TIMESTAMPTZ,
  vyuctovani_zneni      TEXT        NOT NULL DEFAULT '',
  vyuctovani_zruseno_at TIMESTAMPTZ,
  ucet_zmenen_at        TIMESTAMPTZ,
  rada                  INTEGER     UNIQUE,
  zmeneno_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Číslo pletařky v řadě vyúčtování. Nikdy se nevydá znovu: kdo se zaregistruje podruhé, dostane nové.
CREATE SEQUENCE IF NOT EXISTS pletarky_rada_seq;

-- ── Odměny ────────────────────────────────────────────────────
-- Profil, oslovení, poptávka, kontakt, e-shop i uživatelé schválně bez cizích
-- klíčů, odměna je všechny přežije.
CREATE TABLE IF NOT EXISTS pletarky_odmeny (
  id              BIGINT        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id       TEXT          NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  shop_id         INTEGER       NOT NULL,
  contact_id      TEXT          NOT NULL,
  pletarka_id     TEXT          NOT NULL,
  osloveni_id     BIGINT        NOT NULL,
  poptavka_id     TEXT          NOT NULL,
  poptavka_cislo  TEXT          NOT NULL DEFAULT '',
  nazev           TEXT          NOT NULL DEFAULT '',
  stav            TEXT          NOT NULL CHECK (stav IN ('schvalena', 'storno', 'neni')),
  druh            TEXT          CHECK (druh IN ('doklad', 'vyuctovani', 'faktura', 'drive')),
  cislo           TEXT,
  vs              TEXT          NOT NULL DEFAULT '',
  castka          NUMERIC(12,2) NOT NULL CHECK (castka >= 0),
  k_vyplate       NUMERIC(12,2) NOT NULL CHECK (k_vyplate >= 0),
  duvod           TEXT          NOT NULL DEFAULT '',
  predmet         TEXT          NOT NULL DEFAULT '',
  predano         DATE,
  vystaveno       DATE,
  splatnost       DATE,
  prijemce        JSONB         NOT NULL DEFAULT '{}'::jsonb,
  receipt_id      INTEGER,
  invoice_id      TEXT,
  vyplaceno_dne   DATE,
  vyplaceno_duvod TEXT          NOT NULL DEFAULT '',
  nesouhlas_text  TEXT          NOT NULL DEFAULT '',
  nesouhlas_at    TIMESTAMPTZ,
  schvalil        INTEGER,
  schvaleno_at    TIMESTAMPTZ,
  zrusil          INTEGER,
  zruseno_at      TIMESTAMPTZ,
  duvod_zruseni   TEXT          NOT NULL DEFAULT '',
  odeslano_at     TIMESTAMPTZ,
  pokus_at        TIMESTAMPTZ,
  pokusu          SMALLINT      NOT NULL DEFAULT 0,
  chyba           TEXT          NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT pletarky_odmeny_schvalena_check CHECK (stav <> 'schvalena' OR druh IS NOT NULL)
);

-- ── Indexy ────────────────────────────────────────────────────
-- Jedna platná odměna na zakázku a jedinečné číslo dokladů, které vystavuje
-- systém (variabilní symbol se počítá z čísla).
CREATE UNIQUE INDEX IF NOT EXISTS pletarky_odmeny_osloveni_idx ON pletarky_odmeny (osloveni_id) WHERE stav <> 'storno';
CREATE UNIQUE INDEX IF NOT EXISTS pletarky_odmeny_cislo_idx ON pletarky_odmeny (cislo) WHERE druh IN ('doklad', 'vyuctovani');
-- Jeden doklad patří jedné odměně. Jen doklad z doby před Peněženkou (drive) smí nést víc zakázek.
CREATE UNIQUE INDEX IF NOT EXISTS pletarky_odmeny_receipt_idx ON pletarky_odmeny (receipt_id)
  WHERE receipt_id IS NOT NULL AND stav <> 'storno' AND druh <> 'drive';
CREATE UNIQUE INDEX IF NOT EXISTS pletarky_odmeny_invoice_idx ON pletarky_odmeny (invoice_id)
  WHERE invoice_id IS NOT NULL AND stav <> 'storno' AND druh <> 'drive';
-- Odměny jednoho dokladu i se zrušenými a staršími: ptá se na ně každá úprava dokladu,
-- seznam, náklady i cizí klíče (migrace 115 a 116).
CREATE INDEX IF NOT EXISTS pletarky_odmeny_uctenka_idx ON pletarky_odmeny (receipt_id) WHERE receipt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pletarky_odmeny_faktura_idx ON pletarky_odmeny (invoice_id) WHERE invoice_id IS NOT NULL;
-- Peněženka účtu a odměny u poptávky.
CREATE INDEX IF NOT EXISTS pletarky_odmeny_contact_idx ON pletarky_odmeny (contact_id, shop_id);
CREATE INDEX IF NOT EXISTS pletarky_odmeny_poptavka_idx ON pletarky_odmeny (poptavka_id);

-- ── Popisy sloupců ────────────────────────────────────────────
COMMENT ON SEQUENCE pletarky_rada_seq IS 'Číslo pletařky v řadě vyúčtování (pletarky_vyplatni_udaje.rada). Vydané číslo se nevrací.';

COMMENT ON COLUMN pletarky_vyplatni_udaje.jmeno                 IS 'Jméno na doklad. Adresa (ulice, mesto, psc) je bez IČO bydliště, s IČO sídlo.';
COMMENT ON COLUMN pletarky_vyplatni_udaje.narozeni              IS 'Datum narození na Doklad o odměně. S IČO se neukládá.';
COMMENT ON COLUMN pletarky_vyplatni_udaje.ucet                  IS 'Český účet v jednom tvaru bez zbytečných nul (src/cislo-uctu.js), třeba 19-2000145399/0800.';
COMMENT ON COLUMN pletarky_vyplatni_udaje.iban                  IS 'Týž účet jako IBAN bez mezer, pro QR platbu.';
COMMENT ON COLUMN pletarky_vyplatni_udaje.vyuctovani_at         IS 'Od kdy za ni vystavujeme vyúčtování. NULL = souhlas neplatí, bez ohledu na ostatní sloupce.';
COMMENT ON COLUMN pletarky_vyplatni_udaje.vyuctovani_zneni      IS 'Datum znění souhlasu (YYYY-MM-DD), texty drží web e-shopu. Zůstává i po zrušení.';
COMMENT ON COLUMN pletarky_vyplatni_udaje.vyuctovani_zruseno_at IS 'Kdy souhlas naposled zrušila. Lhůta na vlastní fakturu běží nejdřív od toho dne.';
COMMENT ON COLUMN pletarky_vyplatni_udaje.ucet_zmenen_at        IS 'Kdy se vyplněné číslo účtu naposled změnilo na jiné. První vyplnění změna není, NULL = nikdy.';
COMMENT ON COLUMN pletarky_vyplatni_udaje.rada                  IS 'Číslo pletařky v řadě vyúčtování z pletarky_rada_seq, přidělí ho její první vyúčtování.';
COMMENT ON COLUMN pletarky_vyplatni_udaje.zmeneno_at            IS 'Poslední změna řádku. Schválení odměny podle ní pozná, že stránka ukazovala starší údaje.';

COMMENT ON COLUMN pletarky_odmeny.contact_id      IS 'Účet na webu, podle něj a e-shopu hledá odměny Peněženka. Zůstává i po zrušení registrace.';
COMMENT ON COLUMN pletarky_odmeny.pletarka_id     IS 'Profil, oslovení a poptávka jen k dohledání, bez cizího klíče.';
COMMENT ON COLUMN pletarky_odmeny.nazev           IS 'Co uplést, ze zadání zakázky.';
COMMENT ON COLUMN pletarky_odmeny.stav            IS 'schvalena, storno (zrušená, zakázka může dostat novou), neni (pletařka za zakázku nic nedostane).';
COMMENT ON COLUMN pletarky_odmeny.druh            IS 'doklad (Doklad o odměně), vyuctovani, faktura (její vlastní), drive (zaplacená mimo Peněženku). NULL jen u řádku, který vznikl jako neni.';
COMMENT ON COLUMN pletarky_odmeny.cislo           IS 'Číslo dokladu. Číst odsud: import z POHODY číslo faktury přepisuje.';
COMMENT ON COLUMN pletarky_odmeny.castka          IS 'Odměna bez DPH.';
COMMENT ON COLUMN pletarky_odmeny.k_vyplate       IS 'Kolik přijde na účet, u plátce DPH i s daní.';
COMMENT ON COLUMN pletarky_odmeny.duvod           IS 'Proč jiná částka nebo nic. Jen pro obsluhu, pletařka ho nevidí.';
COMMENT ON COLUMN pletarky_odmeny.predano         IS 'Den předání kusu dopravci, bez něj den převzetí zákazníkem.';
COMMENT ON COLUMN pletarky_odmeny.prijemce        IS 'Snímek příjemce v den schválení, vždycky aspoň jmeno. Pozdější změna údajů ho nemění.';
COMMENT ON COLUMN pletarky_odmeny.receipt_id      IS 'Účtenka s nákladem odměny (cizí klíč v migraci 115).';
COMMENT ON COLUMN pletarky_odmeny.invoice_id      IS 'Přijatá faktura s nákladem odměny (cizí klíč v migraci 116).';
COMMENT ON COLUMN pletarky_odmeny.vyplaceno_dne   IS 'Den platby, kterou s dokladem spárovat nejde, u drive vždycky. Jinak se den platby čte z pohybu v bance (vyplacenoSql()).';
COMMENT ON COLUMN pletarky_odmeny.nesouhlas_at    IS 'Kdy napsala, že v dokladu něco nesedí. NULL = nic, nebo je to vyřízené.';
COMMENT ON COLUMN pletarky_odmeny.schvalil        IS 'Kdo řádek založil (users.id, bez cizího klíče), i u drive a neni.';
COMMENT ON COLUMN pletarky_odmeny.odeslano_at     IS 'Kdy odešel e-mail s dokladem.';
COMMENT ON COLUMN pletarky_odmeny.pokus_at        IS 'Poslední pokus dokončit doklad (PDF a e-mail). Zároveň zábor, ať ho nedokončují dva naráz.';
