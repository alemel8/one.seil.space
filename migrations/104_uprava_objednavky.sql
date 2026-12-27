-- ============================================================
-- one.seil.space – Úprava položek přijaté objednávky
-- ============================================================
-- Požadavek majitele 27. 12. 2026: položky přijaté objednávky z e-shopu jde
-- vyměnit, odebrat nebo změnit jejich počet (src/uprava-objednavky.js).
-- Tabulka drží historii úprav: položky před a po, celkovou cenu, kolik
-- zákazník zaplatil a kolik se mu má vrátit, a co se stalo s dobírkou
-- u Zásilkovny. Objednávka sama (shop_order_items) nese jen poslední stav.
--
-- `zaplaceno` je částka, kterou zákazník skutečně zaplatil (u karty celková
-- cena před první úpravou): další úprava ji už z objednávky nezjistí.
--
-- Jen přidává: jedna tabulka. Hlídá test/migrace-104.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS objednavky_upravy (
  id            BIGINT        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id     TEXT          NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  order_id      TEXT          NOT NULL REFERENCES shop_orders(id) ON DELETE CASCADE,
  pred          JSONB         NOT NULL,
  po            JSONB         NOT NULL,
  celkem_pred   NUMERIC(12,2) NOT NULL,
  celkem_po     NUMERIC(12,2) NOT NULL,
  zaplaceno     NUMERIC(12,2),
  vratit        NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (vratit >= 0),
  dobirka       TEXT          NOT NULL DEFAULT '' CHECK (dobirka IN ('', 'zmenena', 'nova-zasilka')),
  upozorneni    JSONB         NOT NULL DEFAULT '[]',
  created_by    INTEGER       REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS objednavky_upravy_order_idx ON objednavky_upravy (order_id, id);
