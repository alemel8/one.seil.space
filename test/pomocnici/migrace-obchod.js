// Společní pomocníci testů migrací katalogu a skladu (070, 071).
// Databázová část jede jen proti lokální databázi a v transakci, která se
// na konci vrátí – nic v ní nezůstane.

import assert from 'node:assert/strict';
import postgres from 'postgres';

/** Příkazy bez komentářů, každý na jednom řádku; blok DO $$ … $$ je jeden příkaz. */
export function prikazySql(obsah) {
  const bezKomentaru = obsah.split('\n').map((radek) => radek.replace(/--.*$/, '')).join('\n');
  const bloky = [];
  const sZastupci = bezKomentaru.replace(/DO \$\$[\s\S]*?\$\$/g, (blok) => `__BLOK${bloky.push(blok) - 1}__`);
  return sZastupci
    .split(';').map((p) => p.replace(/__BLOK(\d+)__/g, (_, i) => bloky[i]).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** Milisekundy z prvního příkazu `SET LOCAL lock_timeout = '…'`, jinak null. */
export function lockTimeoutMs(prikaz) {
  const shoda = prikaz.match(/^SET LOCAL lock_timeout = '(\d+)\s*(ms|s)?'$/i);
  if (!shoda) return null;
  return Number(shoda[1]) * ((shoda[2] || 'ms').toLowerCase() === 's' ? 1000 : 1);
}

/** Tabulky, které migrace zakládá (`CREATE TABLE IF NOT EXISTS x`). */
export function noveTabulky(prikazy) {
  return prikazy.map((p) => p.match(/^CREATE TABLE IF NOT EXISTS (\w+) \(/i)?.[1]).filter(Boolean);
}

/** Cíle všech `REFERENCES x(…)` v příkazu. */
export function odkazy(prikaz) {
  return [...prikaz.matchAll(/REFERENCES (\w+)\s*\(/gi)].map((m) => m[1]);
}

export const DATABASE_URL = process.env.DATABASE_URL || '';
export const volbyDb = { skip: !DATABASE_URL && 'bez DATABASE_URL' };
const ZRUSIT = new Error('rollback');

/**
 * Tělo v transakci nad lokální databází; na konci se vždy vrátí.
 * Migrace v testu zamyká tabulky (CREATE INDEX IF NOT EXISTS bere SHARE),
 * do kterých souběžné testové soubory zapisují, takže občas uvízne. Na
 * serveru migrace běží jednou před startem; tady se transakce stejně vrací,
 * proto se při uváznutí (40P01) zopakuje.
 */
export async function vTransakci(telo, { pokusu = 3 } = {}) {
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(DATABASE_URL).hostname), 'jen lokální databáze');
  for (let pokus = 1; ; pokus++) {
    const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    try {
      await sql.begin(async (tx) => { await telo(tx); throw ZRUSIT; });
      return;
    } catch (e) {
      if (e === ZRUSIT) return;
      if (e?.code !== '40P01' || pokus >= pokusu) throw e;
    } finally {
      await sql.end();
    }
  }
}

/** Příkaz v savepointu; vrátí 'projde', nebo kód chyby Postgresu. */
export async function pokus(tx, dotaz) {
  try {
    await tx.savepoint((sp) => dotaz(sp));
    return 'projde';
  } catch (e) {
    if (!e.code) throw e;
    return e.code;
  }
}

/** Nový neaktivní e-shop pro test; vrátí jeho id. */
export async function novyEshop(tx, r) {
  const [s] = await tx`INSERT INTO shops (slug, name, url, active) VALUES (${`${r}-s`}, ${`Shop ${r}`}, '', FALSE) RETURNING id`;
  return s.id;
}

/** Nový uživatel pro test; vrátí jeho id. */
export async function novyUzivatel(tx, email, { admin = false, aktivni = true } = {}) {
  const [u] = await tx`
    INSERT INTO users (email, password_hash, is_admin, is_active)
    VALUES (${email}, 'x', ${admin}, ${aktivni}) RETURNING id`;
  return u.id;
}
