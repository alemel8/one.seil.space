// Veřejné ID v adresách (src/verejne-adresy.js) v testech proti serveru.
// Server vrací v přesměrování i v HTML adresy detailů s veřejným ID, testy
// znají id záznamu. Tihle pomocníci převádějí oběma směry:
//
//   assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/vydane-faktury/${id}?saved=1`));
//   const id = await idZAdresy(sql, res.headers.get('location'));   // po založení
//   const tokeny = await verejne(sql, ids.map((id) => `/ucetnictvi/objednavky/${id}`));

import { VEREJNE_ADRESY, verejnaAdresa } from '../../src/verejne-adresy.js';
import { jeVerejneId } from '../../src/verejne-id.js';

/** Adresa se starým id → adresa s veřejným ID (jiné adresy beze změny). */
export const verejna = (sql, url) => verejnaAdresa(sql, url);

/** Víc adres naráz, pořadí zůstane. */
export const verejne = (sql, urls) => Promise.all(urls.map((u) => verejnaAdresa(sql, u)));

/**
 * Id záznamu z adresy detailu (typicky Location po založení). Adresa
 * s veřejným ID se dohledá v tabulce, stará adresa vrátí svůj segment,
 * jiná adresa undefined. Číselné id tabulky (účtenky) vrací jako číslo.
 */
export async function idZAdresy(sql, url) {
  if (typeof url !== 'string') return undefined;
  const cesta = url.split(/[?#]/)[0];
  const a = VEREJNE_ADRESY.find((x) => cesta.startsWith(x.prefix));
  if (!a) return undefined;
  const segment = decodeURIComponent(cesta.split('/')[a.segment] ?? '');
  if (!segment) return undefined;
  if (!jeVerejneId(segment)) return a.cislo ? Number(segment) : segment;
  const [r] = await sql`SELECT id FROM ${sql(a.tabulka)} WHERE public_id = ${segment}`;
  return r?.id;
}
