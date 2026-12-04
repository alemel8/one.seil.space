// Limity veřejného formuláře poptávky (POST /api/formular/:klic).
//
// Dva stropy v paměti procesu, ne v databázi: formulář je jediný vstup do
// One SEIL bez přihlášení a bez klíče, který by šlo zneplatnit, a databáze
// je to, co se chrání. Restart počítadla vynuluje, to stačí (běží jeden
// proces a stropy jsou pojistka, ne účetnictví).
//
//   • na IP adresu: 5 poptávek za hodinu (posuvné okno),
//   • na formulář (e-shop): 200 poptávek za pražský den.
//
// Čas se předává zvenku, aby šly limity otestovat bez čekání.

export const VYCHOZI_LIMITY = Object.freeze({ naIpZaHodinu: 5, naFormularZaDen: 200, maxIp: 10_000 });
const HODINA = 3600_000;

export function vytvorLimity({ naIpZaHodinu, naFormularZaDen, maxIp } = VYCHOZI_LIMITY) {
  const ip = new Map();        // adresa → časy přijatých poptávek (ms), nejstarší první
  const formulare = new Map(); // shopId → { den, pocet }

  /** Smaže prošlé záznamy; když je adres pořád moc, ty nejdéle neviděné. */
  function uklid(ted) {
    for (const [adresa, casy] of ip) {
      if (!casy.length || casy[casy.length - 1] <= ted - HODINA) ip.delete(adresa);
    }
    // Map drží pořadí vložení; poslední pokus adresu přesouvá na konec.
    for (const adresa of ip.keys()) {
      if (ip.size <= maxIp) break;
      ip.delete(adresa);
    }
  }

  return {
    /** true = adresa smí poslat další poptávku (a započítá se), false = 429. */
    povolIp(adresa, ted) {
      const casy = (ip.get(adresa) || []).filter((t) => t > ted - HODINA);
      if (casy.length >= naIpZaHodinu) {
        ip.set(adresa, casy);
        return false;
      }
      casy.push(ted);
      ip.delete(adresa);
      ip.set(adresa, casy);
      if (ip.size > maxIp) uklid(ted);
      return true;
    },

    /**
     * Strop formuláře za den: { povoleno, prave } – `prave` je true jen u
     * pokusu, který strop naplnil poprvé (volající to jednou zaloguje jako chybu).
     */
    povolFormular(shopId, den) {
      const stav = formulare.get(shopId);
      const pocet = stav && stav.den === den ? stav.pocet : 0;
      if (pocet >= naFormularZaDen) {
        formulare.set(shopId, { den, pocet: pocet + 1 });
        return { povoleno: false, prave: pocet === naFormularZaDen };
      }
      formulare.set(shopId, { den, pocet: pocet + 1 });
      return { povoleno: true, prave: false };
    },

    /** Pro testy a ladění. */
    velikost: () => ip.size,
  };
}

/**
 * IP klienta za proxy Coolify: poslední položka X-Forwarded-For (tu přidala
 * proxy, předchozí poslal kdokoli), jinak adresa spojení. CF-Connecting-IP
 * se nečte: one.seil.space neběží za Cloudflare (docs/nasazeni.md) a tu
 * hlavičku by podvrhl kdokoli. Fastify běží bez trustProxy, request.ip je
 * tedy adresa proxy.
 */
export function ipKlienta(request) {
  const hlavicka = request.headers['x-forwarded-for'];
  const posledni = String(Array.isArray(hlavicka) ? hlavicka[hlavicka.length - 1] : hlavicka || '')
    .split(',').map((s) => s.trim()).filter(Boolean).pop();
  return (posledni || request.ip || request.socket?.remoteAddress || '').slice(0, 64);
}
