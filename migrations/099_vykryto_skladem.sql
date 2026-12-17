-- ============================================================
-- one.seil.space – Zboží skladem a vazba jen kvůli zbytku balení
-- ============================================================
-- Opravy fáze 2 po kontrole (17. 12. 2026), akce Objednat u dodavatele
-- (src/objednat-u-dodavatele.js) a stav skladu e-shopu bez skladu
-- (stavZPodminky v src/expedice.js).
--
-- **objednavky_vykryte_skladem**: 1:1 k shop_orders. Značka, že akce
-- Objednat u dodavatele nenašla nic k objednání, protože zboží je skladem:
-- plán webu Dílny bez řádků k objednání i bez zbytku balení (zdroj
-- 'plan-webu'), nebo po přepnutí sklad One SEIL (zdroj 'sklad'). Stav
-- skladu je pak Připraveno k odeslání, dokud objednávka nemá nezrušenou
-- vydanou objednávku (ta má vždy přednost). Další běh, který zjistí, že
-- objednat je co, značku smaže. Schválně ne sloupec v shop_orders:
-- objednávky vrací /api/toneracek i /api/eshop jako SELECT o.* (vzor 074).
-- Bez vlastního id: záznam s adresou to není.
--
-- **nakupni_doklady_objednavky.kody_zbytku**: neprázdné = objednávka je
-- na vydané objednávce jen kvůli zbytku balení těchto kódů řádků (velkými
-- písmeny), ne s celým zbožím. Prázdné (výchozí) = vazba jako dřív: ručně,
-- z expedice Toneráčku i ze zakládané VO. Stávající řádky dostanou '{}'
-- a chovají se beze změny.
--
-- **nakupni_doklady_objednavky.smisena** (2. kolo oprav 17. 12. 2026): jen
-- u vazby kvůli zbytku balení. TRUE = objednávka šla akcí Objednat
-- u dodavatele i do nové VO s vlastním zbožím (smíšená), zbytková vazba
-- pak platí jen s vazbou s celým zbožím na nezrušenou VO. Pozná se to
-- i po smazání vlastní rozpracované VO, které vazbu s celým zbožím vezme
-- kaskádou. FALSE (výchozí) = čistě zbytková, sleduje VO zdroje.
--
-- Jen nová tabulka a nové sloupce mimo shop_orders. Hlídá
-- test/migrace-099.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS objednavky_vykryte_skladem (
  order_id   TEXT PRIMARY KEY REFERENCES shop_orders(id) ON DELETE CASCADE,
  zdroj      TEXT NOT NULL CHECK (zdroj IN ('plan-webu', 'sklad')),
  detail     JSONB NOT NULL DEFAULT '{}',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE objednavky_vykryte_skladem IS
  'Objednat u dodavatele zjistilo, že zboží objednávky je skladem (nic k objednání). Migrace 099.';
COMMENT ON COLUMN objednavky_vykryte_skladem.zdroj IS
  'plan-webu = plán webu Dílny bez řádků k objednání a bez zbytku balení, sklad = sklad One SEIL po přepnutí.';
COMMENT ON COLUMN objednavky_vykryte_skladem.created_at IS
  'Kdy to akce zjistila naposledy (text stavu skladu).';

ALTER TABLE nakupni_doklady_objednavky ADD COLUMN IF NOT EXISTS kody_zbytku TEXT[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN nakupni_doklady_objednavky.kody_zbytku IS
  'Neprázdné = vazba jen kvůli zbytku balení těchto kódů řádků VO (velkými písmeny), jinak vazba s celým zbožím. Migrace 099.';

ALTER TABLE nakupni_doklady_objednavky ADD COLUMN IF NOT EXISTS smisena BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN nakupni_doklady_objednavky.smisena IS
  'Jen u vazby kvůli zbytku balení: objednávka šla akcí Objednat u dodavatele i do vlastní VO, vazba pak platí jen s vazbou s celým zbožím na nezrušenou VO. Migrace 099.';
