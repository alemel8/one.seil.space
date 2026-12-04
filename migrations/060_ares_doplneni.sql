-- ============================================================
-- one.seil.space – výsledky hromadného doplnění z ARES
-- ============================================================
-- Firmy → Doplnit z ARES (src/ares-doplneni.js) běží na pozadí a stav
-- držel jen v paměti procesu. Každé nasazení server restartuje, takže
-- výsledek (počty a seznamy firem, které ARES nezná, mají neplatné IČO
-- nebo nesedící adresu) zmizel dřív, než si ho kdo prošel. Teď se
-- průběžně ukládá sem: seznam firem ukáže poslední výsledek i po
-- restartu a běh, který restart přerušil, ohlásí jako přerušený.
--
-- `stav` je celý objekt stavu z ares-doplneni.js (počty, `pole`, seznamy
-- `nezname`, `neplatne`, `nesedi`, `chyby` po nejvýš 200 firmách).
-- Řádek na běh; čte se jen ten poslední.

CREATE TABLE IF NOT EXISTS ares_doplneni (
  id          SERIAL PRIMARY KEY,
  zacatek     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  konec       TIMESTAMPTZ,
  spustil     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  stav        JSONB NOT NULL
);
