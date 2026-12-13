-- ============================================================
-- one.seil.space – Veřejné ID záznamů (UUID v adrese)
-- ============================================================
-- Rozhodnutí majitele 13. 12. 2026: v adrese záznamu není pořadové číslo
-- (prozrazuje počty a dá se procházet), ale náhodné UUID, nejvýš 32 znaků.
-- Každá tabulka se sloupcem `id` dostane `public_id`: 32 malých hex znaků
-- z gen_random_uuid() bez pomlček, unikátní, vyplní ho databáze sama (i u
-- INSERTu starého kontejneru, který o sloupci neví). Aplikace ho nikdy
-- nezapisuje, jen podle něj hledá; číselné nebo dosavadní id dál drží
-- vazby mezi tabulkami a stará adresa jen přesměruje.
--
-- Výjimka: users.public_id z migrace 024 (12 znaků) zůstává, odkazy na Tým
-- se nemění. Tabulky bez `id` (vazební, čítače, kurzy, session) nic
-- nedostanou: nemají vlastní záznam s adresou.
--
-- Výchozí hodnota je volatilní, takže ADD COLUMN každou tabulku jednou
-- přepíše (každý řádek dostane vlastní hodnotu). Tabulky One SEIL mají
-- tisíce až desetitisíce řádků a žádná nedrží soubory (bytea), přepis tak
-- trvá zlomky sekundy. Opakované spuštění nic nemění.
--
-- Nové tabulky musí mít `public_id` rovnou: hlídá to test/public-id.test.js.

SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  t record;
  n integer := 0;
BEGIN
  FOR t IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace ns ON ns.oid = c.relnamespace
     WHERE ns.nspname = current_schema()
       AND c.relkind = 'r' AND NOT c.relispartition
       AND EXISTS (SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid = c.oid AND a.attname = 'id' AND a.attnum > 0 AND NOT a.attisdropped)
       AND NOT EXISTS (SELECT 1 FROM pg_attribute a
                        WHERE a.attrelid = c.oid AND a.attname = 'public_id' AND a.attnum > 0 AND NOT a.attisdropped)
     ORDER BY c.relname
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN public_id TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, %L, %L)',
      t.relname, '-', '');
    EXECUTE format('CREATE UNIQUE INDEX %I ON %I (public_id)', left(t.relname, 48) || '_public_id_key', t.relname);
    n := n + 1;
  END LOOP;
  RAISE NOTICE 'public_id: přidáno do % tabulek', n;
END $$;
