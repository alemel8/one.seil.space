-- ============================================================
-- one.seil.space – Poptávky po systémech: kdo je vyřizuje a kdo vidí všechny
-- ============================================================
-- Rozhodnutí majitele 5. 12. 2026: poptávku vyřizuje člověk z týmu
-- přiřazený k systému (e-shopu nebo webu), ze kterého přišla, jeden člověk
-- na systém. Nové poptávky systému dostane rovnou jako „Vyřizuje“, push
-- o nové poptávce jde jemu. Kdo má právo Poptávky, vidí jen poptávky svých
-- systémů a ty, které vyřizuje. Všechny vidí, kdo má v Přístupech
-- zaškrtnuté „Poptávky → Všechny systémy“ (jen správci, jednatel); push
-- dostane, jen když systém nikoho přiřazeného nemá, a u poptávek bez e-shopu.
--
-- **Do shops se nesahá**: člověk systému je v nastavení poptávek po
-- e-shopech (shop_poptavky z migrace 058), shops čte každý požadavek
-- Toneráčku. Cizí klíč na users zamkne users jen proti zápisu, čtení
-- (přihlášení, každý požadavek) běží dál; lock_timeout jako v 058.
--
-- Není čistě přidávající: vyměňuje CHECK druhů historie poptávky (nový druh
-- „vyrizuje“ pro změnu, kdo poptávku vyřizuje) a zapisuje práva. Obojí
-- hlídá test/migrace-061.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Člověk přiřazený k systému ────────────────────────────────
-- NULL = nikdo: nepřiřazené poptávky systému vidí a push o nových dostává
-- jen ten, kdo vidí všechny systémy.
ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS vyrizuje INTEGER REFERENCES users(id) ON DELETE SET NULL;

COMMENT ON COLUMN shop_poptavky.vyrizuje IS 'Kdo vyřizuje poptávky systému: dostane nové jako Vyřizuje, vidí všechny poptávky systému a dostává o nich push.';

-- Viditelnost „poptávky, které vyřizuji“ se ptá při každém otevření seznamu.
CREATE INDEX IF NOT EXISTS poptavky_vyrizuje_idx ON poptavky (vyrizuje) WHERE vyrizuje IS NOT NULL;

-- ── Historie: kdo poptávku vyřizuje ───────────────────────────
-- Změna u poptávky i hromadný převod při výměně člověka systému se zapíše
-- do historie, aby bylo vidět, kdo poptávku kdy převzal.
ALTER TABLE poptavky_udalosti DROP CONSTRAINT IF EXISTS poptavky_udalosti_druh_check;
ALTER TABLE poptavky_udalosti ADD CONSTRAINT poptavky_udalosti_druh_check
  CHECK (druh IN ('prijata', 'stav', 'nabidka', 'objednavka', 'kontakt', 'upozorneni', 'vyrizuje'));

-- ── Všechny systémy ───────────────────────────────────────────
-- Právo je jen pro správce a bez uloženého záznamu neplatí (src/access.js,
-- defaultDeny). Při nasazení ho dostanou současní aktivní správci, kteří
-- mají Poptávky, ať po nasazení nikdo z nich o poptávky nepřijde; komu
-- nepatří, tomu ho majitel odškrtne v Lidé & Kultura → Přístupy. Správce
-- s vědomě vypnutými Poptávkami ho nedostane: kdyby mu je někdo později
-- zaškrtl, viděl by potichu všechny systémy. Uložený záznam se nepřepisuje.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT u.id, 'ucetnictvi.poptavky-vse', TRUE, NOW() FROM users u
 WHERE u.is_admin AND u.is_active
   AND NOT EXISTS (SELECT 1 FROM user_access a
                    WHERE a.user_id = u.id AND a.access_key = 'ucetnictvi.poptavky' AND NOT a.allowed)
ON CONFLICT (user_id, access_key) DO NOTHING;
