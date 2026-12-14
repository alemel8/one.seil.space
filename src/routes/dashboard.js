import { getHistoryDb } from '../db.js';
import { stavVps } from '../aplikace.js';
import { FINANCNI_KLICE } from '../access.js';
import { rozsahEshopu } from '../rozsah-eshopu.js';
import { naposledyOtevrene } from '../naposledy-otevrene.js';
import {
  OKNA_MONITORINGU, PRESETY_PREHLEDU, aplikaceVOkne, dataFinanci, historieServeru,
  oknoMonitoringu, stavServeru,
} from '../prehled-domu.js';

const TZ = process.env.TZ || 'Europe/Prague';

// Snímek VPS z collectoru sdílí i detail projektu (aplikace na VPS).
const readLatest = () => stavVps();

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

/**
 * Data sekce Monitoring za okno v hodinách (24, 72, 168). Sdílí je domovská
 * stránka i Přehled sekce Monitoring (src/routes/prehledy-sekci.js).
 */
export async function dataMonitoringu(sql, okno) {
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

  // Finance (tržby, náklady, mzdy) vidí, kdo má aspoň jednu položku
  // s výslovným finance: true v katalogu (FINANCNI_KLICE). Ne „cokoli
  // z Účetnictví kromě výjimek“: nová položka (nabídky, nákup) by jinak
  // ukázala čísla firmy i tomu, kdo vyřizuje jen poptávky (koordinátorka Dílny).
  const smiFinance = (u) => Boolean(u && (typeof u.can !== 'function'
    || FINANCNI_KLICE.some(klic => u.can(klic))));
  const smiMonitoring = (u) => Boolean(u && (typeof u.can !== 'function' || u.can('monitoring.vps')));
  const smiPrehled = (u) => Boolean(u && (typeof u.can !== 'function' || u.can('home.prehled')));

  // ── Domovská stránka ─────────────────────────────────────────
  // Rámec stránky je v šabloně, čísla a grafy kreslí public/js/domov.js
  // z dat vložených do stránky (a po změně filtru z /api/prehled/…).
  fastify.get('/', async (request, reply) => {
    const user = request.user;
    const okno = oknoMonitoringu(request.query.okno);
    const [finance, monitoring, naposledy] = await Promise.all([
      // Omezený na e-shopy vidí Finance jen svých e-shopů (src/rozsah-eshopu.js).
      smiFinance(user) ? dataFinanci(sql, request.query, undefined, { rozsah: rozsahEshopu(user) }) : null,
      smiMonitoring(user) ? dataMonitoringu(sql, 24) : null,
      // Dlaždice rychlého přístupu: jen stránky, které člověk teď smí.
      naposledyOtevrene(sql, user),
    ]);
    const monitoringOkno = monitoring && okno !== 24 ? await dataMonitoringu(sql, okno) : null;
    const strana = request.query.strana === 'monitoring' && monitoring ? 'monitoring' : 'prehled';

    return reply.view('pages/home.ejs', {
      pageTitle: 'Přehled', currentPath: '/',
      user, strana, okno, naposledy,
      presety: PRESETY_PREHLEDU, okna: OKNA_MONITORINGU,
      data: { finance, monitoring, monitoringOkno },
      extraCss: '<link rel="stylesheet" href="/static/css/domov.css">',
      extraJs: '<script src="/static/chart.umd.min.js"></script><script src="/static/js/domov.js"></script>',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.get('/api/prehled/finance', async (request, reply) => {
    if (!smiPrehled(request.user) || !smiFinance(request.user)) return reply.code(403).send({ error: 'Přístup odepřen' });
    return dataFinanci(sql, request.query, undefined, { rozsah: rozsahEshopu(request.user) });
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
