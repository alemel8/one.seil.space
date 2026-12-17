/**
 * Denní import cen a skladu TOP do sortimentu Toneráčku (src/sortiment-top.js).
 *
 *  - Přístup do databáze TOP z proměnných TOP_DB_* (nastaveniTop). Bez nich
 *    se nic nespouští, TOP_IMPORT=0 denní běh vypne (ruční tlačítko jde dál).
 *    Databáze TOP pouští jen IP z whitelistu: běží to jen na VPS.
 *  - Okno od 5:00 pražského času, jeden úspěšný import za den. Nepovedený
 *    se zkusí znovu po hodině, nejvýš 3× za den; každý nepovedený je
 *    událost v historii sortimentu a push.
 *  - Úspěšný, který nezapsal skok nákupní ceny nebo našel stará data TOP
 *    (nový rok účetní jednotky bez přístupu), pošle push s upozorněním.
 *  - Běží pro každý e-shop se sortimentem Toneráčku, i před přepnutím webu
 *    na One SEIL (viz src/sortiment-top.js).
 */

import { getDb } from './db.js';
import { prazskyCas } from './prazsky-cas.js';
import { sendPushToAll } from './push.js';
import { ChybaImportu } from './sortiment-import-airtable.js';
import { nactiTop, nastaveniTop, zapisTop } from './sortiment-top.js';

export const OKNO_OD_MIN = 5 * 60;
export const POKUSU_ZA_DEN = 3;
export const PAUZA_PO_CHYBE_MIN = 60;
const TIK_MS = 10 * 60_000;
const ADRESA = '/obchod/katalog/sortiment?eshop=toneracek';

/** E-shopy se sortimentem Toneráčku: [{ shop_id }]. */
const eshopyKImportu = (sql) => sql`
  SELECT shop_id FROM sortiment_eshopu WHERE schema_webu = 'toneracek' ORDER BY shop_id`;

/** Dnešní (pražské) importy TOP e-shopu: { uspech, pokusu, posledni }. */
export async function dnesniImportyTop(sql, shopId, datum) {
  const [r] = await sql`
    SELECT count(*) FILTER (WHERE COALESCE(detail->>'ok', 'true') = 'true')::int AS uspechu,
           count(*) FILTER (WHERE detail->>'ok' = 'false')::int AS chyb,
           max(created_at) AS posledni
      FROM sortiment_udalosti
     WHERE shop_id = ${shopId} AND druh = 'import' AND detail->>'zdroj' = 'top'
       AND (created_at AT TIME ZONE 'Europe/Prague')::date = ${datum}::date`;
  return { uspech: r.uspechu > 0, pokusu: r.uspechu + r.chyb, posledni: r.posledni };
}

/**
 * Jeden import: načte zásoby TOP, zapíše a ověří (zapisTop zapíše událost
 * úspěchu), nepovedený zapíše jako událost s `ok: false` a časem `ted`.
 * Nikdy nehází. Vrací { ok, plan?, chyba? }. `nacti` jde v testech podstrčit.
 */
export async function spustImportTop(sql, shopId, {
  nastaveni = nastaveniTop(), kdo = null, rucne = false, cenyJdou = false, vyraditJde = false,
  nacti = nactiTop, log = null, push = sendPushToAll, ted = new Date(),
} = {}) {
  try {
    const top = await nacti(nastaveni);
    const plan = await sql.begin((tx) => zapisTop(tx, shopId, top, { cenyJdou, vyraditJde, kdo, rucne, ted }));
    log?.info?.({ shopId, databaze: top.databaze, cen: plan.zmenCeny, skladu: plan.zmenSkladu, rucne }, 'Import TOP hotový');
    const nezapsane = plan.velkeCeny.filter((x) => !x.zapsano).length;
    if (!rucne && (nezapsane || plan.staraData !== null)) {
      const body = [
        nezapsane ? `Skok nákupní ceny o víc než 50 % u ${nezapsane} produktů se nezapsal, zkontrolujte ho a případně pusťte import s povolením.` : '',
        plan.staraData !== null ? `V databázi TOP se ${plan.staraData} dní nic neuložilo: nezaložil TOP nový rok?` : '',
      ].filter(Boolean).join(' ');
      await push({ title: 'Import TOP: zkontrolovat', body: body.slice(0, 200), url: ADRESA }, 'sortiment_import', { shopId }).catch(() => {});
    }
    return { ok: true, plan };
  } catch (err) {
    const chyba = err instanceof ChybaImportu ? err.message : 'Neočekávaná chyba importu (podrobnosti v logu serveru).';
    if (!(err instanceof ChybaImportu)) log?.error?.({ err: { message: err.message, code: err.code } }, 'Import TOP spadl');
    await sql`
      INSERT INTO sortiment_udalosti (shop_id, druh, text, detail, created_by, created_at)
      VALUES (${shopId}, 'import', ${`Import TOP se nepovedl: ${chyba}`.slice(0, 500)},
              ${sql.json({ zdroj: 'top', ok: false, rucne, chyba: chyba.slice(0, 1000) })}, ${kdo}, ${ted})`
      .catch((e) => log?.error?.({ err: { message: e.message } }, 'Neúspěch importu TOP nejde zapsat'));
    if (!rucne) {
      await push({ title: 'Import TOP se nepovedl', body: chyba.slice(0, 200), url: ADRESA }, 'sortiment_import', { shopId }).catch(() => {});
    }
    return { ok: false, chyba };
  }
}

/**
 * Tik denního importu: každý e-shop se sortimentem Toneráčku, v okně od
 * 5:00, jednou úspěšně za den, po chybě nejdřív za hodinu, nejvýš
 * POKUSU_ZA_DEN pokusů. Vrací [{ shopId, ok }] spuštěných.
 */
export async function tikImportuTop(sql, log, { env = process.env, ted = new Date(), ...volby } = {}) {
  const nastaveni = nastaveniTop(env);
  if (!nastaveni || env.TOP_IMPORT === '0') return [];
  const c = prazskyCas(ted);
  if (c.hodina * 60 + c.minuta < OKNO_OD_MIN) return [];
  const spustene = [];
  for (const { shop_id: shopId } of await eshopyKImportu(sql)) {
    const dnes = await dnesniImportyTop(sql, shopId, c.datum);
    if (dnes.uspech || dnes.pokusu >= POKUSU_ZA_DEN) continue;
    if (dnes.posledni && ted - new Date(dnes.posledni) < PAUZA_PO_CHYBE_MIN * 60_000) continue;
    const v = await spustImportTop(sql, shopId, { nastaveni, log, ted, ...volby });
    spustene.push({ shopId, ok: v.ok });
  }
  return spustene;
}

let bezi = false;

/** Spustí tik každých 10 minut (první za dvě minuty po startu). */
export function startImportTop(log, { sql = getDb() } = {}) {
  const tik = async () => {
    if (bezi) return;
    bezi = true;
    try {
      await tikImportuTop(sql, log);
    } catch (err) {
      log.error({ err: { message: err.message, code: err.code } }, 'Tik importu TOP selhal');
    } finally {
      bezi = false;
    }
  };
  setTimeout(tik, 120_000).unref?.();
  setInterval(tik, TIK_MS).unref?.();
}
