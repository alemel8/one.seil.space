import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHistoryDb } from '../db.js';
import { financePoZdrojich } from '../finance.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { prazskyCas } from '../prazsky-cas.js';
import {
  OKNA_MONITORINGU, PRESETY_PREHLEDU, aplikaceVOkne, historieServeru, krokyObdobi,
  objednavkyPoEshopech, obdobiPrehledu, oknoMonitoringu, poSplatnostiPodleZdroje,
  predchoziObdobi, radaPodleKroku, stavServeru,
} from '../prehled-domu.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '../..');
const STATS_DIR = process.env.STATS_DIR || path.join(projectRoot, 'data');
const TZ = process.env.TZ || 'Europe/Prague';

function readLatest() {
  const file = path.join(STATS_DIR, 'latest.json');
  if (!existsSync(file)) {
    return { error: 'Žádná data – collector ještě neběžel.', stale: true };
  }
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const ageMs = Date.now() - new Date(data.collected_at).getTime();
    data.age_minutes = Math.floor(ageMs / 60000);
    data.stale = ageMs > 2 * 60 * 60 * 1000;
    return data;
  } catch (e) {
    return { error: `Chyba čtení: ${e.message}`, stale: true };
  }
}

function readHistory(hours = 72) {
  const db = getHistoryDb();
  if (!db) return [];
  try {
    // SELECT *: cpu_load_pct v historii z dřívějška být nemusí a chybějící
    // sloupec by vrátil prázdnou historii místo řady bez CPU. Collector píše
    // čas jako ISO s „T“; datetime() vrací mezeru, která se řadí před „T“,
    // a okno 24 h by tak vracelo až 47 hodin – proto strftime ve tvaru ISO.
    return db.prepare(`
      SELECT *
      FROM history
      WHERE collected_at >= strftime('%Y-%m-%dT%H:%M:%S', 'now', '-' || ? || ' hours')
      ORDER BY collected_at ASC
    `).all(hours);
  } catch {
    return [];
  }
}

// Pevné zdroje přehledu Finance; e-shopy přibudou podle tabulky shops.
const ZDROJE_FINANCI = {
  fakturace: { nazev: 'Fakturace', popis: 'Vydané faktury mimo e-shopy', odkaz: '/ucetnictvi/vydane-faktury' },
  faktury:   { nazev: 'Přijaté faktury', popis: 'Faktury od dodavatelů', odkaz: '/ucetnictvi/prijate-faktury' },
  uctenky:   { nazev: 'Účtenky', popis: 'Účtenky a pokladní doklady', odkaz: '/ucetnictvi/uctenky' },
  mzdy:      { nazev: 'Mzdy a odměny', popis: 'Náklad firmy na mzdy, odměny a proplacené nákupy', odkaz: '/ucetnictvi/prehled' },
};

/**
 * Data sekce Finance za období z adresy: zdroje příjmů a nákladů, každý
 * s řadou do grafu a součtem předchozího období, objednávky po e-shopech
 * a co čeká na vyřízení. Zdroje filtruje až prohlížeč.
 */
async function dataFinanci(sql, query, ted = new Date()) {
  const dnes = prazskyCas(ted).datum;
  const obdobi = obdobiPrehledu(query, dnes);
  const predchozi = predchoziObdobi(obdobi.od, obdobi.do, dnes);
  const { krok, kroky } = krokyObdobi(obdobi.od, obdobi.do, dnes);

  const [zdroje, predZdroje, objednavky, predObjednavky, poSplatnosti, [upominky], eshopy] = await Promise.all([
    financePoZdrojich(sql, obdobi.od, obdobi.do, krok),
    financePoZdrojich(sql, predchozi.od, predchozi.do, 'month'),
    objednavkyPoEshopech(sql, obdobi.od, obdobi.do, krok),
    objednavkyPoEshopech(sql, predchozi.od, predchozi.do, 'month'),
    poSplatnostiPodleZdroje(sql, obdobi.od, obdobi.do),
    // Upomínky se neváží na období – je to fronta k vyřízení teď
    sql`SELECT COUNT(*)::int AS n FROM invoice_reminders WHERE status = 'ceka'`,
    sql`SELECT id, slug, name, active, logo_mark_url, color_primary FROM shops
         ORDER BY (slug = 'toneracek') DESC, id`.then(r => r.map(sVzhledem)),
  ]);

  const predPodleId = Object.fromEntries(predZdroje.map(z => [z.id, z.celkem]));
  const podleId = new Map(zdroje.map(z => [z.id, z]));
  // E-shop do přehledu patří, když je aktivní nebo má v období faktury či objednávky.
  for (const e of eshopy) {
    const id = `eshop:${e.slug}`;
    if (!podleId.has(id) && (e.active || objednavky[e.slug])) {
      podleId.set(id, { id, druh: 'prijem', eshop: e.slug, celkem: 0, pocet: 0, cizi: 0, bezKurzu: 0, rada: {} });
    }
  }
  const eshopPodleSlugu = Object.fromEntries(eshopy.map(e => [e.slug, e]));
  const poradi = (z) => (z.id === 'fakturace' ? 0 : z.eshop ? 1 + eshopy.findIndex(e => e.slug === z.eshop) : 100);

  const vystup = [...podleId.values()].sort((a, b) => (a.druh === b.druh ? poradi(a) - poradi(b) : a.druh === 'prijem' ? -1 : 1)).map(z => {
    const e = z.eshop ? eshopPodleSlugu[z.eshop] : null;
    const pevny = ZDROJE_FINANCI[z.id] || {};
    const obj = e ? objednavky[e.slug] : null;
    return {
      id: z.id, druh: z.druh,
      nazev: e ? e.name : pevny.nazev,
      popis: e ? 'Faktury k objednávkám e-shopu' : pevny.popis,
      odkaz: e ? `/ucetnictvi/objednavky?eshop=${encodeURIComponent(e.slug)}` : pevny.odkaz,
      eshop: e ? { slug: e.slug, barva: e.barva, logo: e.logo, iniciala: e.iniciala } : null,
      celkem: Math.round(z.celkem * 100) / 100, pocet: z.pocet, cizi: z.cizi, bezKurzu: z.bezKurzu,
      rada: radaPodleKroku(z.rada, kroky),
      predchozi: Math.round((predPodleId[z.id] || 0) * 100) / 100,
      poSplatnosti: poSplatnosti[z.id] || 0,
      objednavky: e ? {
        pocet: obj?.pocet || 0, obrat: Math.round((obj?.obrat || 0) * 100) / 100, ceka: obj?.ceka || 0,
        rada: radaPodleKroku(obj?.rada || {}, kroky),
        predchozi: predObjednavky[e.slug]?.pocet || 0,
      } : null,
    };
  });

  return {
    obdobi: { ...obdobi, dnes }, predchozi, krok, kroky,
    zdroje: vystup, upominky: upominky.n,
  };
}

/** Data sekce Monitoring za okno v hodinách (24, 72, 168). */
async function dataMonitoringu(sql, okno) {
  return {
    okno, ted: new Date().toISOString(),
    stav: stavServeru(readLatest()),
    historie: historieServeru(readHistory(okno)),
    aplikace: await aplikaceVOkne(sql, okno),
  };
}

export default async function dashboardRoutes(fastify) {
  const { getDb } = await import('../db.js');
  const sql = getDb();

  const smiFinance = (u) => Boolean(u && (typeof u.canSection !== 'function' || u.canSection('ucetnictvi')));
  const smiMonitoring = (u) => Boolean(u && (typeof u.can !== 'function' || u.can('monitoring.vps')));
  const smiPrehled = (u) => Boolean(u && (typeof u.can !== 'function' || u.can('home.prehled')));

  // ── Domovská stránka ─────────────────────────────────────────
  // Rámec stránky je v šabloně, čísla a grafy kreslí public/js/domov.js
  // z dat vložených do stránky (a po změně filtru z /api/prehled/…).
  fastify.get('/', async (request, reply) => {
    const user = request.user;
    const okno = oknoMonitoringu(request.query.okno);
    const [finance, monitoring] = await Promise.all([
      smiFinance(user) ? dataFinanci(sql, request.query) : null,
      smiMonitoring(user) ? dataMonitoringu(sql, 24) : null,
    ]);
    const monitoringOkno = monitoring && okno !== 24 ? await dataMonitoringu(sql, okno) : null;
    const strana = request.query.strana === 'monitoring' && monitoring ? 'monitoring' : 'prehled';

    return reply.view('pages/home.ejs', {
      pageTitle: 'Přehled', currentPath: '/',
      user, strana, okno,
      presety: PRESETY_PREHLEDU, okna: OKNA_MONITORINGU,
      data: { finance, monitoring, monitoringOkno },
      extraCss: '<link rel="stylesheet" href="/static/css/domov.css">',
      extraJs: '<script src="/static/chart.umd.min.js"></script><script src="/static/js/domov.js"></script>',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.get('/api/prehled/finance', async (request, reply) => {
    if (!smiPrehled(request.user) || !smiFinance(request.user)) return reply.code(403).send({ error: 'Přístup odepřen' });
    return dataFinanci(sql, request.query);
  });

  fastify.get('/api/prehled/monitoring', async (request, reply) => {
    if (!smiPrehled(request.user) || !smiMonitoring(request.user)) return reply.code(403).send({ error: 'Přístup odepřen' });
    return dataMonitoringu(sql, oknoMonitoringu(request.query.okno));
  });

  // ── VPS Monitoring (přesunuto z /) ───────────────────────────
  fastify.get('/monitoring', async (request, reply) => {
    const now    = new Date();
    const latest = readLatest();
    const history = readHistory(72);
    const chartScript = history.length > 0 ? `
<script src="/static/chart.umd.min.js"></script>
<script>
const history = ${JSON.stringify(history)};
const labels = history.map(h => new Date(h.collected_at).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' }));
// Barvy jen jako hex: Chart.js kreslí do canvasu a CSS proměnné (var(--primary)) nerozumí.
const mkChart = (id, label, data, color, max) => {
  const el = document.getElementById(id);
  if (!el) return;
  new Chart(el, {
    type: 'line',
    data: { labels, datasets: [{ label, data, borderColor: color, backgroundColor: color + '20', fill: true, tension: 0.3, pointRadius: 2 }] },
    options: { responsive: true, plugins: { legend: { position: 'top' } }, scales: { y: max ? { max, beginAtZero: true } : { beginAtZero: true } } }
  });
};
mkChart('chart-ram', 'RAM použito (MB)', history.map(h => h.ram_used_mb), '#14E6E6');
mkChart('chart-disk', 'Disk použito (GB)', history.map(h => h.disk_used_gb), '#10b981');
mkChart('chart-cpu', 'CPU load (%)', history.map(h => h.cpu_load_1m), '#f59e0b', 100);
</script>` : '';

    return reply.view('pages/dashboard.ejs', {
      pageTitle: 'Aktuální stav VPS', currentPath: '/monitoring',
      user: request.user, latest, history, now, timezone: TZ,
      extraJs: chartScript,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.get('/api/latest', async () => readLatest());
  fastify.get('/api/history', async (request) => {
    const hours = Math.min(parseInt(request.query.hours || '24', 10), 720);
    return readHistory(hours);
  });
}
