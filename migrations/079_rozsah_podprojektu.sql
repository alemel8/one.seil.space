-- ============================================================
-- one.seil.space – Přístupy: rozsah podprojektů na člověka
-- ============================================================
-- Rozhodnutí majitele 12. 12. 2026: přístup se přiděluje po podprojektech
-- (Projekty → projekt → Podprojekty), ne po e-shopech. Kdo je omezený
-- (users.jen_vybrane_eshopy z migrace 078), vidí v Projektech jen vybrané
-- podprojekty a v ostatních modulech (Účetnictví, CRM, Marketing, Obchod,
-- domovská stránka, hledání) data e-shopů, které jsou k nim připojené
-- (project_items.shop_id). E-shop se už nevybírá zvlášť, plyne
-- z podprojektu. Správce (users.is_admin) vidí vždy všechno.
--
-- **user_podprojekty**: vybrané podprojekty. Řádky se drží i u neomezeného
-- člověka, aby po zapnutí omezení platil výběr z matice.
--
-- **Převod z user_eshopy**: každý vybraný e-shop se převede na všechny
-- podprojekty s tím e-shopem. E-shop bez podprojektu se nepřevede: člověk
-- ho přestane vidět, dokud podprojekt nevznikne a nezaškrtne se mu
-- (bezpečný směr, omezení se tím nikomu neotevře). Tabulka user_eshopy
-- zůstává kvůli návratu na předchozí verzi kódu; nový kód ji nečte ani
-- nezapisuje.
--
-- users.jen_vybrane_eshopy se nepřejmenovává: starý kontejner ho čte při
-- každém požadavku až do přepnutí na nový. Mění se jen popis.
--
-- Pořadí kvůli zámkům (celá migrace je jedna transakce, src/migrate.js):
-- nová tabulka s cizími klíči bere na users a project_items zámek jen proti
-- zápisu, převod jen čte. Hlídá test/migrace-079.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS user_podprojekty (
  user_id         INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_item_id TEXT        NOT NULL REFERENCES project_items(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, project_item_id)
);

-- Kdo vidí podprojekt (detail podprojektu) a kaskáda se smazáním podprojektu.
CREATE INDEX IF NOT EXISTS user_podprojekty_item_idx ON user_podprojekty (project_item_id);

INSERT INTO user_podprojekty (user_id, project_item_id)
SELECT e.user_id, pi.id
  FROM user_eshopy e
  JOIN project_items pi ON pi.shop_id = e.shop_id
ON CONFLICT DO NOTHING;

COMMENT ON TABLE user_podprojekty IS
  'Podprojekty, které člověk vidí, když má users.jen_vybrane_eshopy (Lidé & Kultura → Přístupy). Data e-shopů plynou z project_items.shop_id.';

COMMENT ON TABLE user_eshopy IS
  'Nepoužívá se od migrace 079 (výběr převeden do user_podprojekty). Zůstává kvůli návratu na předchozí verzi kódu.';

COMMENT ON COLUMN users.jen_vybrane_eshopy IS
  'TRUE = vidí jen podprojekty z user_podprojekty a data jejich e-shopů (žádné záznamy bez e-shopu). FALSE = všechno, co mu dovolí přístupová matice. Správce (is_admin) je vždy bez omezení.';
