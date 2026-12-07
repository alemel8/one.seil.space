// Pozvánka pletařky k nastavení hesla (CRM → Pletařky → detail, plán A5).
//
// One SEIL jen požádá e-shop: POST {shops.url}/api/auth/pozvanka s tělem
// { email } a hlavičkou x-webhook-secret. Token (14 dní, starší se zruší),
// e-mail i nastavení hesla vyřídí e-shop. One SEIL si drží jen čas odeslání
// (pletarky.pozvanka_odeslana_at).
//
// Tajemství je totéž jako pro podání balíku (webhookSecretEshopu
// v src/expedice.js, v nastavení e-shopu „Tajemství pro volání e-shopu“).
// Adresa e-shopu se čte přímo z shops, ne přes brandForShopId: ten bez úplné
// e-mailové identity e-shopu hodí BrandIncompleteError.
//
// Odpovědi e-shopu (kontrakt): 200 { ok: true }; 409 kod ma-heslo; 404 kod
// nenalezeno (žádný registrovaný aktivní účet s profilem pletařky); 429 kod
// limit; 401 kod spatne-tajemstvi; 503 kod bez-tajemstvi (e-shop nemá
// WEBHOOK_SECRET); 502 kod email-neodesel (e-mail neodešel, e-shop přitom
// zrušil i dřívější odkazy) nebo seil-nedostupny (e-shop si účet v One SEIL
// neověřil). Odpověď e-mail nikdy neobsahuje.
//
// Do logu jen id pletařky a HTTP stav, nikdy e-mail ani tělo požadavku či
// odpovědi (pozadejEshopOPodaniBaliku tělo odpovědi loguje, tady ne).

import { getDb } from './db.js';
import { webhookSecretEshopu } from './expedice.js';
import { maPletarky } from './pletarky.js';

/** Jak dlouho se čeká na e-shop. Obsluha čeká na stránku, proto kratší než u podání balíku. */
export const POZVANKA_CASOVY_LIMIT_MS = 15_000;

const PLATNA_ADRESA = /^https?:\/\/[^\s/?#]+/i;

/** Adresa e-shopu bez lomítka na konci, nebo '' (chybí, není http(s)). */
function adresaEshopu(url) {
  const s = String(url || '').trim().replace(/\/+$/, '');
  return PLATNA_ADRESA.test(s) ? s : '';
}

/**
 * Proč pozvánka nemůže odejít ze strany One SEIL: 'chybi-adresa' (e-shop
 * nemá vyplněnou adresu), 'bez-pletarek' (e-shop nemá zapnuté pletařky,
 * maPletarky: pozvánka by v e-shopu profil nenašla), 'chybi-tajemstvi'
 * (e-shop nemá tajemství pro volání), jinak null. Na detailu pletařky podle
 * toho tlačítko řekne, co chybí, a poslatPozvanku() se kvůli tomu ani
 * nedotkne pozvanka_odeslana_at.
 */
export async function prekazkaPozvanky(sql, shopId, log = null) {
  const [shop] = await sql`SELECT url FROM shops WHERE id = ${shopId}`;
  if (!shop || !adresaEshopu(shop.url)) return 'chybi-adresa';
  if (!(await maPletarky(sql, shopId))) return 'bez-pletarek';
  if (!(await webhookSecretEshopu(shopId, log))) return 'chybi-tajemstvi';
  return null;
}

/** HTTP stav (a kód z těla) odpovědi e-shopu → kód výsledku pro UI. */
function kodOdpovedi(status, kodEshopu) {
  if (status >= 200 && status < 300) return null;
  if (status >= 300 && status < 400) return 'presmerovani';
  switch (status) {
    case 409: return 'ma-heslo';
    case 429: return 'limit';
    case 401: return 'spatne-tajemstvi';
    // 404 a 503 bez kódu z kontraktu posílá i e-shop bez pozvánek (stará
    // verze) nebo proxy před ním; to není chybějící účet ani tajemství.
    case 404: return kodEshopu === 'nenalezeno' ? 'nenalezeno' : 'bez-pozvanek';
    case 503: return kodEshopu === 'bez-tajemstvi' ? 'eshop-bez-tajemstvi' : 'nedostupny';
    case 502: return ['email-neodesel', 'seil-nedostupny'].includes(kodEshopu) ? kodEshopu : 'nedostupny';
    default:  return status >= 500 ? 'nedostupny' : 'chyba';
  }
}

/**
 * Požádá e-shop o pozvánku k nastavení hesla. `shop` je id e-shopu (nebo
 * objekt s `id`), `email` adresa účtu pletařky, `pletarkaId` jen do logu.
 *
 * Bez adresy nebo tajemství e-shopu nic neodejde. Přesměrování se
 * nenásleduje: hlavička s tajemstvím by odešla i na cizí adresu.
 *
 * Vrací { ok: true, httpStatus } nebo { ok: false, kod, httpStatus? } s kódem
 * chybi-adresa, chybi-tajemstvi, bez-emailu, ma-heslo, nenalezeno,
 * bez-pozvanek, limit, spatne-tajemstvi, eshop-bez-tajemstvi, email-neodesel,
 * seil-nedostupny, presmerovani, casovy-limit, nedostupny nebo chyba.
 */
export async function pozadejEshopOPozvanku(log, shop, { email, pletarkaId }, { casovyLimit = POZVANKA_CASOVY_LIMIT_MS } = {}) {
  const shopId = shop !== null && typeof shop === 'object' ? shop.id : shop;
  let radek;
  try {
    [radek] = await getDb()`SELECT url, slug FROM shops WHERE id = ${shopId}`;
  } catch (err) {
    log?.error?.({ err, pletarka: pletarkaId, shopId }, 'Pozvánka pletařky: e-shop se nepodařilo načíst');
    return { ok: false, kod: 'chyba' };
  }
  const url = adresaEshopu(radek?.url);
  if (!url) return { ok: false, kod: 'chybi-adresa' };
  const secret = await webhookSecretEshopu(shopId, log);
  if (!secret) return { ok: false, kod: 'chybi-tajemstvi' };
  if (typeof email !== 'string' || !email.includes('@')) return { ok: false, kod: 'bez-emailu' };

  let res;
  try {
    res = await fetch(`${url}/api/auth/pozvanka`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': secret },
      body: JSON.stringify({ email }),
      redirect: 'manual',
      signal: AbortSignal.timeout(casovyLimit),
    });
  } catch (err) {
    const kod = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'casovy-limit' : 'nedostupny';
    log?.warn?.({ pletarka: pletarkaId, status: null, kod }, 'Pozvánka pletařky: e-shop neodpověděl');
    return { ok: false, kod };
  }

  // Z těla jen kód z kontraktu (rozliší 404 a 503 e-shopu od cizích); do logu nejde.
  let kodEshopu = '';
  try {
    const telo = await res.json();
    if (telo && typeof telo.kod === 'string') kodEshopu = telo.kod;
  } catch { /* tělo bez JSON (proxy, stará verze e-shopu) */ }

  const kod = kodOdpovedi(res.status, kodEshopu);
  if (!kod) {
    log?.info?.({ pletarka: pletarkaId, status: res.status }, 'Pozvánka pletařky odeslána');
    return { ok: true, httpStatus: res.status };
  }
  log?.warn?.({ pletarka: pletarkaId, status: res.status }, 'E-shop pozvánku pletařky nepřijal');
  return { ok: false, kod, httpStatus: res.status };
}

/**
 * Pozvánka z detailu pletařky: kontroly, pojistka proti dvojkliku, volání
 * e-shopu. Vrací výsledek pozadejEshopOPozvanku(), { ok: false, kod } s kódem
 * zaznam (profil smazaný, zůstal záznam vyřazené pletařky), nespolupracuje
 * (pozvánka pro pletařky jde jen spolupracující, k účtu se dostane přes
 * Zapomenuté heslo), ucet (účet e-shopu není registrovaný a aktivní),
 * překážkou z prekazkaPozvanky(), brzy (pozvánka odešla před chvílí), nebo
 * null, když pletařka není.
 *
 * Pojistka: podmíněný zápis pozvanka_odeslana_at PŘED voláním, druhý klik do
 * minuty nic nepošle. Když e-shop pozvánku nepošle (jakákoli chyba včetně
 * časového limitu), vrátí se původní hodnota – ale jen pokud ji mezitím
 * nepřepsal někdo další. Čas jde tam i zpět jako text, ať sedí mikrosekundy.
 */
export async function poslatPozvanku(sql, pletarkaId, { log = null, casovyLimit = POZVANKA_CASOVY_LIMIT_MS } = {}) {
  const [p] = await sql`
    SELECT p.id, p.shop_id, p.stav, p.profil_smazan_at, c.email, (cs.is_registered AND cs.active) AS ucet_aktivni
      FROM pletarky p
      JOIN crm_contacts c       ON c.id = p.contact_id
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
     WHERE p.id = ${String(pletarkaId)}
  `;
  if (!p) return null;
  if (p.profil_smazan_at) return { ok: false, kod: 'zaznam' };
  if (p.stav !== 'spolupracuje') return { ok: false, kod: 'nespolupracuje' };
  if (!p.ucet_aktivni) return { ok: false, kod: 'ucet' };
  if (!p.email) return { ok: false, kod: 'bez-emailu' };
  const prekazka = await prekazkaPozvanky(sql, p.shop_id, log);
  if (prekazka) return { ok: false, kod: prekazka };

  const zapis = await sql.begin(async (tx) => {
    const [r] = await tx`SELECT pozvanka_odeslana_at::text AS puvodni FROM pletarky WHERE id = ${p.id} FOR UPDATE`;
    if (!r) return null;
    const [n] = await tx`
      UPDATE pletarky SET pozvanka_odeslana_at = NOW()
       WHERE id = ${p.id}
         AND (pozvanka_odeslana_at IS NULL OR pozvanka_odeslana_at < NOW() - INTERVAL '1 minute')
      RETURNING pozvanka_odeslana_at::text AS nove
    `;
    return n ? { puvodni: r.puvodni, nove: n.nove } : null;
  });
  if (!zapis) return { ok: false, kod: 'brzy' };

  let vysledek;
  try {
    vysledek = await pozadejEshopOPozvanku(log, p.shop_id, { email: p.email, pletarkaId: p.id }, { casovyLimit });
  } catch (err) {
    log?.error?.({ pletarka: p.id, chyba: err?.name || 'Error' }, 'Pozvánka pletařky: neočekávaná chyba');
    vysledek = { ok: false, kod: 'chyba' };
  }
  if (!vysledek.ok) {
    // Časy jdou jako text (i s posunem pásma) a na timestamptz je převede až
    // databáze: parametr typu timestamptz by postgres.js poslal přes Date,
    // usekl mikrosekundy a podmínka by se nikdy nesplnila.
    await sql`
      UPDATE pletarky SET pozvanka_odeslana_at = ${zapis.puvodni}::text::timestamptz
       WHERE id = ${p.id} AND pozvanka_odeslana_at = ${zapis.nove}::text::timestamptz
    `;
  }
  return vysledek;
}
