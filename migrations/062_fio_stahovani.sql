-- Stav automatického stahování pohybů z Fio API (src/fio-banka.js).
--
-- Jeden řádek na token. Samotný token v databázi není, jen otisk (začátek
-- SHA-256), podle kterého plánovač pozná, že jde o token, se kterým už
-- stahoval. Účet se doplní po prvním úspěšném stažení z hlavičky odpovědi;
-- do té doby (překlep v tokenu, token ještě neaktivní) je NULL a chyba
-- se přesto má kam zapsat.
--
-- stazeno_do: den, do kterého je účet stažený. Další běh stahuje od něj
-- s týdenním překryvem, duplicity hlídá UNIQUE external_id v
-- accounting_bank_transactions. Nový token k účtu, který už se stahoval
-- (prodloužení po vypršení), převezme stazeno_do po předchozím tokenu,
-- takže se doplní i dny, kdy stahování stálo.

CREATE TABLE IF NOT EXISTS fio_stahovani (
  token_otisk        TEXT PRIMARY KEY,
  bank_account_id    INTEGER REFERENCES accounting_bank_accounts(id) ON DELETE SET NULL,
  stazeno_do         DATE,
  posledni_pokus_at  TIMESTAMPTZ,
  posledni_uspech_at TIMESTAMPTZ,
  chyba              TEXT,
  chyba_od           TIMESTAMPTZ,
  novych_celkem      INTEGER NOT NULL DEFAULT 0,
  sparovano_celkem   INTEGER NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
