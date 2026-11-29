-- Fakturační podklady se přestěhovaly z Lidé & Kultura do Účetnictví a jmenují
-- se Vydané objednávky. Tabulky zůstávají (hr_work_reports a spol.), mění se
-- jen klíč v přístupové matici: lide.podklady → ucetnictvi.vydane-objednavky.
--
-- Uložené zaškrtnutí musí přejít na nový klíč. Chybějící řádek znamená „vidí“
-- (src/access.js), takže komu správce podklady vědomě odebral, ten by je po
-- nasazení bez téhle migrace zase viděl.

INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'ucetnictvi.vydane-objednavky', allowed, updated_at
  FROM user_access
 WHERE access_key = 'lide.podklady'
ON CONFLICT (user_id, access_key) DO NOTHING;

DELETE FROM user_access WHERE access_key = 'lide.podklady';
