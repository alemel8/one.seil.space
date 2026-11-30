// Aplikace projektu na VPS: kontejner z collectoru, healthcheck a SSL.
//
// Podprojekt (project_items) je aplikace, když má aspoň jedno z napojení:
// kontejner na VPS (vps_container), healthcheck nebo produkční URL. Stav se
// skládá ze dvou nezávislých zdrojů – collector na hostu zapisuje
// data/latest.json (src/collector.js), healthcheck worker pinguje URL
// (src/healthcheck-worker.js) – a z každého se dá poznat jiná porucha:
// kontejner může běžet a web přitom vracet 502, nebo naopak.

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATS_DIR = process.env.STATS_DIR || path.join(projectRoot, 'data');

/** Data z collectoru jsou po dvou hodinách stará – kontejnery v nich nemusí sedět. */
const STARI_MS = 2 * 60 * 60 * 1000;

/** Poslední snímek VPS z collectoru (data/latest.json) s věkem a příznakem stale. */
export function stavVps({ soubor = path.join(STATS_DIR, 'latest.json'), now = Date.now() } = {}) {
  if (!existsSync(soubor)) {
    return { error: 'Žádná data – collector ještě neběžel.', stale: true };
  }
  try {
    const data = JSON.parse(readFileSync(soubor, 'utf8'));
    const ageMs = now - new Date(data.collected_at).getTime();
    data.age_minutes = Math.floor(ageMs / 60000);
    data.stale = !(ageMs <= STARI_MS);
    return data;
  } catch (e) {
    return { error: `Chyba čtení: ${e.message}`, stale: true };
  }
}

/**
 * Kontejner podprojektu v seznamu z collectoru. Přesná shoda jména má
 * přednost; jinak předpona: Coolify pojmenuje kontejner „<uuid>-<čas>“
 * a čas se mění s každým nasazením, docker compose „<projekt>-<služba>-1“.
 * Image „<uuid>:<commit>“ drží UUID aplikace taky. Aplikace Coolify typu
 * Docker Compose má kontejnery „<služba>-<uuid>-<čas>“ – UUID uprostřed se
 * bere jen u dlouhého klíče (UUID má 24 znaků), krátký by chytil cokoli.
 */
export function najdiKontejner(kontejnery, klic) {
  const k = String(klic ?? '').trim();
  if (!k || !Array.isArray(kontejnery)) return null;
  return kontejnery.find(c => c.name === k)
    ?? kontejnery.find(c => {
      const jmeno = String(c.name ?? '');
      return jmeno.startsWith(`${k}-`) || jmeno.startsWith(`${k}_`) || String(c.image ?? '').split(':')[0] === k;
    })
    ?? (k.length >= 16 ? kontejnery.find(c => String(c.name ?? '').includes(`-${k}-`)) : null)
    ?? null;
}

/** Hostitel z URL malými písmeny, bez www. Neplatná URL → ''. */
export function hostitel(url) {
  try {
    return new URL(String(url ?? '').trim()).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Certifikát z collectoru pro doménu produkční URL (s www i bez). */
export function certifikatProUrl(certifikaty, url) {
  const host = hostitel(url);
  if (!host || !Array.isArray(certifikaty)) return null;
  return certifikaty.find(c => String(c.domain ?? '').toLowerCase().replace(/^www\./, '') === host) ?? null;
}

/**
 * Certifikát aplikace: z healthchecku (TLS přímo u serveru, src/domeny.js),
 * jinak z collectoru. Vrací { days_left, expires, issuer, error, zdroj } nebo null.
 */
export function sslAplikace(health, vps, url, now = Date.now()) {
  if (health?.ssl_expires_at) {
    const expires = new Date(health.ssl_expires_at);
    return { days_left: Math.floor((expires.getTime() - now) / 86_400_000), expires: expires.toISOString(), issuer: health.ssl_issuer || '', error: null, zdroj: 'healthcheck' };
  }
  if (health?.ssl_error) return { days_left: null, expires: null, issuer: '', error: health.ssl_error, zdroj: 'healthcheck' };
  const c = certifikatProUrl(vps?.ssl_certs, url);
  return c ? { ...c, zdroj: 'collector' } : null;
}

/** Certifikát, který vyprší do tolika dní, je potřeba řešit. */
export const SSL_VAROVANI_DNI = 14;

/** Podprojekt je aplikace, když má aspoň jedno napojení. */
export function jeAplikace(item) {
  return Boolean(String(item.vps_container ?? '').trim() || item.healthcheck_id || String(item.production_url ?? '').trim());
}

/**
 * Stav jedné aplikace: { ton, text, problemy[] }. Tón odpovídá odznakům
 * (src/stavy.js): ok, varovani, chyba, neutral.
 *
 * kontejner  řádek z najdiKontejner() nebo null
 * health     řádek z healthchecky() nebo null
 * ssl        řádek z certifikatProUrl() nebo null
 * vps        stavVps(); bez čerstvých dat se chybějící kontejner nehlásí –
 *            to by byl planý poplach z mrtvého collectoru
 */
export function stavAplikace({ item, kontejner = null, health = null, ssl = null, vps = {} }) {
  const problemy = [];
  const chceKontejner = Boolean(String(item.vps_container ?? '').trim());
  const vpsAktualni = !vps.error && !vps.stale && Boolean(vps.docker);

  if (health && health.ok === false) problemy.push({ ton: 'chyba', text: `Healthcheck hlásí výpadek${health.status_code ? ` (HTTP ${health.status_code})` : ''}` });
  if (chceKontejner && vpsAktualni && !kontejner) problemy.push({ ton: 'chyba', text: 'Kontejner na VPS neběží' });
  if (kontejner && kontejner.healthy === false) problemy.push({ ton: 'varovani', text: 'Kontejner je nezdravý' });
  if (health && health.active === false) problemy.push({ ton: 'varovani', text: 'Healthcheck je pozastavený' });
  if (ssl?.error) problemy.push({ ton: 'varovani', text: `SSL: ${ssl.error}` });
  if (ssl && Number.isFinite(ssl.days_left) && ssl.days_left < SSL_VAROVANI_DNI) {
    problemy.push({ ton: ssl.days_left < 0 ? 'chyba' : 'varovani', text: ssl.days_left < 0 ? 'SSL certifikát vypršel' : `SSL certifikát vyprší za ${ssl.days_left} dní` });
  }

  if (problemy.some(p => p.ton === 'chyba')) return { ton: 'chyba', text: 'Výpadek', problemy };
  if (problemy.length) return { ton: 'varovani', text: 'Vyžaduje pozornost', problemy };
  if ((health && health.ok === true) || kontejner) return { ton: 'ok', text: 'Běží', problemy };
  if (!chceKontejner && !item.healthcheck_id) return { ton: 'neutral', text: 'Bez monitoringu', problemy };
  return { ton: 'neutral', text: 'Zatím bez dat', problemy };
}

const PORADI_TONU = { chyba: 3, varovani: 2, ok: 1, neutral: 0 };

/** Souhrn za projekt: nejhorší stav aplikací, bez aplikací varování. */
export function souhrnAplikaci(aplikace) {
  if (!aplikace.length) return { ton: 'varovani', text: 'Bez aplikace na VPS', pocet: 0 };
  const nejhorsi = aplikace.reduce((a, b) => (PORADI_TONU[b.stav.ton] > PORADI_TONU[a.stav.ton] ? b : a));
  const text = { chyba: 'Výpadek aplikace', varovani: 'Aplikace vyžaduje pozornost', ok: 'Aplikace běží', neutral: 'Aplikace bez monitoringu' }[nejhorsi.stav.ton];
  return { ton: nejhorsi.stav.ton, text, pocet: aplikace.length };
}

/**
 * Healthchecky podle id s posledním výsledkem a dostupností za 24 hodin
 * a 7 dní (worker drží výsledky právě týden). Vrací Map id → řádek.
 */
export async function healthchecky(sql, ids) {
  const cisla = [...new Set(ids.filter(Boolean).map(Number).filter(Number.isInteger))];
  if (!cisla.length) return new Map();
  const radky = await sql`
    SELECT h.id, h.name, h.url, h.active, h.interval_s,
           h.ssl_expires_at, h.ssl_issuer, h.ssl_checked_at, h.ssl_error,
           r.ok, r.status_code, r.latency_ms, r.checked_at, r.error,
           u.den AS uptime_24h, u.tyden AS uptime_7d
      FROM healthchecks h
      LEFT JOIN LATERAL (
        SELECT ok, status_code, latency_ms, checked_at, error
          FROM healthcheck_results WHERE check_id = h.id
         ORDER BY checked_at DESC LIMIT 1
      ) r ON TRUE
      LEFT JOIN LATERAL (
        SELECT (AVG(ok::int) FILTER (WHERE checked_at > NOW() - INTERVAL '24 hours'))::float8 AS den,
               AVG(ok::int)::float8 AS tyden
          FROM healthcheck_results
         WHERE check_id = h.id AND checked_at > NOW() - INTERVAL '7 days'
      ) u ON TRUE
     WHERE h.id = ANY(${cisla})
  `;
  return new Map(radky.map(r => [r.id, r]));
}

/**
 * Aplikace projektu: pro každý podprojekt, který je aplikací, kontejner,
 * healthcheck, certifikát a stav. Pořadí zůstává podle `items`.
 */
export async function aplikaceProjektu(sql, items, vps = stavVps()) {
  const appky = items.filter(jeAplikace);
  const health = await healthchecky(sql, appky.map(i => i.healthcheck_id));
  const kontejnery = vps.docker?.containers ?? [];
  return appky.map(item => {
    const kontejner = najdiKontejner(kontejnery, item.vps_container);
    const h = item.healthcheck_id ? health.get(Number(item.healthcheck_id)) ?? null : null;
    const ssl = sslAplikace(h, vps, item.production_url);
    return { item, kontejner, health: h, ssl, stav: stavAplikace({ item, kontejner, health: h, ssl, vps }) };
  });
}

/** Procenta dostupnosti česky („99,8 %“), bez dat pomlčka. */
export function procenta(podil) {
  if (podil === null || podil === undefined || !Number.isFinite(Number(podil))) return '–';
  return `${(Number(podil) * 100).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} %`;
}
