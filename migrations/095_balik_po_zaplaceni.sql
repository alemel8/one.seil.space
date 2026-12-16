-- ============================================================
-- one.seil.space – Balík Zásilkovny hned po zaplacení převodem
-- ============================================================
-- Požadavek majitele 16. 12. 2026: když zákazník zaplatí převodem nebo QR
-- platbou, detail objednávky ukazuje zaplacenou zálohovou fakturu, ale štítek
-- Zásilkovny nevznikne (balík dosud vznikal až v expedici do skladu nebo při
-- přepnutí na Vyřízena, Dílna Vlněnka expedici nemá). Nově One SEIL požádá web
-- e-shopu o balík (POST /api/orders/podat-balik) hned po přijetí platby
-- (src/balik-po-zaplaceni.js) a na detailu objednávky jde balík podat ikonou.
--
-- **podani_baliku**: stav žádostí o balík k objednávce, jeden řádek na
-- objednávku. Sloupce shop_orders se nemění: weby e-shopů dostávají
-- objednávku jako o.* (/api/toneracek/*, /api/eshop/*) a nový sloupec by
-- změnil odpověď. Číslo zásilky zůstává jediným zdrojem pravdy o balíku
-- (shop_orders.tracking_number), tady je jen průběh žádostí:
--   pokusu             všechny žádosti o balík (automat, expedice, vyřízení,
--                      ikona); automat po zaplacení zkouší jen do 3;
--   kod                výsledek poslední žádosti, '' = bez pokusu nebo úspěch;
--                      'bez-odpovedi' se zapíše PŘED voláním webu, takže pád
--                      procesu uprostřed se čte jako nejistý výsledek;
--                      'nejiste' = web vrátil 502 „Balík se nepodařilo
--                      podat…“ (zásilka mohla vzniknout, jen číslo nedorazilo),
--                      znovu žádá jen ikona na detailu (automat, vyřízení ani
--                      expedice ne);
--   chyba              text pro detail a push, nejvýš 500 znaků;
--   posledni_pokus_at  začátek poslední žádosti (odstup automatu 30 min ×
--                      pokusy, 5 min po timeoutu se nežádá znovu);
--   podano_at          kdy žádost skončila číslem zásilky;
--   zdroj, uzivatel_id kdo žádal naposledy (automat | expedice | vyrizeni | rucne).
-- Bez vlastního id: záznam s adresou to není (test/public-id.test.js).
--
-- **shops.balik_po_zaplaceni**, **balik_po_zaplaceni_od**: přepínač e-shopu
-- (Nastavení → Eshopy → Expedice do skladu) a okamžik zapnutí. Automat
-- podává balík jen k platbám, které One SEIL zapsal od tohoto okamžiku
-- (okamzikZaplaceniSql v src/zaplaceni-zalohove.js), starší zaplacené
-- objednávky bez balíku podá obsluha ikonou na detailu. Rozhodnutí majitele
-- 16. 12. 2026: Toneráček i Dílna Vlněnka hned, další e-shopy přepínačem.
--
-- Starý kontejner běží nad novým schématem: jen nová tabulka a přidané
-- sloupce s výchozí hodnotou; zapnutý přepínač starý kód nečte.
--
-- Hlídá test/migrace-095.test.js.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS podani_baliku (
  order_id          TEXT        PRIMARY KEY REFERENCES shop_orders(id) ON DELETE CASCADE,
  pokusu            SMALLINT    NOT NULL DEFAULT 0 CHECK (pokusu >= 0),
  kod               TEXT        NOT NULL DEFAULT ''
                    CHECK (kod IN ('', 'bez-odpovedi', 'chyba-webu', 'nejiste', 'odmitnuto', 'nastaveni', 'bez-vydejniho-mista', 'bez-emailu')),
  chyba             TEXT        NOT NULL DEFAULT '' CHECK (char_length(chyba) <= 500),
  posledni_pokus_at TIMESTAMPTZ,
  podano_at         TIMESTAMPTZ,
  zdroj             TEXT        NOT NULL DEFAULT '' CHECK (zdroj IN ('', 'automat', 'expedice', 'vyrizeni', 'rucne')),
  uzivatel_id       INT         REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE podani_baliku IS
  'Žádosti One SEIL o balík Zásilkovny na webu e-shopu (podat-balik), řádek na objednávku. Číslo zásilky je dál v shop_orders.tracking_number. Migrace 095.';
COMMENT ON COLUMN podani_baliku.pokusu IS 'Počet žádostí o balík ze všech cest, automat po zaplacení zkouší nejvýš 3.';
COMMENT ON COLUMN podani_baliku.kod IS 'Výsledek poslední žádosti: prázdné = bez pokusu nebo úspěch, bez-odpovedi se zapíše před voláním webu, nejiste = web balík nepotvrdil a zásilka mohla vzniknout.';
COMMENT ON COLUMN podani_baliku.chyba IS 'Text chyby poslední žádosti pro detail objednávky a push, nejvýš 500 znaků.';
COMMENT ON COLUMN podani_baliku.posledni_pokus_at IS 'Začátek poslední žádosti o balík.';
COMMENT ON COLUMN podani_baliku.podano_at IS 'Kdy žádost skončila číslem zásilky.';
COMMENT ON COLUMN podani_baliku.zdroj IS 'Kdo žádal naposledy: automat (po zaplacení), expedice, vyrizeni, rucne (ikona na detailu).';

ALTER TABLE shops ADD COLUMN IF NOT EXISTS balik_po_zaplaceni BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE shops ADD COLUMN IF NOT EXISTS balik_po_zaplaceni_od TIMESTAMPTZ;
COMMENT ON COLUMN shops.balik_po_zaplaceni IS 'Balík Zásilkovny hned po přijetí platby převodem nebo QR (src/balik-po-zaplaceni.js), vypnuto = balík vzniká při expedici nebo vyřízení.';
COMMENT ON COLUMN shops.balik_po_zaplaceni_od IS 'Kdy se přepínač balíku po zaplacení naposledy zapnul: automat bere jen platby zapsané od té chvíle.';

-- Rozhodnutí majitele 16. 12. 2026: Toneráček a Dílna Vlněnka hned.
-- Toneráček bere jen platby zapsané po nasazení. Dílna od 16. 12. 2026
-- 13:33 pražského času: ve 13:33:31 jednorázový běh v produkčním kontejneru
-- podal balík všem zaplaceným převodům Dílny bez štítku (4 objednávky, čísla
-- Z… jsou v One SEIL), automat dožene převody zaplacené mezi tím během a
-- nasazením. Objednávky s číslem zásilky automat vynechá.
UPDATE shops SET balik_po_zaplaceni = TRUE,
       balik_po_zaplaceni_od = CASE WHEN slug = 'dilnavlnenka'
                                    THEN TIMESTAMPTZ '2026-12-16 13:33:00 Europe/Prague'
                                    ELSE NOW() END
 WHERE slug IN ('toneracek', 'dilnavlnenka') AND NOT balik_po_zaplaceni;
