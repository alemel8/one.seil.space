-- ============================================================
-- one.seil.space – Rozpracovaná inventura
-- ============================================================
-- Napočítané kusy se ukládají průběžně, kartu po kartě, a zásobu mění až
-- zaúčtování celé inventury (src/inventura-rozpracovana.js). Rozpracovaná
-- inventura je jedna společná: počítat může víc lidí na víc zařízeních
-- a vydrží přes filtr, stránkování i zavření prohlížeče.
--
-- `znacka` je stav karty v okamžiku počítání (znackyKaret v src/sklad.js):
-- když se do zaúčtování změní, karta čeká na kontrolu a nic se nezaúčtuje.
-- `odeslane` jsou id rezervací, které už fyzicky odešly.
--
-- Jen přidává: jedna tabulka, řádky mizí se zaúčtováním. Hlídá
-- test/migrace-103.test.js.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS sklad_inventura_rozpracovana (
  sklad_polozka_id  INTEGER     PRIMARY KEY REFERENCES sklad_polozky(id) ON DELETE CASCADE,
  napocitano        INTEGER     NOT NULL CHECK (napocitano BETWEEN 0 AND 100000),
  znacka            TEXT        NOT NULL,
  odeslane          BIGINT[]    NOT NULL DEFAULT '{}',
  ulozil            INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
