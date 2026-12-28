-- ============================================================
-- one.seil.space – Fotky prací pletařek (Dílna Vlněnka)
-- ============================================================
-- Fotka práce (tabulka pletarky_reference z migrace 107) je příloha: patří
-- pletařce (pletarka_id) jako ukázka práce a k tomu ukazuje na práci
-- (pletarka_reference_id). Ukázky nahrané při registraci nebo obsluhou mají
-- sloupec prázdný.
--
-- **Mimo výlučný oblouk vlastníků** (CHECK attachments_jeden_vlastnik
-- z migrace 068): vlastníkem fotky zůstává pletarka_id, takže se nemění CHECK,
-- ATTACHMENT_OWNERS ani pravidla stažení v src/attachments.js.
--
-- **Složený klíč** (pletarka_reference_id, pletarka_id) zaručí, že fotka
-- nepatří k práci jiné pletařky. S prázdným sloupcem se nekontroluje.
-- Smazání práce vezme řádky fotek s sebou, soubory z disku maže aplikace.
--
-- **Bezpečné pro souběh se starým kontejnerem:** přidává jen prázdný sloupec,
-- klíč a index. Stávající přílohy i INSERT starého kódu, který sloupec
-- nevyplňuje, projdou beze změny.
--
-- **Co zamyká:** attachments od prvního příkazu do konce i proti čtení
-- (ACCESS EXCLUSIVE). Sloupec bez výchozí hodnoty tabulku nepřepisuje, klíč
-- a index ji projdou každý jednou (jako CHECK v 068), u tisíců řádků jde
-- o milisekundy. NOT VALID a hned VALIDATE by nic nezkrátilo a CREATE INDEX
-- CONCURRENTLY v transakci nejde. Druhá zamčená tabulka je pletarky_reference
-- (cíl klíče): starý kód na ni sáhne jen kaskádou při smazání profilu nebo
-- poptávky a obojí si předtím čte attachments, takže na ně migrace počká hned
-- na začátku, kdy sama nic nedrží. Proč není v jednom souboru se 107, je
-- v její hlavičce. lock_timeout jako v 066.
--
-- Data nezapisuje. Hlídá test/migrace-108.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Vazba přílohy na práci ────────────────────────────────────
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS pletarka_reference_id BIGINT;

-- ADD CONSTRAINT IF NOT EXISTS Postgres nemá, proto blok DO. Klíč se hledá
-- u téhle tabulky, ne podle samotného jména: to můžou mít i přílohy v jiném
-- schématu.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'attachments_pletarka_reference_fkey' AND conrelid = 'attachments'::regclass) THEN
    ALTER TABLE attachments ADD CONSTRAINT attachments_pletarka_reference_fkey
      FOREIGN KEY (pletarka_reference_id, pletarka_id)
      REFERENCES pletarky_reference (id, pletarka_id) ON DELETE CASCADE;
  END IF;
END $$;

-- ── Index ─────────────────────────────────────────────────────
-- Fotky práce v pořadí přidání, i pro kaskádu při smazání práce.
CREATE INDEX IF NOT EXISTS attachments_pletarka_reference_idx
  ON attachments (pletarka_reference_id, sort_order) WHERE pletarka_reference_id IS NOT NULL;

-- ── Popis sloupce ─────────────────────────────────────────────
COMMENT ON COLUMN attachments.pletarka_reference_id IS 'Práce pletařky, ke které fotka patří. Vlastníkem zůstává pletarka_id, CHECK vlastníků ho nepočítá. NULL = ukázka práce nebo jiná příloha.';
