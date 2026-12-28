-- ============================================================
-- one.seil.space – Práce pletařek (Dílna Vlněnka)
-- ============================================================
-- Pletařka si v účtu e-shopu ukládá, co už upletla: název, druh, rok, popis
-- a fotky. Vidí je jen obsluha u pletařky a při výběru, komu zakázku dát;
-- na web ani k zákazníkovi nejdou. Jádro je src/pletarky-reference.js.
--
-- **Práce** (pletarky_reference) patří k profilu (pletarka_id) a mizí s ním.
-- Její fotky jsou přílohy, vazbu na práci jim přidá migrace 108.
--
-- **Zakázka** (osloveni_id) je nepovinná a k jedné zakázce jde nejvýš jedna
-- práce. Když zakázka zmizí, práce zůstane a jen o vazbu přijde.
--
-- **Bezpečné pro souběh se starým kontejnerem:** jen zakládá tabulku, kterou
-- starý kód nezná. Stávající tabulky se nemění.
--
-- **Co zamyká:** pletařky (EXCLUSIVE) a cizím klíčem oslovení, obojí proti
-- zápisu do konce migrace, čtení běží dál. Zámek pletařek stojí před cizími
-- klíči schválně: počká na rozjeté smazání nebo změnu profilu (všechny
-- začínají zámkem řádku v pletarky) i na rozesílání poptávky, které profil
-- drží, než odejde e-mail, a další nepustí. S mírnějším zámkem, jaký by si
-- vzaly samy cizí klíče, by se migrace mohla zablokovat navzájem se smazáním
-- vyřazené pletařky: to píše do poptavky_pletarky a potom znovu do pletarky.
-- lock_timeout jako v 066: radši ať start spadne a zkusí se znovu, než aby se
-- za migrací řadily zápisy.
--
-- **Proč ne v jednom souboru s 108:** migrace je jedna transakce a zámek drží
-- do konce. Kdyby držela pletařky i přílohy, v jednom pořadí by uvázla
-- s registrací s fotkou (zapíše pletařku, potom přílohu), v druhém s nahráním
-- ukázky obsluhou (starý kód vloží přílohu a čeká na klíč do pletařek).
--
-- Data nezapisuje. Hlídá test/migrace-107.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Zámek pletařek ────────────────────────────────────────────
-- Dřív než cizí klíče nové tabulky (důvod v hlavičce).
LOCK TABLE pletarky IN EXCLUSIVE MODE;

-- ── Práce ─────────────────────────────────────────────────────
-- Práce pletařky hledá UNIQUE (pletarka_id, externi_id), práci k zakázce
-- UNIQUE (osloveni_id). UNIQUE (id, pletarka_id) je cíl složeného klíče
-- z příloh (migrace 108): fotka nemůže patřit k práci jiné pletařky.
CREATE TABLE IF NOT EXISTS pletarky_reference (
  id           BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id    TEXT        NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  pletarka_id  TEXT        NOT NULL REFERENCES pletarky(id) ON DELETE CASCADE,
  osloveni_id  BIGINT      REFERENCES poptavky_pletarky(id) ON DELETE SET NULL,
  externi_id   TEXT        NOT NULL,
  nazev        TEXT        NOT NULL CHECK (nazev <> ''),
  druh         TEXT        NOT NULL,
  rok          SMALLINT,
  popis        TEXT        NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  modified_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pletarky_reference_odeslani_key UNIQUE (pletarka_id, externi_id),
  CONSTRAINT pletarky_reference_osloveni_key UNIQUE (osloveni_id),
  CONSTRAINT pletarky_reference_pletarka_key UNIQUE (id, pletarka_id)
);

-- ── Popisy sloupců ────────────────────────────────────────────
COMMENT ON COLUMN pletarky_reference.public_id    IS 'ID práce v API e-shopu a v adresách One SEIL.';
COMMENT ON COLUMN pletarky_reference.osloveni_id  IS 'Zakázka, ze které práce vznikla: vybrané oslovení téhle pletařky. Zapisuje se jen při založení. NULL = práce bez zakázky, nebo zakázka mezitím zmizela.';
COMMENT ON COLUMN pletarky_reference.externi_id   IS 'ID odeslání z prohlížeče. Druhé odeslání práci nezdvojí, jen přepíše text tím, co přišlo.';
COMMENT ON COLUMN pletarky_reference.nazev        IS 'Text pletařky. Do logu, historie ani upozornění nepatří, stejně jako popis.';
COMMENT ON COLUMN pletarky_reference.druh         IS 'Kód z DRUHY_PRACE v src/pletarky-reference.js: dovednosti pletařky, nebo jine. Hlídá ho aplikace.';
COMMENT ON COLUMN pletarky_reference.rok          IS 'Rok, ze kterého práce je. NULL = nevyplněný.';
COMMENT ON COLUMN pletarky_reference.modified_at  IS 'Poslední změna textu. Přidání ani smazání fotky ho nemění.';
