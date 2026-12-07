-- ============================================================
-- one.seil.space – CRM → Pletařky (Dílna Vlněnka)
-- ============================================================
-- Registrace pletařek z e-shopu Dílny končily v Airtable, mimo CRM. Nově je
-- pletařka registrovaný účet e-shopu (crm_contact_shops) a k němu profil
-- v tabulce pletarky, 1:1 k účtu. Do crm_contacts se nic nového nepíše.
-- Registraci posílá e-shop přes POST /api/eshop/pletarky (docs/api.md),
-- obsluha ji vidí v CRM → Pletařky (právo crm.pletarky).
--
-- **Stavy** jsou jen dva: spolupracuje (výchozí, registrovaná pletařka
-- spolupracuje hned) a nespolupracuje (ruší slevu i poptávky, účet zůstává).
--
-- **Záznam po odvolání souhlasu**: pletařka ve stavu Nespolupracuje, která
-- zruší registraci, nechá po sobě jen řádek se stavem a profil_smazan_at,
-- bez osobních údajů profilu. Nová registrace téhož účtu ho najde a skončí
-- 409 uz-pletarka, ať se vyřazená pletařka nevrátí hned ke slevě.
--
-- **Na tabulky e-shopů a objednávek se nesahá**: profil odkazuje jen na účet
-- (contact_id, shop_id) v crm_contact_shops, e-shop z něj plyne. Cizí klíč
-- zamkne crm_contact_shops proti zápisu do konce migrace a do té píše každé
-- přihlášení, proto lock_timeout jako v 058: radši ať start spadne a zkusí
-- se znovu, než aby se za migrací řadila přihlášení.
--
-- Není čistě přidávající: vyměňuje CHECK attachments_jeden_vlastnik (sedmý
-- vlastník) a zapisuje práva. Obojí hlídá test/migrace-065.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Zámek, na který se dá čekat, jako první ───────────────────
-- CREATE TABLE pletarky zamkne cizími klíči crm_contact_shops a users proti
-- zápisu až do konce migrace. Kdyby se teprve potom čekalo na přílohy
-- (běžící záloha, rozpracovaná transakce), stála by přihlášení do e-shopů
-- celou dobu čekání. Nedostane-li migrace zámek příloh do 2 s, skončí dřív,
-- než na účty sáhne.
LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE;

-- ── Pletařky ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pletarky (
  id                   TEXT PRIMARY KEY,
  contact_id           TEXT NOT NULL,
  shop_id              INTEGER NOT NULL,
  stav                 TEXT NOT NULL DEFAULT 'spolupracuje'
                       CHECK (stav IN ('spolupracuje', 'nespolupracuje')),
  email_overen_at      TIMESTAMPTZ,
  dovednosti           TEXT[] NOT NULL DEFAULT '{}',
  kapacita             TEXT NOT NULL DEFAULT '',
  region               TEXT NOT NULL DEFAULT '',
  zkusenost            TEXT NOT NULL DEFAULT '',
  o_sobe               TEXT NOT NULL DEFAULT '',
  ico                  TEXT NOT NULL DEFAULT '',
  firma_ares           TEXT NOT NULL DEFAULT '',
  vydejni_misto_id     TEXT NOT NULL DEFAULT '',
  vydejni_misto        TEXT NOT NULL DEFAULT '',
  souhlas_text         TEXT NOT NULL DEFAULT '',
  souhlas_at           TIMESTAMPTZ,
  registrovana_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  smazat_po            DATE NOT NULL,
  profil_smazan_at     TIMESTAMPTZ,
  poznamka_obsluhy     TEXT NOT NULL DEFAULT '',
  pozvanka_odeslana_at TIMESTAMPTZ,
  zdroj                TEXT NOT NULL
                       CHECK (zdroj IN ('formular-novy', 'formular-ucet', 'obsluha', 'import')),
  externi_id           TEXT,
  airtable_ids         TEXT[] NOT NULL DEFAULT '{}',
  novy_ucet            BOOLEAN NOT NULL DEFAULT FALSE,
  created_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  modified_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pletarky_ucet_key UNIQUE (contact_id, shop_id),
  CONSTRAINT pletarky_ucet_fkey FOREIGN KEY (contact_id, shop_id)
    REFERENCES crm_contact_shops (contact_id, shop_id) ON DELETE CASCADE
);

COMMENT ON COLUMN pletarky.stav             IS 'spolupracuje = sleva 8 % a poptávky (s potvrzeným e-mailem), nespolupracuje = nic z toho, účet zůstává.';
COMMENT ON COLUMN pletarky.email_overen_at  IS 'Kdy e-shop nahlásil potvrzení e-mailu účtu (POST /api/eshop/pletarky/:userId/overeno), nebo ho ručně potvrdila obsluha.';
COMMENT ON COLUMN pletarky.dovednosti       IS 'Kódy číselníku e-shopu (DOVEDNOSTI v src/pletarky.js), bez opakování.';
COMMENT ON COLUMN pletarky.kapacita         IS 'Kód číselníku e-shopu (KAPACITY v src/pletarky.js): 1, 2-3 nebo 4+ kusů měsíčně.';
COMMENT ON COLUMN pletarky.smazat_po        IS 'Lhůta uchování: registrace + 2 roky, aktivitou se neposouvá. Po ní obsluha profil smaže.';
COMMENT ON COLUMN pletarky.profil_smazan_at IS 'Záznam vyřazené pletařky po odvolání souhlasu: jen stav, bez osobních údajů profilu. Blokuje novou registraci účtu.';
COMMENT ON COLUMN pletarky.poznamka_obsluhy IS 'Jen pro obsluhu One SEIL, do e-shopu nikdy.';
COMMENT ON COLUMN pletarky.externi_id       IS 'Klíč odesílatele (UUID na vyplněný formulář): opakovaná registrace se pozná a vrátí totéž.';
COMMENT ON COLUMN pletarky.airtable_ids     IS 'ID záznamů v Airtable, ze kterých profil vznikl importem (duplicity se slučují).';
COMMENT ON COLUMN pletarky.novy_ucet        IS 'Registrace tímto požadavkem založila účet e-shopu nebo ho povýšila z hosta. Vrací se i při opakování.';

CREATE UNIQUE INDEX IF NOT EXISTS pletarky_externi_idx
  ON pletarky (shop_id, externi_id) WHERE externi_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pletarky_registrovana_idx
  ON pletarky (shop_id, registrovana_at DESC, id DESC);

-- ── Převzetí z Airtable ───────────────────────────────────────
-- ID záznamů z Airtable, které import (src/pletarky-import.js) už převzal,
-- jen ID a odkaz na profil, bez osobních údajů. Řádek přežije smazání
-- profilu: pletarka_id NULL znamená, že profil byl v One SEIL smazán celý
-- (odvolání souhlasu nebo obsluha), odkaz na řádek s profil_smazan_at, že
-- z něj zůstal jen záznam vyřazené pletařky. Další běh importu takové ID
-- přeskočí, smazaný profil znovu nevznikne. Pozdější záznam se stejným
-- e-mailem jako smazaný profil (duplicita přidaná do Airtable po převzetí)
-- import zapíše rovnou bez profilu, ať z něj profil nevznikne, až starší
-- záznamy z Airtable zmizí.
-- shop_id záměrně bez cizího klíče na tabulku e-shopů (viz hlavička),
-- testy po sobě řádky svých testovacích e-shopů mažou samy.
CREATE TABLE IF NOT EXISTS pletarky_airtable (
  shop_id      INTEGER NOT NULL,
  airtable_id  TEXT NOT NULL,
  pletarka_id  TEXT REFERENCES pletarky(id) ON DELETE SET NULL,
  prevzato_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (shop_id, airtable_id)
);

COMMENT ON COLUMN pletarky_airtable.pletarka_id IS 'Profil, který z ID záznamu vznikl. NULL = profil byl v One SEIL smazán celý (odvolání souhlasu, obsluha), nebo jde o pozdější záznam se stejným e-mailem jako smazaný profil. Import z něj profil nezaloží.';

CREATE INDEX IF NOT EXISTS pletarky_airtable_pletarka_idx ON pletarky_airtable (pletarka_id);

-- ── Přílohy: sedmý vlastník (ukázky práce) ────────────────────
-- CASCADE maže jen řádky, soubory z disku maže smazání profilu po commitu.
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS pletarka_id TEXT REFERENCES pletarky(id) ON DELETE CASCADE;

ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_jeden_vlastnik;
ALTER TABLE attachments ADD CONSTRAINT attachments_jeden_vlastnik CHECK (
    (work_report_id  IS NOT NULL)::int
  + (payroll_run_id  IS NOT NULL)::int
  + (payroll_item_id IS NOT NULL)::int
  + (document_id     IS NOT NULL)::int
  + (task_id         IS NOT NULL)::int
  + (poptavka_id     IS NOT NULL)::int
  + (pletarka_id     IS NOT NULL)::int = 1
);

CREATE INDEX IF NOT EXISTS attachments_pletarka_idx
  ON attachments (pletarka_id, sort_order) WHERE pletarka_id IS NOT NULL;

-- ── Přístup ───────────────────────────────────────────────────
-- Nový klíč bez uloženého řádku znamená „vidí“ (src/access.js). Profil
-- pletařky jsou osobní údaje jako kontakt, proto ho dostane, kdo smí na
-- Kontakty; komu je správce vědomě odebral, ten neuvidí ani pletařky.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'crm.pletarky', allowed, NOW()
  FROM user_access
 WHERE access_key = 'crm.kontakty'
ON CONFLICT (user_id, access_key) DO NOTHING;
