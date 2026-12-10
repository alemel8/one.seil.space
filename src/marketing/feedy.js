/**
 * Kontrola produktových feedů e-shopů (etapa A plánu „feedy, produkty,
 * rozpočet“, 10. 12. 2026).
 *
 * E-shopy si feedy generují samy na `{shops.url}/api/feed/{kanal}`
 * (Google, Meta, Heureka, Zboží.cz). One SEIL je jednou denně po šesté
 * pražského času (a na tlačítko) stáhne, přečte (feed-xml.js),
 * zkontroluje (feed-kontroly.js) a uloží poslední snímek položek do
 * `marketing_feed_polozky`. U Google feedu přidá stav položek z Merchant
 * Center (Merchant API `products`), pokud má e-shop Merchant napojený.
 * Jen čte – do e-shopu ani do Merchant Center nic nezapisuje.
 *
 * ## Běh
 *
 * Jeden běh = všechny aktivní feedy e-shopu najednou (porovnání cen mezi
 * feedy a „zboží, které není v žádném feedu“ potřebují všechny). Řádek
 * `marketing_feed_behy` vzniká před prací a je zámkem jako u nočního
 * stahování marketingu (sync.js); rozhodování o opakování je společné
 * (`rozhodniBehSyncu` ze sync-pravidla.js: backoff 10/20/30… minut, nejvýš
 * šest pokusů, po restartu procesu jeden pokus navíc).
 *
 * Feed, který se nepovedlo stáhnout nebo přečíst, nechá předchozí snímek
 * beze změny a běh skončí `chyba`; feedy, které se přečetly, se uloží i tak.
 * Trvalá chyba (404, 401, 403, blokace Cloudflarem) se neopakuje, čeká na
 * opravu adresy nebo pravidla v Cloudflare.
 *
 * ## Upozornění (alerty.js, událost `marketing_feed_problem`)
 *
 * - feed nejde stáhnout nebo přečíst – po trvalé chybě nebo posledním pokusu,
 * - položek ubylo o víc než `POKLES_PROCENT` proti poslednímu úspěšnému
 *   stažení,
 * - feed je starší než `STARI_MAX_S` (hlavička `X-Feed-Age` našich e-shopů:
 *   generování feedu se zaseklo a e-shop posílá starou kopii),
 * - v Merchant Center přibylo aspoň `ZAMITNUTYCH_PRIBYLO` zamítnutých položek.
 */

import { getDb } from '../db.js';
import { prazskyCas } from '../prazsky-cas.js';
import { HttpError, adresaProLog, sOpakovanim } from './http.js';
import { KONSTANTY, rozhodniBehSyncu } from './sync-pravidla.js';
import { FeedXmlError, KANALY_FEEDU, dekodujFeed, prectiFeed } from './feed-xml.js';
import { mapaMerchantu, zkontrolujFeedy } from './feed-kontroly.js';
import { STAVY_MIMO_TRZBY } from './kpi.js';
import { oznamProblemFeedu } from './alerty.js';

export { KANALY_FEEDU };

/** Popisky kanálů pro nastavení a stránku Feedy. */
export const KANAL_POPIS = Object.freeze({
  google: 'Google (Merchant Center)',
  meta: 'Meta (katalog)',
  heureka: 'Heureka',
  zbozi: 'Zboží.cz',
});

/** Hodina pražského času, od které běží automatická kontrola. */
export const HODINA_KONTROLY = 6;
/** Největší feed, který se stáhne (dnes 2–3 MB). */
export const MAX_VELIKOST = 50 * 1024 * 1024;
/** Timeout jednoho stažení včetně těla. */
export const TIMEOUT_MS = 60_000;
/** Pokles počtu položek proti minulému stažení, který se hlásí. */
export const POKLES_PROCENT = 10;
/** Stáří feedu podle X-Feed-Age, od kterého se hlásí, že se negeneruje. */
export const STARI_MAX_S = 26 * 3600;
/** O kolik musí přibýt zamítnutých položek v Merchant Center, aby přišlo upozornění. */
export const ZAMITNUTYCH_PRIBYLO = 5;
/** Prodávané zboží za tolik dní zpět se hledá ve feedech. */
export const DNI_PRODEJU = 90;
/** Nejdelší vlastní adresa feedu. */
export const MAX_DELKA_URL = 500;

const USER_AGENT = 'OneSEIL-kontrola-feedu/1.0';
const MERCHANT_API = 'https://merchantapi.googleapis.com';
const MERCHANT_SCOPE = 'https://www.googleapis.com/auth/content';
const MERCHANT_STRANKA = 1000;
const MERCHANT_MAX_STRANEK = 50;
const DAVKA_INSERTU = 500;

/** Chyba kontroly feedu s příznakem, jestli má smysl to zkusit znovu. */
export class FeedError extends Error {
  constructor(message, { permanent = false, retryable = false, status = 0 } = {}) {
    super(message);
    this.name = 'FeedError';
    this.permanent = permanent;
    this.retryable = retryable;
    this.status = status;
  }
}

/** Chyba uložení nastavení feedu – `kod` jde do adresy (?error=). */
export class FeedNastaveniError extends Error {
  constructor(kod, message) { super(message); this.name = 'FeedNastaveniError'; this.kod = kod; }
}

export class KontrolaBeziError extends Error {
  constructor() { super('Kontrola feedů tohoto e-shopu právě běží'); this.name = 'KontrolaBeziError'; }
}

// ── Nastavení ──────────────────────────────────────────────────

/** Adresa feedu: vlastní, nebo `{shops.url}/api/feed/{kanal}`. Prázdná, když e-shop nemá adresu. */
export function adresaFeedu(feed, shop) {
  const vlastni = String(feed?.url ?? '').trim();
  if (vlastni) return vlastni;
  const zaklad = String(shop?.url ?? '').trim().replace(/\/+$/, '');
  return zaklad ? `${zaklad}/api/feed/${feed.kanal}` : '';
}

/** Vlastní adresa feedu: prázdná, nebo http(s) URL bez přihlašovacích údajů. */
export function overUrl(hodnota) {
  const s = String(hodnota ?? '').trim();
  if (!s) return '';
  if (s.length > MAX_DELKA_URL) throw new FeedNastaveniError('feed-url', `Adresa feedu je delší než ${MAX_DELKA_URL} znaků`);
  let u;
  try { u = new URL(s); } catch { throw new FeedNastaveniError('feed-url', 'Adresa feedu není platná URL'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new FeedNastaveniError('feed-url', 'Adresa feedu musí začínat https:// nebo http://');
  if (u.username || u.password) throw new FeedNastaveniError('feed-url', 'Adresa feedu nesmí obsahovat jméno a heslo');
  return u.toString();
}

/**
 * Feedy e-shopu pro nastavení a stránku: všechny čtyři kanály v pořadí,
 * `feed` je řádek `marketing_feedy` nebo null (nenastaveno), `adresa`
 * výsledná adresa.
 */
export async function nactiFeedy(sql, shop) {
  const radky = await sql`SELECT * FROM marketing_feedy WHERE shop_id = ${shop.id}`;
  return KANALY_FEEDU.map(kanal => {
    const feed = radky.find(r => r.kanal === kanal) ?? null;
    return { kanal, popis: KANAL_POPIS[kanal], feed, adresa: adresaFeedu(feed ?? { kanal }, shop), vychoziAdresa: adresaFeedu({ kanal }, shop) };
  });
}

/** Uloží nastavení jednoho feedu (zapnuto, vlastní adresa). */
export async function ulozFeed(sql, { shopId, kanal, active, url }) {
  if (!KANALY_FEEDU.includes(kanal)) throw new FeedNastaveniError('feed-kanal', 'Neznámý kanál feedu');
  const adresa = overUrl(url);
  const zapnuto = active === true || active === '1' || active === 'on' || active === 'true';
  const [row] = await sql`
    INSERT INTO marketing_feedy (shop_id, kanal, active, url)
    VALUES (${shopId}, ${kanal}, ${zapnuto}, ${adresa})
    ON CONFLICT (shop_id, kanal) DO UPDATE
      SET active = EXCLUDED.active, url = EXCLUDED.url, modified_at = NOW()
    RETURNING *`;
  return row;
}

// ── Stažení ────────────────────────────────────────────────────

/** Tělo odpovědi do `maxBajtu`; víc je trvalá chyba (feed se nestáhne nikdy). */
async function telo(res, maxBajtu, adresa) {
  const delka = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(delka) && delka > maxBajtu) {
    throw new FeedError(`${adresa}: feed má ${Math.round(delka / 1048576)} MB, víc než ${Math.round(maxBajtu / 1048576)} MB`, { permanent: true });
  }
  if (!res.body?.getReader) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const kusy = [];
  let celkem = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    celkem += value.byteLength;
    if (celkem > maxBajtu) {
      await reader.cancel().catch(() => {});
      throw new FeedError(`${adresa}: feed je větší než ${Math.round(maxBajtu / 1048576)} MB`, { permanent: true });
    }
    kusy.push(value);
  }
  const vysledek = new Uint8Array(celkem);
  let pozice = 0;
  for (const k of kusy) { vysledek.set(k, pozice); pozice += k.byteLength; }
  return vysledek;
}

/**
 * Stáhne feed. Vrací `{ bajty, status, ms, velikost, stariS }`. Chyby:
 * FeedError (trvalá: 4xx kromě 408/429, blokace Cloudflarem, přes limit;
 * přechodná s `retryable`: 5xx, 408, 429, síť, timeout i uprostřed těla).
 */
export async function stahniFeed(url, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, maxBajtu = MAX_VELIKOST, now = Date.now } = {}) {
  const adresa = adresaProLog(url);
  const zacatek = now();
  const prechodna = (err) => {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return new FeedError(`${adresa}: ${timeout ? `odpověď nepřišla do ${Math.round(timeoutMs / 1000)} s` : `síťová chyba: ${err?.cause?.code || err?.message || err}`}`, { retryable: true });
  };
  let res;
  try {
    res = await fetchImpl(url, {
      headers: { accept: 'application/xml, text/xml;q=0.9, */*;q=0.5', 'user-agent': USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw prechodna(err);
  }
  const status = Number(res.status) || 0;
  if (status >= 400) {
    await res.body?.cancel?.().catch?.(() => {});
    if (String(res.headers?.get?.('cf-mitigated') ?? '').toLowerCase() === 'challenge') {
      throw new FeedError(`${adresa}: Cloudflare stažení zablokoval (ochrana proti botům) – v Cloudflare e-shopu povolte cestu /api/feed/ i pro server One SEIL`, { permanent: true, status });
    }
    const retryable = status === 408 || status === 429 || status >= 500;
    const popis = status === 404 ? ' – feed na téhle adrese není' : status === 401 || status === 403 ? ' – feed je za heslem nebo zakázaný' : '';
    throw new FeedError(`${adresa}: HTTP ${status}${popis}`, { permanent: !retryable, retryable, status });
  }
  let bajty;
  try {
    bajty = await telo(res, maxBajtu, adresa);
  } catch (err) {
    if (err instanceof FeedError) throw err;
    throw prechodna(err);
  }
  const stari = Number(res.headers?.get?.('x-feed-age'));
  return { bajty, status, ms: Math.max(0, now() - zacatek), velikost: bajty.byteLength, stariS: Number.isFinite(stari) && stari >= 0 ? Math.round(stari) : null };
}

/** Stáhne a přečte jeden feed; 0 položek je chyba (prázdný feed nic neprodá). */
export async function prectiVzdalenyFeed(url, kanal, { fetchImpl, log, sleep, timeoutMs, maxBajtu } = {}) {
  const stazeni = await sOpakovanim(() => stahniFeed(url, { fetchImpl, timeoutMs, maxBajtu }), { pokusy: 3, prodlevaMs: 2000, log, nazev: `Feed ${kanal}`, sleep });
  let polozky;
  try {
    polozky = prectiFeed(dekodujFeed(stazeni.bajty), kanal);
  } catch (err) {
    if (err instanceof FeedXmlError) throw new FeedError(`${adresaProLog(url)}: ${err.message}`);
    throw err;
  }
  if (!polozky.length) throw new FeedError(`${adresaProLog(url)}: feed nemá žádnou položku`);
  return { ...stazeni, polozky };
}

// ── Merchant Center ────────────────────────────────────────────

/** Aktivní napojení Merchant Center e-shopu, nebo null. */
async function merchantZdroj(sql, shopId) {
  const [z] = await sql`SELECT * FROM marketing_sources WHERE shop_id = ${shopId} AND platform = 'merchant' AND active = TRUE`;
  return z ?? null;
}

/**
 * Produkty účtu Merchant Center (Merchant API v1 `products.list`) se
 * stavem a problémy. Adaptér Google API (googleVolani) se načítá líně –
 * server musí nastartovat i bez adaptérů.
 */
export async function merchantProdukty(zdroj, { log, sleep, googleJsonImpl } = {}) {
  const id = String(zdroj?.external_id ?? '').trim().replace(/^accounts\//, '').replace(/[-\s]/g, '');
  if (!/^\d+$/.test(id)) throw new FeedError('Merchant Center: číslo účtu v napojení není číslo', { permanent: true });
  const { googleVolani } = await import('./adapters/google.js');
  const produkty = [];
  let pageToken;
  for (let i = 0; i < MERCHANT_MAX_STRANEK; i++) {
    const odpoved = await googleVolani(`${MERCHANT_API}/products/v1/accounts/${id}/products`, {
      params: { pageSize: MERCHANT_STRANKA, pageToken }, scopes: [MERCHANT_SCOPE],
      platform: 'merchant', nazev: 'Merchant products', log, sleep, googleJsonImpl,
    });
    if (Array.isArray(odpoved?.products)) produkty.push(...odpoved.products);
    pageToken = odpoved?.nextPageToken;
    if (!pageToken) break;
  }
  return produkty;
}

// ── Prodávané zboží ────────────────────────────────────────────

/** Zboží z objednávek za posledních `dni` dní (bez storen): sku, název, kusy, objednávky, poslední prodej. */
export async function prodaneZbozi(sql, shopId, { dni = DNI_PRODEJU, now = new Date() } = {}) {
  const od = new Date(now.getTime() - dni * 86_400_000);
  return sql`
    SELECT TRIM(i.sku) AS sku,
           (ARRAY_AGG(i.name ORDER BY o.created_at DESC))[1] AS nazev,
           SUM(i.quantity)::int AS kusu,
           COUNT(DISTINCT o.id)::int AS objednavek,
           MAX(o.created_at) AS posledni
    FROM shop_order_items i
    JOIN shop_orders o ON o.id = i.order_id
    WHERE o.shop_id = ${shopId}
      AND o.created_at >= ${od}
      AND o.status NOT IN ${sql(STAVY_MIMO_TRZBY)}
      AND TRIM(COALESCE(i.sku, '')) <> ''
    GROUP BY TRIM(i.sku)`;
}

// ── Běhy ───────────────────────────────────────────────────────

/** Založí běh; automatický přes ON CONFLICT (null = dnes už běželo nebo běží), ruční vyhodí KontrolaBeziError. */
export async function zalozBeh(sql, { shopId, kind = 'auto', runDate, userId = null }) {
  try {
    if (kind === 'auto') {
      const [row] = await sql`
        INSERT INTO marketing_feed_behy (shop_id, kind, run_date, status)
        VALUES (${shopId}, 'auto', ${runDate}, 'probiha')
        ON CONFLICT DO NOTHING
        RETURNING *`;
      return row ?? null;
    }
    const [row] = await sql`
      INSERT INTO marketing_feed_behy (shop_id, kind, run_date, status, started_by)
      VALUES (${shopId}, 'rucni', ${runDate}, 'probiha', ${userId})
      RETURNING *`;
    return row;
  } catch (err) {
    if (err.code === '23505') throw new KontrolaBeziError();
    throw err;
  }
}

/** Další pokus po chybě – compare-and-set jako v sync.js. */
async function prevezmiBeh(sql, dnesni) {
  try {
    const [row] = await sql`
      UPDATE marketing_feed_behy
      SET status = 'probiha', attempt = attempt + 1, started_at = NOW(), finished_at = NULL, error = '', permanent = FALSE
      WHERE id = ${dnesni.id} AND status = 'chyba'
      RETURNING *`;
    return row ?? null;
  } catch (err) {
    if (err.code === '23505') return null;
    throw err;
  }
}

async function oznacChybu(sql, beh, text, permanent) {
  const [row] = await sql`
    UPDATE marketing_feed_behy
    SET status = 'chyba', permanent = ${Boolean(permanent)}, error = ${String(text).slice(0, 500)}, finished_at = NOW()
    WHERE id = ${beh.id}
    RETURNING *`;
  return row ?? { ...beh, status: 'chyba', permanent, error: text };
}

/** Text do databáze: bez znaku NUL (Postgres ho v TEXT odmítne) a oříznutý. */
const text = (s, max) => String(s ?? '').replace(/\u0000/g, '').slice(0, max);

/** Největší cena, kterou sloupec NUMERIC(12,2) unese; víc je nesmysl z feedu. */
const MAX_CENA = 9_999_999_999;

/** Uloží snímek feedu: řádky nahradí v jedné transakci, ať stránka nevidí prázdný feed. */
async function ulozSnimek(sql, feed, radky) {
  const hodnoty = radky.map(r => ({
    feed_id: feed.id, shop_id: feed.shop_id, kanal: feed.kanal,
    sku: text(r.sku, 200), ve_feedu: r.ve_feedu,
    nazev: text(r.nazev, 500), kategorie: text(r.kategorie, 500),
    cena: r.cena != null && r.cena <= MAX_CENA ? r.cena : null, dostupnost: r.dostupnost,
    ean: text(r.ean, 50), obrazek: text(r.obrazek, 1000), odkaz: text(r.odkaz, 1000),
    problemy: sql.array(r.problemy, 25), zavaznost: r.zavaznost,
    detail: sql.json(r.detail), merchant_stav: r.merchant_stav, merchant_problemy: sql.json(r.merchant_problemy),
  }));
  // Dvě položky, jejichž SKU se liší jen mezerami okolo, by po oříznutí porušily primární klíč.
  const videne = new Set();
  const unikatni = hodnoty.filter(h => (videne.has(h.sku) ? false : (videne.add(h.sku), true)));
  await sql.begin(async (tx) => {
    await tx`DELETE FROM marketing_feed_polozky WHERE feed_id = ${feed.id}`;
    for (let i = 0; i < unikatni.length; i += DAVKA_INSERTU) {
      await tx`INSERT INTO marketing_feed_polozky ${tx(unikatni.slice(i, i + DAVKA_INSERTU))}`;
    }
  });
  return unikatni.length;
}

/**
 * Zkontroluje všechny aktivní feedy e-shopu v založeném běhu. Vrací
 * dokončený řádek běhu. Upozornění pošle sama (pokles, stáří, zamítnuté;
 * selhání feedu až po trvalé chybě nebo posledním pokusu).
 */
export async function provedKontrolu(sql, log, { shop, beh, fetchImpl, googleJsonImpl, sleep, now = new Date() }) {
  const datum = prazskyCas(now).datum;
  const feedy = await sql`SELECT * FROM marketing_feedy WHERE shop_id = ${shop.id} AND active = TRUE ORDER BY id`;
  const souhrn = { kanaly: {}, merchant: null };
  const prectene = [];
  const chyby = [];

  for (const feed of feedy) {
    const url = adresaFeedu(feed, shop);
    await sql`UPDATE marketing_feedy SET last_run_at = NOW() WHERE id = ${feed.id}`;
    if (!url) {
      const err = new FeedError('E-shop nemá vyplněnou adresu (Nastavení → Eshopy) a feed nemá vlastní adresu', { permanent: true });
      chyby.push({ feed, err });
      continue;
    }
    try {
      const vysledek = await prectiVzdalenyFeed(url, feed.kanal, { fetchImpl, log, sleep });
      prectene.push({ feed, ...vysledek });
    } catch (err) {
      chyby.push({ feed, err });
    }
  }

  // Merchant Center jen k přečtenému Google feedu; jeho chyba běh neshodí
  // (stav Merchantu je doplněk, selhání hlásí noční stahování marketingu).
  let merchant = null;
  if (prectene.some(p => p.feed.kanal === 'google')) {
    const zdroj = await merchantZdroj(sql, shop.id);
    if (zdroj) {
      try {
        merchant = mapaMerchantu(await merchantProdukty(zdroj, { log, sleep, googleJsonImpl }));
        souhrn.merchant = { polozek: merchant.size };
      } catch (err) {
        souhrn.merchant = { chyba: String(err?.message ?? err).slice(0, 300) };
        log?.warn?.({ err, shop: shop.slug }, 'Feedy: stav položek z Merchant Center se nepodařilo načíst');
      }
    }
  }

  const prodane = await prodaneZbozi(sql, shop.id, { now });
  const kontrola = zkontrolujFeedy({
    feedy: prectene.map(p => ({ kanal: p.feed.kanal, polozky: p.polozky })),
    prodane, merchant, vsechnyPrecteny: chyby.length === 0,
  });

  for (const p of prectene) {
    const { radky, souhrn: s } = kontrola.get(p.feed.kanal);
    await ulozSnimek(sql, p.feed, radky);
    const sMerchantem = p.feed.kanal === 'google' && merchant;
    const zamitnuto = sMerchantem ? radky.filter(r => r.merchant_stav === 'zamitnuto').length : null;
    const omezeno = sMerchantem ? radky.filter(r => r.merchant_stav === 'omezeno').length : null;
    await sql`
      UPDATE marketing_feedy
      SET last_ok_at = NOW(), last_error = '', polozek = ${s.polozek}, chyb = ${s.chyb}, varovani = ${s.varovani},
          velikost = ${p.velikost}, trvani_ms = ${p.ms}, stari_s = ${p.stariS},
          merchant_zamitnuto = ${sMerchantem ? zamitnuto : sql`merchant_zamitnuto`},
          merchant_omezeno = ${sMerchantem ? omezeno : sql`merchant_omezeno`},
          merchant_at = ${sMerchantem ? sql`NOW()` : sql`merchant_at`}
      WHERE id = ${p.feed.id}`;
    souhrn.kanaly[p.feed.kanal] = {
      stav: 'ok', http: p.status, ms: p.ms, velikost: p.velikost, stariS: p.stariS,
      polozek: s.polozek, predtim: p.feed.polozek ?? null, bezId: s.bezId, chyb: s.chyb, varovani: s.varovani,
      problemy: s.problemy, merchantMimoFeed: s.merchantMimoFeed, zamitnuto, omezeno,
    };
    await upozorneniPoUlozeni(sql, log, { shop, feed: p.feed, souhrnFeedu: souhrn.kanaly[p.feed.kanal], datum });
  }

  for (const { feed, err } of chyby) {
    const text = String(err?.message ?? err).slice(0, 500);
    await sql`UPDATE marketing_feedy SET last_error = ${text} WHERE id = ${feed.id}`;
    souhrn.kanaly[feed.kanal] = { stav: 'chyba', chyba: text, trvala: err?.permanent === true };
    log?.warn?.({ shop: shop.slug, kanal: feed.kanal, err: text }, 'Feedy: feed se nepodařilo zkontrolovat');
  }

  if (!chyby.length) {
    const [row] = await sql`
      UPDATE marketing_feed_behy SET status = 'hotovo', error = '', souhrn = ${sql.json(souhrn)}, finished_at = NOW()
      WHERE id = ${beh.id} RETURNING *`;
    log?.info?.({ shop: shop.slug, feedu: prectene.length }, 'Feedy: kontrola hotová');
    return row;
  }

  const permanent = chyby.every(c => c.err?.permanent === true);
  const text = chyby.map(c => `${c.feed.kanal}: ${String(c.err?.message ?? c.err)}`).join(' · ');
  await sql`UPDATE marketing_feed_behy SET souhrn = ${sql.json(souhrn)} WHERE id = ${beh.id}`;
  const chyba = await oznacChybu(sql, beh, text, permanent);
  // Ruční běh výsledek ukáže hned na stránce; upozornění jen z automatu,
  // a to až když opakování nepomůže.
  if (beh.kind === 'auto' && (permanent || chyba.attempt >= KONSTANTY.maxPokusu)) {
    for (const { feed, err } of chyby) {
      await oznamProblemFeedu(sql, log, {
        shop, feed, druh: 'chyba', datum, nadpis: `${KANAL_POPIS[feed.kanal]} nejde zkontrolovat`,
        zprava: `feed ${KANAL_POPIS[feed.kanal]} nejde stáhnout nebo přečíst${err?.permanent ? ' (trvalá chyba, čeká na opravu)' : ''}: ${String(err?.message ?? err).slice(0, 300)}`,
      }).catch(e => log?.error?.({ err: e }, 'Feedy: upozornění neodešlo'));
    }
  }
  return chyba;
}

/** Pokles položek, staré generování a nové zamítnuté položky – upozornění po úspěšném uložení. */
async function upozorneniPoUlozeni(sql, log, { shop, feed, souhrnFeedu: s, datum }) {
  const popis = KANAL_POPIS[feed.kanal];
  const posli = (druh, nadpis, zprava) => oznamProblemFeedu(sql, log, { shop, feed, druh, datum, nadpis, zprava })
    .catch(e => log?.error?.({ err: e }, 'Feedy: upozornění neodešlo'));
  const predtim = Number(feed.polozek);
  if (predtim > 0 && s.polozek < predtim * (1 - POKLES_PROCENT / 100)) {
    await posli('pokles', `${popis}: ubylo položek`,
      `ve feedu ${popis} je ${s.polozek} položek, při minulé kontrole ${predtim} (−${Math.round((1 - s.polozek / predtim) * 100)} %)`);
  }
  if (s.stariS != null && s.stariS > STARI_MAX_S) {
    await posli('stary', `${popis}: feed se neobnovuje`,
      `feed ${popis} je ${Math.round(s.stariS / 3600)} h starý – e-shop ho přestal generovat a posílá starou kopii`);
  }
  const predtimZamitnuto = feed.merchant_zamitnuto;
  if (s.zamitnuto != null && predtimZamitnuto != null && s.zamitnuto - predtimZamitnuto >= ZAMITNUTYCH_PRIBYLO) {
    await posli('zamitnute', 'přibyly zamítnuté položky v Merchant Center',
      `Merchant Center zamítl ${s.zamitnuto} položek, při minulé kontrole ${predtimZamitnuto}`);
  }
}

// ── Automatický běh ────────────────────────────────────────────

/** Start tohoto procesu – dnešní chyba z doby před ním dostane pokus navíc. */
export const START_PROCESU = new Date();

let bezi = false;

/**
 * Jeden tik: po HODINA_KONTROLY projde aktivní e-shopy s aktivním feedem
 * a zajistí dnešní automatický běh (opakování po chybě podle sync-pravidla.js).
 */
export async function tikFeedy(log, { now = new Date(), fetchImpl, googleJsonImpl, sleep, procesOd = START_PROCESU, sql = null } = {}) {
  if (bezi) return;
  bezi = true;
  try {
    const db = sql ?? getDb();
    const prazsky = prazskyCas(now);
    if (prazsky.hodina < HODINA_KONTROLY) return;
    const shopy = await db`
      SELECT s.id, s.slug, s.name, s.url
      FROM shops s
      WHERE s.active = TRUE AND EXISTS (SELECT 1 FROM marketing_feedy f WHERE f.shop_id = s.id AND f.active = TRUE)
      ORDER BY s.id`;
    for (const shop of shopy) {
      try {
        const [dnesni] = await db`
          SELECT * FROM marketing_feed_behy WHERE shop_id = ${shop.id} AND kind = 'auto' AND run_date = ${prazsky.datum} LIMIT 1`;
        const { akce, duvod } = rozhodniBehSyncu({ dnesni, now, procesOd });
        if (akce === 'nic') continue;
        if (akce === 'oznacit-chybu') {
          await oznacChybu(db, dnesni, duvod, false);
          continue;
        }
        const beh = akce === 'zalozit'
          ? await zalozBeh(db, { shopId: shop.id, kind: 'auto', runDate: prazsky.datum })
          : await prevezmiBeh(db, dnesni);
        if (!beh) continue;
        await provedKontrolu(db, log, { shop, beh, fetchImpl, googleJsonImpl, sleep, now });
      } catch (err) {
        if (err instanceof KontrolaBeziError) continue;  // ruční běh byl rychlejší
        log?.error?.({ err, shop: shop.slug }, 'Feedy: kontrola e-shopu selhala');
      }
    }
  } finally {
    bezi = false;
  }
}

export function startFeedyScheduler(log) {
  const tik = () => tikFeedy(log).catch(err => log?.error?.({ err }, 'feedy tick error'));
  setTimeout(tik, 75_000);
  setInterval(tik, 10 * 60_000);
}

// ── Ruční běh ──────────────────────────────────────────────────

/** Kontrola na tlačítko: běží synchronně, vrací řádek běhu. Rozběhnutá kontrola vyhodí KontrolaBeziError. */
export async function spustKontroluRucne({ sql = getDb(), log, shop, userId = null, fetchImpl, googleJsonImpl, sleep, now = new Date() }) {
  const beh = await zalozBeh(sql, { shopId: shop.id, kind: 'rucni', runDate: prazskyCas(now).datum, userId });
  try {
    return await provedKontrolu(sql, log, { shop, beh, fetchImpl, googleJsonImpl, sleep, now });
  } catch (err) {
    await oznacChybu(sql, beh, `Kontrola spadla: ${String(err?.message ?? err)}`, false).catch(() => {});
    throw err;
  }
}

// ── Čtení pro stránku ──────────────────────────────────────────

/** Poslední běhy kontroly e-shopu. */
export async function behyKontrol(sql, shopId, limit = 10) {
  return sql`
    SELECT b.*, TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS spustil
    FROM marketing_feed_behy b LEFT JOIN users u ON u.id = b.started_by
    WHERE b.shop_id = ${shopId}
    ORDER BY b.started_at DESC, b.id DESC
    LIMIT ${limit}`;
}

/** Počty nálezů po kódech v aktuálních snímcích e-shopu (pro filtr). */
export async function poctyNalezu(sql, shopId) {
  const radky = await sql`
    SELECT kod, COUNT(*)::int AS pocet
    FROM marketing_feed_polozky p
    JOIN marketing_feedy f ON f.id = p.feed_id AND f.active = TRUE
    CROSS JOIN LATERAL UNNEST(p.problemy) AS kod
    WHERE p.shop_id = ${shopId}
    GROUP BY kod`;
  return Object.fromEntries(radky.map(r => [r.kod, r.pocet]));
}

/**
 * Podmínka výpisu položek: e-shop, aktivní feed, kanál, druh nálezu,
 * nejnižší závažnost a hledání v SKU a názvu.
 */
function podminkaPolozek(sql, { shopId, kanal, nalez, zavaznost, hledat }) {
  const hledano = String(hledat ?? '').trim().slice(0, 100);
  const vzor = `%${hledano.replace(/[\\%_]/g, (z) => `\\${z}`)}%`;
  return sql`
    p.shop_id = ${shopId}
    ${kanal ? sql`AND p.kanal = ${kanal}` : sql``}
    ${nalez ? sql`AND ${nalez} = ANY(p.problemy)` : sql`AND p.zavaznost >= ${zavaznost}`}
    ${hledano ? sql`AND (p.sku ILIKE ${vzor} OR p.nazev ILIKE ${vzor})` : sql``}`;
}

/** Počet položek pro stránkování výpisu. */
export async function pocetPolozek(sql, filtr) {
  const [{ pocet }] = await sql`
    SELECT COUNT(*)::int AS pocet
    FROM marketing_feed_polozky p JOIN marketing_feedy f ON f.id = p.feed_id AND f.active = TRUE
    WHERE ${podminkaPolozek(sql, filtr)}`;
  return pocet;
}

/** Položky s nálezy, nejzávažnější první. */
export async function polozkyFeedu(sql, filtr, { limit = 50, offset = 0 } = {}) {
  return sql`
    SELECT p.kanal, p.sku, p.ve_feedu, p.nazev, p.kategorie, p.cena::float8 AS cena, p.dostupnost,
           p.ean, p.odkaz, p.problemy, p.zavaznost, p.detail, p.merchant_stav, p.merchant_problemy
    FROM marketing_feed_polozky p JOIN marketing_feedy f ON f.id = p.feed_id AND f.active = TRUE
    WHERE ${podminkaPolozek(sql, filtr)}
    ORDER BY p.zavaznost DESC, CARDINALITY(p.problemy) DESC, p.sku, p.kanal
    LIMIT ${limit} OFFSET ${offset}`;
}
