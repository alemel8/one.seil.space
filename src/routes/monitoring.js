import { getDb } from '../db.js';
import { bezpecnyNavrat } from '../navrat.js';
import { zalozka } from '../zalozky.js';
import { prazskeDatum, jenDatum } from '../prazsky-cas.js';
import { nazevDomeny, stavDomeny, synchronizovatDomeny, wedosNastaven, priraditProjekty, hostPodDomenou } from '../domeny.js';
import { CHYBY_WAPI } from '../wedos.js';
import { hostitel } from '../aplikace.js';
import { platnyToken, zpracovatWebhook } from '../nasazeni.js';

const CHYBY_DOMEN = {
  __proto__: null,
  nazev: 'Zadejte doménu ve tvaru firma.cz.',
  admin: 'Synchronizovat domény může jen administrátor.',
  'wedos-nastaveni': 'Synchronizace s WEDOS není nastavená: na serveru chybí WEDOS_WAPI_USER a WEDOS_WAPI_PASS.',
  wedos: 'Synchronizace s WEDOS selhala. Podrobnosti jsou v logu serveru.',
};

const ZALOZKY = [['aplikace', 'Sledované aplikace'], ['notifikace', 'Notifikace']];
const NA_APLIKACE = '/nastaveni/healthchecky?tab=aplikace';
const NA_NOTIFIKACE = '/nastaveni/healthchecky?tab=notifikace';

export default async function monitoringRoutes(fastify) {
  const sql = getDb();

  // ── Nastavení healthchecků ────────────────────────────────────
  fastify.get('/nastaveni/healthchecky', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');
    const tab = zalozka(ZALOZKY, request.query.tab);
    const [checks, channels, rules] = await Promise.all(tab === 'aplikace'
      ? [sql`SELECT * FROM healthchecks ORDER BY name`, [], []]
      : [[], sql`SELECT * FROM notification_channels ORDER BY name`, sql`SELECT r.*, c.name AS channel_name FROM notification_rules r LEFT JOIN notification_channels c ON r.channel_id = c.id ORDER BY r.event_type`]);
    return reply.view('pages/monitoring/settings.ejs', {
      pageTitle: 'Monitoring – nastavení', currentPath: '/nastaveni/healthchecky',
      user: request.user, checks, channels, rules, tab, zalozky: ZALOZKY,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/nastaveni/healthchecky/vytvorit', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');
    const b = request.body || {};
    const shopId = b.shop_id ? parseInt(b.shop_id, 10) : null;
    await sql`INSERT INTO healthchecks (name, url, interval_s, shop_id) VALUES (${b.name}, ${b.url}, ${parseInt(b.interval_s||300,10)}, ${shopId})`;
    return reply.redirect(bezpecnyNavrat(b.returnTo, NA_APLIKACE));
  });

  fastify.post('/nastaveni/healthchecky/:id/smazat', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');
    const b = request.body || {};
    await sql`DELETE FROM healthchecks WHERE id = ${request.params.id}`;
    return reply.redirect(bezpecnyNavrat(b.returnTo, NA_APLIKACE));
  });

  fastify.post('/nastaveni/healthchecky/:id/toggle', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');
    const b = request.body || {};
    await sql`UPDATE healthchecks SET active = NOT active WHERE id = ${request.params.id}`;
    return reply.redirect(bezpecnyNavrat(b.returnTo, NA_APLIKACE));
  });

  // ── Notifikační kanály ────────────────────────────────────────
  fastify.post('/nastaveni/notifikace/kanal/vytvorit', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');
    const b = request.body || {};
    await sql`INSERT INTO notification_channels (type, name, target) VALUES (${b.type}, ${b.name}, ${b.target || '*'})`;
    return reply.redirect(bezpecnyNavrat(b.returnTo, NA_NOTIFIKACE));
  });

  fastify.post('/nastaveni/notifikace/kanal/:id/smazat', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');
    const b = request.body || {};
    await sql`DELETE FROM notification_channels WHERE id = ${request.params.id}`;
    return reply.redirect(bezpecnyNavrat(b.returnTo, NA_NOTIFIKACE));
  });

  // ── Notifikační pravidla ──────────────────────────────────────
  fastify.post('/nastaveni/notifikace/pravidlo/vytvorit', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');
    const b = request.body || {};
    await sql`INSERT INTO notification_rules (event_type, threshold, channel_id) VALUES (${b.event_type}, ${b.threshold ? parseFloat(b.threshold) : null}, ${parseInt(b.channel_id,10)})`;
    return reply.redirect(bezpecnyNavrat(b.returnTo, NA_NOTIFIKACE));
  });

  fastify.post('/nastaveni/notifikace/pravidlo/:id/smazat', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');
    const b = request.body || {};
    await sql`DELETE FROM notification_rules WHERE id = ${request.params.id}`;
    return reply.redirect(bezpecnyNavrat(b.returnTo, NA_NOTIFIKACE));
  });

  // ── API: aktuální stav healthchecků (pro homepage dashboard) ──
  fastify.get('/api/healthchecks/status', async () => {
    const checks = await sql`
      SELECT h.id, h.name, h.url, h.active,
             r.ok, r.status_code, r.latency_ms, r.checked_at, r.error
      FROM healthchecks h
      LEFT JOIN LATERAL (
        SELECT ok, status_code, latency_ms, checked_at, error
        FROM healthcheck_results
        WHERE check_id = h.id
        ORDER BY checked_at DESC LIMIT 1
      ) r ON TRUE
      WHERE h.active = TRUE
      ORDER BY h.name
    `;
    return checks;
  });

  // ── Domény (src/domeny.js) ─────────────────────────────────────
  fastify.get('/monitoring/domeny', async (request, reply) => {
    const dnes = prazskeDatum(new Date());
    const [domeny, projekty, certy] = await Promise.all([
      sql`SELECT d.*, p.name AS project_name FROM domains d LEFT JOIN projects p ON p.id = d.project_id
           ORDER BY d.expires_on NULLS LAST, d.name`,
      sql`SELECT p.id, p.name, c.name AS company_name FROM projects p JOIN crm_companies c ON c.id = p.company_id ORDER BY c.name, p.name`,
      sql`SELECT url, ssl_expires_at, ssl_error FROM healthchecks WHERE url ILIKE 'https://%'`,
    ]);
    // Certifikát domény: nejbližší konec mezi healthchecky na téže doméně.
    const ssl = (nazev) => certy.filter(h => hostPodDomenou(hostitel(h.url), nazev))
      .sort((a, b) => (a.ssl_expires_at ?? Infinity) - (b.ssl_expires_at ?? Infinity))[0] ?? null;
    const kod = Number(request.query.kod);
    return reply.view('pages/monitoring/domeny.ejs', {
      pageTitle: 'Domény', currentPath: '/monitoring/domeny', user: request.user,
      domeny: domeny.map(d => ({ ...d, stav: stavDomeny(d, dnes), ssl: ssl(d.name) })),
      projekty, wedos: wedosNastaven(), dnes,
      chyba: request.query.error === 'wedos' && CHYBY_WAPI[kod] ? CHYBY_WAPI[kod] : (CHYBY_DOMEN[request.query.error] ?? null),
      synchronizovano: request.query.sync ? Number(request.query.sync) : null,
      saved: request.query.saved === '1',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/monitoring/domeny/synchronizovat', async (request, reply) => {
    if (!request.user?.is_admin) return reply.redirect('/monitoring/domeny?error=admin');
    if (!wedosNastaven()) return reply.redirect('/monitoring/domeny?error=wedos-nastaveni');
    try {
      const { pocet } = await synchronizovatDomeny(sql);
      return reply.redirect(`/monitoring/domeny?sync=${pocet}`);
    } catch (err) {
      request.log.error({ err }, 'Synchronizace domén z WEDOS selhala');
      return reply.redirect(`/monitoring/domeny?error=wedos${err.kod ? `&kod=${err.kod}` : ''}`);
    }
  });

  fastify.post('/monitoring/domeny/pridat', async (request, reply) => {
    const b = request.body || {};
    const nazev = nazevDomeny(b.name);
    if (!nazev) return reply.redirect('/monitoring/domeny?error=nazev');
    const [projekt] = b.project_id ? await sql`SELECT id FROM projects WHERE id = ${b.project_id}` : [];
    await sql`
      INSERT INTO domains (name, project_id, expires_on, notes)
      VALUES (${nazev}, ${projekt?.id ?? null}, ${jenDatum(b.expires_on)}, ${String(b.notes || '').trim()})
      ON CONFLICT (name) DO NOTHING`;
    if (!projekt) await priraditProjekty(sql);
    return reply.redirect('/monitoring/domeny?saved=1');
  });

  // Projekt, ruční expirace a poznámka. Expiraci domény z WEDOS přepíše další synchronizace.
  fastify.post('/monitoring/domeny/:id', async (request, reply) => {
    const b = request.body || {};
    const [projekt] = b.project_id ? await sql`SELECT id FROM projects WHERE id = ${b.project_id}` : [];
    await sql`
      UPDATE domains SET
        project_id = ${projekt?.id ?? null},
        ${b.expires_on !== undefined ? sql`expires_on = ${jenDatum(b.expires_on)},` : sql``}
        ${b.notes !== undefined ? sql`notes = ${String(b.notes).trim()},` : sql``}
        modified_at = NOW()
      WHERE id = ${parseInt(request.params.id, 10) || 0}`;
    return reply.redirect(bezpecnyNavrat(b.returnTo, '/monitoring/domeny?saved=1'));
  });

  fastify.post('/monitoring/domeny/:id/smazat', async (request, reply) => {
    await sql`DELETE FROM domains WHERE id = ${parseInt(request.params.id, 10) || 0}`;
    return reply.redirect('/monitoring/domeny');
  });

  // ── Webhook Coolify: historie nasazení (src/nasazeni.js) ──────
  // Coolify neposílá podpis, tajemství je v adrese (COOLIFY_WEBHOOK_TOKEN,
  // aspoň 16 znaků). Cesta je veřejná přes /api/webhook v server.js.
  fastify.post('/api/webhook/coolify/:token', async (request, reply) => {
    if (!platnyToken(request.params.token)) return reply.code(401).send({ ok: false, error: 'Unauthorized' });
    try {
      const vysledek = await zpracovatWebhook(sql, request.body || {});
      return reply.send({ ok: true, ...vysledek });
    } catch (err) {
      request.log.error({ err }, 'Webhook Coolify selhal');
      // 500 by Coolify opakovalo; chyba v datech se opakováním nespraví.
      return reply.code(200).send({ ok: false, error: 'zpracování selhalo' });
    }
  });

  // Upomínky faktur řeší src/routes/invoices.js – mají tři stupně důrazu,
  // evidenci v invoice_reminders a log odeslání.
}
