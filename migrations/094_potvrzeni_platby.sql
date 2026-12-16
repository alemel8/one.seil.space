-- ============================================================
-- one.seil.space – Potvrzení přijaté platby převodem a QR platbou
-- ============================================================
-- Požadavek majitele 16. 12. 2026: zákazník, který zaplatil převodem nebo
-- QR platbou, neví, že peníze dorazily, a volá. Po zaplacení zálohové
-- faktury mu e-shop pošle e-mail „Platbu za objednávku #… jsme přijali“
-- s větou, že objednávku začínáme vyřizovat (src/potvrzeni-platby.js). Teď
-- Dílna Vlněnka a Toneráček, další e-shopy přepínačem v Nastavení → Eshopy →
-- Identita e-mailů.
--
-- **shops.potvrzeni_platby**: přepínač e-shopu, výchozí FALSE.
--
-- **shops.potvrzeni_platby_od**: poslední zapnutí (přepnutí z vypnuto na
-- zapnuto, vypnutí hodnotu nechá). Potvrzení jde jen k platbám, které One
-- SEIL zapsal potom (okamzikZaplaceniSql v src/zaplaceni-zalohove.js), a jen
-- s dnem platby nejvýš 7 dní starým: nasazení ani zapnutí nerozešle e-maily
-- ke starým objednávkám, dodatečně spárovaná ani importovaná stará platba
-- taky ne.
--
-- **potvrzeni_plateb**: deník odeslání, jeden řádek na objednávku, takže
-- nejvýš jedno potvrzení. Chyba se zkouší znovu po 15 a 30 minutách
-- (pokusu), trvalá chyba (neúplná identita e-shopu, neplatná adresa) končí
-- hned. Bez vlastního id, záznam s adresou to není (test/public-id.test.js).
--
-- Starý kontejner běží nad novým schématem: jen přidané sloupce (FALSE,
-- NULL) a nová tabulka. Jediný UPDATE zapne Dílnu a Toneráček od okamžiku
-- migrace.
--
-- Hlídá test/migrace-094.test.js.

SET LOCAL lock_timeout = '2s';

ALTER TABLE shops ADD COLUMN IF NOT EXISTS potvrzeni_platby BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE shops ADD COLUMN IF NOT EXISTS potvrzeni_platby_od TIMESTAMPTZ;
COMMENT ON COLUMN shops.potvrzeni_platby IS 'Zákazník dostane e-mail, že platba převodem (i QR) dorazila a objednávku začínáme vyřizovat.';
COMMENT ON COLUMN shops.potvrzeni_platby_od IS 'Poslední zapnutí potvrzení platby: jde jen k platbám zapsaným potom.';

CREATE TABLE IF NOT EXISTS potvrzeni_plateb (
  order_id          TEXT PRIMARY KEY REFERENCES shop_orders(id) ON DELETE CASCADE,
  shop_id           INTEGER NOT NULL REFERENCES shops(id),
  proforma_id       TEXT REFERENCES accounting_invoices(id) ON DELETE SET NULL,
  email             TEXT NOT NULL,
  stav              TEXT NOT NULL CHECK (stav IN ('odeslano', 'chyba')),
  pokusu            SMALLINT NOT NULL DEFAULT 1 CHECK (pokusu >= 1),
  chyba             TEXT NOT NULL DEFAULT '',
  resend_id         TEXT NOT NULL DEFAULT '',
  posledni_pokus_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  odeslano_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
COMMENT ON TABLE potvrzeni_plateb IS 'Potvrzení přijaté platby zákazníkovi: jeden řádek na objednávku, stav odeslano nebo chyba s počtem pokusů.';

UPDATE shops SET potvrzeni_platby = TRUE, potvrzeni_platby_od = NOW()
 WHERE slug IN ('toneracek', 'dilnavlnenka') AND NOT potvrzeni_platby;
