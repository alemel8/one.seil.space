-- ============================================================
-- one.seil.space – Hromadné mazání faktur jen pro jednatele
-- ============================================================
-- Rozhodnutí majitele 5. 12. 2026: vybrané faktury v seznamu Vydaných
-- a Přijatých faktur smí najednou smazat jen jednatel. Práva jsou podpráva
-- v src/access.js (jen správci, bez uloženého záznamu neplatí). Tady je při
-- nasazení dostane aktivní správce, který má v Lidé & Kultura aktivní úvazek
-- Jednatel nebo pozici CEO či jednatel. Komu dalšímu patří, tomu je majitel
-- zaškrtne v Lidé & Kultura → Přístupy. Správce s vědomě vypnutým seznamem
-- je nedostane a uložený záznam se nepřepisuje.

SET LOCAL lock_timeout = '2s';

INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT u.id, k.pravo, TRUE, NOW()
  FROM users u
 CROSS JOIN (VALUES ('ucetnictvi.vydane-faktury-mazani', 'ucetnictvi.vydane-faktury'),
                    ('ucetnictvi.prijate-faktury-mazani', 'ucetnictvi.prijate-faktury')) AS k (pravo, seznam)
 WHERE u.is_admin AND u.is_active
   AND EXISTS (SELECT 1 FROM hr_employments e
                WHERE e.user_id = u.id AND e.active
                  AND (e.ended_on IS NULL OR e.ended_on >= CURRENT_DATE)
                  AND (e.kind = 'jednatel' OR e.position ~* '(\mceo\M|jednatel)'))
   AND NOT EXISTS (SELECT 1 FROM user_access a
                    WHERE a.user_id = u.id AND a.access_key = k.seznam AND NOT a.allowed)
ON CONFLICT (user_id, access_key) DO NOTHING;
