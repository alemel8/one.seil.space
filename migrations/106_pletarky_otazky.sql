-- ============================================================
-- one.seil.space – Dotazy pletařek k zakázkám (Dílna Vlněnka)
-- ============================================================
-- Pletařka se k zakázce ptá, než nabídne cenu, i když už plete: v účtu
-- e-shopu, nebo e-mailem a dotaz zapíše obsluha. Obsluha odpoví jen jí, nebo
-- všem, které se ještě rozhodují, a co sama neví, na to se zeptá zákazníka.
-- Jádro je src/pletarky-otazky.js.
--
-- **Dotaz** (poptavky_otazky) patří k oslovení (osloveni_id): původní znění,
-- odpověď a to, co odešlo zákazníkovi. Mizí s oslovením i s poptávkou.
--
-- **Společné upřesnění** je zvláštní řádek bez oslovení (osloveni_id NULL):
-- dotaz ve znění pro ostatní a táž odpověď. Dotaz, ze kterého vzniklo, na něj
-- ukazuje (spolecna_id). Když pletařka zruší registraci, její dotaz zmizí,
-- upřesnění zůstane: ostatní podle něj počítají cenu a pletařky oslovené
-- později ho dostanou se zadáním.
--
-- **Odkaz do účtu** (shop_poptavky.pletarky_odkaz): adresa zakázek pletařky
-- na webu e-shopu pro tlačítko v e-mailech. Prázdný = e-maily jako dosud.
--
-- **Bezpečné pro souběh se starým kontejnerem:** jen přidává dva sloupce
-- a jednu tabulku. Starý kód čte nastavení poptávek i oslovení vyjmenovanými
-- sloupci a novou tabulku nezná.
--
-- **Co zamyká:** přidání sloupce s konstantní výchozí hodnotou a sloupce bez
-- hodnoty zamkne tabulku jen na okamžik (nepřepisuje se). Poptávky se zamknou
-- proti zápisu (SHARE ROW EXCLUSIVE, stejný zámek, jaký by si vzal cizí klíč
-- nové tabulky) hned po nastavení a dřív než oslovení: v tomto pořadí tabulky
-- bere aplikace (nastavení poptávek → poptávky → oslovení). Zápis odpovědi
-- nebo výběr ve starém kontejneru, který už poptávku drží a jde na oslovení,
-- by se jinak s migrací zablokoval navzájem. Čtení běží dál. lock_timeout
-- jako v 066: radši ať start spadne a zkusí se znovu, než aby se za migrací
-- řadily zápisy poptávek.
--
-- Data nezapisuje. Hlídá test/migrace-106.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Odkaz do účtu pletařky ────────────────────────────────────
-- Nastavení → Eshopy → detail → Poptávky. Vyplní se, až stránky na webu běží.
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS pletarky_odkaz TEXT NOT NULL DEFAULT '';

-- ── Zámek poptávek ────────────────────────────────────────────
-- V pořadí, v jakém tabulky bere aplikace (důvod v hlavičce a v 066).
LOCK TABLE poptavky IN SHARE ROW EXCLUSIVE MODE;

-- ── Oslovení: co už si pletařka zobrazila ─────────────────────
ALTER TABLE poptavky_pletarky ADD COLUMN IF NOT EXISTS otazky_videno_at TIMESTAMPTZ;

-- ── Dotazy a společná upřesnění ───────────────────────────────
CREATE TABLE IF NOT EXISTS poptavky_otazky (
  id                  BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id           TEXT        NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  poptavka_id         TEXT        NOT NULL REFERENCES poptavky(id) ON DELETE CASCADE,
  osloveni_id         BIGINT      REFERENCES poptavky_pletarky(id) ON DELETE CASCADE,
  externi_id          TEXT,
  text                TEXT        NOT NULL CHECK (text <> ''),
  z_uctu              BOOLEAN     NOT NULL DEFAULT FALSE,
  zapsal              INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  polozena_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  zakaznikovi_text    TEXT        NOT NULL DEFAULT '',
  zakaznikovi_at      TIMESTAMPTZ,
  zakaznikovi_poslal  INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  odpoved             TEXT        NOT NULL DEFAULT '',
  odpoved_at          TIMESTAMPTZ,
  odpovedel           INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  spolecna_id         BIGINT      REFERENCES poptavky_otazky(id) ON DELETE SET NULL,
  CONSTRAINT poptavky_otazky_odeslani_key UNIQUE (osloveni_id, externi_id),
  CONSTRAINT poptavky_otazky_odpoved_check CHECK ((odpoved_at IS NULL) = (odpoved = '')),
  CONSTRAINT poptavky_otazky_zakaznikovi_check CHECK ((zakaznikovi_at IS NULL) = (zakaznikovi_text = '')),
  CONSTRAINT poptavky_otazky_spolecna_check CHECK (osloveni_id IS NOT NULL OR odpoved_at IS NOT NULL)
);

-- ── Indexy ────────────────────────────────────────────────────
-- Dotazy poptávky (karta, detail zakázky, e-mail se zadáním); podle oslovení
-- hledá UNIQUE výš.
CREATE INDEX IF NOT EXISTS poptavky_otazky_poptavka_idx ON poptavky_otazky (poptavka_id, id);
-- Vyprázdnění vazby při smazání společného upřesnění.
CREATE INDEX IF NOT EXISTS poptavky_otazky_spolecna_idx ON poptavky_otazky (spolecna_id);

-- ── Popisy sloupců ────────────────────────────────────────────
COMMENT ON COLUMN shop_poptavky.pletarky_odkaz        IS 'Adresa zakázek pletařky na webu e-shopu pro tlačítko v e-mailech pletařkám. Prázdná = e-maily bez tlačítka.';
COMMENT ON COLUMN poptavky_pletarky.otazky_videno_at  IS 'Čas nejnovější odpovědi, kterou si pletařka v účtu zobrazila. Jen pro štítek nové odpovědi na webu, v One SEILu se neukazuje.';
COMMENT ON COLUMN poptavky_otazky.osloveni_id         IS 'Čí je dotaz. NULL = společné upřesnění pro všechny oslovené.';
COMMENT ON COLUMN poptavky_otazky.externi_id          IS 'ID odeslání z prohlížeče, patří k přesnému textu dotazu. Druhé odeslání téhož dotaz nezdvojí.';
COMMENT ON COLUMN poptavky_otazky.text                IS 'Původní znění dotazu. U společného upřesnění znění pro ostatní, bez údajů zákazníka a tazatelky.';
COMMENT ON COLUMN poptavky_otazky.z_uctu              IS 'TRUE = napsala pletařka sama v účtu e-shopu. FALSE = zapsala obsluha (třeba z e-mailu), znění se pro pletařku čistí.';
COMMENT ON COLUMN poptavky_otazky.zapsal              IS 'Kdo z obsluhy dotaz zapsal za pletařku.';
COMMENT ON COLUMN poptavky_otazky.zakaznikovi_text    IS 'Co obchod k dotazu napsal zákazníkovi. Prázdné = zákazníka se nikdo neptal.';
COMMENT ON COLUMN poptavky_otazky.odpoved_at          IS 'Kdy obsluha odpověděla, na celé milisekundy. Web vrací čas po milisekundách a podle něj se pozná nová odpověď.';
COMMENT ON COLUMN poptavky_otazky.spolecna_id         IS 'Společné upřesnění, které z odpovědi na dotaz vzniklo. NULL = odpověď dostala jen tazatelka.';
