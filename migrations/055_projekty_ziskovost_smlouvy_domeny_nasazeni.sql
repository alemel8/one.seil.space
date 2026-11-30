-- ============================================================
-- Projekty, 2. kolo (docs/moduly.md → Projekty): ziskovost, smlouvy
-- a SLA u projektu, domény a SSL, historie nasazení a upozornění
-- odpovědné osobě projektu
-- ============================================================

-- ── Odpovědná osoba projektu ─────────────────────────────────
-- Komu chodí push o výpadku aplikace, dalším kroku, faktuře po splatnosti,
-- konci smlouvy, expiraci domény a nepovedeném nasazení. Bez ní autor projektu.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

-- ── Smlouvy a SLA u projektu ─────────────────────────────────
ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS project_id     TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS start_date     DATE;
-- Výpovědní lhůta ve dnech: výpověď musí dojít nejpozději end_date - notice_days.
ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS notice_days    INTEGER CHECK (notice_days IS NULL OR notice_days >= 0);
-- Automatické prodloužení o renew_months, když se nevypoví (src/smlouvy.js).
ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS auto_renew     BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS renew_months   INTEGER CHECK (renew_months IS NULL OR renew_months > 0);
-- SLA: garantovaná dostupnost v %, reakce a vyřešení v hodinách, kdy podpora běží.
ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS sla_uptime     NUMERIC(5,2);
ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS sla_response_hours   INTEGER;
ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS sla_resolution_hours INTEGER;
ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS sla_support_hours    TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS crm_contracts_project_idx ON crm_contracts (project_id) WHERE project_id IS NOT NULL;

-- ── SSL certifikát z healthchecku ────────────────────────────
-- Collector na hostu certifikáty proxy Coolify nevidí; worker se proto
-- ptá přímo serveru (TLS handshake) jednou za 12 hodin.
ALTER TABLE healthchecks ADD COLUMN IF NOT EXISTS ssl_expires_at TIMESTAMPTZ;
ALTER TABLE healthchecks ADD COLUMN IF NOT EXISTS ssl_issuer     TEXT;
ALTER TABLE healthchecks ADD COLUMN IF NOT EXISTS ssl_checked_at TIMESTAMPTZ;
ALTER TABLE healthchecks ADD COLUMN IF NOT EXISTS ssl_error      TEXT;

-- ── Domény ───────────────────────────────────────────────────
-- Plní je synchronizace z WEDOS (src/wedos.js), ručně přidané mají
-- registrar ''. Projekt se doplní sám, když doménu používá právě jeden.
CREATE TABLE IF NOT EXISTS domains (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  project_id  TEXT REFERENCES projects(id) ON DELETE SET NULL,
  registrar   TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT '',
  expires_on  DATE,
  synced_at   TIMESTAMPTZ,
  notes       TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT domains_name_chk CHECK (name = lower(name) AND name <> '')
);
CREATE INDEX IF NOT EXISTS domains_project_idx ON domains (project_id);

-- ── Historie nasazení aplikací (Coolify) ─────────────────────
-- Webhook i stažení z API Coolify (src/nasazeni.js). Podprojekt se páruje
-- přes UUID aplikace = začátek jména kontejneru (project_items.vps_container).
CREATE TABLE IF NOT EXISTS app_deployments (
  id              BIGSERIAL PRIMARY KEY,
  source          TEXT NOT NULL DEFAULT 'webhook' CHECK (source IN ('webhook', 'api')),
  external_id     TEXT,
  app_uuid        TEXT NOT NULL DEFAULT '',
  app_name        TEXT NOT NULL DEFAULT '',
  project_item_id TEXT REFERENCES project_items(id) ON DELETE SET NULL,
  status          TEXT NOT NULL DEFAULT '' CHECK (status IN ('', 'uspech', 'chyba', 'probiha', 'zruseno')),
  commit_sha      TEXT NOT NULL DEFAULT '',
  commit_message  TEXT NOT NULL DEFAULT '',
  url             TEXT NOT NULL DEFAULT '',
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  raw             JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS app_deployments_external_idx ON app_deployments (external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS app_deployments_app_idx  ON app_deployments (app_uuid, occurred_at DESC);
CREATE INDEX IF NOT EXISTS app_deployments_item_idx ON app_deployments (project_item_id, occurred_at DESC);

-- ── Upozornění podle projektu: dá se vypnout v Můj profil ────
ALTER TABLE user_notification_prefs ADD COLUMN IF NOT EXISTS notify_projekty BOOLEAN NOT NULL DEFAULT TRUE;

-- Přijaté faktury jako náklad projektu: project_id má accounting_invoices
-- od migrace 053, index tam je jen částečný – stačí i pro přijaté.
