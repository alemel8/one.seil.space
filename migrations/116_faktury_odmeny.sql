-- ============================================================
-- one.seil.space – Přijatá faktura jako doklad o odměně pletařky
-- ============================================================
-- Odměnu pletařky s IČO nese v nákladech přijatá faktura: vyúčtování, které
-- za ni vystaví SEIL, nebo faktura, kterou poslala sama. Odměna
-- (pletarky_odmeny.invoice_id) na ni dostane cizí klíč.
--
-- **Klíč je jen pojistka:** faktura, na kterou ukazuje odměna, nejde smazat
-- (ON DELETE RESTRICT). Srozumitelnou hlášku dá aplikace dřív.
--
-- **Bezpečné pro souběh se starým kontejnerem:** faktury se nemění, jejich
-- INSERT, UPDATE i smazání projdou jako dosud.
--
-- **Co zamyká:** faktury jen proti zápisu (SHARE ROW EXCLUSIVE, cíl klíče),
-- do konce migrace; čtení i zámky řádků běží dál. Klíč projde jen odměny,
-- kterých je pár. Odměny se zamknou jako první, starý kód je ale nezná, takže
-- na ně nikdo nečeká. lock_timeout jako v 066: radši ať start spadne a zkusí
-- se znovu, než aby se za migrací řadily doklady a objednávky.
--
-- Data nezapisuje. Hlídá test/migrace-116.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Faktura odměny ────────────────────────────────────────────
-- ADD CONSTRAINT IF NOT EXISTS Postgres nemá, proto blok DO. Klíč se hledá
-- u téhle tabulky, ne podle samotného jména.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'pletarky_odmeny_invoice_fkey' AND conrelid = 'pletarky_odmeny'::regclass) THEN
    ALTER TABLE pletarky_odmeny ADD CONSTRAINT pletarky_odmeny_invoice_fkey
      FOREIGN KEY (invoice_id) REFERENCES accounting_invoices (id) ON DELETE RESTRICT;
  END IF;
END $$;
