-- ============================================================
-- one.seil.space – Zakázka pletařky od dohody po předání (Dílna Vlněnka)
-- ============================================================
-- Oslovení (poptavky_pletarky) dosud drželo odpověď a rozhodnutí. Nově i to,
-- co následuje: pod kterým zněním podmínek a do kdy nabídka platí, závazné
-- potvrzení (snímek smlouvy) a domluvené změny, příchod příze, hotový kus
-- a jeho předání. Jádro je src/pletarky-smlouva.js a src/pletarky-postup.js.
--
-- **Snímek smlouvy** (potvrzeni) se zapíše jednou, až potvrzení odejde, a už
-- se nemění. Pozdější dohoda je jen další řádek v poli zmeny.
--
-- **Zprávy** (pletarky_zpravy) musí odejít právě jednou: řádek vznikne dřív
-- než e-mail (UNIQUE na oslovení, druh a klíč), odesílá se jen z uloženého
-- obsahu (data) a opakuje se, dokud neodejde.
--
-- **Zakázky rozjeté před nasazením:** vybrané pletařce, jejíž zákazník už
-- zaplatil, nebo která už má přízi, by samo potvrzení přišlo uprostřed práce.
-- Dostanou potvrdit_samo = FALSE, potvrzení jim smí poslat jen obsluha.
-- Doplňuje se jen při založení sloupce, opakované spuštění už na žádnou
-- novější zakázku nesáhne.
--
-- **Bezpečné pro souběh se starým kontejnerem:** přidává sloupce s výchozí
-- hodnotou nebo prázdné a jednu tabulku. Starý kód čte i zapisuje oslovení
-- vyjmenovanými sloupci a novou tabulku nezná.
--
-- **Co zamyká:** jen poptavky_pletarky, od prvního příkazu do konce i proti
-- čtení (ACCESS EXCLUSIVE). Sloupce tabulku nepřepisují, doplnění projde pár
-- řádků. Nabídky a poptávky se jen čtou (ACCESS SHARE), to nečeká na ničí
-- zámek řádku. Čeká se tedy jen na začátku, kdy migrace sama nic nedrží:
-- odpověď nebo výběr, které drží poptávku a jdou na oslovení, na migraci
-- počkají a doběhnou po ní. Cizí klíč zpráv použije zámek, který migrace má.
-- lock_timeout jako v 066: radši ať start spadne a zkusí se znovu, než aby se
-- za migrací řadily odpovědi pletařek.
--
-- Hlídá test/migrace-111.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Nabídka a smlouva ─────────────────────────────────────────
ALTER TABLE poptavky_pletarky
  ADD COLUMN IF NOT EXISTS podminky_verze    DATE,
  ADD COLUMN IF NOT EXISTS plati_do          DATE,
  ADD COLUMN IF NOT EXISTS potvrzeni         JSONB,
  ADD COLUMN IF NOT EXISTS potvrzeno_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS zmeny             JSONB       NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS zivnost           JSONB;

-- ── Příze, hotový kus a předání ───────────────────────────────
ALTER TABLE poptavky_pletarky
  ADD COLUMN IF NOT EXISTS prize_prijata_dne DATE,
  ADD COLUMN IF NOT EXISTS upleteno_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS doplnit_text      TEXT        NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS doplnit_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS zasilka_cislo     TEXT        NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS predano_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS doruceno_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS duvod_zruseni     TEXT        NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS prize_zpet_at     TIMESTAMPTZ;

-- ── Potvrdit samo, a rozjeté zakázky ne ───────────────────────
-- Sloupec i doplnění naráz a jen poprvé (důvod v hlavičce). Tabulka se hledá
-- tam, kde ji mění příkazy výš, ne podle samotného jména.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'poptavky_pletarky'::regclass AND attname = 'potvrdit_samo' AND NOT attisdropped) THEN
    ALTER TABLE poptavky_pletarky ADD COLUMN potvrdit_samo BOOLEAN NOT NULL DEFAULT TRUE;
    UPDATE poptavky_pletarky o SET potvrdit_samo = FALSE
      FROM poptavky q
     WHERE q.id = o.poptavka_id AND o.stav = 'vybrana'
       AND (q.stav IN ('prize_odeslana', 'poslat_zakaznikovi', 'odeslana_zakaznikovi')
            OR EXISTS (SELECT 1 FROM nabidky n
                        WHERE n.poptavka_id = q.id AND n.stav = 'schvalena' AND n.zaplaceno_at IS NOT NULL));
  END IF;
END $$;

-- ── Zprávy, které musí odejít právě jednou ────────────────────
CREATE TABLE IF NOT EXISTS pletarky_zpravy (
  id          BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id   TEXT        NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  osloveni_id BIGINT      NOT NULL REFERENCES poptavky_pletarky(id) ON DELETE CASCADE,
  druh        TEXT        NOT NULL CHECK (druh IN ('potvrzeni', 'zbyva', 'kod')),
  klic        TEXT        NOT NULL DEFAULT '',
  data        JSONB       NOT NULL,
  pokus_at    TIMESTAMPTZ,
  pokusu      SMALLINT    NOT NULL DEFAULT 0,
  chyba       TEXT        NOT NULL DEFAULT '',
  odeslano_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (osloveni_id, druh, klic)
);

-- ── Popisy sloupců ────────────────────────────────────────────
COMMENT ON COLUMN poptavky_pletarky.podminky_verze    IS 'Znění podmínek, se kterým nabídku poslala. NULL = bez znění (zapsala obsluha, starší nabídka), doplní se při závazném potvrzení a potom se už nemění.';
COMMENT ON COLUMN poptavky_pletarky.plati_do          IS 'Do kdy nabídka platí. NULL = 30 dnů ode dne odpovědi.';
COMMENT ON COLUMN poptavky_pletarky.potvrdit_samo     IS 'FALSE = zakázka rozjetá před zavedením závazných potvrzení, potvrzení jí smí poslat jen obsluha.';
COMMENT ON COLUMN poptavky_pletarky.potvrzeni         IS 'Snímek smlouvy, jak odešel v závazném potvrzení (cena, termín, příze, zadání, znění podmínek). Nemění se. Nikdy jméno ani kontakt zákazníka.';
COMMENT ON COLUMN poptavky_pletarky.potvrzeno_at      IS 'Kdy závazné potvrzení odešlo. Tím vznikla smlouva.';
COMMENT ON COLUMN poptavky_pletarky.zmeny             IS 'Změny domluvené po potvrzení, od nejstarší: [{ kdy, kdo, cena, termin }]. Platí poslední.';
COMMENT ON COLUMN poptavky_pletarky.zivnost           IS 'Živnost podle ARES ve chvíli výběru: { ico, stav, zjisteno }. NULL = bez IČO.';
COMMENT ON COLUMN poptavky_pletarky.prize_prijata_dne IS 'Den, kdy jí dorazila příze. O kolik je pozdější než den v potvrzení, o tolik se posouvá termín.';
COMMENT ON COLUMN poptavky_pletarky.upleteno_at       IS 'Kdy oznámila, že má upleteno. Po vrácení k doplnění zase NULL.';
COMMENT ON COLUMN poptavky_pletarky.doplnit_text      IS 'Co má u hotového kusu doplnit. Prázdné = nic.';
COMMENT ON COLUMN poptavky_pletarky.doplnit_at        IS 'Kdy jí obsluha vrátila hotový kus k doplnění.';
COMMENT ON COLUMN poptavky_pletarky.zasilka_cislo     IS 'Číslo zásilky s hotovým kusem zapsané ručně, jen u doručení pletařce: tam je balík objednávky příze.';
COMMENT ON COLUMN poptavky_pletarky.predano_at        IS 'Kdy kus předala dopravci, ze sledování zásilky nebo ručně.';
COMMENT ON COLUMN poptavky_pletarky.doruceno_at       IS 'Kdy kus převzal zákazník, ze sledování zásilky nebo ručně. Od něj běží 14 dnů na odměnu.';
COMMENT ON COLUMN poptavky_pletarky.duvod_zruseni     IS 'Proč zakázku dostala jiná pletařka (kód). Prázdný = nevyměněná.';
COMMENT ON COLUMN poptavky_pletarky.prize_zpet_at     IS 'Kdy se od ní vrátila příze po výměně nebo zrušení zakázky.';
COMMENT ON COLUMN pletarky_zpravy.druh                IS 'potvrzeni = závazné potvrzení, zbyva = co chybí k potvrzení, kod = číslo zásilky k hotovému kusu.';
COMMENT ON COLUMN pletarky_zpravy.klic                IS 'Která zpráva téhož druhu to je (co chybí, číslo zásilky, pořadí). S oslovením a druhem jedinečný.';
COMMENT ON COLUMN pletarky_zpravy.data                IS 'Obsah e-mailu. Odesílá se jen z něj, takže opakování pošle totéž.';
COMMENT ON COLUMN pletarky_zpravy.pokus_at            IS 'Začátek posledního pokusu. Mladší než 10 minut bez chyby = právě se odesílá.';
COMMENT ON COLUMN pletarky_zpravy.pokusu              IS 'Kolikrát se odesílala. Po třetím neúspěchu dál jen ručně.';
COMMENT ON COLUMN pletarky_zpravy.chyba               IS 'Proč poslední pokus neprošel, bez adresy. Prázdná = bez chyby.';
COMMENT ON COLUMN pletarky_zpravy.odeslano_at         IS 'Kdy odešla. NULL = ještě ne.';
