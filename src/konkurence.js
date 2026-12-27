/**
 * Ceny konkurence pro sloupec „Cena na trhu“ v Katalogu Dílny a Toneráčku
 * (požadavek majitele 27. 12. 2026). Každý e-shop má nejvýš MAX_KONKURENTU
 * konkurentů (tabulka konkurence_eshopy, mění je správce v Katalogu).
 *
 *  - Jednou za týden se přečte mapa webu konkurenta a zapíšou se jen
 *    stránky, které podle adresy můžou být naše zboží.
 *  - Nové stránky se čtou hned, spárované jednou denně, ostatní jednou za
 *    14 dní. Nejvýš STROP_DENNE stránek na obchod a den.
 *  - Ohleduplně: platí robots.txt včetně Crawl-delay, jinak PRODLEVA_S mezi
 *    dotazy, na jeden obchod vždy jen jeden dotaz naráz. Když obchod
 *    odmítá (403, 429, 5xx) nebo neodpovídá, nechá se na 6 hodin být.
 *  - Párování je v src/konkurence-parovani.js, čtení stránek v
 *    src/konkurence-stranka.js. Sortiment ani weby se nemění.
 *
 * KONKURENCE=0 čtení vypne; v testech (NODE_ENV=test) se nespouští.
 */

import { gunzipSync } from 'node:zlib';
import { getDb } from './db.js';
import { limityTransakce } from './katalog.js';
import { ROBOT, ctiMapu, ctiProdukt, ctiRobots, domenaAdresy, ocistiDomenu } from './konkurence-stranka.js';
import { TABULKY_PAROVANI, rejstrikSortimentu } from './konkurence-parovani.js';

export const MAX_KONKURENTU = 5;
export const PRODLEVA_S = 3;
export const STROP_DENNE = 1000;
/** Stránek v jednom běhu; pak se znovu načte náš sortiment. */
const STRANEK_V_BEHU = 150;
const MAX_KANDIDATU = 4000;
const MAX_MAP = 100;
const CHYB_ZA_SEBOU = 5;
const TIK_MS = 10 * 60_000;
/** Starší cena se už neukazuje. */
export const PLATNOST_DNI = 14;
const HLAVICKY = Object.freeze({ 'User-Agent': `Mozilla/5.0 (compatible; ${ROBOT}/1.0)`, 'Accept-Language': 'cs' });

const cekej = (ms) => new Promise((ok) => { setTimeout(ok, ms).unref?.(); });

class ChybaObchodu extends Error {
  constructor(message, status = 0) { super(message); this.name = 'ChybaObchodu'; this.status = status; }
}

/** Text adresy; přesměrování jen v rámci téže domény, tělo nejvýš `max` bajtů. */
export async function stahni(url, { domena, max = 8e6, fetchFn = fetch } = {}) {
  let cil = url;
  for (let i = 0; i < 5; i++) {
    if (domenaAdresy(cil) !== domena) throw new ChybaObchodu('Přesměrování na jinou doménu');
    let o;
    try {
      o = await fetchFn(cil, { headers: HLAVICKY, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      if (o.status >= 300 && o.status < 400 && o.headers.get('location')) {
        cil = new URL(o.headers.get('location'), cil).href;
        await o.body?.cancel();
        continue;
      }
      if (!o.ok) { await o.body?.cancel(); throw new ChybaObchodu(`Odpověď ${o.status}`, o.status); }
      const casti = [];
      let velikost = 0;
      for await (const c of o.body ?? []) {
        velikost += c.length;
        if (velikost > max) throw new ChybaObchodu('Příliš velká odpověď');
        casti.push(c);
      }
      let telo = Buffer.concat(casti);
      if (telo[0] === 0x1f && telo[1] === 0x8b) telo = gunzipSync(telo, { maxOutputLength: 60e6 });
      return telo.toString('utf8');
    } catch (err) {
      if (err instanceof ChybaObchodu) throw err;
      throw new ChybaObchodu(err.name === 'TimeoutError' ? 'Obchod neodpověděl včas' : 'Obchod je nedostupný');
    }
  }
  throw new ChybaObchodu('Příliš mnoho přesměrování');
}

/* ── Konkurenti e-shopu ─────────────────────────────────────── */

/** Konkurenti e-shopu se stavem čtení. */
export const konkurentiEshopu = (sql, shopId) => sql`
  SELECT k.public_id, k.domena, k.chyba, k.zkuseno_at, k.mapa_at,
         count(s.id)::int AS stranek,
         count(s.id) FILTER (WHERE s.zkuseno_at IS NOT NULL)::int AS prectenych,
         max(s.precteno_at) AS posledni,
         (SELECT count(DISTINCT v.zaznam_id)::int FROM konkurence_vazby v JOIN konkurence_stranky x ON x.id = v.stranka_id
           WHERE x.konkurent_id = k.id) AS sparovano
    FROM konkurence_eshopy k LEFT JOIN konkurence_stranky s ON s.konkurent_id = k.id
   WHERE k.shop_id = ${shopId}
   GROUP BY k.id ORDER BY k.domena`;

/** Přidá konkurenta: { ok } nebo { chyba }. */
export async function pridejKonkurenta(tx, shop, vstup, { kdo = null } = {}) {
  const domena = ocistiDomenu(vstup);
  if (!domena || domena === domenaAdresy(shop.url)) return { chyba: 'konkurent-domena' };
  // Zámek řádku e-shopu: dvě přidání naráz nepřekročí strop.
  await tx`SELECT 1 FROM sortiment_eshopu WHERE shop_id = ${shop.id} FOR UPDATE`;
  const jsou = await tx`SELECT domena FROM konkurence_eshopy WHERE shop_id = ${shop.id}`;
  if (jsou.some((k) => k.domena === domena)) return { chyba: 'konkurent-uz-je' };
  if (jsou.length >= MAX_KONKURENTU) return { chyba: 'konkurent-strop' };
  await tx`INSERT INTO konkurence_eshopy (shop_id, domena, created_by) VALUES (${shop.id}, ${domena}, ${kdo})`;
  return { ok: true };
}

/** Odebere konkurenta i s jeho cenami. */
export async function odeberKonkurenta(tx, shopId, publicId) {
  const r = await tx`DELETE FROM konkurence_eshopy WHERE shop_id = ${shopId} AND public_id = ${publicId}`;
  return r.count ? { ok: true } : { chyba: 'konkurent-neni' };
}

/**
 * Ceny konkurence k záznamům: Map id → [{ domena, url, nazev, cena, skladem,
 * precteno_at }] od nejlevnější, všechny spárované stránky. Která cena se
 * počítá do rozsahu, rozhoduje src/sortiment-ceny.js.
 */
export async function cenyKonkurence(sql, shopId, ids) {
  const podle = new Map();
  if (!ids.length) return podle;
  const radky = await sql`
    SELECT v.zaznam_id, k.domena, s.url, s.nazev, s.cena::float8 AS cena, s.skladem, s.precteno_at
      FROM konkurence_vazby v
      JOIN konkurence_stranky s ON s.id = v.stranka_id
      JOIN konkurence_eshopy k ON k.id = s.konkurent_id
     WHERE v.shop_id = ${shopId} AND v.zaznam_id = ANY(${ids}) AND s.cena IS NOT NULL
       AND s.precteno_at > now() - make_interval(days => ${PLATNOST_DNI})
     ORDER BY v.zaznam_id, s.cena, s.id`;
  for (const { zaznam_id: id, ...c } of radky) podle.set(id, [...(podle.get(id) ?? []), c]);
  return podle;
}

/* ── Čtení ──────────────────────────────────────────────────── */

async function nactiRejstrik(sql, shopId, schemaWebu) {
  const klice = TABULKY_PAROVANI[schemaWebu];
  const tabulky = Object.fromEntries(klice.map((k) => [k, []]));
  for (const r of await sql`SELECT id, tabulka, pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND tabulka = ANY(${klice})`) {
    tabulky[r.tabulka].push(r);
  }
  return rejstrikSortimentu(schemaWebu, tabulky);
}

/** Uloží vazby stránek `ids` (jiné vazby těch stránek zmizí). `vazby`: [{ stranka, id, zpusob }]. */
async function ulozVazby(sql, shopId, ids, vazby) {
  if (!ids.length) return;
  const s = vazby.map((v) => v.stranka);
  const z = vazby.map((v) => v.id);
  const zp = vazby.map((v) => v.zpusob);
  await sql.begin(async (tx) => {
    await limityTransakce(tx);
    await tx`
      DELETE FROM konkurence_vazby v WHERE v.stranka_id = ANY(${ids}::bigint[])
         AND NOT EXISTS (SELECT 1 FROM unnest(${s}::bigint[], ${z}::text[]) AS n(s, z) WHERE n.s = v.stranka_id AND n.z = v.zaznam_id)`;
    await tx`
      INSERT INTO konkurence_vazby (stranka_id, shop_id, zaznam_id, zpusob)
      SELECT n.s, ${shopId}, n.z, n.zp FROM unnest(${s}::bigint[], ${z}::text[], ${zp}::text[]) AS n(s, z, zp)
        JOIN sortiment_zaznamy x ON x.shop_id = ${shopId} AND x.id = n.z
        JOIN konkurence_stranky st ON st.id = n.s
      ON CONFLICT (stranka_id, zaznam_id) DO UPDATE SET zpusob = EXCLUDED.zpusob
        WHERE konkurence_vazby.zpusob <> EXCLUDED.zpusob`;
  });
}

/** Přepáruje všechny přečtené stránky konkurenta (sortiment se mezitím mohl změnit). */
async function preparuj(sql, k, rejstrik) {
  const stranky = await sql`SELECT id, nazev, znacka, ean FROM konkurence_stranky WHERE konkurent_id = ${k.id} AND nazev <> ''`;
  await ulozVazby(sql, k.shop_id, stranky.map((s) => s.id),
    stranky.flatMap((s) => rejstrik.stranka(s, k.domena).map((v) => ({ stranka: s.id, ...v }))));
}

/** Přečte mapu webu a srovná s ní kandidáty. */
async function nactiMapu(sql, k, rejstrik, robots, nacti, pauza) {
  const fronta = robots.mapy.length ? [...robots.mapy] : [`https://www.${k.domena}/sitemap.xml`];
  const kandidati = new Map();
  const videne = new Set();
  let uplna = true;
  while (fronta.length && videne.size < MAX_MAP) {
    const adresa = fronta.shift();
    if (videne.has(adresa) || domenaAdresy(adresa) !== k.domena) continue;
    videne.add(adresa);
    await pauza();
    let mapa;
    try { mapa = ctiMapu(await nacti(adresa, 60e6)); } catch (err) {
      if (videne.size === 1 && !fronta.length) throw err;
      uplna = false;
      continue;
    }
    if (mapa.index) { fronta.push(...mapa.adresy); continue; }
    for (const url of mapa.adresy) {
      if (url.length > 1000 || domenaAdresy(url) !== k.domena || !robots.smi(url)) continue;
      const poradi = rejstrik.adresa(url);
      if (poradi) kandidati.set(url, poradi);
    }
  }
  const vybrane = [...kandidati].sort((a, b) => a[1] - b[1]).slice(0, MAX_KANDIDATU);
  const url = vybrane.map((x) => x[0]);
  await sql.begin(async (tx) => {
    await limityTransakce(tx);
    await tx`
      INSERT INTO konkurence_stranky (konkurent_id, url, poradi)
      SELECT k.id, n.url, n.poradi FROM unnest(${url}::text[], ${vybrane.map((x) => x[1])}::int[]) AS n(url, poradi)
        JOIN konkurence_eshopy k ON k.id = ${k.id}
      ON CONFLICT (konkurent_id, url) DO NOTHING`;
    if (uplna && !fronta.length) await tx`DELETE FROM konkurence_stranky WHERE konkurent_id = ${k.id} AND NOT (url = ANY(${url}))`;
    await tx`UPDATE konkurence_eshopy SET mapa_at = now() WHERE id = ${k.id}`;
  });
}

/** Další stránka ke čtení (rovnou označená jako zkoušená), nebo null. */
async function dalsiStranka(sql, k) {
  const [s] = await sql`
    UPDATE konkurence_stranky SET zkuseno_at = now() WHERE id = (
      SELECT s.id FROM konkurence_stranky s
        CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM konkurence_vazby v WHERE v.stranka_id = s.id) AS nase) n
       WHERE s.konkurent_id = ${k.id}
         AND (s.zkuseno_at IS NULL OR (n.nase AND s.zkuseno_at < date_trunc('day', now(), 'Europe/Prague')) OR s.zkuseno_at < now() - interval '14 days')
         AND (SELECT count(*) FROM konkurence_stranky d WHERE d.konkurent_id = ${k.id}
                AND d.zkuseno_at >= date_trunc('day', now(), 'Europe/Prague')) < ${STROP_DENNE}
       ORDER BY s.zkuseno_at IS NOT NULL, n.nase DESC, s.poradi, s.zkuseno_at, s.id
       LIMIT 1 FOR UPDATE OF s SKIP LOCKED)
    RETURNING id, url`;
  return s ?? null;
}

/**
 * Jeden běh nad konkurentem `k` ({ id, shop_id, domena, schema_webu, mapa }):
 * mapa webu, když je stará, a nejvýš `stranek` stránek. Vrací počet
 * přečtených; chybu obchodu zapíše a nehází.
 */
export async function ctiKonkurenta(sql, k, { fetchFn = fetch, stranek = STRANEK_V_BEHU, prodleva = PRODLEVA_S, log = null } = {}) {
  let precteno = 0;
  let chyba = '';
  try {
    const [{ prace }] = await sql`
      SELECT ${k.mapa} OR EXISTS (SELECT 1 FROM konkurence_stranky s WHERE s.konkurent_id = ${k.id}
        AND (s.zkuseno_at IS NULL OR s.zkuseno_at < date_trunc('day', now(), 'Europe/Prague'))) AS prace`;
    if (!prace) return 0;
    const nacti = (url, max) => stahni(url, { domena: k.domena, max, fetchFn });
    let robots;
    try { robots = ctiRobots(await nacti(`https://www.${k.domena}/robots.txt`)); } catch (err) {
      // Bez robots.txt platí, že číst se smí; jiná chyba znamená obchod nechat být.
      if (![404, 410].includes(err.status)) throw err;
      robots = ctiRobots('');
    }
    const pauza = () => cekej(Math.max(prodleva, robots.prodleva) * 1000);
    const rejstrik = await nactiRejstrik(sql, k.shop_id, k.schema_webu);
    if (k.mapa) await nactiMapu(sql, k, rejstrik, robots, nacti, pauza);
    await preparuj(sql, k, rejstrik);

    let zaSebou = 0;
    for (let i = 0; i < stranek; i++) {
      const s = await dalsiStranka(sql, k);
      if (!s) break;
      if (!robots.smi(s.url)) { await sql`DELETE FROM konkurence_stranky WHERE id = ${s.id}`; continue; }
      await pauza();
      let html;
      try { html = await nacti(s.url); zaSebou = 0; } catch (err) {
        if ([404, 410].includes(err.status)) { await sql`DELETE FROM konkurence_stranky WHERE id = ${s.id}`; continue; }
        if ([401, 403, 429].includes(err.status) || ++zaSebou >= CHYB_ZA_SEBOU) throw err;
        continue;
      }
      const p = ctiProdukt(html);
      if (!p) continue;
      await sql`
        UPDATE konkurence_stranky SET nazev = ${p.nazev.slice(0, 500)}, znacka = ${p.znacka.slice(0, 200)}, ean = ${p.ean},
               cena = ${p.cena}, skladem = ${p.skladem}, precteno_at = now() WHERE id = ${s.id}`;
      await ulozVazby(sql, k.shop_id, [s.id], rejstrik.stranka(p, k.domena).map((v) => ({ stranka: s.id, ...v })));
      precteno++;
    }
  } catch (err) {
    chyba = err instanceof ChybaObchodu ? err.message : 'Neočekávaná chyba (podrobnosti v logu serveru)';
    log?.warn?.({ domena: k.domena, err: { message: err.message, code: err.code } }, 'Čtení cen konkurence skončilo chybou');
  }
  await sql`UPDATE konkurence_eshopy SET zkuseno_at = now(), chyba = ${chyba} WHERE id = ${k.id}`;
  return precteno;
}

const bezi = new Set();

/** Spustí čtení u konkurentů, kteří zrovna neběží a nemají pauzu po chybě. */
export async function tikKonkurence(sql, log, volby = {}) {
  const konkurenti = await sql`
    SELECT k.id, k.shop_id, k.domena, s.schema_webu, (k.mapa_at IS NULL OR k.mapa_at < now() - interval '7 days') AS mapa
      FROM konkurence_eshopy k JOIN sortiment_eshopu s ON s.shop_id = k.shop_id
     WHERE k.chyba = '' OR k.zkuseno_at < now() - interval '6 hours'
     ORDER BY k.id`;
  await Promise.all(konkurenti.filter((k) => !bezi.has(k.domena)).map(async (k) => {
    if (bezi.has(k.domena)) return;
    bezi.add(k.domena);
    try { await ctiKonkurenta(sql, k, { log, ...volby }); } finally { bezi.delete(k.domena); }
  }));
}

/** Tik každých 10 minut (první dvě minuty po startu). */
export function startKonkurence(log, { sql = getDb(), env = process.env } = {}) {
  if (env.KONKURENCE === '0' || env.NODE_ENV === 'test') return;
  const tik = () => tikKonkurence(sql, log).catch((err) => log.error({ err: { message: err.message, code: err.code } }, 'Tik cen konkurence selhal'));
  setTimeout(tik, 120_000).unref?.();
  setInterval(tik, TIK_MS).unref?.();
}
