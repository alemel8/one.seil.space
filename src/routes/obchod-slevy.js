// Obchod → Slevové kódy (položka obchod.slevy, migrace 074): pro každý
// e-shop seznam kódů s použitím, vygenerování nového kódu (nebo vlastního
// názvu) s procentem a platností a předčasné ukončení. Jádro je
// v src/slevove-kody.js, web se na kód ptá přes GET /api/eshop/slevove-kody/:kod
// (src/routes/eshop-api.js).
//
// Kód nejde upravit ani smazat: objednávky na něj odkazují a změna procenta
// by z jednoho kódu udělala dvě akce. Jiné procento nebo platnost = nový kód.

import { getDb } from '../db.js';
import { parametr } from '../strankovani.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { vidiEshop } from '../rozsah-eshopu.js';
import { ceskeDatum, prazskeDatum, pridejDny } from '../prazsky-cas.js';
import {
  MAX_PLATNOST_DNI, MAX_PROCENT, dnesPraha, formularKodu, kodyEshopu, stavKodu, ukonciKod, zalozKod,
} from '../slevove-kody.js';

const CESTA = '/obchod/slevove-kody';
const OBCHOD_CSS = '<link rel="stylesheet" href="/static/css/obchod.css">';
/** Toneráček má vlastní API a jeho web se nemění: kód by tam nikdo nepřijal. */
const ESHOP_S_VLASTNIM_API = 'toneracek';

const CHYBY = Object.freeze({
  __proto__: null,
  eshop: 'Vyberte e-shop.',
  procent: `Sleva musí být celé číslo od 1 do ${MAX_PROCENT} %.`,
  platnost: 'Platnost „do“ musí být dnes nebo později, ne dřív než „od“ a nejvýš dva roky dopředu.',
  kod: 'Vlastní kód smí mít 4 až 30 znaků: písmena bez diakritiky, číslice a pomlčky uvnitř. Prázdné pole kód vygeneruje.',
  'min-zbozi': 'Minimální cena zboží musí být celé číslo v Kč (0 až 1 000 000). Prázdné pole = bez omezení.',
  poznamka: 'Poznámka smí mít nejvýš 200 znaků.',
  'kod-obsazen': 'Tenhle kód už e-shop má (i ukončený nebo vypršelý kód zůstává obsazený). Zvolte jiný.',
  'kod-generovani': 'Kód se nepodařilo vygenerovat, zkuste to prosím znovu.',
  'kod-nenalezen': 'Kód nenalezen nebo už je ukončený.',
});

export default async function obchodSlevyRoutes(fastify) {
  const sql = getDb();

  const vsechnyEshopy = async () => (await sql`
    SELECT id, slug, name, url, active, logo_mark_url, color_primary
      FROM shops ORDER BY active DESC, name, id`).map(sVzhledem);

  const adresa = (slug, dotaz) => `${CESTA}?eshop=${encodeURIComponent(slug)}${dotaz ? '&' + dotaz : ''}`;

  const eshopZFormulare = async (b) => {
    const id = /^\d{1,9}$/.test(parametr(b?.eshop)) ? Number(parametr(b.eshop)) : null;
    if (!id) return null;
    const [s] = await sql`SELECT id, slug, name FROM shops WHERE id = ${id}`;
    return s ?? null;
  };

  // ── Stránka ──────────────────────────────────────────────────
  fastify.get('/obchod/slevove-kody', async (request, reply) => {
    const eshopy = (await vsechnyEshopy()).filter((e) => vidiEshop(request.user, e.id));
    const slug = parametr(request.query.eshop).toLowerCase();
    const shop = eshopy.find((e) => e.slug === slug) ?? eshopy.find((e) => e.active && e.slug !== ESHOP_S_VLASTNIM_API) ?? eshopy[0] ?? null;
    const dnes = dnesPraha();
    const kody = shop ? (await kodyEshopu(sql, shop.id)).map((k) => ({ ...k, stav: stavKodu(k, dnes) })) : [];
    const novy = parametr(request.query.kod);
    return reply.view('pages/obchod/slevove-kody.ejs', {
      pageTitle: 'Slevové kódy', currentPath: CESTA, user: request.user, extraCss: OBCHOD_CSS,
      eshopy, shop, kody, dnes, maxDo: pridejDny(dnes, MAX_PLATNOST_DNI), MAX_PROCENT,
      bezPodpory: shop?.slug === ESHOP_S_VLASTNIM_API,
      ceskeDatum, ceskyDen: (okamzik) => ceskeDatum(prazskeDatum(okamzik)),
      ulozeno: parametr(request.query.saved) === 'vytvoren' && novy ? { kod: novy }
        : parametr(request.query.saved) === 'ukoncen' ? { ukoncen: true } : null,
      error: CHYBY[parametr(request.query.error)] || null,
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Nový kód ─────────────────────────────────────────────────
  fastify.post('/obchod/slevove-kody', async (request, reply) => {
    const shop = await eshopZFormulare(request.body);
    if (!shop) return reply.redirect(`${CESTA}?error=eshop`);
    const f = formularKodu(request.body);
    if (f.chyba) return reply.redirect(adresa(shop.slug, `error=${f.chyba}#novy`));
    const v = await zalozKod(sql, shop.id, f, request.user.id);
    if (v.chyba) return reply.redirect(adresa(shop.slug, `error=${v.chyba}#novy`));
    request.log.info({ shopId: shop.id, kodId: v.id, procent: f.procent, platnostDo: f.platnostDo, minZbozi: f.minZbozi, userId: request.user.id }, 'obchod: slevový kód založen');
    return reply.redirect(adresa(shop.slug, `saved=vytvoren&kod=${encodeURIComponent(v.kod)}`));
  });

  // ── Ukončení ─────────────────────────────────────────────────
  fastify.post('/obchod/slevove-kody/:id/ukoncit', async (request, reply) => {
    const shop = await eshopZFormulare(request.body);
    if (!shop) return reply.redirect(`${CESTA}?error=eshop`);
    const id = /^\d{1,9}$/.test(String(request.params.id)) ? Number(request.params.id) : null;
    if (!id || !(await ukonciKod(sql, shop.id, id, request.user.id))) return reply.redirect(adresa(shop.slug, 'error=kod-nenalezen'));
    request.log.info({ shopId: shop.id, kodId: id, userId: request.user.id }, 'obchod: slevový kód ukončen');
    return reply.redirect(adresa(shop.slug, 'saved=ukoncen'));
  });
}
