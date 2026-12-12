// Migrace 079 (Přístupy → rozsah podprojektů) poběží při startu nad živou
// databází. Hlídá se:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jediná nová tabulka user_podprojekty, odkazuje na users
//    a project_items s kaskádou, index jen nad ní;
//  - existující tabulky se nemění: jediný zápis je převod výběru
//    z user_eshopy do nové tabulky, žádný ALTER, UPDATE, DELETE ani DROP
//    (user_eshopy a users.jen_vybrane_eshopy čte starý kontejner);
//  - v databázi: e-shop se převede na všechny své podprojekty, e-shop bez
//    podprojektu se nepřevede, vlajky lidí se nezmění, výběr je unikátní
//    a maže se kaskádou s člověkem i podprojektem.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-079.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyUzivatel, novyEshop, pokus } from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/079_rozsah_podprojektu.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('jediná nová tabulka user_podprojekty, odkazuje na users a project_items s kaskádou', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['user_podprojekty']);
  const tabulka = PRIKAZY.find(p => p.startsWith('CREATE TABLE'));
  assert.deepEqual(odkazy(tabulka).sort(), ['project_items', 'users']);
  assert.match(tabulka, /REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /REFERENCES project_items\(id\) ON DELETE CASCADE/);
  assert.match(tabulka, /PRIMARY KEY \(user_id, project_item_id\)/);
});

test('existující tabulky beze změny, jediný zápis je převod do user_podprojekty', () => {
  const zmeny = PRIKAZY.filter(p => !/^(SET LOCAL|CREATE TABLE IF NOT EXISTS user_podprojekty|COMMENT ON)/.test(p));
  assert.equal(zmeny.length, 2, zmeny.join('\n---\n'));
  assert.match(zmeny[0], /^CREATE INDEX IF NOT EXISTS \w+ ON user_podprojekty /);
  assert.match(zmeny[1], /^INSERT INTO user_podprojekty \(user_id, project_item_id\)\s+SELECT [\s\S]+FROM user_eshopy[\s\S]+ON CONFLICT DO NOTHING$/);
  for (const p of PRIKAZY) assert.doesNotMatch(p, /^(UPDATE|DELETE|DROP|TRUNCATE|ALTER)\b|\bDROP\b/i, p.slice(0, 60));
});

test('databáze: převod podle podprojektů, vlajky beze změny, kaskády', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `m079${Date.now()}`;
    const omezeny = await novyUzivatel(tx, `${r}@rozsah-test.cz`);
    const volny = await novyUzivatel(tx, `${r}-volny@rozsah-test.cz`);
    await tx`UPDATE users SET jen_vybrane_eshopy = TRUE WHERE id = ${omezeny}`;
    const sPodprojekty = await novyEshop(tx, r);
    const bezPodprojektu = await novyEshop(tx, `${r}b`);
    await tx`INSERT INTO crm_companies (id, name, company_type) VALUES (${`${r}-f`}, ${r}, 'Zákazník')`;
    await tx`INSERT INTO projects (id, company_id, name) VALUES (${`${r}-p`}, ${`${r}-f`}, ${r})`;
    for (const k of ['e1', 'e2']) {
      await tx`INSERT INTO project_items (id, project_id, type, name, shop_id) VALUES (${`${r}-${k}`}, ${`${r}-p`}, 'eshop', ${k}, ${sPodprojekty})`;
    }
    await tx`INSERT INTO project_items (id, project_id, type, name) VALUES (${`${r}-web`}, ${`${r}-p`}, 'web', 'web')`;
    await tx`INSERT INTO user_eshopy (user_id, shop_id) VALUES (${omezeny}, ${sPodprojekty}), (${omezeny}, ${bezPodprojektu}), (${volny}, ${sPodprojekty})`;

    await tx.unsafe(OBSAH);

    const vyber = await tx`SELECT project_item_id FROM user_podprojekty WHERE user_id = ${omezeny} ORDER BY 1`;
    assert.deepEqual(vyber.map(v => v.project_item_id), [`${r}-e1`, `${r}-e2`], 'všechny podprojekty e-shopu, web ne');
    // Výběr se převede i neomezenému (platí, až mu omezení někdo zapne),
    // vlajky zůstanou, jak byly. Počet v celé tabulce by rušily souběžné testy.
    const vlajky = await tx`SELECT id, jen_vybrane_eshopy FROM users WHERE id IN (${omezeny}, ${volny}) ORDER BY id`;
    assert.deepEqual(vlajky.map(u => u.jen_vybrane_eshopy), [true, false], 'vlajky lidí se nemění');
    const [{ v }] = await tx`SELECT COUNT(*)::int AS v FROM user_podprojekty WHERE user_id = ${volny}`;
    assert.equal(v, 2, 'neomezenému se výběr převede taky');

    await tx.unsafe(OBSAH);
    const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM user_podprojekty WHERE user_id = ${omezeny}`;
    assert.equal(n, 2, 'opakované spuštění nic nezdvojí');

    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO user_podprojekty (user_id, project_item_id) VALUES (${omezeny}, ${`${r}-e1`})`), '23505', 'podprojekt jednou na člověka');
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO user_podprojekty (user_id, project_item_id) VALUES (${omezeny}, 'neexistuje')`), '23503', 'jen existující podprojekt');

    await tx`DELETE FROM project_items WHERE id = ${`${r}-e1`}`;
    const [{ m }] = await tx`SELECT COUNT(*)::int AS m FROM user_podprojekty WHERE user_id = ${omezeny}`;
    assert.equal(m, 1, 'kaskáda se smazáním podprojektu');

    await tx`DELETE FROM users WHERE id = ${omezeny}`;
    const [{ k }] = await tx`SELECT COUNT(*)::int AS k FROM user_podprojekty WHERE user_id = ${omezeny}`;
    assert.equal(k, 0, 'kaskáda se smazáním člověka');
  });
});
