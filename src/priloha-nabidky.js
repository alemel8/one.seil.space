// Příloha nabídky na míru: obchodní podmínky v PDF z webu e-shopu.
//
// Adresu má e-shop v nastavení (shop_poptavky.nabidka_priloha), prázdná =
// nabídka odchází bez přílohy. Soubor se bere z webu, ať zákazník dostane
// podmínky, které tam platí teď; hodinu se pak drží v paměti procesu.
//
// Stahuje se jen z webu e-shopu, a to i po každém přesměrování: s překlepem
// v nastavení nebo s cizím přesměrováním by zákazníkovi odešel cizí soubor.
// Web na stálé adrese přesměruje na adresu s verzí (?v=), dotaz v adrese
// proto nevadí.
//
// Nikdy nevyhodí. Bez souboru se nabídka na míru neodešle (překážka 'priloha'
// v src/nabidky-odeslani.js), jinak by její text odkazoval na přílohu, která
// v e-mailu není. Volat mimo transakci, čeká se až deset sekund.

import crypto from 'node:crypto';
import { adresaNaWebu } from './poptavky.js';

/** Jméno přílohy v e-mailu i v náhledu. */
export const JMENO_PRILOHY = 'obchodni-podminky.pdf';

const LIMIT_MS = 10_000;
const MAX_BAJTU = 5 * 1024 * 1024;
const MAX_PRESMEROVANI = 5;
const HODINA = 60 * 60 * 1000;

const PRESMEROVANI = new Set([301, 302, 303, 307, 308]);

const pamet = new Map(); // adresa → { priloha, platiDo }

/** Jen pro testy: zapomene stažené přílohy. */
export function zapomenPrilohy() {
  pamet.clear();
}

/** Chyba stažení s důvodem do logu, případně se stavem odpovědi. */
const chyba = (duvod, stav) => Object.assign(new Error(duvod), { duvod, stav });

/** Tělo odpovědi, nejvýš MAX_BAJTU. Velikost z hlavičky nestačí, být v ní nemusí. */
async function telo(res) {
  const kusy = [];
  let celkem = 0;
  for await (const kus of res.body ?? []) {
    celkem += kus.byteLength;
    if (celkem > MAX_BAJTU) throw chyba('velikost');
    kusy.push(kus);
  }
  return Buffer.concat(kusy);
}

/** Obsah PDF z webu e-shopu. Časový limit platí pro všechno dohromady, i s přesměrováním a tělem. */
async function stahni(adresa, { web, produkce, fetchImpl, limitMs }) {
  const signal = AbortSignal.timeout(limitMs);
  let kam = adresa;
  for (let skok = 0; skok <= MAX_PRESMEROVANI; skok += 1) {
    const u = adresaNaWebu(kam, { web, produkce });
    if (!u) throw chyba('adresa');
    const res = await fetchImpl(u, { redirect: 'manual', signal, headers: { accept: 'application/pdf' } });
    if (PRESMEROVANI.has(res.status) && res.headers.get('location')) {
      await res.body?.cancel();
      kam = new URL(res.headers.get('location'), u);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw chyba('stav', res.status);
    }
    const obsah = await telo(res);
    if (obsah.subarray(0, 5).toString('latin1') !== '%PDF-') throw chyba('neni-pdf');
    return obsah;
  }
  throw chyba('presmerovani');
}

/**
 * Příloha nabídky z adresy v nastavení: { adresa, obsah, otisk }, nebo null,
 * když se ji nepodařilo stáhnout.
 *   obsah – Buffer s PDF;
 *   otisk – sha256 obsahu, podle něj jde později doložit, co zákazník dostal.
 *
 * web – adresa e-shopu (shops.url); bez ní platí doména adresy z nastavení.
 */
export async function nactiPrilohu(adresa, {
  web = '', produkce, fetchImpl = fetch, now = new Date(), limitMs = LIMIT_MS, log = null,
} = {}) {
  const volby = { web: web || adresa, produkce, fetchImpl, limitMs };
  const ulozena = pamet.get(adresa);
  if (ulozena && ulozena.platiDo > now.getTime() && adresaNaWebu(adresa, volby)) return ulozena.priloha;
  try {
    const obsah = await stahni(adresa, volby);
    const priloha = { adresa, obsah, otisk: crypto.createHash('sha256').update(obsah).digest('hex') };
    pamet.set(adresa, { priloha, platiDo: now.getTime() + HODINA });
    return priloha;
  } catch (err) {
    log?.warn({ duvod: err.duvod ?? err.cause?.code ?? err.name, stav: err.stav }, 'přílohu nabídky se nepodařilo stáhnout z webu');
    return null;
  }
}
