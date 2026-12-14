-- ============================================================
-- one.seil.space – naposledy otevřené stránky
-- ============================================================
-- Rozhodnutí majitele 14. 12. 2026: rychlé odkazy na domovské stránce
-- byly pevný výčet a člověk s menšími právy v nich viděl i místa, kam
-- nesmí. Místo nich jsou dlaždice ze stránek, které člověk sám naposledy
-- otevřel (src/naposledy-otevrene.js).
--
-- **user_naposledy**: jeden řádek na člověka a stránku, otevreno = poslední
-- zobrazení. stranka je klíč z katalogu přístupů nebo odkazu menu
-- (src/access.js), například ucetnictvi.prijate-faktury. Řádků je na
-- člověka nejvýš tolik, kolik má katalog stránek, nic se nepromazává.
-- Práva se tu neukládají, domovská stránka je hlídá při čtení.
--
-- Jen nová tabulka: cizí klíč bere na users zámek jen proti zápisu,
-- čtení users (každý požadavek) neblokuje. Hlídá test/migrace-091.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS user_naposledy (
  user_id  INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stranka  TEXT        NOT NULL,
  otevreno TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, stranka)
);

COMMENT ON TABLE user_naposledy IS
  'Naposledy otevřené stránky: dlaždice rychlého přístupu na domovské stránce (src/naposledy-otevrene.js).';
COMMENT ON COLUMN user_naposledy.stranka IS
  'Klíč stránky z katalogu přístupů nebo odkazu menu (src/access.js), např. ucetnictvi.prijate-faktury.';
