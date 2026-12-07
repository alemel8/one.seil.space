-- ============================================================
-- one.seil.space – nákupní strana: Vydané poptávky a Přijaté nabídky
-- ============================================================
-- Účetnictví → Poptávky → Vydané poptávky (dodavatelům) a Účetnictví →
-- Nabídky → Přijaté nabídky (od dodavatelů). Evidence s navázáním
-- (rozhodnutí majitele 6. 12. 2026):
--
--   vydaná poptávka VP26-0001 → (Vytvořit přijatou nabídku) → přijatá
--   nabídka PN26-0001
--
-- **Vlastní tabulky, ne tabulky prodeje.** Poptávky a nabídky zákazníků
-- nesou API e-shopů, souhlasy, lhůty mazání a rozsah po systémech; se
-- směrem ve společné tabulce by každý seznam, hledání i stažení přílohy
-- musel filtrovat a jeden zapomenutý filtr by ukázal ceny dodavatelů
-- koordinátorce e-shopu. Obě agendy sdílí jednu tabulku s druhem; každý
-- dotaz podle id filtruje druh (src/nakupni-doklady.js).
--
-- **Číslo** dává dalsi_interni_cislo('VP' | 'PN', den) z migrace 047
-- v téže transakci jako INSERT, jedna roční řada na druh.
--
-- **Navázání**: přijatá nabídka odkazuje na vydanou poptávku
-- (predchozi_id), nejvýš jedna nabídka na poptávku (částečný UNIQUE).
-- Poptávku s nabídkou smazat nejde (ON DELETE RESTRICT). Nabídka bez
-- poptávky jde taky (dodavatel poslal nabídku sám).
--
-- **Přílohy**: osmý vlastník attachments.nakupni_doklad_id. Výměna CHECK
-- attachments_jeden_vlastnik zná všechny vlastníky, rovná se
-- ATTACHMENT_OWNERS v src/attachments.js. Zámek příloh se bere hned po
-- lock_timeout (vzor 058 a 065): čekat se má dřív, než migrace cizími
-- klíči zamkne shops, crm_* a users. Nedostane-li ho do 2 s, start
-- spadne a zkusí se znovu.
--
-- **Práva**: Vydané poptávky i Přijaté nabídky převezmou uložené hodnoty
-- Přijatých faktur: kdo vidí faktury dodavatelů, vidí i jejich nabídky
-- (koordinátorka Dílny ne).
--
-- Hlídá test/migrace-068.test.js.

SET LOCAL lock_timeout = '2s';

LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE;

-- ── Nákupní doklady ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS nakupni_doklady (
  id               TEXT PRIMARY KEY,
  druh             TEXT NOT NULL CHECK (druh IN ('vydana_poptavka', 'prijata_nabidka')),
  cislo            TEXT NOT NULL UNIQUE,
  predchozi_id     TEXT REFERENCES nakupni_doklady(id) ON DELETE RESTRICT,
  shop_id          INTEGER REFERENCES shops(id) ON DELETE SET NULL,
  crm_company_id   TEXT REFERENCES crm_companies(id) ON DELETE SET NULL,
  crm_contact_id   TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
  stav             TEXT NOT NULL,
  nazev            TEXT NOT NULL DEFAULT '',
  datum            DATE NOT NULL DEFAULT CURRENT_DATE,
  odpoved_do       DATE,
  plati_do         DATE,
  cislo_dodavatele TEXT NOT NULL DEFAULT '',
  mena             TEXT NOT NULL DEFAULT 'CZK' CHECK (mena ~ '^[A-Z]{3}$'),
  ceny_s_dph       BOOLEAN NOT NULL DEFAULT FALSE,
  text             TEXT NOT NULL DEFAULT '',
  poznamka         TEXT NOT NULL DEFAULT '',
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  modified_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT nakupni_doklady_stav_podle_druhu CHECK (
       (druh = 'vydana_poptavka' AND stav IN ('rozpracovana', 'odeslana', 'zodpovezena', 'zrusena'))
    OR (druh = 'prijata_nabidka' AND stav IN ('nova', 'schvalena', 'odmitnuta'))
  ),
  CONSTRAINT nakupni_doklady_predchozi_jen_nabidka CHECK (predchozi_id IS NULL OR druh = 'prijata_nabidka')
);

COMMENT ON COLUMN nakupni_doklady.druh         IS 'vydana_poptavka (VP, dodavateli) nebo prijata_nabidka (PN, od dodavatele). Každý dotaz podle id filtruje druh.';
COMMENT ON COLUMN nakupni_doklady.predchozi_id IS 'Jen u přijaté nabídky: vydaná poptávka, na kterou odpovídá. Nejvýš jedna nabídka na poptávku.';
COMMENT ON COLUMN nakupni_doklady.shop_id      IS 'Pro který systém se nakupuje (prázdné = SEIL). Jen filtr, ne rozsah práv.';
COMMENT ON COLUMN nakupni_doklady.ceny_s_dph   IS 'Ceny řádků jsou s DPH. Výchozí bez DPH, jak je dodavatelé uvádějí.';

CREATE INDEX IF NOT EXISTS nakupni_doklady_seznam_idx ON nakupni_doklady (druh, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS nakupni_doklady_firma_idx  ON nakupni_doklady (crm_company_id) WHERE crm_company_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS nakupni_doklady_predchozi_idx ON nakupni_doklady (predchozi_id) WHERE predchozi_id IS NOT NULL;

-- ── Řádky ─────────────────────────────────────────────────────
-- Součty se počítají, neukládají. Vydaná poptávka cenu nemá (NULL).
CREATE TABLE IF NOT EXISTS nakupni_doklady_polozky (
  id               BIGSERIAL PRIMARY KEY,
  doklad_id        TEXT NOT NULL REFERENCES nakupni_doklady(id) ON DELETE CASCADE,
  poradi           INTEGER NOT NULL DEFAULT 0,
  nazev            TEXT NOT NULL,
  kod              TEXT NOT NULL DEFAULT '',
  pocet            NUMERIC(12,3) NOT NULL DEFAULT 1 CHECK (pocet > 0),
  jednotka         TEXT NOT NULL DEFAULT '',
  cena_za_jednotku NUMERIC(14,2),
  poznamka         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS nakupni_doklady_polozky_doklad_idx ON nakupni_doklady_polozky (doklad_id, poradi, id);

-- ── Historie ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS nakupni_doklady_udalosti (
  id          BIGSERIAL PRIMARY KEY,
  doklad_id   TEXT NOT NULL REFERENCES nakupni_doklady(id) ON DELETE CASCADE,
  druh        TEXT NOT NULL CHECK (druh IN ('zalozen', 'uprava', 'stav', 'navazani', 'priloha')),
  text        TEXT NOT NULL DEFAULT '',
  detail      JSONB NOT NULL DEFAULT '{}',
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS nakupni_doklady_udalosti_doklad_idx ON nakupni_doklady_udalosti (doklad_id, created_at, id);

-- ── Přílohy: osmý vlastník (podklady a PDF od dodavatele) ─────
-- CASCADE maže jen řádky, soubory z disku maže routa smazání dokladu.
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS nakupni_doklad_id TEXT REFERENCES nakupni_doklady(id) ON DELETE CASCADE;

ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_jeden_vlastnik;
ALTER TABLE attachments ADD CONSTRAINT attachments_jeden_vlastnik CHECK (
    (work_report_id    IS NOT NULL)::int
  + (payroll_run_id    IS NOT NULL)::int
  + (payroll_item_id   IS NOT NULL)::int
  + (document_id       IS NOT NULL)::int
  + (task_id           IS NOT NULL)::int
  + (poptavka_id       IS NOT NULL)::int
  + (pletarka_id       IS NOT NULL)::int
  + (nakupni_doklad_id IS NOT NULL)::int = 1
);

CREATE INDEX IF NOT EXISTS attachments_nakupni_doklad_idx
  ON attachments (nakupni_doklad_id, sort_order) WHERE nakupni_doklad_id IS NOT NULL;

-- ── Přístup ───────────────────────────────────────────────────
-- Nový klíč bez uloženého řádku znamená „vidí“ (src/access.js). Ceny
-- dodavatelů vidí ten, kdo vidí jejich faktury: obě práva převezmou
-- uložené hodnoty Přijatých faktur, uložený řádek se nepřepíše.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'ucetnictvi.vydane-poptavky', allowed, NOW()
  FROM user_access
 WHERE access_key = 'ucetnictvi.prijate-faktury'
ON CONFLICT (user_id, access_key) DO NOTHING;

INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'ucetnictvi.prijate-nabidky', allowed, NOW()
  FROM user_access
 WHERE access_key = 'ucetnictvi.prijate-faktury'
ON CONFLICT (user_id, access_key) DO NOTHING;
