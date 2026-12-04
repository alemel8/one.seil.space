// Historie nasazení aplikací z Coolify (tabulka app_deployments, migrace 055).
//
// Dvě cesty, obě volitelné:
//
// 1) Webhook: Coolify (od v4.0.0-beta.435) umí v Notifications → Webhook
//    poslat POST s JSON při deployment_success / deployment_failed
//    / status_changed. Podpis ani tajný klíč v hlavičce neposílá, proto je
//    tajemství v adrese: POST /api/webhook/coolify/<COOLIFY_WEBHOOK_TOKEN>.
//    Tělo nese application_uuid, application_name, deployment_uuid,
//    deployment_url, project, environment, fqdn, ne commit.
//
// 2) API: s COOLIFY_API_URL a COOLIFY_API_TOKEN (oprávnění read) se k nasazení
//    z webhooku doplní commit (GET /api/v1/deployments/{uuid}) a tlačítkem na
//    podprojektu jde stáhnout historie (GET /api/v1/deployments/applications/{uuid}).
//
// Podprojekt se páruje přes UUID aplikace: kontejner Coolify se jmenuje
// <uuid>-<čas>, takže project_items.vps_container je UUID nebo jeho začátek.

import crypto from 'node:crypto';
import { upozornit, prijemceProjektu } from './upozorneni.js';

const STAVY = { finished: 'uspech', failed: 'chyba', queued: 'probiha', in_progress: 'probiha', 'cancelled-by-user': 'zruseno', skipped: 'zruseno' };
export const POPIS_STAVU = { uspech: 'Nasazeno', chyba: 'Selhalo', probiha: 'Probíhá', zruseno: 'Zrušeno', '': '–' };
export const TON_STAVU = { uspech: 'ok', chyba: 'chyba', probiha: 'info', zruseno: 'neutral', '': 'neutral' };

/** Porovnání tokenu z adresy v konstantním čase; bez nastaveného tokenu nic neprojde. */
export function platnyToken(zAdresy, nastaveny = process.env.COOLIFY_WEBHOOK_TOKEN) {
  if (!nastaveny || String(nastaveny).length < 16 || !zAdresy) return false;
  const a = Buffer.from(String(zAdresy));
  const b = Buffer.from(String(nastaveny));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function coolifyApiNastaveno(env = process.env) {
  return Boolean(env.COOLIFY_API_URL && env.COOLIFY_API_TOKEN);
}

async function coolifyApi(cesta, { env = process.env, fetchImpl = fetch } = {}) {
  const zaklad = String(env.COOLIFY_API_URL || '').replace(/\/+$/, '');
  const res = await fetchImpl(`${zaklad}/api/v1${cesta}`, {
    headers: { authorization: `Bearer ${env.COOLIFY_API_TOKEN}`, accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Coolify API ${cesta} odpovědělo HTTP ${res.status}`);
  return res.json();
}

/** Odkaz na nasazení: API vrací relativní cestu, webhook celou adresu. */
function odkaz(url, env = process.env) {
  const u = String(url || '');
  if (/^https?:\/\//i.test(u)) return u;
  const zaklad = String(env.COOLIFY_API_URL || '').replace(/\/+$/, '');
  return u.startsWith('/') && zaklad ? `${zaklad}${u}` : '';
}

/** Podprojekt k UUID aplikace: vps_container je UUID, nebo jeho začátek. */
export async function podprojektAplikace(sql, appUuid) {
  if (!appUuid) return null;
  const [it] = await sql`
    SELECT pi.id, pi.name, pi.project_id FROM project_items pi
     WHERE pi.vps_container <> '' AND starts_with(${appUuid}::text, pi.vps_container)
     ORDER BY length(pi.vps_container) DESC LIMIT 1`;
  return it ?? null;
}

/** Uloží nasazení (podle deployment_uuid jen jednou, novější stav přepíše starší). */
export async function ulozitNasazeni(sql, n) {
  const item = await podprojektAplikace(sql, n.appUuid);
  const [radek] = await sql`
    INSERT INTO app_deployments (source, external_id, app_uuid, app_name, project_item_id, status, commit_sha, commit_message, url, occurred_at, raw)
    VALUES (${n.source}, ${n.externalId || null}, ${n.appUuid || ''}, ${n.appName || ''}, ${item?.id ?? null}, ${n.status || ''},
            ${n.commitSha || ''}, ${n.commitMessage || ''}, ${n.url || ''}, ${n.occurredAt || new Date()}, ${n.raw ? sql.json(n.raw) : null})
    ON CONFLICT (external_id) WHERE external_id IS NOT NULL DO UPDATE SET
      status         = CASE WHEN EXCLUDED.status <> '' THEN EXCLUDED.status ELSE app_deployments.status END,
      commit_sha     = CASE WHEN EXCLUDED.commit_sha <> '' THEN EXCLUDED.commit_sha ELSE app_deployments.commit_sha END,
      commit_message = CASE WHEN EXCLUDED.commit_message <> '' THEN EXCLUDED.commit_message ELSE app_deployments.commit_message END,
      url            = CASE WHEN EXCLUDED.url <> '' THEN EXCLUDED.url ELSE app_deployments.url END,
      app_name       = CASE WHEN EXCLUDED.app_name <> '' THEN EXCLUDED.app_name ELSE app_deployments.app_name END,
      project_item_id = COALESCE(EXCLUDED.project_item_id, app_deployments.project_item_id)
    RETURNING *, (xmax = 0) AS novy`;
  return { radek, item };
}

/** Nasazení z objektu API Coolify. */
export function zApi(d, appUuid) {
  const commit = String(d.commit || '');
  return {
    source: 'api', externalId: d.deployment_uuid, appUuid, appName: d.application_name || '',
    status: STAVY[d.status] ?? '', commitSha: /^[0-9a-f]{7,40}$/i.test(commit) ? commit : '',
    commitMessage: String(d.commit_message || '').trim().slice(0, 500), url: odkaz(d.deployment_url),
    occurredAt: d.finished_at || d.created_at ? new Date(d.finished_at || d.created_at) : new Date(),
  };
}

/**
 * Zpracuje tělo webhooku Coolify. Vrací { ulozeno, udalost } nebo { ignorovano }.
 * Nepovedené nasazení a zastavená aplikace jdou hned odpovědné osobě projektu.
 */
export async function zpracovatWebhook(sql, telo, { odeslat, env = process.env, fetchImpl = fetch } = {}) {
  const udalost = String(telo?.event || '');
  const appUuid = String(telo?.application_uuid || '').trim();
  if (!appUuid) return { ignorovano: 'bez application_uuid' };

  if (udalost === 'status_changed') {
    const item = await podprojektAplikace(sql, appUuid);
    if (item && String(telo.status || '') === 'exited') {
      await upozornit(sql, {
        userId: await prijemceProjektu(sql, item.project_id), typ: 'projekt_vypadek', klic: `${item.project_id}:coolify:${appUuid}`, cooldownMs: 3_600_000,
        title: `🔴 ${telo.application_name || item.name}: aplikace se zastavila`, body: 'Coolify hlásí zastavený kontejner (exited).',
        url: `/projekty/${item.project_id}?tab=podprojekty`, odeslat,
      });
    }
    return { ignorovano: 'status_changed se neukládá', udalost };
  }
  if (udalost !== 'deployment_success' && udalost !== 'deployment_failed') return { ignorovano: `událost ${udalost || '(prázdná)'}` };

  const n = {
    source: 'webhook', externalId: telo.deployment_uuid || null, appUuid, appName: telo.application_name || '',
    status: udalost === 'deployment_success' ? 'uspech' : 'chyba', url: odkaz(telo.deployment_url, env),
    occurredAt: new Date(), raw: telo,
  };
  // Commit webhook nenese – doplní se z API, když je nastavené. Selhání API nevadí.
  if (n.externalId && coolifyApiNastaveno(env)) {
    try {
      const d = await coolifyApi(`/deployments/${encodeURIComponent(n.externalId)}`, { env, fetchImpl });
      const z = zApi(d, appUuid);
      n.commitSha = z.commitSha; n.commitMessage = z.commitMessage;
    } catch { /* bez commitu */ }
  }
  const { radek, item } = await ulozitNasazeni(sql, n);

  if (n.status === 'chyba' && item) {
    await upozornit(sql, {
      userId: await prijemceProjektu(sql, item.project_id), typ: 'projekt_nasazeni', klic: radek.external_id || `id:${radek.id}`,
      title: `Nasazení selhalo: ${n.appName || item.name}`, body: `${telo.project || ''}${telo.environment ? ` / ${telo.environment}` : ''}`.trim() || 'Coolify hlásí nepovedené nasazení.',
      url: `/projekty/podprojekty/${item.id}`, odeslat,
    });
  }
  return { ulozeno: radek.id, udalost, podprojekt: item?.id ?? null };
}

/** Stáhne posledních `take` nasazení aplikace z API Coolify a uloží je. */
export async function stahnoutHistorii(sql, appUuid, { take = 20, env = process.env, fetchImpl = fetch } = {}) {
  if (!coolifyApiNastaveno(env)) throw new Error('Coolify API není nastavené (COOLIFY_API_URL, COOLIFY_API_TOKEN).');
  const data = await coolifyApi(`/deployments/applications/${encodeURIComponent(appUuid)}?skip=0&take=${take}`, { env, fetchImpl });
  const seznam = Array.isArray(data?.deployments) ? data.deployments : Array.isArray(data) ? data : [];
  for (const d of seznam) await ulozitNasazeni(sql, zApi(d, appUuid));
  return seznam.length;
}

/**
 * Nasazení podprojektů: Map id podprojektu → posledních `limit` záznamů.
 * Páruje se i přes UUID, ať je vidět historie přišlá před doplněním kontejneru.
 */
export async function nasazeniPodprojektu(sql, items, limit = 5) {
  const mapa = new Map(items.map(i => [i.id, []]));
  if (!items.length) return mapa;
  const radky = await sql`
    SELECT * FROM (
      SELECT d.*, pi.id AS item_id,
             ROW_NUMBER() OVER (PARTITION BY pi.id ORDER BY d.occurred_at DESC, d.id DESC) AS poradi
        FROM project_items pi
        JOIN app_deployments d ON d.project_item_id = pi.id
          OR (d.project_item_id IS NULL AND pi.vps_container <> '' AND starts_with(d.app_uuid, pi.vps_container))
       WHERE pi.id = ANY(${items.map(i => i.id)})
    ) x WHERE poradi <= ${limit}
    ORDER BY occurred_at DESC`;
  for (const r of radky) mapa.get(r.item_id)?.push(r);
  return mapa;
}
