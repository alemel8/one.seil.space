// Veřejné ID záznamů (rozhodnutí 13. 12. 2026, migrace 081): každá tabulka
// s `id` má sloupec public_id, který jde do adres místo pořadového čísla.
// Migrace 081 ho přidala všem tabulkám, které tehdy existovaly; tabulka
// založená později ho musí mít ve vlastním CREATE TABLE:
//
//   public_id TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE
//
// Hlídá se:
//  - migrace po 081, která zakládá tabulku se sloupcem id, uvádí i public_id;
//  - v databázi: každá tabulka s `id` má public_id NOT NULL s unikátním
//    indexem a výchozí hodnotou z gen_random_uuid() (users z migrace 024 má 12 znaků).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/public-id.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import postgres from 'postgres';
import { prikazySql, DATABASE_URL, volbyDb } from './pomocnici/migrace-obchod.js';

const SLOZKA = new URL('../migrations/', import.meta.url);
const cislo = (soubor) => Number(soubor.match(/^(\d+)_/)?.[1] ?? 0);

/** CREATE TABLE příkazy migrace: [tabulka, tělo]. */
function zakladaneTabulky(obsah) {
  return prikazySql(obsah)
    .map((p) => p.match(/^CREATE TABLE (?:IF NOT EXISTS )?(\w+) \(([\s\S]*)\)$/i))
    .filter(Boolean)
    .map((m) => [m[1], m[2]]);
}

test('migrace po 081: nová tabulka s id má i public_id', () => {
  const pozdejsi = readdirSync(SLOZKA).filter((s) => s.endsWith('.sql') && cislo(s) > 81).sort();
  const chybi = [];
  for (const soubor of pozdejsi) {
    for (const [tabulka, telo] of zakladaneTabulky(readFileSync(new URL(soubor, SLOZKA), 'utf8'))) {
      if (!/(^|,)\s*id\s/i.test(telo)) continue;
      if (!/(^|,)\s*public_id\s+TEXT\s+NOT NULL\s+DEFAULT\s+replace\(gen_random_uuid\(\)::text,\s*'-',\s*''\)/i.test(telo)) chybi.push(`${soubor}: ${tabulka}`);
    }
  }
  assert.deepEqual(chybi, [], 'doplňte public_id podle hlavičky tohoto testu');
});

test('rozpoznání sloupců v CREATE TABLE', () => {
  const [[t, telo]] = zakladaneTabulky(`CREATE TABLE IF NOT EXISTS pokus (
    id SERIAL PRIMARY KEY,
    public_id TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE,
    nazev TEXT
  );`);
  assert.equal(t, 'pokus');
  assert.match(telo, /(^|,)\s*id\s/);
  assert.doesNotMatch('shop_id INTEGER, nazev TEXT', /(^|,)\s*id\s/, 'shop_id není id');
});

test('databáze: každá tabulka s id má public_id s unikátním indexem', volbyDb, async () => {
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    const tabulky = await sql`
      SELECT c.relname AS tabulka,
             p.attnotnull AS not_null,
             pg_get_expr(d.adbin, d.adrelid) AS vychozi,
             EXISTS (
               SELECT 1 FROM pg_index i
                WHERE i.indrelid = c.oid AND i.indisunique AND i.indnatts = 1 AND i.indkey[0] = p.attnum
             ) AS unikatni
        FROM pg_class c
        JOIN pg_namespace ns ON ns.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'id' AND a.attnum > 0 AND NOT a.attisdropped
        LEFT JOIN pg_attribute p ON p.attrelid = c.oid AND p.attname = 'public_id' AND p.attnum > 0 AND NOT p.attisdropped
        LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = p.attnum
       WHERE ns.nspname = current_schema() AND c.relkind = 'r' AND NOT c.relispartition
       ORDER BY 1`;
    assert.ok(tabulky.length > 50, `tabulek s id je ${tabulky.length}`);
    const vady = tabulky.flatMap((t) => {
      if (t.not_null === null) return [`${t.tabulka}: chybí public_id`];
      const v = [];
      if (!t.not_null) v.push(`${t.tabulka}: public_id může být NULL`);
      if (!t.unikatni) v.push(`${t.tabulka}: public_id bez unikátního indexu`);
      if (!/gen_random_uuid\(\)/.test(t.vychozi || '')) v.push(`${t.tabulka}: výchozí hodnota ${t.vychozi}`);
      return v;
    });
    assert.deepEqual(vady, []);
  } finally {
    await sql.end();
  }
});
