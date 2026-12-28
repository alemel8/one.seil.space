-- ============================================================
-- one.seil.space – Fotky hotového kusu od pletařky (Dílna Vlněnka)
-- ============================================================
-- Pletařka před odesláním vyfotí hotový kus i s přišitým štítkem. Fotka je
-- příloha poptávky (poptavka_id) a k tomu ukazuje na oslovení, ke kterému
-- patří (osloveni_id): po výměně pletařky jsou u jedné poptávky fotky od dvou
-- a nová cizí nevidí. Ostatní přílohy mají sloupec prázdný.
--
-- **Mimo výlučný oblouk vlastníků** (CHECK attachments_jeden_vlastnik
-- z migrace 068): vlastníkem fotky zůstává poptavka_id, takže se nemění CHECK,
-- ATTACHMENT_OWNERS ani pravidla stažení v src/attachments.js.
--
-- **Když oslovení zmizí** (pletařka zruší registraci), fotka zůstane a jen
-- o vazbu přijde: doklad o tom, co zákazník dostal, patří k poptávce.
--
-- **Bezpečné pro souběh se starým kontejnerem:** přidává jen prázdný sloupec,
-- klíč a index. Stávající přílohy i INSERT starého kódu, který sloupec
-- nevyplňuje, projdou beze změny.
--
-- **Co zamyká:** attachments od prvního příkazu do konce i proti čtení
-- (ACCESS EXCLUSIVE). Sloupec bez výchozí hodnoty tabulku nepřepisuje, klíč
-- a index ji projdou každý jednou jako v 108, u tisíců řádků jde
-- o milisekundy. Druhá zamčená tabulka je cíl klíče poptavky_pletarky, jen
-- proti zápisu (SHARE ROW EXCLUSIVE), čtení i zámky řádků běží dál. Kdo do ní
-- zapsal, potom už na přílohy nesahá: rozeslání, odpověď, výběr i zrušení
-- čtou předlohy mimo transakci. Smazání profilu a poptávky si přílohy přečtou
-- dřív, než do oslovení zapíšou, takže na ně migrace počká hned na začátku, kdy
-- sama nic nedrží. V opačném pořadí tabulek by se s nimi zablokovala navzájem.
-- lock_timeout jako v 066.
--
-- Data nezapisuje. Hlídá test/migrace-113.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Vazba přílohy na oslovení ─────────────────────────────────
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS osloveni_id BIGINT;

-- ADD CONSTRAINT IF NOT EXISTS Postgres nemá, proto blok DO. Klíč se hledá
-- u téhle tabulky, ne podle samotného jména: to můžou mít i přílohy v jiném
-- schématu.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'attachments_osloveni_fkey' AND conrelid = 'attachments'::regclass) THEN
    ALTER TABLE attachments ADD CONSTRAINT attachments_osloveni_fkey
      FOREIGN KEY (osloveni_id) REFERENCES poptavky_pletarky (id) ON DELETE SET NULL;
  END IF;
END $$;

-- ── Index ─────────────────────────────────────────────────────
-- Fotky oslovení v pořadí přidání, i pro vyprázdnění vazby při jeho smazání.
CREATE INDEX IF NOT EXISTS attachments_osloveni_idx
  ON attachments (osloveni_id, sort_order) WHERE osloveni_id IS NOT NULL;

-- ── Popis sloupce ─────────────────────────────────────────────
COMMENT ON COLUMN attachments.osloveni_id IS 'Oslovení pletařky, ke kterému fotka hotového kusu patří. Vlastníkem zůstává poptavka_id, CHECK vlastníků ho nepočítá. NULL = jiná příloha, nebo oslovení zmizelo s registrací.';
