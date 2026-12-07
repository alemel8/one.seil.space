-- Přijaté faktury z One SEIL na Google Disk a doklady ze schránky invoice@seil.cz.
--
-- Zápis na Disk jde jménem Google účtu majitele složky (OAuth), ne přes účet služby:
-- ten nemá vlastní úložiště a do složky v „Můj disk“ soubor nenahraje. Obnovovací
-- token je zašifrovaný klíčem MARKETING_SECRETS_KEY (src/marketing/tajemstvi.js).
--
-- Bere zámek ACCESS EXCLUSIVE na company_settings a accounting_invoices (nový CHECK
-- projde celou tabulku). lock_timeout jako v 058 a 067: za zálohou nebo dlouhým
-- dotazem radši ať start spadne, starý kontejner slouží dál a migrace se zkusí
-- znovu, než aby se za ní řadilo čtení nastavení firmy a faktur.

SET LOCAL lock_timeout = '2s';

ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS gdrive_oauth_token_enc     TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS gdrive_oauth_email         TEXT NOT NULL DEFAULT '',
  -- Nahrávají se jen faktury založené od prvního připojení účtu, starší na Disku
  -- většinou už jsou a vznikly by kopie.
  ADD COLUMN IF NOT EXISTS gdrive_nahravat_od         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS gdrive_zapis_chyba         TEXT NOT NULL DEFAULT '',
  -- Schránka: UIDVALIDITY a poslední zpracované UID ve složce INBOX. První kontrola
  -- jen zapíše, kde schránka je, a nic nenačte (vzor gdrive_vychozi_slozka).
  ADD COLUMN IF NOT EXISTS schranka_uidvalidity       BIGINT,
  ADD COLUMN IF NOT EXISTS schranka_posledni_uid      BIGINT,
  ADD COLUMN IF NOT EXISTS schranka_posledni_kontrola TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS schranka_posledni_chyba    TEXT NOT NULL DEFAULT '';

-- Nahrávání faktury na Disk (src/gdrive-nahravani.js).
--   gdrive_nahrany_soubor  příloha (attachment_path), která na Disku je; jiná hodnota
--                          u souboru, který nahrál One SEIL, znamená nahrát novou verzi
--   gdrive_nove_id         ID souboru vyhrazené přes files.generateIds před prvním
--                          nahráním: opakovaný pokus po výpadku nevytvoří kopii
ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS gdrive_nahrany_soubor   TEXT,
  ADD COLUMN IF NOT EXISTS gdrive_nove_id          TEXT,
  ADD COLUMN IF NOT EXISTS gdrive_nahravani_pokusy INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS gdrive_nahravani_chyba  TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS gdrive_nahravani_pokus  TIMESTAMPTZ;

ALTER TABLE accounting_invoices DROP CONSTRAINT IF EXISTS accounting_invoices_source_check;
ALTER TABLE accounting_invoices ADD CONSTRAINT accounting_invoices_source_check
  CHECK (source IN ('rucne', 'gdrive', 'pohoda', 'eshop', 'sablona', 'email'));

-- Přílohy e-mailů ve schránce invoice@ (src/schranka-dokladu.js). Řádek je jedna
-- příloha; e-mail bez PDF má jeden řádek s prázdnou částí a stavem bez_prilohy.
--   cekajici     čeká na vytěžení
--   naimportovano  založila novou přijatou fakturu
--   v_systemu    doklad už v One SEIL je (z Disku, ručně), jen se k němu odkáže
--   duplicitni   stejný soubor už přišel dřív
--   neni_doklad  není faktura ani doklad o platbě (zálohová faktura, smlouva, reklama)
--   bez_prilohy  e-mail bez PDF ani přiloženého obrázku
--   chyba        vytěžení nebo založení selhalo, zkusí se znovu
CREATE TABLE IF NOT EXISTS email_doklady (
  id             BIGSERIAL PRIMARY KEY,
  uidvalidity    BIGINT NOT NULL,
  uid            BIGINT NOT NULL,
  cast_zpravy    TEXT   NOT NULL DEFAULT '',
  message_id     TEXT   NOT NULL DEFAULT '',
  odesilatel     TEXT   NOT NULL DEFAULT '',
  predmet        TEXT   NOT NULL DEFAULT '',
  prijato        TIMESTAMPTZ,
  nazev          TEXT   NOT NULL DEFAULT '',
  mime           TEXT   NOT NULL DEFAULT '',
  velikost       INT,
  sha256         TEXT,
  stav           TEXT   NOT NULL CHECK (stav IN (
                   'cekajici', 'naimportovano', 'v_systemu', 'duplicitni',
                   'neni_doklad', 'bez_prilohy', 'chyba')),
  duvod          TEXT   NOT NULL DEFAULT '',
  invoice_id     TEXT REFERENCES accounting_invoices(id) ON DELETE SET NULL,
  pokusy         INT    NOT NULL DEFAULT 0,
  posledni_pokus TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (uidvalidity, uid, cast_zpravy)
);

CREATE INDEX IF NOT EXISTS email_doklady_stav_idx ON email_doklady (stav, posledni_pokus);
CREATE INDEX IF NOT EXISTS email_doklady_sha256_idx ON email_doklady (sha256) WHERE sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS email_doklady_prijato_idx ON email_doklady (prijato DESC);
