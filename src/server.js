import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifySession from '@fastify/session';
import formbody from '@fastify/formbody';
import view from '@fastify/view';
import staticPlugin from '@fastify/static';
import ejs from 'ejs';
import { jenDatum, ceskeDatum, prazskeDatum } from './prazsky-cas.js';
import { tonStavu, zdrojDokladu } from './stavy.js';
import { klicWidgetu } from './packeta.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, closeAll } from './db.js';
import { runMigrations } from './migrate.js';
import { PgSessionStore } from './session-store.js';
import { matchAccessItem, isAllowed } from './access.js';
import { strazRozsahu, overPokrytiAdres, sloupceRozsahu } from './rozsah-eshopu.js';
import { prevodVerejnehoId, prepisOdpovedi } from './verejne-adresy.js';
import { sestavMenu } from './menu.js';
import { jeZobrazeniStranky, strankaAdresy, zapamatujStranku } from './naposledy-otevrene.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const SESSION_SECRET = process.env.SESSION_SECRET || 'one-seil-space-secret-change-in-production-32chars';

if (SESSION_SECRET.length < 32) {
  console.warn('WARN: SESSION_SECRET by měl mít alespoň 32 znaků.');
}

// ── Databáze + migrace ────────────────────────────────────────

const sql = getDb();
await runMigrations(sql);

// ── Fastify ───────────────────────────────────────────────────

const fastify = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' } });

// Vzory všech rout pro kontrolu rozsahu e-shopů před startem (overPokrytiAdres).
// Hook musí stát před první registrací, routy registrované dřív by neviděl.
const vzoryRout = [];
fastify.addHook('onRoute', (route) => { vzoryRout.push(route.url); });

await fastify.register(formbody);
await fastify.register(cookie);
// Centrální registrace multipart (pro file uploady v auth, invoices, receipts)
await fastify.register((await import('@fastify/multipart')).default, {
  limits: { fileSize: 20 * 1024 * 1024 },
});
await fastify.register(fastifySession, {
  secret: SESSION_SECRET,
  store: new PgSessionStore(sql),
  cookie: {
    secure: process.env.COOKIE_SECURE === 'true',
    httpOnly: true,
    maxAge: 8 * 60 * 60 * 1000,
    sameSite: 'lax',
  },
  saveUninitialized: false,
});

await fastify.register(view, {
  engine: { ejs },
  root: path.join(projectRoot, 'views'),
  layout: false,
  // jenDatum/ceskeDatum: pole.ejs vykresluje datum nezávisle na TZ procesu;
  // prazskeDatum: den ze sloupce TIMESTAMPTZ, ceskeDatum čte hodnoty sloupců DATE;
  // tonStavu: barva odznaku stavu (src/stavy.js);
  // sestavMenu: levé menu a záložka Účetnictví ve spodní liště z katalogu
  // přístupů (src/menu.js), layout ho volá jednou za stránku;
  // packetaKlic: klíč widgetu Zásilkovny pro výběr výdejního místa
  // (views/includes/vyber-mista.ejs), prázdný bez PACKETA_API_PASSWORD
  defaultContext: { appName: 'one.seil.space', jenDatum, ceskeDatum, prazskeDatum, tonStavu, zdrojDokladu, sestavMenu, packetaKlic: klicWidgetu() },
  options: { views: path.join(projectRoot, 'views') },
});

// Metoda požadavku pro layout: stránka vykreslená odesláním formuláře (POST)
// nesmí doplňovat zapamatovaný filtr seznamu (views/layouts/base.ejs).
fastify.addHook('onRequest', async (request, reply) => {
  if (reply.locals) reply.locals.metodaPozadavku = request.method;
});

await fastify.register(staticPlugin, {
  root: path.join(projectRoot, 'public'),
  prefix: '/static/',
  decorateReply: false,
});

// ── Obsluha chyb ──────────────────────────────────────────────
// Musí stát před registrací rout: Fastify ji routě přiřadí při registraci a plugin
// dědí tu, která platí v tu chvíli. Nastavená později by pro ně neplatila a každá
// chyba by skončila surovým JSONem s názvy databázových indexů.

fastify.setErrorHandler(async (err, request, reply) => {
  const status = err.statusCode >= 400 ? err.statusCode : 500;
  // API, webhooky a fetch z prohlížeče čekají JSON a chyby klienta (400, 413…)
  // nesou vlastní kód: dostanou výchozí odpověď Fastify. Stránku jen navigace
  // prohlížeče při chybě serveru.
  if (status < 500 || !(request.headers.accept || '').includes('text/html')) throw err;

  fastify.log.error({ err, url: request.url }, 'Neočekávaná chyba serveru');
  const user = request.user ?? null;
  const isDev = process.env.NODE_ENV !== 'production';
  return reply.code(500).view('pages/errors/500.ejs', {
    pageTitle: 'Chyba serveru', currentPath: request.url,
    user, isDev, message: isDev ? err.message : null,
  }, { layout: 'layouts/base.ejs' });
});

// Veřejná Swagger dokumentace na /api/docs popisovala jen starší /api/v1
// (hlavička X-API-Key), které je od 26. 10. 2026 pryč. API e-shopů
// (/api/toneracek, /api/eshop) je popsané v docs/api.md.

// ── Veřejné cesty ─────────────────────────────────────────────
// '/media' tu záměrně není: profilové fotky jsou ve stejném adresáři jako
// doklady a přílohy (data/media) a vydává je jen routa v src/routes/documents.js,
// přihlášenému a jen soubor, který je fotkou uživatele.
// '/api/eshop' si klíč ověřuje sám (src/eshop-klice.js) – bez session.
// '/api/formular' je veřejný formulář poptávky statických stránek; klíč,
// origin, typ těla a limity hlídá src/routes/formular.js.
const VEREJNE_CESTY = ['/prihlasit', '/health', '/static', '/health/api', '/api/toneracek', '/api/eshop', '/api/formular', '/health/cookie-test', '/api/webhook'];
const jeVerejna = (url) => VEREJNE_CESTY.some(p => url === p || url.startsWith(p + '/') || url.startsWith(p + '?'));

// ── Auth hook ─────────────────────────────────────────────────

fastify.addHook('preHandler', async (request, reply) => {
  request.user = null;
  if (request.session.userId) {
    // Přístupová matice se veze s uživatelem – sidebar i strážce rout ji
    // potřebují na každý požadavek, druhý dotaz by byl zbytečný.
    // Rozsah podprojektů (migrace 078 a 079) taky: hlídá ho isAllowed
    // i strážce záznamů, e-shopy plynou z vybraných podprojektů.
    const rows = await sql`
      SELECT u.id, u.public_id, u.email, u.first_name, u.last_name,
             u.is_admin, u.is_active, u.photo, u.position,
             COALESCE((
               SELECT jsonb_object_agg(a.access_key, a.allowed)
                 FROM user_access a WHERE a.user_id = u.id
             ), '{}'::jsonb) AS access,
             ${sloupceRozsahu(sql)}
        FROM users u
       WHERE u.id = ${request.session.userId} AND u.is_active = TRUE
    `;
    request.user = rows[0] ?? null;
    if (!request.user) {
      await request.session.destroy();
      // Deaktivovaný účet: bez návratu by požadavek došel na routu s user=null
      // a strážce matice, který takový požadavek neřeší, by ho pustil.
      if (!jeVerejna(request.url)) return reply.redirect('/prihlasit');
    }

    if (request.user) {
      // Zkratka pro šablony (menu přes sestavMenu, spodní lišta, dlaždice na homepage)
      request.user.can = key => isAllowed(request.user, key);

      // Běžící stopky se vezou s uživatelem, aby je topbar viděl na každé
      // stránce – jinak by je musela předávat každá routa zvlášť. Je to
      // jeden dotaz nad částečným indexem, kde jsou vždy jednotky řádků.
      if (request.user.can('prace.muj-cas')) {
        const [bezi] = await sql`
          SELECT t.id, t.started_at, t.task_id, u.code AS ukol_kod, u.summary AS ukol_nazev
            FROM time_entries t LEFT JOIN tasks u ON u.id = t.task_id
           WHERE t.user_id = ${request.user.id} AND t.ended_at IS NULL
        `;
        request.user.bezici_mereni = bezi ?? null;
      }
    }
  }
});

// ── Strážce přístupů ──────────────────────────────────────────
// Skrytá položka v menu nestačí – bez tohohle by se na ni dalo dostat
// napsáním URL. Cesty mimo katalog (API, profil, statika) neřeší.

fastify.addHook('preHandler', async (request, reply) => {
  if (!request.user) return;
  // Vzor routy, ne request.url: router cestu před hledáním dekóduje, strážce ne,
  // takže /crm/%66irmy by v katalogu nic nenašlo a do routy /crm/firmy se dostalo.
  const item = matchAccessItem(request.routeOptions?.url ?? request.url);
  if (!item || isAllowed(request.user, item)) return;

  fastify.log.info({ url: request.url, userId: request.user.id, item: item.key },
    'přístup odepřen podle matice');
  return reply.code(403).view('pages/errors/403.ejs', {
    pageTitle: 'Přístup odepřen', currentPath: request.url,
    user: request.user, section: item.section.label, item: item.label,
  }, { layout: 'layouts/base.ejs' });
});

// ── Strážce rozsahu podprojektů ──────────────────────────────
// Člověku omezenému na vybrané podprojekty odepře záznam mimo rozsah (404),
// adresy s daty bez e-shopu (403) a úpravy projektů (403). Seznamy a součty
// filtrují routy samy (src/rozsah-eshopu.js). Ostatních lidí se netýká.

// Veřejné ID v adrese (src/verejne-adresy.js): převod na id záznamu musí
// proběhnout před strážcem rozsahu. Starou adresu přesměruje až onSend podle
// hotové odpovědi (200), aby cizí záznam zůstal 404 i u kontrol v modulech.
fastify.addHook('preHandler', prevodVerejnehoId(sql));
fastify.addHook('preHandler', strazRozsahu(sql));
fastify.addHook('onSend', prepisOdpovedi(sql));

// ── Naposledy otevřené stránky ───────────────────────────────
// Dlaždice rychlého přístupu na domovské stránce (src/naposledy-otevrene.js).
// onResponse: rozhoduje hotová odpověď (stará adresa ji v onSend mění na 302)
// a zápis nezdrží stránku. Chyba zápisu stránce neublíží, jen se zaloguje.
fastify.addHook('onResponse', async (request, reply) => {
  if (!request.user) return;
  if (!jeZobrazeniStranky({
    method: request.method, statusCode: reply.statusCode,
    contentType: reply.getHeader('content-type'), secFetchDest: request.headers['sec-fetch-dest'],
  })) return;
  const stranka = strankaAdresy(request.user, request.url);
  if (!stranka) return;
  try {
    await zapamatujStranku(sql, request.user.id, stranka);
  } catch (err) {
    request.log.warn({ err, stranka }, 'naposledy otevřená stránka se nezapsala');
  }
});

// ── Healthcheck ───────────────────────────────────────────────

fastify.get('/health',     async () => ({ ok: true, ts: new Date().toISOString() }));
fastify.get('/health/api', async () => ({ ok: true, ts: new Date().toISOString() }));
fastify.get('/health/cookie-test', async (request, reply) => {
  reply.setCookie('test', 'hello', { path: '/', httpOnly: false });
  return { ok: true };
});

// ── Auth routes (veřejné) ─────────────────────────────────────

const { default: authRoutes } = await import('./routes/auth.js');
await fastify.register(authRoutes);

// ── Auth guard ────────────────────────────────────────────────

fastify.addHook('onRequest', async (request, reply) => {
  if (!jeVerejna(request.url) && !request.session.userId) {
    return reply.redirect('/prihlasit');
  }
});

// ── Routes ────────────────────────────────────────────────────

const { default: dashboardRoutes }  = await import('./routes/dashboard.js');
const { default: crmRoutes }        = await import('./routes/crm.js');
const { default: pletarkyRoutes }   = await import('./routes/pletarky.js');
const { default: projectsRoutes }   = await import('./routes/projects.js');
const { default: peopleRoutes }     = await import('./routes/people.js');
const { default: hrRoutes }         = await import('./routes/hr.js');
const { default: workRoutes }       = await import('./routes/work.js');
const { default: accountingRoutes } = await import('./routes/accounting.js');
const { default: interniDokladyRoutes } = await import('./routes/interni-doklady.js');
const { default: odmenyPletarekRoutes } = await import('./routes/odmeny-pletarek.js');
const { default: uzaverkaRoutes } = await import('./routes/uzaverka.js');
const { default: vydaneObjednavkyRoutes } = await import('./routes/vydane-objednavky.js');
const { default: poptavkyRoutes }   = await import('./routes/poptavky.js');
const { default: vydaneNabidkyRoutes } = await import('./routes/vydane-nabidky.js');
const { default: nakupniDokladyRoutes } = await import('./routes/nakupni-doklady.js');
const { default: obchodKatalogRoutes } = await import('./routes/obchod-katalog.js');
const { default: obchodSkladRoutes } = await import('./routes/obchod-sklad.js');
const { default: obchodNastaveniRoutes } = await import('./routes/obchod-nastaveni.js');
const { default: obchodSlevyRoutes } = await import('./routes/obchod-slevy.js');
const { default: obchodSortimentRoutes } = await import('./routes/obchod-sortiment.js');
const { default: invoicesRoutes }   = await import('./routes/invoices.js');
const { default: receiptsRoutes }   = await import('./routes/receipts.js');
const { default: documentsRoutes }  = await import('./routes/documents.js');
const { default: toneracekRoutes }  = await import('./routes/toneracek.js');
const { default: eshopApiRoutes }   = await import('./routes/eshop-api.js');
const { default: eshopObchodApiRoutes } = await import('./routes/eshop-obchod-api.js');
const { default: formularRoutes }   = await import('./routes/formular.js');
const { default: settingsRoutes }   = await import('./routes/settings.js');
const { default: monitoringRoutes } = await import('./routes/monitoring.js');
const { default: pushRoutes }       = await import('./routes/push.js');
const { default: userSettingsRoutes } = await import('./routes/user-settings.js');
const { default: tradeRoutes }      = await import('./routes/trade.js');
const { default: marketingRoutes }  = await import('./routes/marketing.js');
const { default: rozesilkyRoutes }  = await import('./routes/marketing-rozesilky.js');
const { default: prehledySekciRoutes } = await import('./routes/prehledy-sekci.js');
const { default: hledaniRoutes }    = await import('./routes/hledani.js');
const { default: schrankaRoutes }   = await import('./routes/schranka.js');

await fastify.register(dashboardRoutes);
await fastify.register(hledaniRoutes);
await fastify.register(crmRoutes);
await fastify.register(pletarkyRoutes);
await fastify.register(projectsRoutes);
await fastify.register(peopleRoutes);
await fastify.register(hrRoutes);
await fastify.register(workRoutes);
await fastify.register(accountingRoutes);
await fastify.register(interniDokladyRoutes); // Interní doklady k pohybům v bance (migrace 097)
await fastify.register(odmenyPletarekRoutes); // Účetnictví → Odměny pletařkám (migrace 114)
await fastify.register(uzaverkaRoutes); // Měsíční uzávěrka pro POHODU (migrace 120)
await fastify.register(vydaneObjednavkyRoutes);
await fastify.register(poptavkyRoutes);
await fastify.register(vydaneNabidkyRoutes);
await fastify.register(nakupniDokladyRoutes);
await fastify.register(obchodKatalogRoutes); // Obchod → Katalog (migrace 070)
await fastify.register(obchodSkladRoutes); // Obchod → Sklad (migrace 071)
await fastify.register(obchodNastaveniRoutes); // Obchod → Nastavení (jen správce)
await fastify.register(obchodSlevyRoutes); // Obchod → Slevové kódy (migrace 074)
await fastify.register(obchodSortimentRoutes); // Obchod → Katalog: sortiment Dílny a Toneráčku (migrace 075, P3)
await fastify.register(invoicesRoutes);
await fastify.register(schrankaRoutes);
await fastify.register(receiptsRoutes);
await fastify.register(documentsRoutes);
await fastify.register(toneracekRoutes);
await fastify.register(eshopApiRoutes);
await fastify.register(eshopObchodApiRoutes); // katalog a sklad (migrace 070/071), vlastní ověření klíče
await fastify.register(formularRoutes);
await fastify.register(settingsRoutes);
await fastify.register(monitoringRoutes);
await fastify.register(pushRoutes);
await fastify.register(userSettingsRoutes);
await fastify.register(tradeRoutes);
await fastify.register(marketingRoutes);
await fastify.register(rozesilkyRoutes); // Marketing → Emailing (migrace 088, 089)
await fastify.register(prehledySekciRoutes); // Přehled jako první záložka Práce, Monitoringu, CRM a Obchodu

// Každá adresa s daty e-shopů musí mít pravidlo rozsahu, jinak by ji omezený
// člověk otevřel celou. Chyba zastaví start jako chyba katalogu přístupů.
overPokrytiAdres(vzoryRout);

// ── Stránka nenalezena ────────────────────────────────────────

fastify.setNotFoundHandler(async (request, reply) => {
  const user = request.user ?? null;
  return reply.code(404).view('pages/errors/404.ejs', {
    pageTitle: 'Stránka nenalezena', currentPath: request.url,
    user, url: request.url,
  }, { layout: 'layouts/base.ejs' });
});

// ── Start ─────────────────────────────────────────────────────

try {
  await fastify.listen({ port: PORT, host: HOST });
  fastify.log.info(`one.seil.space běží na http://${HOST}:${PORT}`);

  // Nahrané doklady a fotky přežijí deploy jen s persistent volume na /app/data
  const { checkAttachments } = await import('./attachments.js');
  await checkAttachments(sql, fastify.log).catch(err =>
    fastify.log.warn({ err }, 'Kontrolu příloh se nepodařilo provést'));
} catch (err) {
  fastify.log.error(err);
  process.exit(1);
}

// ── Kontrola souborů fotek katalogu ───────────────────────────
// Za blokem startu: chybějící soubory nebo adresář se jen zalogují, proces
// kvůli nim nikdy neskončí (src/katalog-fotky.js).
{
  const { kontrolaSouboruKatalogu } = await import('./katalog-fotky.js');
  void kontrolaSouboruKatalogu(sql, fastify.log).catch(err =>
    fastify.log.warn({ err: { code: err.code, message: err.message } }, 'Kontrolu fotek katalogu se nepodařilo provést'));
}

// ── Background: opakující se faktury ─────────────────────────
{
  const { startRecurringScheduler } = await import('./recurring.js');
  startRecurringScheduler(fastify.log);
}

// ── Background: healthcheck worker ────────────────────────────
{
  const {
    runHealthchecks, checkOverdueInvoices, checkUninvoicedPaidOrders, checkVpsThresholds,
  } = await import('./healthcheck-worker.js');
  const { readFileSync, existsSync } = await import('node:fs');
  const STATS_DIR = process.env.STATS_DIR || './data';

  const { zkontrolovatSsl } = await import('./domeny.js');
  const { denniUpozorneni } = await import('./upozorneni.js');
  const runAll = async () => {
    try { await runHealthchecks(); } catch (e) { fastify.log.error({ err: e }, 'healthcheck worker error'); }
    // Certifikát každého https healthchecku jednou za 12 h, ranní upozornění projektů jednou denně (src/upozorneni.js).
    try { await zkontrolovatSsl(sql); } catch (e) { fastify.log.error({ err: e }, 'ssl check error'); }
    try { await denniUpozorneni(sql, { log: fastify.log }); } catch (e) { fastify.log.error({ err: e }, 'project notifications error'); }
    try { await checkOverdueInvoices(); } catch (e) { fastify.log.error({ err: e }, 'overdue check error'); }
    try { await checkUninvoicedPaidOrders(); } catch (e) { fastify.log.error({ err: e }, 'invoice deadline check error'); }
    try {
      const file = `${STATS_DIR}/latest.json`;
      if (existsSync(file)) {
        const latest = JSON.parse(readFileSync(file, 'utf8'));
        await checkVpsThresholds(latest);
      }
    } catch (e) { fastify.log.error({ err: e }, 'vps threshold check error'); }
  };

  // Spusť hned a pak každých 5 minut
  setTimeout(runAll, 15_000);
  setInterval(runAll, 5 * 60_000);
}

// ── Background: automatická expedice do skladu ───────────────
//
// Tik si sám hlídá okno (dny a čas z nastavení e-shopu, pražský čas) i to, že za den
// proběhne jeden běh, takže restart v šest ráno odeslání jen o pár minut
// posune. Pořadí zápisů uvnitř je popsané v hlavičce src/expedice.js.
{
  const { startExpediceScheduler } = await import('./expedice.js');
  startExpediceScheduler(fastify.log);
}

// ── Background: dorovnání obchodu (katalog a sklad e-shopů) ──
//
// Každou minutu srovná sklad s objednávkami a hlídá katalog; bez e-shopu
// s aktivním katalogem nebo skladem je to jeden dotaz. Ve 3:30 denní
// kontrola, v 9:00 souhrn. OBCHOD_DOROVNANI=0 vypne. Viz src/obchod-dorovnani.js.
{
  const { startObchodDorovnani } = await import('./obchod-dorovnani.js');
  startObchodDorovnani(fastify.log);
}

// ── Background: denní import feedu Vlna-Hep (sortiment Dílny) ─
//
// Jen s VLNAHEP_FEED_URL. Od 4:30, jednou za den, po chybě za hodinu znovu
// (nejvýš 3×). Viz src/sortiment-vlnahep-denne.js.
{
  const { startImportVlnaHep } = await import('./sortiment-vlnahep-denne.js');
  startImportVlnaHep(fastify.log);
}

// ── Background: denní import cen a skladu TOP (sortiment Toneráčku) ─
//
// Jen s přístupem do databáze TOP (TOP_DB_HOST, TOP_DB_USER, TOP_DB_PASSWORD;
// pouští jen IP z whitelistu, tedy VPS). Od 5:00, jednou za den, po chybě
// za hodinu znovu (nejvýš 3×), TOP_IMPORT=0 vypne. Viz src/sortiment-top-denne.js.
{
  const { startImportTop } = await import('./sortiment-top-denne.js');
  startImportTop(fastify.log);
}

// ── Background: ceny konkurence (Cena na trhu v Katalogu) ─────
//
// Pomalé čtení produktových stránek konkurentů Dílny a Toneráčku, spárované
// ceny jednou denně. KONKURENCE=0 vypne. Viz src/konkurence.js.
{
  const { startKonkurence } = await import('./konkurence.js');
  startKonkurence(fastify.log);
}

// ── Background: sledování zásilek odeslaných do skladu ───────
//
// Každých 5 minut se ptá Zásilkovny na zásilky, které odešly do skladu;
// jakmile balík převezme, objednávka se vyřídí sama (faktura a e-mail
// zákazníkovi). Podrobnosti v hlavičce src/sledovani-zasilek.js.
{
  const { startSledovaniZasilekScheduler } = await import('./sledovani-zasilek.js');
  startSledovaniZasilekScheduler(fastify.log);
}

// ── Background: noční stahování marketingových statistik ─────
//
// Po páté pražského času jeden běh na zdroj a den; okno se přepisuje zpětně,
// protože platformy dopočítávají konverze. Zámek a backoff v src/marketing/sync.js.
{
  const { startMarketingScheduler } = await import('./marketing/sync.js');
  startMarketingScheduler(fastify.log);
}

// ── Background: kontrola produktových feedů ──────────────────
//
// Po šesté pražského času jeden běh na e-shop se zapnutým feedem: stáhne
// feedy, zkontroluje položky a uloží snímek. Podrobnosti v src/marketing/feedy.js.
{
  const { startFeedyScheduler } = await import('./marketing/feedy.js');
  startFeedyScheduler(fastify.log);
}

// ── Background: kurzy ČNB ────────────────────────────────────
//
// Každých 30 minut zjistí, jestli už ČNB mohla vyhlásit kurz, který chybí,
// a stáhne roční soubor. Přehledy podle něj přepočítávají cizí měny na Kč.
// Podrobnosti v hlavičce src/kurzy-cnb.js.
{
  const { startKurzyScheduler } = await import('./kurzy-cnb.js');
  startKurzyScheduler(fastify.log);
}

// ── Background: přijaté faktury z Google Disku ───────────────
//
// Každých 5 minut hledá nové doklady ve složce; co v ní bylo před první
// kontrolou, nechává být. Podrobnosti v hlavičce src/gdrive-import.js.
{
  const { startGdriveScheduler } = await import('./gdrive-import.js');
  startGdriveScheduler(fastify.log);
}

// ── Background: přijaté faktury z One SEIL na Google Disk ────
//
// Každé 2 minuty nahraje nové přijaté faktury s přílohou do složky rok → měsíc →
// Přijaté faktury jménem připojeného Google účtu. Bez připojení nedělá nic.
// Podrobnosti v hlavičce src/gdrive-nahravani.js.
{
  const { startNahravaniScheduler } = await import('./gdrive-nahravani.js');
  startNahravaniScheduler(fastify.log);
}

// ── Background: schránka invoice@ ────────────────────────────
//
// Každých 5 minut projde nové e-maily (jen čtení), přílohy vytěží a založí jako
// přijaté faktury. Bez INVOICE_IMAP_PASSWORD nedělá nic. Podrobnosti v hlavičce
// src/schranka-dokladu.js.
{
  const { startSchrankaScheduler } = await import('./schranka-dokladu.js');
  startSchrankaScheduler(fastify.log);
}

// ── Background: pohyby z Fio banky ───────────────────────────
//
// Každých 10 minut stáhne nové pohyby přes Fio API (FIO_API_TOKEN) a příchozí
// platby spáruje s doklady podle VS. Bez tokenu nedělá nic. Podrobnosti
// v hlavičce src/fio-banka.js, pravidla párování v src/banka.js.
{
  const { startFioScheduler } = await import('./fio-banka.js');
  startFioScheduler(fastify.log);
}

// ── Background: připomínka platby převodem ───────────────────
//
// Zákazník e-shopu, který 3 dny po objednávce převodem nezaplatil, dostane
// jednou připomínku se zálohovkou (9–20 h pražského času). Jen když se banka
// v poslední hodině stáhla. Podrobnosti v hlavičce src/pripominka-platby.js.
{
  const { startPripominkaPlatbyScheduler } = await import('./pripominka-platby.js');
  startPripominkaPlatbyScheduler(fastify.log);
}

// ── Background: rozeslání poptávek pletařkám ─────────────────
//
// Každých 5 minut dožene poptávky e-shopu se zapnutou automatikou, které
// neodešly hned po přijetí (posílá se jen 8–20 h pražského času).
// Podrobnosti v hlavičce src/pletarky-rozeslani.js.
{
  const { startRozeslaniScheduler } = await import('./pletarky-rozeslani.js');
  startRozeslaniScheduler(fastify.log);
}

// ── Background: rozesílky a e-mail po objednávce ─────────────
//
// Rozesílky posílá hned tlačítko Rozeslat, plánovač každou minutu dožene,
// co nedoběhlo (restart, nasazení). E-mail po objednávce jde 9–20 h
// pražského času jen e-shopům, které ho zapnuly. Podrobnosti
// v src/rozesilky.js a src/email-po-objednavce.js.
{
  const { startRozesilkyScheduler } = await import('./rozesilky.js');
  startRozesilkyScheduler(fastify.log);
  const { startPoObjednavceScheduler } = await import('./email-po-objednavce.js');
  startPoObjednavceScheduler(fastify.log);
}

// ── Graceful shutdown ─────────────────────────────────────────

const { dokoncitUpresneni } = await import('./pletarky-otazky.js');

const shutdown = async (signal) => {
  fastify.log.info(`Přijat ${signal}, vypínám…`);
  // Upřesnění zakázky, která pletařkám ještě neodešla, se zapíšou do historie poptávky, dokud běží databáze.
  await dokoncitUpresneni();
  await closeAll();
  await fastify.close();
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
