-- ============================================================
-- one.seil.space – Nastavení práce pletařek po e-shopech
-- ============================================================
-- Pět hodnot k zakázkám pletařek v Nastavení → Eshopy → detail → Poptávky.
-- Platí jen u e-shopu s výrobními kroky (vyrobni_kroky), jinde se nečtou.
--
-- - prirazka_prace: o kolik procent je doporučená cena práce v nabídce
--   zákazníkovi vyšší než cena pletařky s DPH;
-- - zakazek_bez_ico: kolik zakázek za 12 měsíců smí mít pletařka bez IČO
--   (bod 13.1 podmínek). Obsluhu jen varuje, výběr neblokuje;
-- - podminky_odkaz: adresa podmínek spolupráce na webu e-shopu. Bez ní
--   závazné potvrzení neodejde, nemá na co odkázat;
-- - nabidka_priloha: adresa PDF, které jde zákazníkovi s nabídkou na míru;
-- - stitek_v_emailu: podací štítek pošle One SEIL pletařce v příloze e-mailu.
--
-- Prázdné odkazy a výchozí čísla znamenají chování jako dosud.
--
-- **Bezpečné pro souběh se starým kontejnerem:** jen přidává sloupce
-- s výchozí hodnotou. Starý kód čte i zapisuje nastavení vyjmenovanými sloupci.
--
-- **Co zamyká:** jen shop_poptavky, od prvního příkazu do konce i proti čtení
-- (ACCESS EXCLUSIVE). Sloupce s konstantní výchozí hodnotou tabulku nepřepisují
-- a CHECK projde jeden řádek na e-shop. Čeká se jen na začátku, kdy migrace
-- sama nic nedrží: založení poptávky nebo uložení nastavení, které tabulku už
-- čte, doběhne, i když potom sahá na poptávky. lock_timeout jako v 066: radši
-- ať start spadne a zkusí se znovu, než aby se za migrací řadily poptávky.
--
-- Data nezapisuje. Hlídá test/migrace-110.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Cena práce a limit bez IČO ────────────────────────────────
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS prirazka_prace  INTEGER NOT NULL DEFAULT 0 CHECK (prirazka_prace BETWEEN 0 AND 500);
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS zakazek_bez_ico INTEGER NOT NULL DEFAULT 2 CHECK (zakazek_bez_ico BETWEEN 0 AND 50);

-- ── Odkazy a štítek v e-mailu ─────────────────────────────────
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS podminky_odkaz  TEXT    NOT NULL DEFAULT '';
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS nabidka_priloha TEXT    NOT NULL DEFAULT '';
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS stitek_v_emailu BOOLEAN NOT NULL DEFAULT TRUE;

-- ── Popisy sloupců ────────────────────────────────────────────
COMMENT ON COLUMN shop_poptavky.prirazka_prace  IS 'Přirážka k ceně práce pletařky v procentech, z ní je doporučená cena v nabídce zákazníkovi. Uložené ceny nemění.';
COMMENT ON COLUMN shop_poptavky.zakazek_bez_ico IS 'Nejvíc zakázek pletařky bez IČO za 12 měsíců. Jen varuje. Totéž číslo je v podmínkách spolupráce a na webu.';
COMMENT ON COLUMN shop_poptavky.podminky_odkaz  IS 'Adresa podmínek spolupráce na webu e-shopu. Prázdná = závazná potvrzení pletařkám neodcházejí.';
COMMENT ON COLUMN shop_poptavky.nabidka_priloha IS 'Adresa PDF s obchodními podmínkami, které jde s nabídkou zakázky na míru. Prázdná = nabídka bez přílohy.';
COMMENT ON COLUMN shop_poptavky.stitek_v_emailu IS 'Podací štítek k hotovému kusu jde pletařce v příloze e-mailu. FALSE = dostane jen číslo zásilky.';
