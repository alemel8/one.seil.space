// Domény a SSL certifikáty aplikací.
//
// Domény: tabulka `domains` (migrace 055) plněná synchronizací z WEDOS
// (src/wedos.js) jednou denně nebo tlačítkem na /monitoring/domeny; jde i ručně
// přidat doménu u jiného registrátora. K projektu se doména přiřadí sama, když
// ji v produkční nebo testovací URL používá právě jeden projekt.
//
// SSL: healthcheck worker se jednou za 12 hodin zeptá serveru z URL
// healthchecku na certifikát (TLS handshake) a uloží konec platnosti do
// healthchecks.ssl_expires_at. Collector na hostu certifikáty proxy Coolify
// nevidí, tohle je vidí tak, jak je vidí návštěvník.

import tls from 'node:tls';
import { hostitel } from './aplikace.js';
import { jenDatum, pridejDny } from './prazsky-cas.js';
import { seznamDomen, wedosNastaven } from './wedos.js';

/** Kolik dní před expirací domény / certifikátu se varuje. */
export const DOMENA_VAROVANI_DNI = 30;
export const SSL_KONTROLA_HODIN = 12;

/**
 * Certifikát serveru: { validTo: Date, issuer } nebo vyhodí chybu. Ověření
 * řetězce se nevypíná: neplatný certifikát je pro web stejný výpadek jako
 * prošlý, a chyba (např. „certificate has expired“) se uloží do ssl_error.
 */
export function certifikatServeru(url, { timeoutMs = 8000, connect = tls.connect } = {}) {
  let host, port;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return Promise.reject(new Error('URL není https'));
    host = u.hostname;
    port = Number(u.port) || 443;
  } catch {
    return Promise.reject(new Error('Neplatná URL'));
  }
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername: host, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      if (!cert || !cert.valid_to) return reject(new Error('Server neposlal certifikát'));
      const issuer = cert.issuer?.O || cert.issuer?.CN || '';
      resolve({ validTo: new Date(cert.valid_to), issuer: String(issuer) });
    });
    socket.on('timeout', () => { socket.destroy(); reject(new Error('Vypršel čas spojení')); });
    socket.on('error', reject);
  });
}

/**
 * Projde aktivní https healthchecky, které se dlouho neptaly na certifikát,
 * a uloží výsledek. Vrací healthchecky, kterým certifikát brzy vyprší.
 */
export async function zkontrolovatSsl(sql, { overit = certifikatServeru, now = new Date() } = {}) {
  const checky = await sql`
    SELECT id, name, url FROM healthchecks
     WHERE active = TRUE AND url ILIKE 'https://%'
       AND (ssl_checked_at IS NULL OR ssl_checked_at < ${now} - ${`${SSL_KONTROLA_HODIN} hours`}::interval)`;
  for (const h of checky) {
    try {
      const { validTo, issuer } = await overit(h.url);
      await sql`UPDATE healthchecks SET ssl_expires_at = ${validTo}, ssl_issuer = ${issuer}, ssl_error = NULL, ssl_checked_at = ${now} WHERE id = ${h.id}`;
    } catch (err) {
      await sql`UPDATE healthchecks SET ssl_error = ${String(err.message).slice(0, 300)}, ssl_checked_at = ${now} WHERE id = ${h.id}`;
    }
  }
  return checky.length;
}

/** Dní do data (YYYY-MM-DD nebo Date) od dneška; záporné = po termínu. */
export function dniDo(datum, dnes) {
  const d = jenDatum(datum);
  if (!d) return null;
  return Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${dnes}T00:00:00Z`)) / 86_400_000);
}

/** Stav domény: { ton, text, dni }. */
export function stavDomeny(domena, dnes) {
  const dni = dniDo(domena.expires_on, dnes);
  if (dni === null) return { ton: 'neutral', text: 'Expirace neznámá', dni };
  if (dni < 0) return { ton: 'chyba', text: `Expirovala před ${-dni} dny`, dni };
  if (dni <= 7) return { ton: 'chyba', text: `Expiruje za ${dni} ${dni === 1 ? 'den' : dni >= 2 && dni <= 4 ? 'dny' : 'dní'}`, dni };
  if (dni <= DOMENA_VAROVANI_DNI) return { ton: 'varovani', text: `Expiruje za ${dni} dní`, dni };
  return { ton: 'ok', text: `Platí ještě ${dni} dní`, dni };
}

/** Patří host pod doménu? „shop.vlnenka.cz“ pod „vlnenka.cz“ ano, „xvlnenka.cz“ ne. */
export function hostPodDomenou(host, domena) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  const d = String(domena || '').toLowerCase();
  return Boolean(h && d) && (h === d || h.endsWith(`.${d}`));
}

/** Normalizovaný název domény z textu nebo URL („https://www.Vlnenka.cz/“ → „vlnenka.cz“). */
export function nazevDomeny(vstup) {
  const s = String(vstup ?? '').trim().toLowerCase();
  if (!s) return '';
  const host = s.includes('://') ? hostitel(s) : s.replace(/\/.*$/, '').replace(/^www\./, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && !host.includes('..') ? host : '';
}

/**
 * Projekty, které doménu používají v produkční nebo testovací URL podprojektu.
 * Vrací Map doména → Set id projektů.
 */
async function projektyPodleDomen(sql, nazvy) {
  const items = await sql`SELECT project_id, production_url, staging_url FROM project_items WHERE production_url <> '' OR staging_url <> ''`;
  const mapa = new Map(nazvy.map(n => [n, new Set()]));
  for (const it of items) {
    for (const url of [it.production_url, it.staging_url]) {
      const host = hostitel(url);
      for (const n of nazvy) if (hostPodDomenou(host, n)) mapa.get(n).add(it.project_id);
    }
  }
  return mapa;
}

/**
 * Stáhne domény z WEDOS a uloží je. Doménu, kterou WEDOS už nevrací, nemaže
 * (mohla přejít jinam, historie se hodí); jen jí nechá starý synced_at.
 */
export async function synchronizovatDomeny(sql, { nacist = seznamDomen, now = new Date() } = {}) {
  const domeny = await nacist();
  for (const d of domeny) {
    await sql`
      INSERT INTO domains (name, registrar, status, expires_on, synced_at)
      VALUES (${d.name}, 'wedos', ${d.status}, ${d.expiration}, ${now})
      ON CONFLICT (name) DO UPDATE SET
        registrar = 'wedos', status = EXCLUDED.status, expires_on = EXCLUDED.expires_on,
        synced_at = EXCLUDED.synced_at, modified_at = NOW()`;
  }
  const prirazeno = await priraditProjekty(sql);
  return { pocet: domeny.length, prirazeno };
}

/** Doménám bez projektu doplní projekt, když ji používá právě jeden. */
export async function priraditProjekty(sql) {
  const bez = await sql`SELECT id, name FROM domains WHERE project_id IS NULL`;
  if (!bez.length) return 0;
  const mapa = await projektyPodleDomen(sql, bez.map(d => d.name));
  let n = 0;
  for (const d of bez) {
    const projekty = [...mapa.get(d.name)];
    if (projekty.length !== 1) continue;
    await sql`UPDATE domains SET project_id = ${projekty[0]}, modified_at = NOW() WHERE id = ${d.id} AND project_id IS NULL`;
    n++;
  }
  return n;
}

/**
 * Domény projektu: přiřazené a ty bez projektu, které projekt používá v URL.
 * `hosts` jsou hostitelé z URL podprojektů.
 */
export async function domenyProjektu(sql, projektId, hosts) {
  const radky = await sql`SELECT * FROM domains WHERE project_id = ${projektId} OR project_id IS NULL ORDER BY name`;
  return radky.filter(d => d.project_id === projektId || hosts.some(h => hostPodDomenou(h, d.name)));
}

/** Domény a certifikáty, kterým se blíží konec – pro upozornění (src/upozorneni.js). */
export async function domenyKUpozorneni(sql, dnes) {
  return sql`
    SELECT d.*, p.name AS project_name
      FROM domains d LEFT JOIN projects p ON p.id = d.project_id
     WHERE d.expires_on IS NOT NULL AND d.expires_on <= ${pridejDny(dnes, DOMENA_VAROVANI_DNI)}
       AND d.expires_on >= ${pridejDny(dnes, -30)} AND d.status <> 'deleted'`;
}

export { wedosNastaven };
