-- ============================================================
-- one.seil.space – detail úkolu na záložkách
-- ============================================================
-- Požadavek majitele 14. 12. 2026: detail úkolu se rozdělí na záložky
-- Základní informace, Interakce, To-Do, Naměřený čas a Komunikace
-- (src/ukoly.js, src/routes/work.js).
--
-- **tasks.poznamky**: obecné poznámky k úkolu vedle popisu (Základní
-- informace). Přidání sloupce s konstantní výchozí hodnotou nepřepisuje
-- tabulku, zámek trvá jen okamžik.
--
-- **task_interakce**: časová osa úkolu. Ruční poznámky (druh poznamka)
-- a záznamy, které aplikace zapisuje sama při změně stavu, řešitele,
-- termínu, priority, textů úkolu a To-Do. Text je hotová věta pro čtení,
-- záznam se nikdy nepřepočítává.
--
-- **task_zpravy** a **task_zminky**: chat na záložce Komunikace. Zmínka
-- (@Jméno Příjmení) dává označenému přístup k úkolu, i když ho neřeší ani
-- nezaložil (src/ukoly.js ukolVRozsahu), a pošle mu push.
--
-- V adrese se záznamy nikdy neobjeví, public_id mají podle pravidla
-- z migrace 081 pro každou tabulku s id. Hlídá test/migrace-092.test.js.

SET LOCAL lock_timeout = '2s';

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS poznamky TEXT NOT NULL DEFAULT '';

COMMENT ON COLUMN tasks.poznamky IS
  'Obecné poznámky k úkolu (záložka Základní informace), vedle popisu zadání.';

CREATE TABLE IF NOT EXISTS task_interakce (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id  TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  druh       TEXT NOT NULL CHECK (druh IN ('poznamka', 'stav', 'resitel', 'termin', 'priorita', 'upraveno', 'todo')),
  text       TEXT NOT NULL CHECK (btrim(text) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS task_interakce_ukol ON task_interakce (task_id, created_at);

COMMENT ON TABLE task_interakce IS
  'Časová osa úkolu: ruční poznámky a záznamy změn (stav, řešitel, termín, priorita, texty, To-Do).';
COMMENT ON COLUMN task_interakce.druh IS
  'poznamka = ruční zápis, ostatní zapisuje aplikace při změně (src/ukoly.js).';

CREATE TABLE IF NOT EXISTS task_zpravy (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id  TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  text       TEXT NOT NULL CHECK (btrim(text) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS task_zpravy_ukol ON task_zpravy (task_id, created_at);

COMMENT ON TABLE task_zpravy IS
  'Zprávy chatu úkolu (záložka Komunikace).';

CREATE TABLE IF NOT EXISTS task_zminky (
  zprava_id  BIGINT  NOT NULL REFERENCES task_zpravy(id) ON DELETE CASCADE,
  task_id    TEXT    NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (zprava_id, user_id)
);

CREATE INDEX IF NOT EXISTS task_zminky_clovek ON task_zminky (user_id, task_id);

COMMENT ON TABLE task_zminky IS
  'Kdo byl ve zprávě označen. Označený vidí úkol i bez role řešitele nebo autora (src/ukoly.js).';
