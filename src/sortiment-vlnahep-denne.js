/**
 * Denní import feedu Vlna-Hep do sortimentu Dílny v One SEIL (P5 vypnutí
 * Airtable). Do přepnutí ho dělá web Dílny (GitHub Actions, 4:07, zapisuje
 * do Airtable); po přepnutí zdroje Dílny na One SEIL ho dělá One SEIL sám.
 *
 *  - Adresa feedu je v proměnné VLNAHEP_FEED_URL (je v ní přístupový token
 *    dodavatele: nikam se nevypisuje, ani v chybě). Bez ní se nic nespouští.
 *    VLNAHEP_IMPORT=0 denní běh vypne (ruční tlačítko jde dál).
 *  - Okno od 4:30 pražského času (feed se generuje v noci), jeden úspěšný
 *    import za den. Nepovedený se zkusí znovu po hodině, nejvýš 3× za den;
 *    každý nepovedený je událost v historii sortimentu a push.
 *  - Pojistky importu (víc než 5 % položek zmizelo, nákupní cena se mění
 *    o víc než 50 %) běh zastaví; správce pak import pustí tlačítkem na kartě
 *    Napojení webu s výslovným povolením (src/routes/obchod-sortiment.js).
 *  - Pravidla importu jsou v src/sortiment-vlnahep.js (zapisVlnaHep), stejná
 *    jako u skriptu scripts/import-vlnahep.js.
 */

import { getDb } from './db.js';
import { prazskyCas } from './prazsky-cas.js';
import { sendPushToAll } from './push.js';
import { ChybaImportu } from './sortiment-import-airtable.js';
import { nactiFeedXml, pocetZapisu, sestavKatalogZFeedu, zapisVlnaHep } from './sortiment-vlnahep.js';

export const OKNO_OD_MIN = 4 * 60 + 30;
export const POKUSU_ZA_DEN = 3;
export const PAUZA_PO_CHYBE_MIN = 60;
export const STROP_DENNI = 3000;
const TIK_MS = 10 * 60_000;

/** Adresa feedu z prostředí, nebo null. */
export function adresaFeedu(env = process.env) {
  const adresa = String(env.VLNAHEP_FEED_URL ?? '').trim();
  return /^https:\/\/\S+$/.test(adresa) ? adresa : null;
}

/** Stáhne feed. Chyba nikdy neobsahuje adresu (je v ní token dodavatele). */
export async function stahniFeed(adresa, { fetchFn = fetch } = {}) {
  const odpoved = await fetchFn(adresa, { signal: AbortSignal.timeout(120_000) }).catch(() => null);
  if (!odpoved) throw new ChybaImportu('Feed se nepodařilo stáhnout (síť nebo časový limit).');
  if (!odpoved.ok) throw new ChybaImportu(`Feed odpověděl ${odpoved.status}.`);
  return odpoved.text();
}

/** Dílna se sortimentem přepnutým na One SEIL: [{ shop_id }]. */
const eshopyKImportu = (sql) => sql`
  SELECT shop_id FROM sortiment_eshopu WHERE schema_webu = 'dilna' AND zdroj = 'one-seil' ORDER BY shop_id`;

/** Dnešní (pražské) importy Vlna-Hep e-shopu: { uspech, pokusu, posledni }. */
export async function dnesniImporty(sql, shopId, datum) {
  const [r] = await sql`
    SELECT count(*) FILTER (WHERE COALESCE(detail->>'ok', 'true') = 'true')::int AS uspechu,
           count(*) FILTER (WHERE detail->>'ok' = 'false')::int AS chyb,
           max(created_at) AS posledni
      FROM sortiment_udalosti
     WHERE shop_id = ${shopId} AND druh = 'import' AND detail->>'zdroj' = 'vlnahep'
       AND (created_at AT TIME ZONE 'Europe/Prague')::date = ${datum}::date`;
  return { uspech: r.uspechu > 0, pokusu: r.uspechu + r.chyb, posledni: r.posledni };
}

/**
 * Jeden import: stáhne feed, zapíše a ověří (zapisVlnaHep zapíše událost
 * úspěchu), nepovedený zapíše jako událost s `ok: false` a časem `ted`
 * (podle něj tik počítá pauzu před dalším pokusem). Nikdy nehází.
 * Vrací { ok, plan?, chyba? }.
 */
export async function spustImportVlnaHep(sql, shopId, { adresa, kdo = null, rucne = false, vyraditJde = false, cenyJdou = false, stahni = stahniFeed, log = null, push = sendPushToAll, ted = new Date() } = {}) {
  try {
    if (!adresa) throw new ChybaImportu('Chybí adresa feedu (proměnná VLNAHEP_FEED_URL).');
    const polozky = nactiFeedXml(await stahni(adresa));
    if (!polozky.length) throw new ChybaImportu('Feed je prázdný.');
    const katalog = sestavKatalogZFeedu(polozky);
    const plan = await sql.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '60s'`;
      return zapisVlnaHep(tx, shopId, katalog, { vyraditJde, cenyJdou, strop: STROP_DENNI, kdo });
    });
    log?.info?.({ shopId, zapisu: pocetZapisu(plan), rucne }, 'Import Vlna-Hep hotový');
    return { ok: true, plan };
  } catch (err) {
    const chyba = err instanceof ChybaImportu ? err.message : 'Neočekávaná chyba importu (podrobnosti v logu serveru).';
    if (!(err instanceof ChybaImportu)) log?.error?.({ err: { message: err.message, code: err.code } }, 'Import Vlna-Hep spadl');
    await sql`
      INSERT INTO sortiment_udalosti (shop_id, druh, text, detail, created_by, created_at)
      VALUES (${shopId}, 'import', ${`Import Vlna-Hep se nepovedl: ${chyba}`.slice(0, 500)},
              ${sql.json({ zdroj: 'vlnahep', ok: false, rucne, chyba: chyba.slice(0, 1000) })}, ${kdo}, ${ted})`
      .catch((e) => log?.error?.({ err: { message: e.message } }, 'Neúspěch importu Vlna-Hep nejde zapsat'));
    if (!rucne) {
      await push({
        title: 'Import Vlna-Hep se nepovedl',
        body: chyba.slice(0, 200),
        url: '/obchod/katalog/sortiment?eshop=dilnavlnenka',
      }, 'sortiment_import', { shopId }).catch(() => {});
    }
    return { ok: false, chyba };
  }
}

/**
 * Tik denního importu: každý e-shop se sortimentem Dílny přepnutým na
 * One SEIL, v okně od 4:30, jednou úspěšně za den, po chybě nejdřív za
 * hodinu, nejvýš POKUSU_ZA_DEN pokusů. Vrací [{ shopId, ok }] spuštěných.
 */
export async function tikImportuVlnaHep(sql, log, { env = process.env, ted = new Date(), ...volby } = {}) {
  const adresa = adresaFeedu(env);
  if (!adresa || env.VLNAHEP_IMPORT === '0') return [];
  const c = prazskyCas(ted);
  if (c.hodina * 60 + c.minuta < OKNO_OD_MIN) return [];
  const spustene = [];
  for (const { shop_id: shopId } of await eshopyKImportu(sql)) {
    const dnes = await dnesniImporty(sql, shopId, c.datum);
    if (dnes.uspech || dnes.pokusu >= POKUSU_ZA_DEN) continue;
    if (dnes.posledni && ted - new Date(dnes.posledni) < PAUZA_PO_CHYBE_MIN * 60_000) continue;
    const v = await spustImportVlnaHep(sql, shopId, { adresa, log, ted, ...volby });
    spustene.push({ shopId, ok: v.ok });
  }
  return spustene;
}

let bezi = false;

/** Spustí tik každých 10 minut (první za minutu po startu). */
export function startImportVlnaHep(log, { sql = getDb() } = {}) {
  const tik = async () => {
    if (bezi) return;
    bezi = true;
    try {
      await tikImportuVlnaHep(sql, log);
    } catch (err) {
      log.error({ err: { message: err.message, code: err.code } }, 'Tik importu Vlna-Hep selhal');
    } finally {
      bezi = false;
    }
  };
  setTimeout(tik, 60_000).unref?.();
  setInterval(tik, TIK_MS).unref?.();
}
