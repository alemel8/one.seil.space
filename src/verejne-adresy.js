// Veřejné ID v adresách záznamů (rozhodnutí 13. 12. 2026, migrace 081).
//
// Detail záznamu má v adrese `public_id` (32 hex znaků) místo `id`. Aby se
// nemusela měnit každá obsluha, převádí to jedna vrstva kolem rout:
//
//  1. `prevodVerejnehoId` (preHandler před strážcem rozsahu): veřejné ID
//     v parametru routy (`:id`, u šablon `:sid`) přeloží na `id` záznamu, obsluha, strážce rozsahu
//     i kontroly viditelnosti v modulech dál pracují s ním. Neznámé veřejné
//     ID = 404.
//  2. `prepisOdpovedi` (onSend, jen přihlášenému):
//     a) GET/HEAD se starým `id`, na který obsluha odpověděla 200, se změní
//        na 302 na veřejnou adresu. Rozhoduje až hotová odpověď: kontroly
//        viditelnosti jsou i v háčcích modulů (poptávky, nabídky, nákupní
//        doklady) a v obsluhách, takže cizí záznam skončí 404 dřív a omezený
//        člověk z přesměrování veřejné ID nevyčte. Stránka se pro starou
//        adresu vykreslí zbytečně, ale staré adresy chodí jen z e-mailů,
//        upozornění a záložek.
//     b) přesměrování obsluhy na detail se starým `id` dostane rovnou veřejné
//        ID a v HTML a JSON odpovědi se odkazy na detail (href, action,
//        data-href, url v JSON hledání) přepíšou na veřejné ID – jedním
//        dotazem na tabulku. Šablony tak dál skládají odkaz z `id` (i z cizího
//        klíče, např. invoice_id u objednávky) a ven jde veřejná adresa.
//
// POST se starým `id` dál projde (otevřené stránky, staré formuláře, e-maily
// a upozornění uložená dřív). Adresa poskládaná až v prohlížeči nebo poslaná
// mimo stránku (e-mail, push) má staré id a vyřeší ji přesměrování (2a).
// Katalog a Sortiment mají veřejné adresy vyřešené ve svých routách.
// Soubor účtenky a přijaté faktury má adresu podle záznamu
// (…/<veřejné ID>/soubor, src/routes/documents.js), příloha záznamu je tu
// jako /doklady/priloha/:id.

import { jeVerejneId } from './verejne-id.js';

/**
 * Prefixy adres s veřejným ID: vzor routy až po parametr s id a tabulka
 * záznamu. `cislo`: tabulka má číselné `id` (staré adresy jen z číslic).
 * Seznam je seřazený od nejdelšího prefixu: /projekty/podprojekty/… se nesmí
 * přečíst jako projekt s id „podprojekty“ a /ucetnictvi/vydane-objednavky/zbozi/…
 * (objednávky zboží, nákupní doklady) jako práce s id „zbozi“.
 */
export const VEREJNE_ADRESY = Object.freeze([
  { vzor: '/ucetnictvi/vydane-faktury/:id', tabulka: 'accounting_invoices' },
  { vzor: '/ucetnictvi/prijate-faktury/:id', tabulka: 'accounting_invoices' },
  { vzor: '/ucetnictvi/uctenky/:id', tabulka: 'receipts', cislo: true },
  { vzor: '/ucetnictvi/interni-doklady/:id', tabulka: 'interni_doklady', cislo: true },
  { vzor: '/ucetnictvi/odmeny-pletarek/:id', tabulka: 'pletarky_odmeny', cislo: true },
  { vzor: '/ucetnictvi/objednavky/:id', tabulka: 'shop_orders' },
  { vzor: '/ucetnictvi/vydane-objednavky/zbozi/:id', tabulka: 'nakupni_doklady' },
  { vzor: '/ucetnictvi/vydane-objednavky/:id', tabulka: 'hr_work_reports' },
  { vzor: '/ucetnictvi/vydane-poptavky/:id', tabulka: 'nakupni_doklady' },
  { vzor: '/ucetnictvi/prijate-nabidky/:id', tabulka: 'nakupni_doklady' },
  { vzor: '/ucetnictvi/vydane-nabidky/:id', tabulka: 'nabidky' },
  { vzor: '/ucetnictvi/poptavky/:id', tabulka: 'poptavky' },
  { vzor: '/crm/firmy/:id', tabulka: 'crm_companies' },
  { vzor: '/crm/kontakty/:id', tabulka: 'crm_contacts' },
  { vzor: '/crm/smlouvy/:id', tabulka: 'crm_contracts' },
  { vzor: '/crm/pletarky/:id', tabulka: 'pletarky' },
  { vzor: '/projekty/:id', tabulka: 'projects' },
  { vzor: '/projekty/podprojekty/:id', tabulka: 'project_items' },
  { vzor: '/projekty/sablony/:sid', tabulka: 'recurring_invoices', cislo: true },
  { vzor: '/prace/ukoly/:id', tabulka: 'tasks' },
  { vzor: '/lide/mzdy/:id', tabulka: 'hr_payroll_runs' },
  { vzor: '/obchod/sklad/karty/:id', tabulka: 'sklad_polozky', cislo: true },
  { vzor: '/obchod/sklad/doklady/:did', tabulka: 'sklad_doklady', cislo: true },
  { vzor: '/nastaveni/eshopy/:id', tabulka: 'shops', cislo: true },
  { vzor: '/doklady/priloha/:id', tabulka: 'attachments', cislo: true },
].map((a) => {
  const i = a.vzor.lastIndexOf('/:');
  return Object.freeze({
    ...a, cislo: Boolean(a.cislo), prefix: a.vzor.slice(0, i + 1), param: a.vzor.slice(i + 2), segment: a.vzor.split('/').length - 1,
  });
}).sort((x, y) => y.prefix.length - x.prefix.length));

/** Položka pro vzor routy (Fastify url), nebo null. */
export function adresaVzoru(vzorRouty) {
  if (typeof vzorRouty !== 'string') return null;
  return VEREJNE_ADRESY.find((a) => vzorRouty === a.vzor || vzorRouty.startsWith(a.vzor + '/')) ?? null;
}

/** Je hodnota platné staré id záznamu (ne veřejné ID, ne prázdné)? */
function stareId(a, hodnota) {
  if (!hodnota || jeVerejneId(hodnota)) return false;
  return a.cislo ? /^[1-9]\d{0,9}$/.test(hodnota) && Number(hodnota) <= 2147483647 : hodnota.length <= 100;
}

async function verejneIdZaznamu(sql, a, id) {
  const [r] = await sql`SELECT public_id FROM ${sql(a.tabulka)} WHERE id = ${a.cislo ? Number(id) : id}`;
  return r?.public_id ?? null;
}

/** Cesta a dotaz relativní adresy; segment s id podle prefixu, jinak null. */
function rozeberAdresu(url) {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return null;
  const i = url.search(/[?#]/);
  const cesta = i === -1 ? url : url.slice(0, i);
  const zbytek = i === -1 ? '' : url.slice(i);
  const a = VEREJNE_ADRESY.find((x) => cesta.startsWith(x.prefix));
  if (!a) return null;
  const casti = cesta.split('/');
  let id;
  try { id = decodeURIComponent(casti[a.segment] ?? ''); } catch { return null; }
  return { a, casti, zbytek, id };
}

/** Adresa s veřejným ID místo starého id; jinak beze změny. */
export async function verejnaAdresa(sql, url) {
  const r = rozeberAdresu(url);
  if (!r || !stareId(r.a, r.id)) return url;
  const verejne = await verejneIdZaznamu(sql, r.a, r.id);
  if (!verejne) return url;
  r.casti[r.a.segment] = verejne;
  return r.casti.join('/') + r.zbytek;
}

/** 1. Veřejné ID v parametru → id záznamu (před strážcem rozsahu). */
export function prevodVerejnehoId(sql) {
  return async function prevodVerejnehoIdZaznamu(request, reply) {
    if (!request.user) return;
    const a = adresaVzoru(request.routeOptions?.url);
    if (!a) return;
    const hodnota = String(request.params?.[a.param] ?? '');
    if (!jeVerejneId(hodnota)) return;
    const [r] = await sql`SELECT id FROM ${sql(a.tabulka)} WHERE public_id = ${hodnota}`;
    if (!r) return reply.callNotFound();
    request.params[a.param] = String(r.id);
  };
}

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Celý segment za prefixem: za id nesmí pokračovat písmeno, číslice, _, - ani
// tečka (export.csv, pohoda-xml…). Statické segmenty (vytvorit, gdrive) se
// v databázi nenajdou a zůstanou, jak jsou.
const VZOR_ODKAZU = new RegExp(`(${VEREJNE_ADRESY.map((a) => escapeRe(a.prefix)).join('|')})([A-Za-z0-9_-]{1,100})(?![A-Za-z0-9_.-])`, 'g');

/** Text s odkazy na detail přepsanými ze starého id na veřejné ID. */
export async function prepisOdkazu(sql, text) {
  if (typeof text !== 'string' || !VEREJNE_ADRESY.some((a) => text.includes(a.prefix))) return text;
  const podleTabulky = new Map();
  for (const m of text.matchAll(VZOR_ODKAZU)) {
    const a = VEREJNE_ADRESY.find((x) => x.prefix === m[1]);
    if (!stareId(a, m[2])) continue;
    if (!podleTabulky.has(a.tabulka)) podleTabulky.set(a.tabulka, { cislo: a.cislo, ids: new Set() });
    podleTabulky.get(a.tabulka).ids.add(m[2]);
  }
  if (!podleTabulky.size) return text;
  const verejne = new Map();
  for (const [tabulka, { cislo, ids }] of podleTabulky) {
    const seznam = [...ids];
    const radky = cislo
      ? await sql`SELECT id::text AS id, public_id FROM ${sql(tabulka)} WHERE id = ANY(${seznam.map(Number)}::int[])`
      : await sql`SELECT id, public_id FROM ${sql(tabulka)} WHERE id = ANY(${seznam}::text[])`;
    for (const r of radky) verejne.set(`${tabulka}:${r.id}`, r.public_id);
  }
  return text.replace(VZOR_ODKAZU, (cela, prefix, id) => {
    const a = VEREJNE_ADRESY.find((x) => x.prefix === prefix);
    const v = verejne.get(`${a.tabulka}:${id}`);
    return v ? prefix + v : cela;
  });
}

/**
 * 2. Odpověď přihlášenému: ukázaný záznam pod starou adresou → 302 na veřejnou,
 * přesměrování na starou adresu záznamu → veřejná adresa, odkazy v HTML
 * a JSON → veřejné ID. API e-shopů a soubory ne.
 */
export function prepisOdpovedi(sql) {
  return async function prepisOdpovediNaVerejne(request, reply, payload) {
    if (!request.user) return payload;
    if ((request.method === 'GET' || request.method === 'HEAD') && reply.statusCode === 200
      && adresaVzoru(request.routeOptions?.url)) {
      const nova = await verejnaAdresa(sql, request.url);
      if (nova !== request.url) {
        if (typeof payload?.destroy === 'function') payload.destroy();
        reply.removeHeader('content-length');
        reply.removeHeader('content-disposition');
        reply.code(302).header('location', nova).header('content-type', 'text/plain; charset=utf-8');
        return '';
      }
    }
    const kam = reply.getHeader('location');
    if (typeof kam === 'string' && reply.statusCode >= 300 && reply.statusCode < 400) {
      const nova = await verejnaAdresa(sql, kam);
      if (nova !== kam) reply.header('location', nova);
    }
    if (typeof payload !== 'string') return payload;
    const typ = String(reply.getHeader('content-type') ?? '');
    if (!/^(text\/html|application\/json)/.test(typ)) return payload;
    return prepisOdkazu(sql, payload);
  };
}
