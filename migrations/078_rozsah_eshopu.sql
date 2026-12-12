-- ============================================================
-- one.seil.space – Přístupy: rozsah e-shopů na člověka
-- ============================================================
-- Rozhodnutí majitele 12. 12. 2026: kromě toho, který modul kdo vidí
-- (přístupová matice), jde u člověka nastavit i to, data kterých e-shopů
-- v modulech uvidí. Jedno nastavení na člověka platí v Účetnictví, CRM,
-- Marketingu, Obchodu i na domovské stránce. Kdo je omezený, nevidí ani
-- záznamy bez e-shopu (faktury SEILu, banku, účtenky, firmy bez objednávky
-- nebo faktury jeho e-shopu). První: Ondřej Šindel jen Osami.
--
-- **users.jen_vybrane_eshopy**: FALSE = vidí všechny e-shopy i záznamy bez
-- e-shopu (stav všech před nasazením, nic se jim nemění). TRUE = jen
-- e-shopy z user_eshopy; bez jediného řádku tam nevidí žádná data e-shopů.
-- Vlajka je výslovná schválně: kdyby omezení plynulo z neprázdného
-- seznamu, odškrtnutí posledního e-shopu by člověku otevřelo všechno.
--
-- **user_eshopy**: vybrané e-shopy. Řádky se drží i u neomezeného člověka,
-- aby po zapnutí omezení platil výběr z matice.
--
-- **accounting_invoices.shop_id** existuje od migrace 001, plnily ho jen
-- vydané doklady e-shopů. Od téhle změny ho nese i přijatá faktura
-- (faktura dodavatele pro e-shop), jinak by ji omezený člověk neviděl.
-- Sloupec ani data se nemění, jen popis.
--
-- Pořadí kvůli zámkům (celá migrace je jedna transakce, src/migrate.js):
-- nová tabulka s cizími klíči bere na users a shops zámek jen proti zápisu,
-- ALTER TABLE users (čte ho každý požadavek) až nakonec, s konstantní
-- výchozí hodnotou jen v katalogu. Hlídá test/migrace-078.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS user_eshopy (
  user_id    INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_id    INTEGER     NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, shop_id)
);

COMMENT ON TABLE user_eshopy IS
  'E-shopy, jejichž data člověk vidí, když má users.jen_vybrane_eshopy (Lidé & Kultura → Přístupy).';

COMMENT ON COLUMN accounting_invoices.shop_id IS
  'E-shop dokladu: u vydaných z objednávky nebo řady e-shopu, u přijatých faktura dodavatele pro e-shop. NULL = doklad SEILu bez e-shopu.';

ALTER TABLE users ADD COLUMN IF NOT EXISTS jen_vybrane_eshopy BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN users.jen_vybrane_eshopy IS
  'TRUE = vidí jen data e-shopů z user_eshopy (žádné záznamy bez e-shopu). FALSE = všechno, co mu dovolí přístupová matice.';
