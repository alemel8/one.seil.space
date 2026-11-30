// Klient WEDOS WAPI – jen to, co potřebuje hlídání domén (src/domeny.js).
//
// Podle manuálu (kb.wedos.global/?p=502, kb.wedos.global/wapi-domains/):
//   - POST https://api.wedos.com/wapi/json, tělo `request=<JSON>`
//     (application/x-www-form-urlencoded, UTF-8)
//   - auth = sha256(login + sha1(WAPI heslo) + hodina v Praze „00“–„23“);
//     WAPI bere i předchozí a následující hodinu
//   - kód odpovědi 1xxx = úspěch (1000 OK); 2050 přihlášení, 2051 IP není
//     povolená, 2052 IP dočasně blokovaná, 2006 limit 1000 požadavků/hod
//   - domains-list vrací položky { name, status, expiration „YYYY-MM-DD“ };
//     bez stránkování můžou přijít jako objekt s číselnými klíči
//
// WAPI musí být zapnuté v administraci WEDOS (Můj účet → Zákazník → WAPI
// rozhraní) s povolenou IP serveru a vlastním WAPI heslem – heslo k účtu
// nefunguje. Přihlašovací údaje jsou v env WEDOS_WAPI_USER a WEDOS_WAPI_PASS.

import crypto from 'node:crypto';

export const WAPI_URL = 'https://api.wedos.com/wapi/json';

const HODINA = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', hourCycle: 'h23' });
const hex = (alg, s) => crypto.createHash(alg).update(s, 'utf8').digest('hex');

/** Pražská hodina „00“–„23“, nezávisle na pásmu procesu. */
export function hodinaPraha(now = new Date()) {
  return HODINA.format(now).padStart(2, '0');
}

/** Autorizační řetězec WAPI pro danou hodinu. */
export function wapiAuth(login, heslo, now = new Date()) {
  return hex('sha256', `${login}${hex('sha1', heslo)}${hodinaPraha(now)}`);
}

export function wedosNastaven(env = process.env) {
  return Boolean(env.WEDOS_WAPI_USER && env.WEDOS_WAPI_PASS);
}

export const CHYBY_WAPI = {
  2006: 'WEDOS odmítl požadavek: překročen limit 1000 požadavků za hodinu.',
  2050: 'WEDOS odmítl přihlášení: zkontrolujte WEDOS_WAPI_USER a WAPI heslo (heslo k účtu nefunguje).',
  2051: 'WEDOS nepovoluje přístup z IP adresy serveru: přidejte ji ve WAPI rozhraní v administraci WEDOS.',
  2052: 'IP adresa serveru je ve WEDOS dočasně zablokovaná po opakovaných chybách.',
};

export class WapiChyba extends Error {
  constructor(kod, zprava) {
    super(CHYBY_WAPI[kod] || `WEDOS WAPI vrátil chybu ${kod}${zprava ? `: ${zprava}` : ''}`);
    this.kod = kod;
  }
}

/** Jeden příkaz WAPI. Vrací `response.data`, při kódu mimo 1xxx vyhodí WapiChyba. */
export async function wapi(command, data = {}, {
  login = process.env.WEDOS_WAPI_USER, heslo = process.env.WEDOS_WAPI_PASS,
  now = new Date(), fetchImpl = fetch, timeoutMs = 20_000,
} = {}) {
  if (!login || !heslo) throw new Error('WEDOS WAPI není nastavené (WEDOS_WAPI_USER, WEDOS_WAPI_PASS).');
  const request = { request: { user: login, auth: wapiAuth(login, heslo, now), command, clTRID: `one-seil-${Date.now()}`, data } };
  const res = await fetchImpl(WAPI_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: new URLSearchParams({ request: JSON.stringify(request) }).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`WEDOS WAPI odpověděl HTTP ${res.status}`);
  const telo = await res.json();
  const odpoved = telo?.response ?? {};
  const kod = Number(odpoved.code);
  if (!(kod >= 1000 && kod < 2000)) throw new WapiChyba(kod || 0, odpoved.result);
  return odpoved.data ?? {};
}

/** Položky seznamu: pole, objekt s číselnými klíči i jediný objekt. */
export function polozky(hodnota) {
  if (!hodnota) return [];
  if (Array.isArray(hodnota)) return hodnota;
  if (typeof hodnota === 'object' && 'name' in hodnota) return [hodnota];
  return Object.values(hodnota);
}

/**
 * Domény účtu: { name, status, expiration } bez smazaných. Doména s víc
 * objednávkami je v seznamu víckrát – zůstane ta s nejpozdější expirací.
 */
export async function seznamDomen(opts = {}) {
  const data = await wapi('domains-list', {}, opts);
  const podleJmena = new Map();
  for (const d of polozky(data.domain)) {
    const name = String(d?.name ?? '').trim().toLowerCase();
    if (!name || d.status === 'deleted') continue;
    const expiration = /^\d{4}-\d{2}-\d{2}$/.test(String(d.expiration ?? '')) ? d.expiration : null;
    const pred = podleJmena.get(name);
    if (!pred || (expiration && (!pred.expiration || expiration > pred.expiration))) {
      podleJmena.set(name, { name, status: String(d.status ?? ''), expiration });
    }
  }
  return [...podleJmena.values()].sort((a, b) => a.name.localeCompare(b.name));
}
