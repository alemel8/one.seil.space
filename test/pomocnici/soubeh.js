// Skutečný souběh nad lokální databází: zámek drží jedna transakce a práce
// na vlastních spojeních se za ní postaví do fronty.

import assert from 'node:assert/strict';
import postgres from 'postgres';
import { lokalniDatabaze } from './server.js';

const vlastniSpojeni = (max = 1) => postgres(lokalniDatabaze(), { max, onnotice: () => {} });

/**
 * Sledování zásilek bere objednávky z celé databáze, i ty, které založil jiný
 * soubor testů. Soubory, které ho pouštějí, proto jedou jeden po druhém: další
 * tady počká. Vrácenou funkci zavolat v `after`.
 */
export async function sledovaniPoJednom(sql) {
  const spojeni = await sql.reserve();
  await spojeni`SELECT pg_advisory_lock(hashtext('test-sledovani-zasilek'))`;
  return async () => {
    await spojeni`SELECT pg_advisory_unlock(hashtext('test-sledovani-zasilek'))`;
    spojeni.release();
  };
}

/** Počká, až všechna daná spojení stojí na nějakém zámku (nejvýš 10 vteřin). */
async function cekaji(sql, pids) {
  for (let i = 0; i < 200; i++) {
    const [x] = await sql`
      SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE pid = ANY(${pids}) AND cardinality(pg_blocking_pids(pid)) > 0`;
    if (x.n === pids.length) return true;
    await new Promise((res) => setTimeout(res, 50));
  }
  return false;
}

/**
 * Počká, až za zámkem spojení `pid` stojí aspoň `kolik` jiných, i postavených za
 * sebou (nejvýš 5 vteřin). Pozná i požadavky na server, jejichž spojení test nezná.
 */
export async function frontaZa(sql, pid, kolik = 1) {
  for (let i = 0; i < 100; i++) {
    const [x] = await sql`
      WITH RECURSIVE fronta AS (
        SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))
        UNION
        SELECT a.pid FROM pg_stat_activity a JOIN fronta f ON f.pid = ANY(pg_blocking_pids(a.pid))
      ) SELECT COUNT(*)::int AS n FROM fronta`;
    if (x.n >= kolik) return true;
    await new Promise((res) => setTimeout(res, 50));
  }
  return false;
}

/**
 * Drží zámek ve vlastní transakci. Vrací { tx, pid, pustit, konec }: přes `tx` může
 * test v téže transakci pokračovat, `pid` je pro frontaZa(), `pustit` ji potvrdí,
 * `konec` patří do finally.
 */
export async function drzet(zamknout) {
  const s = vlastniSpojeni();
  let pust;
  const drzeno = new Promise((res) => { pust = res; });
  let ohlas;
  const zamceno = new Promise((res) => { ohlas = res; });
  const transakce = s.begin(async (tx) => {
    await zamknout(tx);
    ohlas(tx);
    await drzeno;
  });
  transakce.catch(() => ohlas(null));
  const tx = await zamceno;
  assert.ok(tx, 'zámek drží');
  const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
  return {
    tx, pid,
    pustit: async () => { pust(); await transakce; },
    konec: async () => { pust(); await transakce.catch(() => {}); await s.end({ timeout: 5 }); },
  };
}

/**
 * `zamknout` drží zámek, na kterém uvázne první práce, další se postaví za ni;
 * pak se zámek pustí. Práce dostane vlastní spojení, vrací se výsledky v pořadí.
 * Uváznutí (deadlock) by některou práci vyhodilo. `max`: kolik spojení práce
 * potřebuje; podání balíku drží zámek na jednom a pracuje na druhém.
 */
export async function soubeh(sql, zamknout, prace, { max = 1 } = {}) {
  const spojeni = [];
  const behy = [];
  const drzitel = await drzet(zamknout);
  try {
    for (const udelej of prace) {
      const s = vlastniSpojeni(max);
      const [{ pid }] = await s`SELECT pg_backend_pid() AS pid`;
      spojeni.push({ s, pid });
      behy.push(udelej(s));
      assert.ok(await cekaji(sql, spojeni.map((x) => x.pid)), `práce ${spojeni.length} čeká na zámek`);
    }
    await drzitel.pustit();
    return await Promise.all(behy);
  } finally {
    await drzitel.konec();
    await Promise.allSettled(behy);
    for (const { s } of spojeni) await s.end({ timeout: 5 });
  }
}

/** Transakce, do které jde pustit i práce, která si otevírá vlastní: uvnitř ní je to savepoint. */
export const uvnitr = (tx) => new Proxy(tx, { get: (cil, klic) => (klic === 'begin' ? (prace) => cil.savepoint(prace) : cil[klic]) });

/**
 * Zapíše `zapis(tx)`, ale transakci ještě nepotvrdí, a pošle požadavky na server.
 * Potvrdí ji, až když všechny čekají na její zámek (i jeden za druhým). Kdo čeká
 * na celou tabulku, se nepočítá, to je jiný test vedle. Vrací odpovědi v pořadí
 * `pozadavky` (funkce, které vracejí Promise).
 */
export async function behem(sql, zapis, pozadavky) {
  const drzitel = await drzet((tx) => zapis(uvnitr(tx)));
  try {
    const [{ pid }] = await drzitel.tx`SELECT pg_backend_pid() AS pid`;
    const odpovedi = [];
    for (const posli of pozadavky) {
      odpovedi.push(posli());
      let ceka = 0;
      for (let i = 0; i < 200 && ceka < odpovedi.length; i++) {
        if (i) await new Promise((res) => setTimeout(res, 50));
        [{ ceka }] = await sql`
          WITH RECURSIVE fronta AS (
            SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))
            UNION SELECT a.pid FROM pg_stat_activity a JOIN fronta f ON f.pid = ANY(pg_blocking_pids(a.pid)))
          SELECT COUNT(*)::int AS ceka FROM fronta JOIN pg_stat_activity USING (pid) WHERE wait_event IS DISTINCT FROM 'relation'`;
      }
      assert.equal(ceka, odpovedi.length, `požadavek ${odpovedi.length} čeká na zámek`);
    }
    await drzitel.pustit();
    return await Promise.all(odpovedi);
  } finally {
    await drzitel.konec();
  }
}
