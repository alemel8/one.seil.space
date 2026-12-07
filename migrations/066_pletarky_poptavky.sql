-- ============================================================
-- one.seil.space – Poptávky pletařkám (Dílna Vlněnka, etapa 2)
-- ============================================================
-- Poptávka „Upleteme za vás“ z e-shopu Dílny se rozešle spolupracujícím
-- pletařkám (CRM → Pletařky, migrace 065), každé vlastním e-mailem se
-- zadáním bez údajů zákazníka. Pletařky odpoví cenou za práci a termínem,
-- nebo odmítnou, a obsluha jednu vybere. Jádro je src/pletarky-rozeslani.js.
--
-- **Oslovení** (poptavky_pletarky) je jeden řádek na poptávku a pletařku:
-- stav, odpověď (cena za práci, termín, zpráva) a časy. Vybraná pletařka je
-- řádek ve stavu vybrana, nejvýš jeden na poptávku (částečný UNIQUE).
-- Relace účetnictví z něj později vezme příjemce balíku s přízí.
--
-- **Příznaky rozeslání** (poptavky_rozeslani) jsou v malé tabulce 1:1
-- k poptávce: rozeslat (automatika), predloha_pletarkam (poptávka odeslaná
-- s novým textem formuláře a zásad, předloha smí všem osloveným)
-- a rozeslano_at. Řádek zakládá založení poptávky z API e-shopu, u starších
-- poptávek až tlačítko Rozeslat pletařkám.
--
-- **Bezpečné pro souběh se starým kontejnerem:** při nasazení chvíli běží
-- kód etapy 1 vedle nového. Do tabulky poptávek nepřibude žádný sloupec, na
-- tabulky e-shopů a objednávek se nesahá a nové tabulky starý kód nečte.
-- Nastavení poptávek po e-shopech čte jen vyjmenovanými sloupci, takže mu
-- nový sloupec přepínače nevadí. CHECK druhů historie se jen rozšiřuje
-- výměnou pod stejným jménem o druh „pletarky“; starý kód píše jen
-- dosavadní druhy.
--
-- **Co zamyká:** přidání sloupce s konstantní výchozí hodnotou zamkne
-- nastavení poptávek jen na okamžik (tabulka se nepřepisuje). Hned potom se
-- poptávky zamknou proti zápisu (SHARE ROW EXCLUSIVE, stejný zámek, jaký by
-- si později vzaly cizí klíče nových tabulek), a to dřív, než výměna CHECK
-- zamkne historii poptávek na dobu kontroly existujících řádků. Tabulky se
-- tak berou v pořadí, v jakém je bere aplikace (nastavení poptávek →
-- poptávky → historie): starý kontejner, který právě zapsal poptávku a jde
-- zapsat událost historie, jinak s migrací uvázl navzájem (deadlock místo
-- chyby startu, obětí mohl být i jeho zápis). Cizí klíče nových tabulek
-- zamknou ještě pletařky a uživatele. Všechno jen proti zápisu do konce
-- migrace, čtení (přihlášení, seznamy) běží dál. lock_timeout jako v 058:
-- radši ať start spadne a zkusí se znovu, než aby se za migrací řadily
-- zápisy poptávek a přihlášení.
--
-- Není čistě přidávající: vyměňuje CHECK poptavky_udalosti_druh_check. Data
-- nezapisuje. Hlídá test/migrace-066.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Přepínač automatiky ───────────────────────────────────────
-- Nastavení → Eshopy → detail → Poptávky: „Automaticky rozesílat poptávky
-- pletařkám“. Výchozí vypnutý, zapíná ho majitel.
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS pletarky_automaticky BOOLEAN NOT NULL DEFAULT FALSE;

-- ── Zámek poptávek ────────────────────────────────────────────
-- Poptávky proti zápisu hned tady, v pořadí, v jakém tabulky bere aplikace
-- (nastavení poptávek → poptávky → historie). Cizí klíče nových tabulek si
-- stejný zámek vezmou tak jako tak; až po výměně CHECK by se migrace se
-- starým kontejnerem, který právě zapsal poptávku a jde zapsat událost
-- historie, zablokovaly navzájem. Ne dřív než přepínač: založení poptávky
-- čte nastavení poptávek dřív, než poptávku zapíše.
LOCK TABLE poptavky IN SHARE ROW EXCLUSIVE MODE;

-- ── Historie: rozeslání a odpovědi pletařek ───────────────────
-- Událost nese v detail jen id pletařek a počty, jména se doplní při
-- vykreslení (po zrušení registrace „pletařka zrušila registraci“).
ALTER TABLE poptavky_udalosti DROP CONSTRAINT IF EXISTS poptavky_udalosti_druh_check;
ALTER TABLE poptavky_udalosti ADD CONSTRAINT poptavky_udalosti_druh_check
  CHECK (druh IN ('prijata', 'stav', 'nabidka', 'objednavka', 'kontakt', 'upozorneni', 'vyrizuje', 'pletarky'));

-- ── Příznaky rozeslání (1:1 k poptávce) ───────────────────────
CREATE TABLE IF NOT EXISTS poptavky_rozeslani (
  poptavka_id         TEXT PRIMARY KEY REFERENCES poptavky(id) ON DELETE CASCADE,
  rozeslat            BOOLEAN NOT NULL DEFAULT FALSE,
  predloha_pletarkam  BOOLEAN NOT NULL DEFAULT FALSE,
  rozeslano_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── Oslovení pletařek ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS poptavky_pletarky (
  id                 BIGSERIAL PRIMARY KEY,
  poptavka_id        TEXT NOT NULL REFERENCES poptavky(id) ON DELETE CASCADE,
  pletarka_id        TEXT NOT NULL REFERENCES pletarky(id) ON DELETE CASCADE,
  stav               TEXT NOT NULL DEFAULT 'odeslano'
                     CHECK (stav IN ('odeslano', 'chyba', 'nabidla', 'odmitla', 'vybrana', 'nevybrana', 'zrusena')),
  cena_prace         INTEGER CHECK (cena_prace > 0),
  termin             DATE,
  zprava             TEXT NOT NULL DEFAULT '',
  predloha_odeslana  BOOLEAN NOT NULL DEFAULT FALSE,
  odeslano_at        TIMESTAMPTZ,
  odpoved_at         TIMESTAMPTZ,
  rozhodnuto_at      TIMESTAMPTZ,
  zapsal             INTEGER REFERENCES users(id) ON DELETE SET NULL,
  chyba              TEXT NOT NULL DEFAULT '',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT poptavky_pletarky_osloveni_key UNIQUE (poptavka_id, pletarka_id)
);

-- ── Indexy ────────────────────────────────────────────────────
-- Vybraná pletařka je nejvýš jedna na poptávku.
CREATE UNIQUE INDEX IF NOT EXISTS poptavky_pletarky_vybrana_idx
  ON poptavky_pletarky (poptavka_id) WHERE stav = 'vybrana';
-- Zakázky pletařky (administrace v e-shopu, historie v CRM, změna stavu pletařky).
CREATE INDEX IF NOT EXISTS poptavky_pletarky_pletarka_idx
  ON poptavky_pletarky (pletarka_id, stav);
-- Plánovač se každých 5 minut ptá jen po nerozeslaných s automatikou.
CREATE INDEX IF NOT EXISTS poptavky_rozeslani_cekajici_idx
  ON poptavky_rozeslani (created_at) WHERE rozeslat AND rozeslano_at IS NULL;

-- ── Popisy sloupců ────────────────────────────────────────────
COMMENT ON COLUMN shop_poptavky.pletarky_automaticky    IS 'Nová poptávka z API e-shopu (s výrobními kroky) se sama rozešle spolupracujícím pletařkám, od 8 do 20 h pražského času.';
COMMENT ON COLUMN poptavky_rozeslani.rozeslat           IS 'Rozešle automatika (přepínač e-shopu byl při přijetí zapnutý). FALSE = jen tlačítkem Rozeslat pletařkám.';
COMMENT ON COLUMN poptavky_rozeslani.predloha_pletarkam IS 'Poptávka odeslaná s novým textem formuláře a zásad (predlohaPletarkam z e-shopu): předloha smí všem osloveným, jinak až vybrané.';
COMMENT ON COLUMN poptavky_rozeslani.rozeslano_at       IS 'Kdy průchod rozeslání doběhl (i když nikdo nesplňoval podmínky). Automatika pak poptávku znovu nebere.';
COMMENT ON COLUMN poptavky_pletarky.stav                IS 'odeslano → nabidla/odmitla (odpověď) → vybrana/nevybrana (výběr obsluhy). chyba = e-mail neodešel. zrusena = poptávka zrušená nebo hotová bez vybrané pletařky, nebo pletařka už nespolupracuje. Tlačítko Rozeslat pletařkám ji po návratu poptávky do práce může oslovit znovu (zrusena → odeslano).';
COMMENT ON COLUMN poptavky_pletarky.cena_prace          IS 'Cena za práci v celých korunách, jak ji pletařka nabídla (bez příze).';
COMMENT ON COLUMN poptavky_pletarky.predloha_odeslana   IS 'Pletařka dostala předlohu celou v příloze e-mailu (přeuložený obrázek).';
COMMENT ON COLUMN poptavky_pletarky.zapsal              IS 'Kdo z obsluhy zapsal odpověď za pletařku. NULL = odpověděla sama (API e-shopu), nebo zatím neodpověděla.';
COMMENT ON COLUMN poptavky_pletarky.chyba               IS 'Proč e-mail neodešel, bez osobních údajů.';
