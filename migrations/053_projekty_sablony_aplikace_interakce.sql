-- ============================================================
-- Projekt jako obálka klienta: šablony faktur, aplikace na VPS
-- a interakce s klientem (docs/moduly.md → Projekty)
-- ============================================================

-- ── Šablony opakovaných faktur patří k projektu ──────────────
-- Dřív visely v Účetnictví bez vazby na kohokoli: klient byl jen opsaný
-- text. Teď šablona ví o projektu a přes něj o firmě v CRM, odkud se při
-- vystavení berou aktuální fakturační údaje.
ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS project_id  TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS company_id  TEXT REFERENCES crm_companies(id) ON DELETE SET NULL;
ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS currency    TEXT NOT NULL DEFAULT 'CZK';
ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS modified_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS modified_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS recurring_invoices_project_idx ON recurring_invoices (project_id);

-- ── Faktura ví, ke kterému projektu a ze které šablony je ────
ALTER TABLE accounting_invoices ADD COLUMN IF NOT EXISTS project_id   TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE accounting_invoices ADD COLUMN IF NOT EXISTS recurring_id INTEGER REFERENCES recurring_invoices(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS accounting_invoices_project_idx   ON accounting_invoices (project_id)   WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS accounting_invoices_recurring_idx ON accounting_invoices (recurring_id) WHERE recurring_id IS NOT NULL;

-- ── Aplikace na VPS u podprojektu ────────────────────────────
-- Jméno kontejneru, jak ho hlásí collector (data/latest.json → docker).
-- Coolify přidává za UUID aplikace při každém nasazení nový sufix, proto
-- se kontejner hledá i podle předpony (src/aplikace.js).
ALTER TABLE project_items ADD COLUMN IF NOT EXISTS vps_container TEXT NOT NULL DEFAULT '';

-- ── Interakce s klientem ─────────────────────────────────────
-- Schůzky, telefonáty, e-maily a poznámky. Patří vždy firmě; projekt je
-- nepovinný, aby šlo zapsat i hovor, který se žádného projektu netýká.
CREATE TABLE IF NOT EXISTS crm_interactions (
  id              TEXT PRIMARY KEY,
  company_id      TEXT NOT NULL REFERENCES crm_companies(id) ON DELETE CASCADE,
  project_id      TEXT REFERENCES projects(id) ON DELETE SET NULL,
  contact_id      TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
  kind            TEXT NOT NULL DEFAULT 'poznamka'
                  CHECK (kind IN ('schuzka', 'telefonat', 'email', 'zprava', 'poznamka')),
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  subject         TEXT NOT NULL DEFAULT '',
  body            TEXT NOT NULL DEFAULT '',
  -- Další krok: kdy se klientovi ozvat. Hotový zůstává v historii.
  follow_up_date  DATE,
  follow_up_done  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS crm_interactions_company_idx ON crm_interactions (company_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS crm_interactions_project_idx ON crm_interactions (project_id, occurred_at DESC) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS crm_interactions_follow_up_idx ON crm_interactions (follow_up_date) WHERE follow_up_date IS NOT NULL AND NOT follow_up_done;

-- ── Napojení stávajících dat, jen kde je jednoznačné ─────────
-- Šablona → firma podle IČO, pak podle názvu; jen když takovou firmu
-- v CRM najde právě jednu. Zbytek se přiřadí ručně na /projekty/sablony.
UPDATE recurring_invoices r
   SET company_id = (SELECT c.id FROM crm_companies c WHERE c.ico = r.client_ico)
 WHERE r.company_id IS NULL AND r.client_ico <> ''
   AND (SELECT COUNT(*) FROM crm_companies c WHERE c.ico = r.client_ico) = 1;

UPDATE recurring_invoices r
   SET company_id = (SELECT c.id FROM crm_companies c WHERE LOWER(c.name) = LOWER(r.client_name))
 WHERE r.company_id IS NULL AND r.client_name <> ''
   AND (SELECT COUNT(*) FROM crm_companies c WHERE LOWER(c.name) = LOWER(r.client_name)) = 1;

-- Šablona → projekt, když má firma právě jeden projekt.
UPDATE recurring_invoices r
   SET project_id = (SELECT p.id FROM projects p WHERE p.company_id = r.company_id)
 WHERE r.project_id IS NULL AND r.company_id IS NOT NULL
   AND (SELECT COUNT(*) FROM projects p WHERE p.company_id = r.company_id) = 1;

-- Vydané a zálohové faktury → projekt, když má firma právě jeden projekt.
-- Doklady k objednávkám e-shopu ne: nákup tonerů není práce na projektu.
UPDATE accounting_invoices i
   SET project_id = (SELECT p.id FROM projects p WHERE p.company_id = i.crm_company_id)
 WHERE i.project_id IS NULL AND i.type IN ('issued', 'proforma')
   AND i.order_id IS NULL AND i.crm_company_id IS NOT NULL
   AND (SELECT COUNT(*) FROM projects p WHERE p.company_id = i.crm_company_id) = 1;
