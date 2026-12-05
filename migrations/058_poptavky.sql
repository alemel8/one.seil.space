-- ============================================================
-- one.seil.space – Účetnictví → Poptávky
-- ============================================================
-- Poptávky chodily mimo One SEIL: Dílna Vlněnka („Upleteme za vás“) je psala
-- do Airtable, předprodejní stránka Isvany je posílala přes FormSubmit do
-- schránky a telefonické se nikam nezapisovaly. Nově jsou všechny tady:
-- z API e-shopu (POST /api/eshop/poptavky), z veřejného formuláře statické
-- stránky (POST /api/formular/:klic) a ručně v administraci.
--
-- **Číslo** POP26-0001 dává dalsi_interni_cislo() z migrace 047 v téže
-- transakci jako INSERT, takže nepovedené založení číslo nespotřebuje.
--
-- **Stavy** jsou společné všem e-shopům; výrobní kroky (příze, pletařka) má
-- jen e-shop se shop_poptavky.vyrobni_kroky (Dílna). Které stavy kdo vidí,
-- hlídá aplikace (src/poptavky.js), CHECK jen celou množinu.
--
-- **Smazat po**: osobní údaje z poptávky bez zakázky se drží omezeně
-- (u Dílny rok od poslední zprávy). Poptávka s objednávkou má smazat_po NULL,
-- řídí se objednávkou a do záložky Ke smazání nepatří.
--
-- **Do shops se nesahá**: nastavení poptávek po e-shopech je ve vlastní
-- tabulce 1:1, ALTER na shops by zamkl tabulku, kterou čte každý požadavek
-- Toneráčku. Kvůli cizím klíčům na shops a shop_orders platí lock_timeout
-- jako v migraci 040: radši ať start spadne a zkusí se znovu, než aby se
-- za migrací řadily objednávky.
--
-- Není čistě přidávající: vyměňuje CHECK attachments_jeden_vlastnik
-- (šestý vlastník) a zapisuje data (výchozí nastavení Dílny, práva). Obojí
-- hlídá test/migrace-058.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Zámky, na které se dá čekat, jako první ───────────────────
-- CREATE TABLE poptavky zamkne cizími klíči shops, shop_orders, users
-- a CRM proti zápisu až do konce migrace. Kdyby se teprve potom čekalo na
-- přílohy (běžící záloha, rozpracovaná transakce) nebo na předvolby push,
-- stály by zápisy Toneráčku celou dobu čekání. Proto se tyhle dva zámky
-- berou dřív než zámky tabulek Toneráčku; nedostane-li je migrace do 2 s,
-- skončí dřív, než na Toneráček sáhne.
LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE;

-- Push o nové poptávce
ALTER TABLE user_notification_prefs ADD COLUMN IF NOT EXISTS notify_nova_poptavka BOOLEAN NOT NULL DEFAULT TRUE;

-- ── Poptávky ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS poptavky (
  id                  TEXT PRIMARY KEY,
  cislo               TEXT NOT NULL UNIQUE,
  shop_id             INTEGER REFERENCES shops(id) ON DELETE SET NULL,
  zdroj               TEXT NOT NULL DEFAULT 'rucne'
                      CHECK (zdroj IN ('eshop', 'formular', 'rucne')),
  typ                 TEXT NOT NULL DEFAULT '',
  nazev               TEXT NOT NULL DEFAULT '',
  stav                TEXT NOT NULL DEFAULT 'nova'
                      CHECK (stav IN ('nova', 'domlouva_se', 'nabidka_odeslana', 'objednana',
                                      'prize_odeslana', 'poslat_zakaznikovi', 'odeslana_zakaznikovi',
                                      'hotova', 'zrusena')),
  jmeno               TEXT NOT NULL DEFAULT '',
  email               TEXT NOT NULL DEFAULT '',
  telefon             TEXT NOT NULL DEFAULT '',
  firma               TEXT NOT NULL DEFAULT '',
  ico                 TEXT NOT NULL DEFAULT '',
  jazyk               TEXT NOT NULL DEFAULT 'cs',
  zprava              TEXT NOT NULL DEFAULT '',
  udaje               JSONB NOT NULL DEFAULT '[]',
  zdroj_url           TEXT NOT NULL DEFAULT '',
  souhlas_text        TEXT NOT NULL DEFAULT '',
  souhlas_at          TIMESTAMPTZ,
  crm_contact_id      TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
  crm_company_id      TEXT REFERENCES crm_companies(id) ON DELETE SET NULL,
  vyrizuje            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  zhotovitel          TEXT NOT NULL DEFAULT '',
  nabidka_text        TEXT NOT NULL DEFAULT '',
  nabidka_plati_do    DATE,
  nabidka_odeslana_at TIMESTAMPTZ,
  poznamka_obsluhy    TEXT NOT NULL DEFAULT '',
  smazat_po           DATE,
  shop_order_id       TEXT REFERENCES shop_orders(id) ON DELETE SET NULL,
  externi_id          TEXT,
  airtable_id         TEXT,
  prijato_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  modified_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON COLUMN poptavky.shop_id    IS 'E-shop, ze kterého poptávka je (logo, řada objednávek, identita e-mailu). NULL = SEIL bez e-shopu.';
COMMENT ON COLUMN poptavky.zdroj      IS 'eshop = API e-shopu nebo import z Airtable, formular = veřejný formulář statické stránky, rucne = administrace.';
COMMENT ON COLUMN poptavky.udaje      IS 'Pole formuláře konkrétního webu, jak je zákazník vyplnil: [{klic, popisek, hodnota}]. Jen ke čtení.';
COMMENT ON COLUMN poptavky.smazat_po  IS 'Nejzazší den, kdy se mají osobní údaje smazat (lhůta uchování e-shopu). NULL = řídí se objednávkou.';
COMMENT ON COLUMN poptavky.externi_id IS 'Klíč odesílatele (UUID na vyplněný formulář): opakované odeslání téže poptávky ji nezdvojí.';
COMMENT ON COLUMN poptavky.airtable_id IS 'ID záznamu v Airtable u poptávek převedených importem. Opakovaný import je přeskočí.';

CREATE INDEX IF NOT EXISTS poptavky_stav_idx     ON poptavky (stav);
CREATE INDEX IF NOT EXISTS poptavky_shop_idx     ON poptavky (shop_id);
CREATE INDEX IF NOT EXISTS poptavky_email_idx    ON poptavky (LOWER(email));
CREATE INDEX IF NOT EXISTS poptavky_prijato_idx  ON poptavky (prijato_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS poptavky_kontakt_idx  ON poptavky (crm_contact_id) WHERE crm_contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS poptavky_firma_idx    ON poptavky (crm_company_id) WHERE crm_company_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS poptavky_objednavka_idx ON poptavky (shop_order_id) WHERE shop_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS poptavky_externi_idx    ON poptavky (shop_id, externi_id) WHERE externi_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS poptavky_airtable_idx   ON poptavky (airtable_id) WHERE airtable_id IS NOT NULL;

-- ── Řádky nabídky ─────────────────────────────────────────────
-- Ceny v celých korunách s DPH jako u objednávek e-shopu: objednávka
-- z nabídky pak má stejný součet a faktura z ní (DPH 21 % shora) taky.
CREATE TABLE IF NOT EXISTS poptavky_polozky (
  id          BIGSERIAL PRIMARY KEY,
  poptavka_id TEXT NOT NULL REFERENCES poptavky(id) ON DELETE CASCADE,
  poradi      INTEGER NOT NULL DEFAULT 0,
  sku         TEXT NOT NULL DEFAULT '',
  nazev       TEXT NOT NULL,
  pocet       INTEGER NOT NULL DEFAULT 1 CHECK (pocet > 0),
  cena_za_kus INTEGER NOT NULL DEFAULT 0,
  poznamka    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS poptavky_polozky_poptavka_idx ON poptavky_polozky (poptavka_id, poradi, id);

-- ── Historie (detail poptávky) ────────────────────────────────
CREATE TABLE IF NOT EXISTS poptavky_udalosti (
  id          BIGSERIAL PRIMARY KEY,
  poptavka_id TEXT NOT NULL REFERENCES poptavky(id) ON DELETE CASCADE,
  druh        TEXT NOT NULL
              CHECK (druh IN ('prijata', 'stav', 'nabidka', 'objednavka', 'kontakt', 'upozorneni')),
  text        TEXT NOT NULL DEFAULT '',
  detail      JSONB NOT NULL DEFAULT '{}',
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS poptavky_udalosti_poptavka_idx ON poptavky_udalosti (poptavka_id, created_at, id);

-- ── Nastavení poptávek po e-shopech (1:1 se shops) ────────────
-- Řádek nemusí existovat: aplikace pak bere výchozí hodnoty sloupců.
-- formular_klic je veřejný (stojí v action formuláře na webu), proto
-- k němu patří přesný seznam domén, odkud smí formulář přijít.
CREATE TABLE IF NOT EXISTS shop_poptavky (
  shop_id          INTEGER PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  vyrobni_kroky    BOOLEAN NOT NULL DEFAULT FALSE,
  uchovani_mesicu  INTEGER NOT NULL DEFAULT 12 CHECK (uchovani_mesicu BETWEEN 1 AND 120),
  formular_aktivni BOOLEAN NOT NULL DEFAULT FALSE,
  formular_klic    TEXT UNIQUE,
  povolene_domeny  TEXT[] NOT NULL DEFAULT '{}',
  email_upozorneni TEXT NOT NULL DEFAULT '',
  modified_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON COLUMN shop_poptavky.povolene_domeny  IS 'Přesné originy i se schématem (https://isvana.seil.cz), odkud smí přijít veřejný formulář.';
COMMENT ON COLUMN shop_poptavky.email_upozorneni IS 'Kam One SEIL pošle poptávku z veřejného formuláře. Poptávky z API e-mailuje e-shop sám.';

-- Dílna má výrobní kroky (příze, pletařka); ostatní e-shopy výchozí hodnoty.
INSERT INTO shop_poptavky (shop_id, vyrobni_kroky)
SELECT id, TRUE FROM shops WHERE slug = 'dilnavlnenka'
ON CONFLICT (shop_id) DO NOTHING;

-- ── Přílohy: šestý vlastník ───────────────────────────────────
-- CASCADE maže jen řádky, soubory z disku maže routa smazání poptávky.
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS poptavka_id TEXT REFERENCES poptavky(id) ON DELETE CASCADE;

ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_jeden_vlastnik;
ALTER TABLE attachments ADD CONSTRAINT attachments_jeden_vlastnik CHECK (
    (work_report_id  IS NOT NULL)::int
  + (payroll_run_id  IS NOT NULL)::int
  + (payroll_item_id IS NOT NULL)::int
  + (document_id     IS NOT NULL)::int
  + (task_id         IS NOT NULL)::int
  + (poptavka_id     IS NOT NULL)::int = 1
);

CREATE INDEX IF NOT EXISTS attachments_poptavka_idx
  ON attachments (poptavka_id, sort_order) WHERE poptavka_id IS NOT NULL;

-- ── Přístup ───────────────────────────────────────────────────
-- Nový klíč bez uloženého řádku znamená „vidí“ (src/access.js). Poptávky
-- nesou osobní údaje zákazníků, proto je dostane jen ten, kdo smí na
-- Přijaté objednávky; komu je správce vědomě odebral, ten nové neuvidí.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'ucetnictvi.poptavky', allowed, NOW()
  FROM user_access
 WHERE access_key = 'ucetnictvi.objednavky'
ON CONFLICT (user_id, access_key) DO NOTHING;
