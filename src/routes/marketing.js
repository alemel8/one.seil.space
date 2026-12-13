/**
 * Sekce Marketing: přehled výkonu, kampaní, návštěvnosti a nákladů ve
 * stejném rámci jako domovská stránka, ruční náklady, stav noční
 * synchronizace (plán D3), kontrola produktových feedů (src/marketing/feedy.js)
 * a výkon po produktech (src/marketing/produkty.js). Data přehledu skládá src/marketing/stranka.js
 * (náklady z přijatých faktur src/marketing/faktury.js), čísla a grafy kreslí
 * public/js/domov.js; tady je jen načtení, formuláře a vykreslení.
 *
 * Přístup hlídá přístupová matice přes katalog v src/access.js (sekce
 * `marketing`); ruční spuštění syncu a kontroly feedů je navíc jen pro
 * správce, protože spotřebovává kvóty API platforem (Merchant Center).
 *
 * E-shop se volí `?eshop=<slug>` jako u objednávek (toneracek.js). Přehled
 * bez parametru je celkový přes všechny aktivní e-shopy (součty v SQL přes
 * všechny vybrané e-shopy); ruční náklady a synchronizace jsou vždy jednoho
 * e-shopu, bez parametru Toneráčku.
 */

import { getDb } from '../db.js';
import { prazskyCas, jenDatum } from '../prazsky-cas.js';
import { rozsahCesky } from '../marketing/obdobi.js';
import { PLATFORMA_POPIS } from '../marketing/prehled.js';
import { dataMarketingu } from '../marketing/stranka.js';
import { PRESETY_PREHLEDU, obdobiPrehledu } from '../prehled-domu.js';
import { behySyncu, nactiZdroje, pocetBehuSyncu } from '../marketing/zdroje.js';
import { maKlic } from '../marketing/tajemstvi.js';
import { isConfigured as maGoogleServiceAccount } from '../google-auth.js';
import { parametr, strankovani } from '../strankovani.js';
import { bezpecnyNavrat } from '../navrat.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { rozsahEshopu, vidiEshop } from '../rozsah-eshopu.js';
import { tedNaWebu } from '../marketing/ted-na-webu.js';
import {
  KANALY_FEEDU, KANAL_POPIS, KontrolaBeziError, behyKontrol, nactiFeedy, pocetPolozek, poctyNalezu, polozkyFeedu, spustKontroluRucne,
} from '../marketing/feedy.js';
import { PROBLEMY } from '../marketing/feed-kontroly.js';
import {
  PLATFORMA_POPIS as PLATFORMA_PRODUKTU, POHLEDY, PRAH_UTRATY, PRAH_ZOBRAZENI, RAZENI, STITKY, dataProduktu, filtrujARad,
} from '../marketing/produkty.js';
import { KANAL_POPIS as KANAL_OBJEDNAVKY } from '../marketing/kpi.js';
import { AKCE as AKCE_ROZPOCTU, PRAVIDLA as PRAVIDLA_ROZPOCTU, dataRozpoctu } from '../marketing/rozpocet.js';
import { bezVzorce, radekCsv } from '../csv.js';

const VYCHOZI_ESHOP = 'toneracek';

const PREHLEDY_CSS = '<link rel="stylesheet" href="/static/css/prehledy.css">';
const PREHLEDY_JS = '<script src="/static/js/prehledy.js"></script>';

/** Stránky přehledu v liště; první je výchozí a do adresy se nepíše. */
export const STRANY_PREHLEDU = ['vykon', 'kampane', 'navstevnost', 'naklady'];

/**
 * Staré záložky (?tab=) vedou na nejbližší stránku nového přehledu. Map, ne
 * objekt: ?tab=__proto__ ani ?tab=constructor nesmí najít nic z prototypu.
 */
const STARE_ZALOZKY = new Map([['prehled', 'vykon'], ['kanaly', 'kampane'], ['vyhledavani', 'navstevnost']]);

/** Platformy ručních nákladů – stejný seznam jako CHECK v migraci 042. */
export const RUCNI_PLATFORMY = ['google_ads', 'sklik', 'zbozi', 'heureka', 'meta', 'ostatni'];

/**
 * Filtr závažnosti na stránce Feedy: výchozí chyby a varování; informace
 * (není skladem, EAN u srovnávače) jen na požádání, jinak by zaplavily výpis.
 */
export const ZAVAZNOST_FILTRU = new Map([['', 1], ['chyby', 2], ['vse', 0]]);

/** Nejvyšší ruční náklad za jedno období; víc je skoro jistě překlep (haléře, částka za rok). */
const MAX_RUCNI_CASTKA = 10_000_000;

export default async function marketingRoutes(fastify) {
  const sql = getDb();

  /**
   * Aktivní e-shopy a ten z `?eshop=`; bez parametru (nebo s neznámým) Toneráček.
   * Kdo vidí jen vybrané e-shopy, má v nabídce jen ty a výchozí je první z nich
   * (e-shop mimo rozsah v adrese odmítne už strážce v src/rozsah-eshopu.js).
   */
  async function eshopZDotazu(query, user) {
    const eshopy = (await sql`
      SELECT id, slug, name, url, active, logo_mark_url, color_primary,
             marketing_margin_pct::float8 AS marketing_margin_pct,
             marketing_pno_alert_pct::float8 AS marketing_pno_alert_pct,
             marketing_target_pno_pct::float8 AS marketing_target_pno_pct,
             marketing_monthly_budget::float8 AS marketing_monthly_budget
      FROM shops WHERE active = TRUE
      ORDER BY (slug = ${VYCHOZI_ESHOP}) DESC, name`).map(sVzhledem).filter(e => vidiEshop(user, e.id));
    const slug = parametr(query?.eshop).toLowerCase();
    const zvoleny = eshopy.find(e => e.slug === slug);
    const shop = zvoleny ?? eshopy.find(e => e.slug === VYCHOZI_ESHOP) ?? eshopy[0] ?? null;
    return { eshopy, shop };
  }

  /**
   * Query string s e-shopem a dalšími parametry. E-shop jde do adresy vždy,
   * i Toneráček: přehled bez parametru je celkový.
   */
  function dotaz(shop, dalsi = {}) {
    const q = new URLSearchParams();
    if (shop) q.set('eshop', shop.slug);
    for (const [k, v] of Object.entries(dalsi)) if (v != null && v !== '') q.set(k, String(v));
    const s = q.toString();
    return s ? `?${s}` : '';
  }

  /** Parametry odkazů stran: e-shop, na kterém seznam opravdu je, ne hodnota z adresy. */
  const eshopSeznamu = (shop) => (shop.slug === VYCHOZI_ESHOP ? {} : { eshop: shop.slug });

  // Dlaždice e-shopů, nástup obsahu a přechody mezi stránkami (public/css/prehledy.css).
  const spolecne = (request, currentPath, eshopy, shop) => ({
    user: request.user, currentPath, eshopy, shop, vychoziEshop: VYCHOZI_ESHOP,
    saved: request.query.saved === '1', error: request.query.error || null,
    extraCss: PREHLEDY_CSS, extraJs: PREHLEDY_JS,
  });

  // ── Přehled ─────────────────────────────────────────────────
  //
  // Rámec stránky je v šabloně, čísla a grafy kreslí public/js/domov.js
  // z dat vložených do stránky; po změně období nebo e-shopu si je stáhne
  // z /api/marketing/prehled.

  const smiPrehled = (u) => Boolean(u && (typeof u.can !== 'function' || u.can('marketing.prehled')));

  fastify.get('/marketing', async (request, reply) => {
    const q = request.query;
    const stara = STARE_ZALOZKY.get(parametr(q.tab));
    const strana = STRANY_PREHLEDU.includes(q.strana) ? q.strana : stara ?? STRANY_PREHLEDU[0];
    const marketing = await dataMarketingu(sql, q, undefined, { rozsah: rozsahEshopu(request.user) });
    return reply.view('pages/marketing/prehled.ejs', {
      pageTitle: 'Marketing', currentPath: '/marketing',
      user: request.user, strana, presety: PRESETY_PREHLEDU,
      data: { marketing },
      extraCss: '<link rel="stylesheet" href="/static/css/domov.css">',
      extraJs: '<script src="/static/chart.umd.min.js"></script><script src="/static/js/domov.js"></script>',
    }, { layout: 'layouts/base.ejs' });
  });

  // Strážce matice zná jen /marketing, ne tuhle adresu – hlídá si ji sama.
  fastify.get('/api/marketing/prehled', async (request, reply) => {
    if (!smiPrehled(request.user)) return reply.code(403).send({ error: 'Přístup odepřen' });
    return dataMarketingu(sql, request.query, undefined, { rozsah: rozsahEshopu(request.user) });
  });

  // Teď na webu (GA4 Realtime, src/marketing/ted-na-webu.js): karta na
  // Návštěvnosti si ji stahuje každou minutu. Nikdy 500 – výpadek Googlu
  // je jen šedá karta, ne chyba stránky.
  fastify.get('/api/marketing/ted-na-webu', async (request, reply) => {
    if (!smiPrehled(request.user)) return reply.code(403).send({ error: 'Přístup odepřen' });
    reply.header('Cache-Control', 'no-store');
    try {
      return await tedNaWebu(sql, { eshop: parametr(request.query.eshop), rozsah: rozsahEshopu(request.user) }, { log: request.log });
    } catch (err) {
      request.log.warn({ err }, 'Teď na webu: načtení selhalo');
      return { ma: false, duvod: 'Teď na webu se nepodařilo načíst' };
    }
  });

  // ── Ruční náklady ───────────────────────────────────────────
  //
  // Pro platformy, které API ještě nemají napojené, nebo za období před
  // napojením. Částka bez DPH se rozpočítá rovnoměrně po dnech období
  // (kpi.rozpoctiManualniNaklad); překryv s daty z API přehled hlásí.

  fastify.get('/marketing/naklady', async (request, reply) => {
    const { eshopy, shop } = await eshopZDotazu(request.query, request.user);
    let naklady = [];
    let strany = null;
    if (shop) {
      const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM marketing_manual_costs WHERE shop_id = ${shop.id}`;
      strany = strankovani({ cesta: '/marketing/naklady', query: request.query, celkem: count, pevne: eshopSeznamu(shop) });
      naklady = await sql`
        SELECT n.id, n.platform, n.date_from::text AS date_from, n.date_to::text AS date_to,
               n.amount::float8 AS amount, n.note, n.created_at,
               TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS zadal
        FROM marketing_manual_costs n
        LEFT JOIN users u ON u.id = n.created_by
        WHERE n.shop_id = ${shop.id}
        ORDER BY n.date_from DESC, n.id DESC
        LIMIT ${strany.naStranku} OFFSET ${strany.offset}`;
    }
    return reply.view('pages/marketing/naklady.ejs', {
      pageTitle: 'Ruční náklady na reklamu', ...spolecne(request, '/marketing/naklady', eshopy, shop),
      naklady, strany, smazano: request.query.smazano === '1',
      platformy: RUCNI_PLATFORMY, platformaPopis: PLATFORMA_POPIS, rozsahCesky, dotaz, dnes: prazskyCas().datum,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/marketing/naklady/vytvorit', async (request, reply) => {
    const b = request.body || {};
    const { shop } = await eshopZDotazu({ eshop: b.eshop }, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    const zpet = (chyba) => reply.redirect(`/marketing/naklady${dotaz(shop, chyba ? { error: chyba } : { saved: 1 })}`);

    const platform = String(b.platform || '').trim();
    if (!RUCNI_PLATFORMY.includes(platform)) return zpet('platforma');
    const od = jenDatum(String(b.date_from || '').trim());
    const do_ = jenDatum(String(b.date_to || '').trim());
    if (!od || !do_ || od > do_) return zpet('obdobi');
    const castka = Number(String(b.amount ?? '').replace(/\s/g, '').replace(',', '.'));
    if (!Number.isFinite(castka) || castka < 0 || castka > MAX_RUCNI_CASTKA) return zpet('castka');
    const note = String(b.note || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 300);

    await sql`
      INSERT INTO marketing_manual_costs (shop_id, platform, date_from, date_to, amount, note, created_by)
      VALUES (${shop.id}, ${platform}, ${od}, ${do_}, ${Math.round(castka * 100) / 100}, ${note}, ${request.user.id})`;
    return zpet(null);
  });

  fastify.post('/marketing/naklady/:id/smazat', async (request, reply) => {
    const { shop } = await eshopZDotazu({ eshop: request.body?.eshop ?? request.query.eshop }, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    // Číslo nad rozsah sloupce by Postgres odmítl a stránka by spadla na 500; devět číslic ruční náklady nepřekročí.
    const id = /^\d{1,9}$/.test(request.params.id) ? Number(request.params.id) : 0;
    // Jen vlastní e-shop: id z cizího e-shopu se nesmaže, ani omylem.
    const { count } = await sql`DELETE FROM marketing_manual_costs WHERE id = ${id} AND shop_id = ${shop.id}`;
    const navrat = bezpecnyNavrat(request.body?.redirect_to, `/marketing/naklady${dotaz(shop)}`);
    return reply.redirect(count ? `${navrat}${navrat.includes('?') ? '&' : '?'}smazano=1` : navrat);
  });

  // ── Feedy ───────────────────────────────────────────────────
  //
  // Stav produktových feedů e-shopu a položky s nálezy z poslední kontroly
  // (src/marketing/feedy.js). Feed nemá období, proto je to samostatná
  // stránka jako Synchronizace, ne stránka přehledu.

  fastify.get('/marketing/feedy', async (request, reply) => {
    const { eshopy, shop } = await eshopZDotazu(request.query, request.user);
    const q = request.query;
    const filtr = {
      kanal: KANALY_FEEDU.includes(parametr(q.kanal)) ? parametr(q.kanal) : '',
      nalez: Object.hasOwn(PROBLEMY, parametr(q.nalez)) ? parametr(q.nalez) : '',
      zavaznostKlic: ZAVAZNOST_FILTRU.has(parametr(q.zavaznost)) ? parametr(q.zavaznost) : '',
      hledat: parametr(q.hledat).slice(0, 100),
    };
    let feedy = [];
    let behy = [];
    let pocty = {};
    let polozky = [];
    let strany = null;
    let maMerchant = false;
    if (shop) {
      const dotazFiltru = { shopId: shop.id, kanal: filtr.kanal, nalez: filtr.nalez, zavaznost: ZAVAZNOST_FILTRU.get(filtr.zavaznostKlic), hledat: filtr.hledat };
      const [celkem, nactene, posledni, nalezy, [merchant]] = await Promise.all([
        pocetPolozek(sql, dotazFiltru), nactiFeedy(sql, shop), behyKontrol(sql, shop.id, 8), poctyNalezu(sql, shop.id),
        sql`SELECT 1 FROM marketing_sources WHERE shop_id = ${shop.id} AND platform = 'merchant' AND active = TRUE`,
      ]);
      feedy = nactene;
      behy = posledni;
      pocty = nalezy;
      maMerchant = Boolean(merchant);
      strany = strankovani({
        cesta: '/marketing/feedy', query: q, celkem, naStranku: 50,
        zachovat: ['kanal', 'nalez', 'zavaznost', 'hledat'], pevne: eshopSeznamu(shop),
      });
      polozky = await polozkyFeedu(sql, dotazFiltru, { limit: strany.naStranku, offset: strany.offset });
    }
    return reply.view('pages/marketing/feedy.ejs', {
      pageTitle: 'Feedy', ...spolecne(request, '/marketing/feedy', eshopy, shop),
      feedy, behy, pocty, polozky, strany, filtr, maMerchant, dotaz,
      kanaly: KANALY_FEEDU, kanalPopis: KANAL_POPIS, problemy: PROBLEMY,
      jeAdmin: Boolean(request.user?.is_admin),
      chybFeedu: Number(parametr(q.chyb)) > 0,
    }, { layout: 'layouts/base.ejs' });
  });

  /** Kontrola na tlačítko (jen správce – čte i Merchant Center). Běží synchronně, feedy mají jednotky MB. */
  fastify.post('/marketing/feedy/spustit', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Přístup odepřen – pouze administrátor');
    const { shop } = await eshopZDotazu({ eshop: request.body?.eshop }, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    const zpet = (dalsi) => reply.redirect(`/marketing/feedy${dotaz(shop, dalsi)}`);
    const [aktivni] = await sql`SELECT 1 FROM marketing_feedy WHERE shop_id = ${shop.id} AND active = TRUE LIMIT 1`;
    if (!aktivni) return zpet({ error: 'zadny-feed' });
    try {
      const beh = await spustKontroluRucne({ sql, log: request.log, shop, userId: request.user.id });
      return zpet(beh?.status === 'chyba' ? { saved: 1, chyb: 1 } : { saved: 1 });
    } catch (err) {
      if (err instanceof KontrolaBeziError) return zpet({ error: 'feedy-bezi' });
      request.log.error({ err, shop: shop.slug }, 'Ruční kontrola feedů selhala');
      return zpet({ error: 'feedy-chyba' });
    }
  });

  // ── Produkty ────────────────────────────────────────────────
  //
  // Výkon po produktech, kategoriích a skupinách za období (etapa B). Všechno
  // se sečte v paměti (desítky až tisíce produktů), filtr, řazení
  // i stránkování jsou nad hotovým seznamem; export CSV vezme celý seznam
  // pohledu se stejným filtrem a řazením.

  /**
   * Pohled, filtr, řazení a období z adresy; neplatné hodnoty = výchozí.
   * Bez období posledních 30 dní, ne tento měsíc jako přehled: na začátku
   * měsíce by po produktech bylo vidět jen pár dní.
   */
  function volbyProduktu(q) {
    const zadane = typeof q.obdobi === 'string' && q.obdobi !== '';
    const obdobi = obdobiPrehledu(zadane ? q : { ...q, obdobi: '30-dni' }, prazskyCas().datum);
    return {
      obdobi,
      pohled: POHLEDY.includes(parametr(q.pohled)) ? parametr(q.pohled) : POHLEDY[0],
      stitek: Object.hasOwn(STITKY, parametr(q.stitek)) ? parametr(q.stitek) : '',
      razeni: RAZENI.has(parametr(q.razeni)) ? parametr(q.razeni) : 'naklady',
      hledat: parametr(q.hledat).slice(0, 100),
    };
  }

  /** Parametry období do odkazů: předvolba, u vlastního i meze. */
  const parametryObdobi = (o) => (o.obdobi === 'vlastni' ? { obdobi: 'vlastni', od: o.od, do: o.do } : { obdobi: o.obdobi });

  fastify.get('/marketing/produkty', async (request, reply) => {
    const { eshopy, shop } = await eshopZDotazu(request.query, request.user);
    const q = request.query;
    const volby = volbyProduktu(q);
    let data = null;
    let radky = [];
    let strany = null;
    if (shop) {
      data = await dataProduktu(sql, { shop, od: volby.obdobi.od, do: volby.obdobi.do });
      if (volby.pohled === 'skupiny' && !data.souhrn.maSkupiny) volby.pohled = 'produkty';
      const vse = filtrujARad(data[volby.pohled], volby);
      strany = strankovani({
        cesta: '/marketing/produkty', query: q, celkem: vse.length, naStranku: 50,
        zachovat: ['obdobi', 'od', 'do', 'pohled', 'stitek', 'razeni', 'hledat'], pevne: eshopSeznamu(shop),
      });
      radky = vse.slice(strany.offset, strany.offset + strany.naStranku);
    }
    return reply.view('pages/marketing/produkty.ejs', {
      pageTitle: 'Produkty', ...spolecne(request, '/marketing/produkty', eshopy, shop),
      data, radky, strany, volby, dotaz, presety: PRESETY_PREHLEDU,
      parametryObdobi: parametryObdobi(volby.obdobi),
      stitky: STITKY, prahUtraty: PRAH_UTRATY, prahZobrazeni: PRAH_ZOBRAZENI, platformaPopis: PLATFORMA_PRODUKTU, kanalPopis: KANAL_OBJEDNAVKY,
    }, { layout: 'layouts/base.ejs' });
  });

  // Pod /marketing/produkty, ať ji strážce matice hlídá stejným právem.
  fastify.get('/marketing/produkty/export.csv', async (request, reply) => {
    const { shop } = await eshopZDotazu(request.query, request.user);
    if (!shop) return reply.code(404).send('E-shop nenalezen');
    const volby = volbyProduktu(request.query);
    const data = await dataProduktu(sql, { shop, od: volby.obdobi.od, do: volby.obdobi.do });
    if (volby.pohled === 'skupiny' && !data.souhrn.maSkupiny) volby.pohled = 'produkty';
    const radky = filtrujARad(data[volby.pohled], volby);
    const cislo = (n) => (n == null ? '' : String(n).replace('.', ','));
    const produkty = volby.pohled === 'produkty';
    const hlavicka = [
      ...(produkty ? ['Kód', 'Název', 'Kategorie', 'Skupina'] : [volby.pohled === 'kategorie' ? 'Kategorie' : 'Skupina', 'Produktů']),
      'Kusy', 'Objednávky', 'Tržby bez DPH', 'Z placených kanálů', 'Marže', 'Marže odhadem', 'Náklady bez DPH',
      'Google Ads', 'Heureka', 'PNO %', 'Kliky', 'Zobrazení na webu', 'Do košíku', 'Objednávky / zobrazení %', 'Štítky',
    ];
    const telo = radky.map(r => radekCsv([
      ...(produkty ? [r.sku, r.nazev, r.kategorie, r.skupina].map(bezVzorce) : [bezVzorce(r.nazev), String(r.produktu)]),
      cislo(r.kusy), String(r.objednavky), cislo(r.trzby), cislo(r.trzbyPlacene),
      r.marzeZnama ? cislo(r.marze) : '', r.odhadMarze ? 'ano' : '',
      cislo(r.naklady), cislo(r.nakladyPlatforem.google_ads ?? 0), cislo(r.nakladyPlatforem.heureka ?? 0),
      cislo(r.pno), String(r.kliky), String(r.zobrazeniWebu), String(r.doKosiku), cislo(r.objNaZobrazeni),
      r.stitky.map(k => STITKY[k].popis).join(', '),
    ]));
    const nazev = `produkty-${shop.slug}-${volby.pohled}-${volby.obdobi.od}-${volby.obdobi.do}.csv`;
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${nazev}"`);
    return reply.send('\ufeff' + radekCsv(hlavicka) + '\n' + telo.join('\n'));
  });

  // ── Návrh rozpočtu ──────────────────────────────────────────
  //
  // Návrh denních rozpočtů kampaní podle cílového PNO e-shopu za posledních
  // 28 dní (etapa C, src/marketing/rozpocet.js). Okno je pevné, proto bez
  // volby období. Jen čte; rozpočet mění člověk v platformě.

  fastify.get('/marketing/rozpocet', async (request, reply) => {
    const { eshopy, shop } = await eshopZDotazu(request.query, request.user);
    const data = shop ? await dataRozpoctu(sql, { shop, dnes: prazskyCas().datum }) : null;
    return reply.view('pages/marketing/rozpocet.ejs', {
      pageTitle: 'Návrh rozpočtu', ...spolecne(request, '/marketing/rozpocet', eshopy, shop),
      data, dotaz, akce: AKCE_ROZPOCTU, pravidla: PRAVIDLA_ROZPOCTU, platformaPopis: PLATFORMA_POPIS,
      rozsah: data ? rozsahCesky(data.od, data.do) : '',
      jeAdmin: Boolean(request.user?.is_admin),
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Synchronizace ───────────────────────────────────────────

  fastify.get('/marketing/sync', async (request, reply) => {
    const { eshopy, shop } = await eshopZDotazu(request.query, request.user);
    let zdroje = [];
    let behy = [];
    let strany = null;
    if (shop) {
      const pocet = await pocetBehuSyncu(sql, shop.id);
      // 50 na stránku: automat dělá až 8 běhů denně, tolik se tu ukazovalo i před stránkováním.
      strany = strankovani({ cesta: '/marketing/sync', query: request.query, celkem: pocet, naStranku: 50, pevne: eshopSeznamu(shop) });
      [zdroje, behy] = await Promise.all([nactiZdroje(sql, shop.id), behySyncu(sql, shop.id, strany.naStranku, strany.offset)]);
    }
    return reply.view('pages/marketing/sync.ejs', {
      pageTitle: 'Synchronizace marketingu', ...spolecne(request, '/marketing/sync', eshopy, shop),
      zdroje, behy, strany, dotaz, rozsahCesky,
      zadnyBeh: request.query.behu === '0', behSChybou: Number(parametr(request.query.chyb)) > 0,
      maGoogleSa: maGoogleServiceAccount(), maSecretsKey: maKlic(),
      jeAdmin: Boolean(request.user?.is_admin),
    }, { layout: 'layouts/base.ejs' });
  });

  /**
   * Ruční běh (jen správce – čerpá kvóty API). Samotný worker je
   * v src/marketing/sync.js; dokud není nasazený, tlačítko vrátí
   * srozumitelnou chybu místo 500.
   */
  fastify.post('/marketing/sync/spustit', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Přístup odepřen – pouze administrátor');
    const b = request.body || {};
    const { shop } = await eshopZDotazu({ eshop: b.eshop }, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    const zpet = (chyba, dalsi = {}) => reply.redirect(`/marketing/sync${dotaz(shop, chyba ? { error: chyba, ...dalsi } : { saved: 1, ...dalsi })}`);

    let sync;
    try {
      sync = await import('../marketing/sync.js');
    } catch (err) {
      request.log.warn({ err }, 'Marketing sync není k dispozici');
      return zpet('sync-nedostupny');
    }
    try {
      const vysledek = await sync.spustSyncRucne({
        sql, log: request.log, shopId: shop.id,
        platform: String(b.platform || 'vse'),
        od: jenDatum(String(b.od || '').trim()) || null,
        do: jenDatum(String(b.do || '').trim()) || null,
        userId: request.user.id,
      });
      const behy = Array.isArray(vysledek) ? vysledek : [vysledek];
      const chyb = behy.filter(beh => beh?.status === 'chyba').length;
      return zpet(null, { behu: behy.length, ...(chyb ? { chyb } : {}) });
    } catch (err) {
      if (err?.name === 'SyncBeziError') return zpet('sync-bezi');
      request.log.error({ err, shop: shop.slug }, 'Ruční sync marketingu selhal');
      return zpet('sync-chyba');
    }
  });
}
