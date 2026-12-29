-- ============================================================
-- one.seil.space – export do POHODY: účtenky podle kategorie a Vyměření DPH
-- ============================================================
-- Nálezy z kontroly účetní jednotky (29. 12. 2026):
--
-- Zkratka předkontace platí v POHODĚ jen ve své agendě, cizí nahradí výchozí.
-- Palivo je v Ostatních závazcích „PHM“ a v Pokladně „10Pv“, jedna zkratka pro
-- obojí proto nestačí. Účtenka se účtuje podle kategorie:
--   { "PHM": { "zavazek": "PHM", "pokladna": "10Pv" }, … }
-- Sloupec pohoda_predkontace_repre tím ztratil význam, zůstává nepoužitý.
--
-- Vyměření DPH u faktur ze zahraničí (dva interní doklady, src/samovymereni.js)
-- umí účetní udělat průvodcem v POHODĚ. Do souboru jdou až po zapnutí, jinak by se
-- daň v přiznání počítala dvakrát.
--
-- Jen přidává sloupce do jednořádkové tabulky a vyplní nový. Hlídá test/migrace-122.test.js.

SET LOCAL lock_timeout = '2s';

ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS pohoda_predkontace_uctenek JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS pohoda_vymereni_dph BOOLEAN NOT NULL DEFAULT FALSE;

-- Zkratky, kterými účetní účtenky SEILu účtuje.
UPDATE company_settings
   SET pohoda_predkontace_uctenek = '{"PHM": {"zavazek": "PHM", "pokladna": "10Pv"}, "Stravné": {"zavazek": "REPRE"}, "Reprezentace": {"zavazek": "REPRE"}}'
 WHERE pohoda_predkontace_uctenek = '{}';
