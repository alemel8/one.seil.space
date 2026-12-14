// Migrace 092 (detail úkolu na záložkách) poběží při startu nad živou
// databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - v existujících tabulkách jen sloupec tasks.poznamky s konstantní
//    výchozí hodnotou (bez přepisu tabulky), žádný UPDATE, DELETE ani DROP;
//  - nové tabulky task_interakce, task_zpravy, task_zminky s odkazy jen na
//    tasks, users a sebe, public_id u tabulek s id (pravidlo migrace 081);
//  - v databázi: prázdný text neprojde, neznámý druh neprojde, označení
//    jednou na zprávu a člověka, kaskády se smazáním úkolu a zprávy, autor
//    po smazání účtu zůstane jako NULL.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-092.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyUzivatel, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/092_ukoly_detail.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('nové tabulky s odkazy jen na tasks, users a sebe, public_id u tabulek s id', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['task_interakce', 'task_zpravy', 'task_zminky']);
  const povolene = new Set(['tasks', 'users', 'task_zpravy']);
  for (const p of PRIKAZY.filter((x) => x.startsWith('CREATE TABLE'))) {
    for (const cil of odkazy(p)) assert.ok(povolene.has(cil), `${p.slice(0, 50)} → ${cil}`);
    if (/\bid BIGINT GENERATED/.test(p)) assert.match(p, /public_id TEXT NOT NULL DEFAULT replace\(gen_random_uuid\(\)::text, '-', ''\) UNIQUE/);
  }
});

test('existující tabulky: jen přidaný sloupec tasks.poznamky s konstantní výchozí hodnotou', () => {
  const zmeny = PRIKAZY.filter((p) => !/^(SET LOCAL|CREATE TABLE IF NOT EXISTS|CREATE INDEX IF NOT EXISTS|COMMENT ON)/.test(p));
  assert.deepEqual(zmeny, ["ALTER TABLE tasks ADD COLUMN IF NOT EXISTS poznamky TEXT NOT NULL DEFAULT ''"]);
  for (const p of PRIKAZY) assert.doesNotMatch(p, /^(UPDATE|DELETE|DROP|TRUNCATE|INSERT)\b|\bDROP\b/i, p.slice(0, 60));
});

test('databáze: kontroly textu a druhu, označení jednou, kaskády', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m092${Date.now()}`;
    await tx.unsafe(OBSAH);

    const clovek = await novyUzivatel(tx, `${r}@ukoly-test.cz`);
    const [{ id: ukol }] = await tx`INSERT INTO tasks (id, code, summary) VALUES (${r}, ${r}, 'Úkol') RETURNING id`;
    const [{ poznamky }] = await tx`SELECT poznamky FROM tasks WHERE id = ${ukol}`;
    assert.equal(poznamky, '', 'výchozí poznámky');

    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO task_interakce (task_id, user_id, druh, text) VALUES (${ukol}, ${clovek}, 'poznamka', '  ')`), '23514', 'prázdná poznámka');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO task_interakce (task_id, user_id, druh, text) VALUES (${ukol}, ${clovek}, 'jiny', 'x')`), '23514', 'neznámý druh');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO task_zpravy (task_id, user_id, text) VALUES (${ukol}, ${clovek}, '')`), '23514', 'prázdná zpráva');

    await tx`INSERT INTO task_interakce (task_id, user_id, druh, text) VALUES (${ukol}, ${clovek}, 'poznamka', 'Poznámka')`;
    const [z] = await tx`INSERT INTO task_zpravy (task_id, user_id, text) VALUES (${ukol}, ${clovek}, 'Ahoj') RETURNING id, public_id`;
    assert.match(z.public_id, /^[0-9a-f]{32}$/);
    await tx`INSERT INTO task_zminky (zprava_id, task_id, user_id) VALUES (${z.id}, ${ukol}, ${clovek})`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO task_zminky (zprava_id, task_id, user_id) VALUES (${z.id}, ${ukol}, ${clovek})`), '23505', 'označení jednou');

    await tx`DELETE FROM task_zpravy WHERE id = ${z.id}`;
    assert.equal((await tx`SELECT 1 FROM task_zminky WHERE zprava_id = ${z.id}`).length, 0, 'označení zmizí se zprávou');

    const [z2] = await tx`INSERT INTO task_zpravy (task_id, user_id, text) VALUES (${ukol}, ${clovek}, 'Druhá') RETURNING id`;
    await tx`DELETE FROM users WHERE id = ${clovek}`;
    const [autor] = await tx`SELECT user_id FROM task_zpravy WHERE id = ${z2.id}`;
    assert.equal(autor.user_id, null, 'zpráva zůstane bez autora');

    await tx`DELETE FROM tasks WHERE id = ${ukol}`;
    const [{ n }] = await tx`SELECT (SELECT COUNT(*) FROM task_interakce WHERE task_id = ${ukol}) + (SELECT COUNT(*) FROM task_zpravy WHERE task_id = ${ukol}) AS n`;
    assert.equal(Number(n), 0, 'osa i zprávy zmizí s úkolem');
  });
});
