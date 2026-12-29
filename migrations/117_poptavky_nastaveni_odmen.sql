-- ============================================================
-- one.seil.space – Nastavení odměn pletařkám po e-shopech
-- ============================================================
-- Čtyři hodnoty k odměnám v Nastavení → Eshopy → detail → Poptávky. Platí jen
-- u e-shopu s výrobními kroky (vyrobni_kroky), jinde se nečtou.
--
-- - penezenka_odkaz: adresa Peněženky v účtu na webu, pro tlačítka v e-mailech.
--   Zároveň vypínač: dokud je prázdná, e-maily o Peněžence nemluví a neodchází
--   výzva k údajům ani připomínky odměn;
-- - faktury_email: kam má pletařka posílat vlastní fakturu. Prázdný = adresa
--   pro odpovědi e-shopu;
-- - odmeny_predkontace, odmeny_cleneni_dph: zkratky pro POHODU, které dostane
--   doklad o odměně. Prázdné = jako ostatní doklady.
--
-- Prázdné hodnoty znamenají chování jako dosud.
--
-- **Bezpečné pro souběh se starým kontejnerem:** jen přidává sloupce
-- s výchozí hodnotou. Starý kód čte i zapisuje nastavení vyjmenovanými sloupci.
--
-- **Co zamyká:** jen shop_poptavky, od prvního příkazu do konce i proti čtení
-- (ACCESS EXCLUSIVE). Sloupce s konstantní výchozí hodnotou tabulku
-- nepřepisují. Čeká se jen na začátku, kdy migrace sama nic nedrží, stejně jako
-- u 110. lock_timeout jako v 066: radši ať start spadne a zkusí se znovu, než
-- aby se za migrací řadily poptávky.
--
-- Data nezapisuje. Hlídá test/migrace-117.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Peněženka a faktury ───────────────────────────────────────
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS penezenka_odkaz    TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS faktury_email      TEXT NOT NULL DEFAULT '';

-- ── Zkratky pro POHODU ────────────────────────────────────────
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS odmeny_predkontace TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS odmeny_cleneni_dph TEXT NOT NULL DEFAULT '';

-- ── Popisy sloupců ────────────────────────────────────────────
COMMENT ON COLUMN shop_poptavky.penezenka_odkaz    IS 'Adresa Peněženky v účtu pletařky na webu. Prázdná = e-maily o Peněžence nemluví, výzva k údajům ani připomínky odměn neodchází.';
COMMENT ON COLUMN shop_poptavky.faktury_email      IS 'Kam má pletařka posílat vlastní fakturu. Prázdný = adresa pro odpovědi e-shopu.';
COMMENT ON COLUMN shop_poptavky.odmeny_predkontace IS 'Zkratka předkontace v POHODĚ pro doklady o odměně. Prázdná = jako ostatní doklady. Vystavené doklady nemění.';
COMMENT ON COLUMN shop_poptavky.odmeny_cleneni_dph IS 'Zkratka členění DPH v POHODĚ pro doklady o odměně. Prázdná = jako ostatní doklady. Vystavené doklady nemění.';
