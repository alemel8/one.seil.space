/**
 * API katalogu a skladu pro e-shopy – nové adresy pod /api/eshop
 * (migrace 070 a 071, první uživatel Osami):
 *
 *   GET  /api/eshop/katalog                       zveřejněný katalog s ETagem
 *   GET  /api/eshop/katalog/fotky/:nazev          soubor fotky zveřejněného produktu
 *   GET  /api/eshop/sortiment[?tabulka&sku|id]    sortiment převzatý z Airtable (075, Dílna a Toneráček; sklad Dílny ze skladu)
 *   GET  /api/eshop/sklad[?sku=A,B]               dostupnost zboží
 *   POST /api/eshop/objednavky                    pokladna: objednávka s ověřenými cenami a rezervací
 *   POST /api/eshop/objednavky/:id/rezervace      držení kusů pro platbu kartou
 *   POST /api/eshop/objednavky/:id/platba         karta → převod / dobírka s přepočtem
 *
 * Popis je v docs/api.md, logika pokladny v src/obchod-objednavka.js.
 *
 * **Vlastní plugin, ne rozšíření src/routes/eshop-api.js.** Kód, přes
 * který jdou Toneráček a Dílna, se tím nemění ani o řádek. E-shop bez
 * aktivního katalogu nebo skladu dostane na těchto adresách 404
 * `nepodporovano`.
 *
 * **Ověření klíče je první příkaz pluginu.** `/api/eshop` je ve
 * VEREJNE_CESTY (src/server.js) a hook s klíčem v eshop-api.js platí jen
 * pro routy toho pluginu (Fastify zapouzdřuje). Routa pod /api/eshop bez
 * vlastního hooku by byla veřejná bez klíče i bez přihlášení – hlídá
 * test/routy-api-eshopu.test.js. Administrace obchodu proto nikdy nemá
 * routy pod /api/eshop, jen pod /obchod/*.
 */

import { getDb } from '../db.js';
import { CESTA_KATALOGU_WEBU, JEN_KATALOG, eshopPodleKlice, klicJenKatalog, zaznamenejPouziti } from '../eshop-klice.js';
import { branaKataloguEshopu, etagKatalogu, katalogProApi, shodaEtagu, VZOR_SOUBORU_FOTKY } from '../katalog.js';
import { posliFotku } from '../katalog-fotky.js';
import { dotazSortimentu, etagSortimentu, nastaveniSortimentu, otiskSkladuSortimentu, schemaWebu, sortimentProApi } from '../sortiment.js';
import { dostupnostSku, nastaveniSkladu, rezervuje } from '../sklad.js';
import { ChybaPokladny, zalozObjednavku, obnovRezervaci, zmenPlatbu } from '../obchod-objednavka.js';

/** Nejvýš tolik souborů fotek se v procesu posílá najednou, další dostanou 503. */
export const MAX_SOUBEZNYCH_FOTEK = 4;

// Fastify klíč `hide` jinak ignoruje; dokumentace je v docs/api.md (vzor eshop-api.js).
const SKRYTO = { schema: { hide: true } };

/** Texty chyb API obchodu podle kódu. */
export const CHYBY_OBCHODU = Object.freeze({
  __proto__: null,
  'nepodporovano':     'E-shop tuto funkci nemá zapnutou',
  'nenalezeno':        'Nenalezeno',
  'neplatna-data':     'Neplatná data požadavku',
  'nepodporovany-typ': 'Tělo musí být JSON (Content-Type: application/json)',
  'prilis-velke':      'Požadavek je příliš velký',
  'zaneprazdneno':     'Server je teď zaneprázdněný, zkuste to za chvíli',
  'chyba-serveru':     'Požadavek se nepodařilo zpracovat',
  // Pokladna (src/obchod-objednavka.js)
  'prodej-zastaven':        'Prodej je dočasně zastavený',
  'identita':               'E-shop nemá v One SEIL vyplněnou identitu (Nastavení → Eshopy)',
  'rada-chybi':             'E-shop nemá aktivní číselnou řadu objednávek',
  'duplicitni-polozka':     'Zboží je v objednávce dvakrát',
  'neznama-polozka':        'Zboží není v katalogu e-shopu',
  'pomocny-radek':          'Doprava, dobírka nebo sleva neodpovídá pravidlům obchodu',
  'nezverejneno':           'Zboží se teď neprodává',
  'cena-zmenena':           'Cena zboží se změnila',
  'soucet-nesedi':          'Součet objednávky nesouhlasí s položkami',
  'prilis-kusu':            'Příliš mnoho kusů jednoho zboží',
  'prilis-kusu-objednavky': 'Příliš mnoho kusů v objednávce',
  'nedostatek':             'Zboží není skladem v požadovaném počtu',
  'klic-pouzit':            'Klíč objednávky už patří jiné objednávce',
  'bez-skladu':             'Zboží se nevede skladem',
  'objednavka-uzavrena':    'Objednávka je zaplacená nebo uzavřená',
  'jina-platba':            'Objednávka se neplatí kartou',
  'objednavka-se-zaklada':  'Objednávka se ještě zakládá, zkuste to za chvíli',
  'drzeni-vycerpano':       'Zboží už nejde držet déle, objednávku je potřeba založit znovu',
  'mimo-pokladnu':          'Objednávka nevznikla přes pokladnu',
});

/** Odpověď s chybou ve tvaru `{ error, kod, ...detail }`. */
export const chybaObchodu = (reply, status, kod, detail = {}) =>
  reply.code(status).send({ error: CHYBY_OBCHODU[kod] ?? kod, kod, ...detail });

/**
 * Chyby rout obchodu (volba `errorHandler` na úrovni routy, vzor
 * chybaPletarkyApi). Do logu jen název, kód a zpráva chyby a id e-shopu:
 * `detail` chyby Postgresu nese hodnoty řádku.
 */
export function chybaObchoduApi(err, request, reply) {
  if (err instanceof ChybaPokladny) return chybaObchodu(reply, err.status, err.kod, err.detail);
  if (err.statusCode === 413) return chybaObchodu(reply, 413, 'prilis-velke');
  if (err.statusCode === 415) return chybaObchodu(reply, 415, 'nepodporovany-typ');
  if (err.statusCode === 400) return chybaObchodu(reply, 400, 'neplatna-data');
  if (err.code === '55P03' || err.code === '57014') return chybaObchodu(reply, 503, 'zaneprazdneno');
  request.log.error({
    chyba: { name: err.name, code: err.code, message: err.message },
    shopId: request.eshop?.id, routa: request.routeOptions?.url,
  }, 'Požadavek API obchodu selhal');
  return chybaObchodu(reply, 500, 'chyba-serveru');
}

export default async function eshopObchodApiRoutes(fastify) {
  const sql = getDb();

  // Ověření klíče dřív, než se čte tělo – PRVNÍ příkaz pluginu (viz hlavička).
  fastify.addHook('onRequest', async (request, reply) => {
    const shop = await eshopPodleKlice(sql, request.headers['authorization']);
    if (!shop) return reply.code(401).send({ error: 'Unauthorized' });
    // Klíč Toneráčku otevře jen sortiment pro web (src/eshop-klice.js).
    if (klicJenKatalog(shop) && request.routeOptions?.url !== CESTA_KATALOGU_WEBU) return reply.code(403).send(JEN_KATALOG);
    zaznamenejPouziti(sql, shop.api_key_id, request.log);
    request.eshop = shop;
  });

  // ── Brány (po ověření klíče, dřív než se čte tělo) ─────────────

  const branaKatalogu = async (request, reply) => {
    const k = await branaKataloguEshopu(sql, request.eshop.id);
    if (!k?.aktivni) return chybaObchodu(reply, 404, 'nepodporovano');
    request.katalog = k;
  };

  const CTENI_KATALOGU = { ...SKRYTO, errorHandler: chybaObchoduApi, onRequest: [branaKatalogu] };

  // ── Katalog ────────────────────────────────────────────────────

  /*
   * Zveřejněný katalog e-shopu. Web se ptá každých 5 minut s If-None-Match;
   * beze změny dostane 304 bez těla (jen dotaz brány). Jednou za hodinu se
   * ptá bez podmínky.
   */
  fastify.get('/api/eshop/katalog', CTENI_KATALOGU, async (request, reply) => {
    const shopId = request.eshop.id;
    reply.header('Cache-Control', 'private, no-cache');
    if (shodaEtagu(request.headers['if-none-match'], etagKatalogu(shopId, request.katalog.verze))) {
      reply.header('ETag', etagKatalogu(shopId, request.katalog.verze));
      return reply.code(304).send();
    }
    const katalog = await katalogProApi(sql, shopId);
    if (!katalog) return chybaObchodu(reply, 404, 'nepodporovano');
    reply.header('ETag', etagKatalogu(shopId, katalog.verze));
    return katalog;
  });

  // ── Sortiment převzatý z Airtable (migrace 075) ────────────────

  /*
   * Surové tabulky sortimentu ve tvaru, který web zná ze svého schématu
   * (src/sortiment.js). Bez filtru všechny tabulky, nebo jedna (`tabulka`),
   * s ETagem: web se ptá s If-None-Match a beze změny dostane 304. Se `sku`
   * nebo `id` živý výsek pro objednávku, bez cache (`bez_objednavky` pro
   * odpis webu: sklad bez kusů té objednávky). Interní sklad Dílny po
   * přepnutí počítá sklad One SEIL a ETag nese otisk kusů (src/sortiment-sklad.js).
   * E-shop bez sortimentu nebo s vypnutým API dostane 404 nepodporovano.
   */
  fastify.get('/api/eshop/sortiment', { ...SKRYTO, errorHandler: chybaObchoduApi }, async (request, reply) => {
    const shopId = request.eshop.id;
    const s = await nastaveniSortimentu(sql, shopId);
    if (!s?.api) return chybaObchodu(reply, 404, 'nepodporovano');
    const dotaz = dotazSortimentu(schemaWebu(s.schema_webu), request.query);
    if (dotaz.chyba) return chybaObchodu(reply, 400, 'neplatna-data', { pole: dotaz.chyba });
    if (dotaz.filtr) {
      reply.header('Cache-Control', 'no-store');
    } else {
      reply.header('Cache-Control', 'private, no-cache');
      const etag = etagSortimentu(shopId, s.verze, dotaz.tabulka, await otiskSkladuSortimentu(sql, shopId));
      if (shodaEtagu(request.headers['if-none-match'], etag)) {
        reply.header('ETag', etag);
        return reply.code(304).send();
      }
    }
    const data = await sortimentProApi(sql, shopId, dotaz);
    if (!data) return chybaObchodu(reply, 404, 'nepodporovano');
    if (!dotaz.filtr) reply.header('ETag', etagSortimentu(shopId, data.verze, dotaz.tabulka, data.otisk));
    return reply.type('application/json; charset=utf-8').send(data.text);
  });

  /*
   * Soubor fotky pro server webu (zrcadlí si je a servíruje sám, za
   * Cloudflare). Jen fotka zveřejněného produktu svého e-shopu s aktivním
   * katalogem – brána i vyhledání jedním dotazem. Nejvýš MAX_SOUBEZNYCH_FOTEK
   * odeslání najednou, aby stahování fotek nezahltilo VPS Toneráčku.
   */
  let odesilaFotek = 0;
  fastify.get('/api/eshop/katalog/fotky/:nazev', { ...SKRYTO, errorHandler: chybaObchoduApi }, async (request, reply) => {
    const nazev = String(request.params.nazev ?? '');
    if (!VZOR_SOUBORU_FOTKY.test(nazev)) return chybaObchodu(reply, 404, 'nenalezeno');
    const [s] = await sql`
      SELECT s.nazev, s.typ, s.bajtu
        FROM katalog_fotky_soubory s
        JOIN katalog_fotky f ON f.id = s.fotka_id
        JOIN katalog_produkty p ON p.id = f.produkt_id
        JOIN shop_katalog k ON k.shop_id = p.shop_id AND k.aktivni
       WHERE s.nazev = ${nazev} AND p.shop_id = ${request.eshop.id} AND p.zverejneno
       LIMIT 1`;
    if (!s) return chybaObchodu(reply, 404, 'nenalezeno');
    if (odesilaFotek >= MAX_SOUBEZNYCH_FOTEK) {
      reply.header('Retry-After', '5');
      return chybaObchodu(reply, 503, 'zaneprazdneno');
    }
    odesilaFotek++;
    return posliFotku(request, reply, s, { poOdeslani: () => { odesilaFotek--; } });
  });

  // ── Sklad a pokladna ───────────────────────────────────────────

  const branaSkladu = async (request, reply) => {
    const nast = await nastaveniSkladu(sql, request.eshop.id);
    if (!rezervuje(nast.rezim)) return chybaObchodu(reply, 404, 'nepodporovano'); // Evidence: weby beze změny
    request.sklad = nast;
  };

  // Objednávky přes pokladnu jen s aktivním katalogem (ceny se ověřují vždy);
  // „Zastavit prodej“ v Obchod → Nastavení vrací 503.
  const branaObjednavek = async (request, reply) => {
    const [k] = await sql`
      SELECT shop_id, aktivni, prodej_zastaven, doprava_max_kc, dobirka_max_kc, sleva_max_pct,
             max_kusu_polozky, max_kusu_objednavky
        FROM shop_katalog WHERE shop_id = ${request.eshop.id}`;
    if (!k?.aktivni) return chybaObchodu(reply, 404, 'nepodporovano');
    if (k.prodej_zastaven) return chybaObchodu(reply, 503, 'prodej-zastaven');
    request.katalog = k;
  };

  // E-shop posílá Content-Type: application/json u každého zápisu, i s tělem {} (vzor eshop-api.js).
  const jenJson = async (request, reply) => {
    const typ = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (typ !== 'application/json') return chybaObchodu(reply, 415, 'nepodporovany-typ');
  };

  const SKLAD = { ...SKRYTO, errorHandler: chybaObchoduApi, onRequest: [branaSkladu] };
  const POKLADNA = { ...SKRYTO, errorHandler: chybaObchoduApi, onRequest: [branaObjednavek, jenJson] };
  const REZERVACE = { ...SKRYTO, errorHandler: chybaObchoduApi, onRequest: [branaSkladu, jenJson] };
  const VZOR_OBJEDNAVKY = /^[A-Za-z0-9_-]{1,64}$/;

  /*
   * Dostupnost zboží s vazbou na skladovou kartu (u multipacku přes
   * vazby). Bez `sku` všechno zboží e-shopu. Web se ptá nejvýš jednou za minutu.
   */
  fastify.get('/api/eshop/sklad', SKLAD, async (request, reply) => {
    const dotaz = String(request.query?.sku ?? '').trim();
    const skus = dotaz ? [...new Set(dotaz.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))] : null;
    if (skus && (skus.length > 200 || skus.some((s) => s.length > 40))) return chybaObchodu(reply, 400, 'neplatna-data', { pole: 'sku' });
    const dostupnost = await dostupnostSku(sql, request.eshop.id, skus);
    reply.header('Cache-Control', 'private, no-store');
    return {
      rezim: request.sklad.rezim, cas: new Date().toISOString(),
      polozky: [...dostupnost].sort(([a], [b]) => (a < b ? -1 : 1)).map(([sku, dostupne]) => ({ sku, dostupne })),
    };
  });

  /* Pokladna: objednávka s ověřenými cenami, rezervací a klíčem opakování. */
  fastify.post('/api/eshop/objednavky', POKLADNA, async (request) => {
    const v = await zalozObjednavku(sql, request.log, request.eshop, request.katalog, request.body);
    request.log.info({ objednavka: v.orderId, cislo: v.orderNumber, opakovani: v.opakovani, shopId: request.eshop.id }, 'pokladna: objednávka');
    return v;
  });

  /* Držení kusů pro platbu kartou: před relací Stripe `{}`, z webhooku `{ platbaPrijata: true }`. */
  fastify.post('/api/eshop/objednavky/:id/rezervace', REZERVACE, async (request, reply) => {
    const id = String(request.params.id ?? '');
    if (!VZOR_OBJEDNAVKY.test(id)) return chybaObchodu(reply, 404, 'nenalezeno');
    const b = request.body ?? {};
    if (typeof b !== 'object' || Array.isArray(b) || (b.platbaPrijata !== undefined && typeof b.platbaPrijata !== 'boolean')) {
      return chybaObchodu(reply, 400, 'neplatna-data', { pole: 'platbaPrijata' });
    }
    return obnovRezervaci(sql, request.eshop, id, { platbaPrijata: b.platbaPrijata === true });
  });

  /* Změna platby nezaplacené karty na převod nebo dobírku s přepočtem součtu. */
  fastify.post('/api/eshop/objednavky/:id/platba', POKLADNA, async (request, reply) => {
    const id = String(request.params.id ?? '');
    if (!VZOR_OBJEDNAVKY.test(id)) return chybaObchodu(reply, 404, 'nenalezeno');
    return zmenPlatbu(sql, request.log, request.eshop, request.katalog, id, request.body);
  });
}
