-- ============================================================
-- one.seil.space – Štítky Zásilkovny pro pletařky
-- ============================================================
-- Zakázka Dílny: příze jde pletařce (balík z objednávky, migrace 069)
-- a hotový výrobek pošle zákazníkovi pletařka. Štítek k tomu založí obsluha
-- na kartě pletařky v CRM (rozhodnutí majitele 21. 12. 2026): zásilka
-- Zásilkovny od odesílatele e-shopu (Dílna), na jméno zákazníka a výdejní
-- místo vybrané v mapě Zásilkovny, bez dobírky. PDF se jen stáhne, pletařce
-- ho pošle obsluha sama.
--
-- Řádek vzniká před voláním Zásilkovny ve stavu podava_se, ať dvojí odeslání
-- formuláře (klic) ani pád serveru během volání nezaloží zásilku bez
-- záznamu. Odmítnutí Zásilkovnou řádek smaže (zásilka nevznikla), nejistý
-- výsledek ho nechá ve stavu nejista a rozhodne člověk podle klientské
-- sekce Zásilkovny. Zrušená zásilka zůstává v historii, zahozený nejistý
-- záznam taky (stav zahozena, v seznamu skrytý): drží své číslo objednávky,
-- aby se u Zásilkovny neopakovalo.
--
-- Údaje příjemce jsou snímek: zásilka drží své údaje, i když se poptávka
-- změní či smaže (ON DELETE SET NULL). Úplné smazání profilu pletařky po
-- lhůtě smaže i její štítky (CASCADE): údaje zákazníků v nich by jinak
-- zůstaly bez karty, na které jsou vidět.
-- Do tabulek pletarky, poptavky ani shops se nesahá.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS pletarky_stitky (
  id           SERIAL PRIMARY KEY,
  public_id    TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  pletarka_id  TEXT NOT NULL REFERENCES pletarky(id) ON DELETE CASCADE,
  shop_id      INTEGER REFERENCES shops(id) ON DELETE SET NULL,
  -- Zakázka, ze které se vzal zákazník (poptávka s touto pletařkou vybranou). Bez ní ručně.
  poptavka_id  TEXT REFERENCES poptavky(id) ON DELETE SET NULL,
  -- Jednorázový klíč formuláře: druhé odeslání téhož formuláře zásilku nezdvojí.
  klic         TEXT NOT NULL UNIQUE,
  -- Číslo objednávky u Zásilkovny (number, jen písmena a číslice): číslo poptávky bez pomlčky, nebo PLET<id>.
  cislo        TEXT NOT NULL DEFAULT '',
  -- Pořadí štítku téže zakázky (1, 2, …), jen roste; přiděluje se pod zámkem poptávky.
  poradi       INTEGER CHECK (poradi > 0),
  odesilatel   TEXT NOT NULL DEFAULT '',
  jmeno        TEXT NOT NULL,
  prijmeni     TEXT NOT NULL,
  email        TEXT NOT NULL DEFAULT '',
  telefon      TEXT NOT NULL DEFAULT '',
  misto_id     TEXT NOT NULL,
  misto_nazev  TEXT NOT NULL,
  hodnota      NUMERIC(12,2) NOT NULL CHECK (hodnota > 0),
  hmotnost     NUMERIC(6,3) NOT NULL CHECK (hmotnost > 0),
  stav         TEXT NOT NULL DEFAULT 'podava_se'
               CHECK (stav IN ('podava_se', 'vytvorena', 'nejista', 'zrusena', 'zahozena')),
  packet_id    TEXT,
  barcode      TEXT,
  chyba        TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  vytvorena_at TIMESTAMPTZ,
  zrusena_at   TIMESTAMPTZ,
  zrusil       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  zahozena_at  TIMESTAMPTZ,
  zahodil      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CHECK (stav NOT IN ('vytvorena', 'zrusena') OR packet_id IS NOT NULL),
  CHECK (email <> '' OR telefon <> '')
);

CREATE INDEX IF NOT EXISTS pletarky_stitky_pletarka_idx ON pletarky_stitky (pletarka_id, created_at DESC);
CREATE INDEX IF NOT EXISTS pletarky_stitky_poptavka_idx ON pletarky_stitky (poptavka_id) WHERE poptavka_id IS NOT NULL;
-- Stejné číslo objednávky dvakrát nevznikne (prázdné jen na okamžik při založení řádku).
CREATE UNIQUE INDEX IF NOT EXISTS pletarky_stitky_cislo_uniq ON pletarky_stitky (cislo) WHERE cislo <> '';

COMMENT ON TABLE pletarky_stitky IS 'Zásilky Zásilkovny, které pletařka podává se štítkem od One SEIL (hotový výrobek zákazníkovi).';
COMMENT ON COLUMN pletarky_stitky.stav IS 'podava_se (volání Zásilkovny běží), vytvorena, nejista (odpověď nepřišla, zkontrolovat v klientské sekci), zrusena, zahozena (nejistý záznam po kontrole zahozen, v seznamu skrytý).';
COMMENT ON COLUMN pletarky_stitky.packet_id IS 'ID zásilky u Zásilkovny (jen číslice); barcode je Z…';
