-- ============================================================
-- one.seil.space – Účtenka jako doklad o odměně pletařky
-- ============================================================
-- Odměnu pletařky bez IČO nese v nákladech účtenka. Přibývá jí členění DPH pro
-- POHODU, které přijaté faktury mají od migrace 050, a odměna
-- (pletarky_odmeny.receipt_id) na ni dostane cizí klíč.
--
-- **Členění DPH** (pohoda_cleneni_dph): export do POHODY ho z dokladu už čte
-- (src/pohoda.js), jen ho účtenka neměla kde uložit. Prázdné = export se chová
-- jako dosud, takže se u stávajících účtenek nic nemění.
--
-- **Klíč je jen pojistka:** účtenka, na kterou ukazuje odměna, nejde smazat
-- (ON DELETE RESTRICT). Srozumitelnou hlášku dá aplikace dřív.
--
-- **Bezpečné pro souběh se starým kontejnerem:** sloupec má výchozí hodnotu
-- a starý INSERT i UPDATE účtenky ho nejmenuje. Účtenky se čtou i přes
-- SELECT *: připravený dotaz po přidání sloupce spadne a postgres.js ho mimo
-- transakci sám zopakuje, v transakci se účtenky takhle nečtou.
--
-- **Co zamyká:** účtenky od prvního příkazu do konce i proti čtení (ACCESS
-- EXCLUSIVE). Sloupec s konstantní výchozí hodnotou tabulku nepřepisuje a klíč
-- projde jen odměny, kterých je pár, jde o milisekundy. Odměny starý kód
-- nezná, takže se čeká jen na začátku, kdy migrace sama nic nedrží.
-- lock_timeout jako v 066: radši ať start spadne a zkusí se znovu, než aby se
-- za migrací řadilo účetnictví.
--
-- Data nezapisuje. Hlídá test/migrace-115.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Členění DPH účtenky ───────────────────────────────────────
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS pohoda_cleneni_dph TEXT NOT NULL DEFAULT '';

-- ── Účtenka odměny ────────────────────────────────────────────
-- ADD CONSTRAINT IF NOT EXISTS Postgres nemá, proto blok DO. Klíč se hledá
-- u téhle tabulky, ne podle samotného jména.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'pletarky_odmeny_receipt_fkey' AND conrelid = 'pletarky_odmeny'::regclass) THEN
    ALTER TABLE pletarky_odmeny ADD CONSTRAINT pletarky_odmeny_receipt_fkey
      FOREIGN KEY (receipt_id) REFERENCES receipts (id) ON DELETE RESTRICT;
  END IF;
END $$;

-- ── Popis sloupce ─────────────────────────────────────────────
COMMENT ON COLUMN receipts.pohoda_cleneni_dph IS 'Zkratka členění DPH z POHODY, jako u faktur (migrace 050). Prázdná = export ji neposílá. Předkontaci nese account_debit.';
