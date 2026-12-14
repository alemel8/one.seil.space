-- Marketing → Emailing: publikum zákazníků e-shopu (src/emailing-publikum.js).
--
-- Rozesílky z migrace 088 znaly jen segment pletařek Dílny. Toneráček
-- potřebuje zákazníky: ty z objednávek v One SEIL (od září 2026) a historické
-- ze starého obchodu, které One SEIL nezná a obsluha je nahraje ze souboru.
-- Migrace přidává tabulku, rozšiřuje dva výčty v CHECK a přidává příznak
-- e-shopu odhlaseni_na_webu, nic nemaže.
--
-- Číslo 089: 085 až 087 drží rozpracované vydané objednávky dodavatelům.
SET LOCAL lock_timeout = '2s';

-- ── Nahrané kontakty publika ────────────────────────────────────
-- Jeden řádek na e-shop, nahrání a adresu: `zdroj` je popisek nahrání
-- („Starý obchod 2016–2023“), podle něj jde celé nahrání smazat, a adresa ze
-- dvou nahrání má dva řádky (segment ji vezme jednou). Souhlas se
-- zasíláním obchodních sdělení (`souhlas_at`) jen s datem z původního
-- systému; odvolaný souhlas se do tabulky nezapíše, adresa jde rovnou mezi
-- odhlášené (rozesilky_adresy, zdroj 'import'). Do gitu ani do migrací
-- osobní údaje nepatří: data přicházejí jen nahráním v administraci.
CREATE TABLE IF NOT EXISTS emailing_kontakty (
  shop_id             INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  email               TEXT NOT NULL CHECK (email <> '' AND email = lower(email)),
  jmeno               TEXT NOT NULL DEFAULT '',
  zdroj               TEXT NOT NULL CHECK (zdroj <> ''),
  objednavek          INTEGER NOT NULL DEFAULT 0 CHECK (objednavek >= 0),
  posledni_objednavka DATE,
  souhlas_at          TIMESTAMPTZ,
  firma               BOOLEAN NOT NULL DEFAULT FALSE,
  nahrano_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  nahral              INTEGER REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (shop_id, zdroj, email)
);

CREATE INDEX IF NOT EXISTS emailing_kontakty_adresa_idx ON emailing_kontakty (shop_id, email);

COMMENT ON TABLE emailing_kontakty IS
  'Kontakty publika e-shopu nahrané ze souboru (historičtí zákazníci, odběratelé novinek starého obchodu).';

-- ── Segmenty a zdroj odhlášení ──────────────────────────────────
-- zakaznici = objednávky v One SEIL + nahraní zákazníci, souhlas = souhlas
-- s obchodními sděleními (účet e-shopu nebo nahraný souhlas).
ALTER TABLE rozesilky DROP CONSTRAINT IF EXISTS rozesilky_segment_check;
ALTER TABLE rozesilky ADD CONSTRAINT rozesilky_segment_check
  CHECK (segment IN ('pletarky', 'zakaznici', 'souhlas'));

-- 'import' = adresa byla odhlášená už v původním systému a přišla s nahráním.
ALTER TABLE rozesilky_adresy DROP CONSTRAINT IF EXISTS rozesilky_adresy_zdroj_check;
ALTER TABLE rozesilky_adresy ADD CONSTRAINT rozesilky_adresy_zdroj_check
  CHECK (zdroj IN ('', 'odkaz', 'pokladna', 'rucne', 'import'));

-- ── Odhlášení na webu e-shopu ───────────────────────────────────
-- Každý marketingový e-mail má odkaz {web}/odhlaseni?t=… a jednoklik
-- {web}/api/odhlaseni. Dokud je web e-shopu nemá, odkaz vede do prázdna
-- a e-mail nesmí odejít: bez příznaku nejde spustit rozesílku ani zapnout
-- e-mail po objednávce a už zapnutý se neposílá. Zapíná se v Nastavení →
-- Eshopy → Identita e-mailů. Ke dni migrace stránku má jen web Dílny
-- (toneracek.cz/odhlaseni vrací 404).
ALTER TABLE shops ADD COLUMN IF NOT EXISTS odhlaseni_na_webu BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE shops SET odhlaseni_na_webu = TRUE WHERE slug = 'dilnavlnenka';
