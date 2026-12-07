-- ============================================================
-- one.seil.space – Účetnictví → Nabídky → Vydané nabídky
-- ============================================================
-- Nabídka byla jen pár sloupců poptávky (nabidka_text, nabidka_plati_do,
-- nabidka_odeslana_at) a řádky poptavky_polozky: bez čísla, stavu
-- a schválení. Nově je to vlastní doklad Q26-0001 navázaný na poptávku
-- (rozhodnutí majitele 6. a 7. 12. 2026):
--
--   přijatá poptávka → vydaná nabídka → (zákazník schválil) přijatá
--   objednávka e-shopu → zálohová faktura → faktura hned po zaplacení
--
-- **Číslo** dává dalsi_interni_cislo('Q', den) z migrace 047 v téže
-- transakci jako INSERT, jedna roční řada pro všechny e-shopy.
--
-- **E-shop nabídka nemá**: je vždy ten z poptávky, takže rozsah práv, řada
-- objednávek a identita e-mailu se nerozejdou. Zákazník je snímek
-- (odeslaná nabídka se nezmění, když se později upraví poptávka).
--
-- **Stavy** mění jen akce (src/nabidky.js): rozpracovana → odeslana →
-- schvalena | odmitnuta | zrusena. „Po platnosti“ se odvozuje z plati_do.
-- Objednávku má jen schválená nabídka (CHECK) a jedna objednávka patří
-- nejvýš jedné nabídce (částečný UNIQUE).
--
-- **zaplaceno_at**: kdy One SEIL přijal platbu zálohovky a vystavil
-- konečnou fakturu. Nastaví se jednou a nemaže se, takže smazaná faktura
-- sama znovu nevznikne (src/nabidky-po-zaplaceni.js).
--
-- **Staré nabídky se nepřevádějí**: poptávka s nabídkou odeslanou postaru
-- ji ukáže jen ke čtení a „Vytvořit nabídku“ z ní převezme text i řádky.
-- Staré sloupce poptávky zůstávají (píše je import z Airtable).
--
-- Do shops, shop_orders, attachments ani CHECKu poptavky_udalosti se
-- nesahá. Cizí klíč na shop_orders přidává až poslední příkaz, ať zámek
-- tabulky, kterou čte každý požadavek Toneráčku, trvá co nejkratší dobu;
-- lock_timeout jako v 058: radši ať start spadne a zkusí se znovu.
-- Hlídá test/migrace-067.test.js.

SET LOCAL lock_timeout = '2s';

-- ── Řetěz dokladů a faktura po zaplacení ──────────────────────
-- Karta Navázané doklady a faktura po zaplacení hledají faktury
-- objednávky a fakturu ze zálohovky; order_id dnes index nemá.
CREATE INDEX IF NOT EXISTS accounting_invoices_order_idx
  ON accounting_invoices (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS accounting_invoices_proforma_idx
  ON accounting_invoices (proforma_invoice_id) WHERE proforma_invoice_id IS NOT NULL;

-- ── Vydané nabídky ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS nabidky (
  id               TEXT PRIMARY KEY,
  cislo            TEXT NOT NULL UNIQUE,
  poptavka_id      TEXT NOT NULL REFERENCES poptavky(id) ON DELETE CASCADE,
  stav             TEXT NOT NULL DEFAULT 'rozpracovana'
                   CHECK (stav IN ('rozpracovana', 'odeslana', 'schvalena', 'odmitnuta', 'zrusena')),
  nazev            TEXT NOT NULL DEFAULT '',
  jmeno            TEXT NOT NULL DEFAULT '',
  email            TEXT NOT NULL DEFAULT '',
  telefon          TEXT NOT NULL DEFAULT '',
  firma            TEXT NOT NULL DEFAULT '',
  ico              TEXT NOT NULL DEFAULT '',
  jazyk            TEXT NOT NULL DEFAULT 'cs',
  crm_contact_id   TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
  crm_company_id   TEXT REFERENCES crm_companies(id) ON DELETE SET NULL,
  text             TEXT NOT NULL DEFAULT '',
  plati_do         DATE,
  odeslana_at      TIMESTAMPTZ,
  odesila_od       TIMESTAMPTZ,
  rozhodnuto_at    TIMESTAMPTZ,
  duvod_odmitnuti  TEXT NOT NULL DEFAULT '',
  poznamka_obsluhy TEXT NOT NULL DEFAULT '',
  zaplaceno_at     TIMESTAMPTZ,
  shop_order_id    TEXT,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  modified_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT nabidky_objednavka_jen_schvalena CHECK (shop_order_id IS NULL OR stav = 'schvalena')
);

COMMENT ON COLUMN nabidky.poptavka_id   IS 'Poptávka, ke které nabídka je. E-shop, rozsah práv, lhůta uchování i kdo vyřizuje se řídí jí.';
COMMENT ON COLUMN nabidky.odesila_od    IS 'Zábor odesílání e-mailem: mladší než minuta brání schválení, úpravám i druhému odeslání.';
COMMENT ON COLUMN nabidky.zaplaceno_at  IS 'Kdy One SEIL přijal platbu zálohovky a vystavil konečnou fakturu. Nastaví se jednou, nemaže se.';
COMMENT ON COLUMN nabidky.shop_order_id IS 'Objednávka e-shopu, která vznikla schválením. Má ji jen schválená nabídka.';

CREATE INDEX IF NOT EXISTS nabidky_poptavka_idx  ON nabidky (poptavka_id);
CREATE INDEX IF NOT EXISTS nabidky_stav_idx      ON nabidky (stav);
CREATE INDEX IF NOT EXISTS nabidky_vytvoreno_idx ON nabidky (created_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS nabidky_objednavka_idx ON nabidky (shop_order_id) WHERE shop_order_id IS NOT NULL;

-- ── Řádky nabídky ─────────────────────────────────────────────
-- Tvar poptavky_polozky: celé koruny s DPH, doprava jako řádek se SKU
-- DOPRAVA. Objednávka z nabídky má pak stejný součet.
CREATE TABLE IF NOT EXISTS nabidky_polozky (
  id          BIGSERIAL PRIMARY KEY,
  nabidka_id  TEXT NOT NULL REFERENCES nabidky(id) ON DELETE CASCADE,
  poradi      INTEGER NOT NULL DEFAULT 0,
  sku         TEXT NOT NULL DEFAULT '',
  nazev       TEXT NOT NULL,
  pocet       INTEGER NOT NULL DEFAULT 1 CHECK (pocet > 0),
  cena_za_kus INTEGER NOT NULL DEFAULT 0,
  poznamka    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS nabidky_polozky_nabidka_idx ON nabidky_polozky (nabidka_id, poradi, id);

-- ── Historie nabídky ──────────────────────────────────────────
-- Každé odeslání ukládá snímek (předmět, komu, řádky, součet, text,
-- platnost): schválení po pozdější úpravě pak chce potvrzení.
CREATE TABLE IF NOT EXISTS nabidky_udalosti (
  id          BIGSERIAL PRIMARY KEY,
  nabidka_id  TEXT NOT NULL REFERENCES nabidky(id) ON DELETE CASCADE,
  druh        TEXT NOT NULL
              CHECK (druh IN ('zalozena', 'uprava', 'odeslana', 'rozhodnuti', 'objednavka', 'platba', 'upozorneni')),
  text        TEXT NOT NULL DEFAULT '',
  detail      JSONB NOT NULL DEFAULT '{}',
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS nabidky_udalosti_nabidka_idx ON nabidky_udalosti (nabidka_id, created_at, id);

-- ── Přístup ───────────────────────────────────────────────────
-- Nový klíč bez uloženého řádku znamená „vidí“ (src/access.js). Nabídky
-- vyřizuje ten, kdo vyřizuje poptávky: právo převezme uložené hodnoty
-- Přijatých poptávek, uložený řádek se nepřepíše.
INSERT INTO user_access (user_id, access_key, allowed, updated_at)
SELECT user_id, 'ucetnictvi.vydane-nabidky', allowed, NOW()
  FROM user_access
 WHERE access_key = 'ucetnictvi.poptavky'
ON CONFLICT (user_id, access_key) DO NOTHING;

-- ── Objednávka z nabídky (poslední příkaz) ────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'nabidky_shop_order_fkey') THEN
    ALTER TABLE nabidky ADD CONSTRAINT nabidky_shop_order_fkey
      FOREIGN KEY (shop_order_id) REFERENCES shop_orders(id) ON DELETE SET NULL;
  END IF;
END $$;
