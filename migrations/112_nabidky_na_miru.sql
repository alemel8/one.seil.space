-- ============================================================
-- one.seil.space – Vydané nabídky: zboží na míru a termín dodání
-- ============================================================
-- **na_miru**: schválená nabídka je zakázka na míru (kus plete vybraná
-- pletařka nebo je v ní řádek PRACE). Zapisuje se při schválení a dál se řídí
-- jen podle něj odstoupení od smlouvy, dobírka i balík zákazníkovi. Pravidlo je
-- jeNaMiru() v src/na-miru.js, UPDATE níž má tutéž podmínku a platí jen
-- u e-shopu s výrobními kroky.
--
-- **dodani_do**: do kdy zákazníkovi slibujeme hotový kus. Prázdné = v nabídce
-- termín není.
--
-- **Bezpečné pro souběh se starým kontejnerem:** jen přidává sloupce, starý
-- INSERT i UPDATE nabídky projdou. Čte ji ale i přes SELECT * (zamkniNabidky
-- a nabidkaDetail v src/nabidky.js): na každém spojení, které měl připravené,
-- mu první takový dotaz po migraci skončí chybou „cached plan must not change
-- result type“ (jev popsaný v src/poptavky.js). Akce v transakci se tím celá
-- vrátí, a to klidně víckrát po sobě, jednou na každém z až 10 spojení. Detail
-- nabídky postgres.js zopakuje sám, při víc dotazech naráz ale může selhat
-- i on. Nasazovat proto, když nikdo nepracuje s nabídkami a poptávkami.
-- Nabídku, kterou starý kontejner schválí až po migraci, doplní tentýž UPDATE
-- spuštěný ještě jednou hned po nasazení, dřív než obsluha vybere další
-- pletařku: výjimku pro objednávku, jejíž balík už odešel (oznacNaMiru()
-- v src/pletarky-zakazky.js), nezná. Hotové řádky nechá být.
--
-- **Co zamyká:** jen nabidky, od prvního příkazu do konce i proti čtení
-- (ACCESS EXCLUSIVE). Sloupce tabulku nepřepisují, doplnění projde schválené
-- nabídky. Poptávky, nastavení, oslovení a řádky nabídek se jen čtou (ACCESS
-- SHARE), to nečeká na ničí zámek řádku. Čeká se tedy jen na začátku, kdy
-- migrace sama nic nedrží: schválení, které drží poptávku a nabídky, doběhne.
-- lock_timeout jako v 066: radši ať start spadne a zkusí se znovu, než aby se
-- za migrací řadila schválení a platby.
--
-- Hlídá test/migrace-112.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Sloupce ───────────────────────────────────────────────────
ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS na_miru   BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS dodani_do DATE;

-- ── Doplnění schválených nabídek ──────────────────────────────
-- Hned po nasazení zopakovat stejným příkazem (důvod v hlavičce).
UPDATE nabidky n SET na_miru = TRUE
  FROM poptavky q
  JOIN shop_poptavky sp ON sp.shop_id = q.shop_id
 WHERE q.id = n.poptavka_id AND sp.vyrobni_kroky AND n.stav = 'schvalena' AND NOT n.na_miru
   AND (EXISTS (SELECT 1 FROM poptavky_pletarky o WHERE o.poptavka_id = n.poptavka_id AND o.stav = 'vybrana')
        OR EXISTS (SELECT 1 FROM nabidky_polozky r WHERE r.nabidka_id = n.id AND upper(btrim(r.sku)) = 'PRACE'));

-- ── Popisy sloupců ────────────────────────────────────────────
COMMENT ON COLUMN nabidky.na_miru   IS 'Zakázka na míru, zapisuje se při schválení (jeNaMiru v src/na-miru.js). Jen u e-shopu s výrobními kroky poptávek, jinde vždy FALSE.';
COMMENT ON COLUMN nabidky.dodani_do IS 'Do kdy zákazníkovi dodáme hotový kus. NULL = nabídka termín neuvádí.';
