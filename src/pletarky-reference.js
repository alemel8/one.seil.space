// Práce pletařek (migrace 107 a 108) – jádro bez Fastify.
//
// Pletařka si v účtu e-shopu ukládá, co už upletla: název, druh, rok, popis
// a fotky. Vidí je jen obsluha u pletařky a při výběru, komu zakázku dát; na
// web ani k zákazníkovi nejdou. Obsluha práce nemění, jen maže. Sdílí to API
// e-shopu (src/routes/eshop-api.js) i obrazovky CRM → Pletařky a karta poptávky.
//
// Meze jsou v LIMITY_PRACE, práce bez fotky je v pořádku. Číst a mazat smí
// každá pletařka s živým profilem, přidávat a měnit jen s plným přístupem
// (maPlnyPristup: spolupracuje a má potvrzenou adresu). Práce může vzniknout ze
// zakázky, kterou pletařka upletla (jeUpletena), nejvýš jedna z jedné zakázky;
// vazba se zapisuje jen při založení.
//
// ## Pořadí kontrol
//
//   1. profil je živý (pletarka-nenalezena), práce je její (reference-nenalezena);
//      čtení a mazání dál nic nepotřebují. Vadný vstup se odmítne až potom;
//   2. opakování: práce se stejným ID odeslání, fotka se stejným otiskem v téže
//      práci. Úspěch s uloženou prací, i když je mezitím plno nebo pletařka
//      nespolupracuje. Přijde-li se stejným ID odeslání jiný text, je to
//      úprava: přepíše se (bod 3 platí), vazba na zakázku zůstane;
//   3. plný přístup (reference-zamcene);
//   4. zakázka, jen při založení (zakazka-nenalezena, zakazka-ma-referenci);
//   5. počet (reference-plno, fotky-plno).
//
// ## Zámky
//
// Profil pletařky FOR UPDATE → pletarky_reference → attachments. Zámkem profilu
// začíná každá transakce, která práce zapisuje nebo k nim přidává fotku, z účtu
// i z CRM: počty pak platí i při souběhu a smazání práce (práce, pak fotky)
// se nepotká se smazáním profilu (fotky, pak práce). Smazání jedné fotky je
// jediný DELETE a zámek nepotřebuje. Poptávka ani oslovení se nezamykají
// (rozesílání bere poptávku a potom profil), stav zakázky se jen čte. Když
// poptávku mezitím někdo smaže, zápis zastaví cizí klíč (zakazka-nenalezena).
//
// ## Fotky
//
// Převod (src/pletarky-fotky.js) trvá i sekundy, proto běží mimo transakci
// a kontroly se dělají dvakrát: před ním bez zámku, po něm znovu pod zámkem.
// Smazání vyřazené pletařky profil jen označí (profil_smazan_at), cizí klíč by
// tedy fotku nezastavil. Co druhou kontrolou neprojde, se z disku smaže.
// Vlastníkem fotky je pletařka, stahuje se se stejným právem jako ukázka
// práce. Soubory se mažou až po commitu a jen ty, na které nic neukazuje.
//
// Název a popis jsou texty pletařky: do logu, historie ani upozornění nepatří,
// jen id a kódy.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { MEDIA_DIR, deleteAttachment, markMissingFiles, saveAttachment, volneSoubory } from './attachments.js';
import { prazskeDatum } from './prazsky-cas.js';
import { jeVerejneId } from './verejne-id.js';
import { typSouboru } from './poptavky.js';
import { BASE64, EXTERNI_ID, LIMITY_PLETARKY, TYPY_UKAZKY, nazevSouboruUkazky, textPole } from './pletarky.js';
import { ciselneId, maPlnyPristup } from './pletarky-podminky.js';
import { jeUpletena } from './pletarky-zakazky.js';
import { nahledFotky, prevedFotku } from './pletarky-fotky.js';

/**
 * Co práce je: kódy DOVEDNOSTI (src/pletarky.js) a jine, popisky v jednotném
 * čísle. Tytéž dvojice má web Dílny (DRUHY_PRACE v src/content/formulare.ts).
 */
export const DRUHY_PRACE = Object.freeze([
  ['svetry',    'Svetr'],
  ['cardigany', 'Svetr na zip nebo cardigan'],
  ['cepice',    'Čepice'],
  ['ponozky',   'Ponožky'],
  ['saly',      'Šála nebo nákrčník'],
  ['amigurumi', 'Amigurumi'],
  ['detske',    'Dětské oblečení'],
  ['jine',      'Něco jiného'],
]);
const KODY_DRUHU = new Set(DRUHY_PRACE.map(([k]) => k));

export const popisDruhuPrace = (kod) => (DRUHY_PRACE.find(([k]) => k === kod) || [, kod])[1];

/** Meze prací: kolik jich má pletařka a fotek práce, délky textů, nejstarší rok. */
export const LIMITY_PRACE = Object.freeze({ praci: 20, fotek: 6, nazev: 120, popis: 1000, rokOd: 1950 });

/** Delší strana náhledu fotky v účtu pletařky. */
const HRANA_NAHLEDU = 720;

const objekt = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

// ── Vstup ──────────────────────────────────────────────────────

const TEXTY = Object.freeze({
  nazev: { limit: LIMITY_PRACE.nazev },
  popis: { limit: LIMITY_PRACE.popis, viceradkove: true },
});

/**
 * Údaje práce z těla API. Všechna pole musí přijít, prázdný smí být popis ('')
 * a rok (null): chybějící by jinak při úpravě potichu smazalo uložený text.
 * Osamocená polovina znaku se nahradí hned, jako by to udělala databáze, ať
 * opakované odeslání porovnává totéž. Letošní rok je pražský.
 *
 * Vrací { data: { nazev, druh, rok, popis }, chyby: { pole: kód } } s kódy
 * povinne, neplatne a dlouhe.
 */
export function normalizujPraci(vstup, { now = new Date() } = {}) {
  const v = objekt(vstup);
  const data = {};
  const chyby = {};
  for (const [pole, pravidla] of Object.entries(TEXTY)) {
    const hodnota = v[pole] === undefined || v[pole] === null ? null : textPole(v[pole], pravidla)?.toWellFormed() ?? null;
    if (hodnota === null) chyby[pole] = 'neplatne';
    else if (hodnota.length > pravidla.limit) chyby[pole] = 'dlouhe';
    else data[pole] = hodnota;
  }
  if (data.nazev === '') chyby.nazev = 'povinne';
  if (typeof v.druh === 'string' && KODY_DRUHU.has(v.druh)) data.druh = v.druh;
  else chyby.druh = 'neplatne';
  const letos = Number(prazskeDatum(now).slice(0, 4));
  if (v.rok === null || (Number.isInteger(v.rok) && v.rok >= LIMITY_PRACE.rokOd && v.rok <= letos)) data.rok = v.rok;
  else chyby.rok = 'neplatne';
  return { data, chyby };
}

/**
 * Fotka z těla API { obsahBase64 }: { buf }, nebo { chyba } (neplatna-data
 * s `chyby`, prilis-velke, obrazek-nejde). Stejně ji posílají i fotky hotového
 * kusu (src/pletarky-kus.js).
 */
export function fotkaZTela(telo) {
  const { obsahBase64 } = objekt(telo);
  const obsah = typeof obsahBase64 === 'string' ? obsahBase64.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '') : '';
  const buf = obsah && BASE64.test(obsah) ? Buffer.from(obsah, 'base64') : null;
  if (!buf?.length) return { chyba: 'neplatna-data', chyby: { obsahBase64: 'neplatne' } };
  if (buf.length > LIMITY_PLETARKY.ukazka) return { chyba: 'prilis-velke' };
  return TYPY_UKAZKY.includes(typSouboru(buf)) ? { buf } : { chyba: 'obrazek-nejde' };
}

// ── Čtení ──────────────────────────────────────────────────────

const vyberPraci = (sql, pletarkaId, ref = null) => sql`
  SELECT r.public_id, r.nazev, r.druh, r.rok, r.popis,
         ARRAY(SELECT a.public_id FROM attachments a WHERE a.pletarka_reference_id = r.id ORDER BY a.sort_order, a.id) AS fotky
    FROM pletarky_reference r
   WHERE r.pletarka_id = ${pletarkaId} ${ref === null ? sql`` : sql`AND r.public_id = ${ref}`}
   ORDER BY r.id DESC
`;

/** Práce pro API, výslovný seznam polí. Fotky jsou jejich veřejná ID v pořadí přidání. */
const praceZRadku = (r) => ({ id: r.public_id, nazev: r.nazev, druh: r.druh, rok: r.rok, popis: r.popis, fotky: [...r.fotky] });

/** Práce pletařky od nejnovější (GET …/:userId/reference). */
export async function praceProApi(sql, pletarkaId) {
  return (await vyberPraci(sql, pletarkaId)).map(praceZRadku);
}

/** Jedna práce pro odpověď na zápis, nebo null. */
async function jednaPrace(sql, pletarkaId, ref) {
  const [r] = await vyberPraci(sql, pletarkaId, ref);
  return r ? praceZRadku(r) : null;
}

/** Číslo práce podle veřejného ID, jen když patří téhle pletařce; jinak null. */
async function cisloPrace(sql, pletarkaId, ref) {
  const [r] = await sql`SELECT id FROM pletarky_reference WHERE public_id = ${ref} AND pletarka_id = ${pletarkaId}`;
  return r?.id ?? null;
}

/**
 * Uložená fotka (attachments.path) pro posliSoubor(): náhled z paměti, jinak
 * celý soubor z disku. Když náhled nejde udělat, pošle se celý.
 * Vrací { buf, full, name, mime }, nebo null, když na disku není.
 */
export async function souborFotky(cesta, { nahled = false, sharp } = {}) {
  const full = cesta ? path.join(MEDIA_DIR, path.basename(cesta)) : null;
  if (!full || !existsSync(full)) return null;
  const buf = nahled ? await nahledFotky(full, HRANA_NAHLEDU, { sharp }) : null;
  // Než na náhled ve frontě přišla řada, mohl fotku někdo smazat.
  return buf || existsSync(full) ? { buf, full, name: 'fotka.jpg', mime: 'image/jpeg' } : null;
}

/**
 * Soubor fotky (GET …/reference/:ref/fotky/:fid) ze souborFotky().
 * Vrací { soubor: { buf, full, name, mime } } | { chyba }.
 */
export async function fotkaPraceProApi(sql, p, ref, fid, { nahled = false, sharp } = {}) {
  if (!jeVerejneId(ref)) return { chyba: 'reference-nenalezena' };
  if (!jeVerejneId(fid)) return { chyba: 'priloha-nenalezena' };
  const [f] = await sql`
    SELECT a.path
      FROM pletarky_reference r
      LEFT JOIN attachments a ON a.pletarka_reference_id = r.id AND a.public_id = ${fid}
     WHERE r.public_id = ${ref} AND r.pletarka_id = ${p.id}
  `;
  if (!f) return { chyba: 'reference-nenalezena' };
  const soubor = await souborFotky(f.path, { nahled, sharp });
  return soubor ? { soubor } : { chyba: 'priloha-nenalezena' };
}

/**
 * Práce pro kartu pletařky v CRM, od nejnovější. `id` je veřejné ID do adresy
 * smazání, `id` fotky číslo přílohy (/doklady/priloha/:id i smazání fotky)
 * a `missing` = soubor na disku chybí.
 * Vrací [{ id, nazev, druh (popisek), rok, popis, fotky: [{ id, missing }] }].
 */
export async function praceProObsluhu(sql, pletarkaId) {
  const prace = await sql`
    SELECT id, public_id, nazev, druh, rok, popis FROM pletarky_reference WHERE pletarka_id = ${String(pletarkaId)} ORDER BY id DESC
  `;
  if (!prace.length) return [];
  const fotky = markMissingFiles(await sql`
    SELECT id, path, pletarka_reference_id AS prace FROM attachments
     WHERE pletarka_reference_id = ANY(${prace.map((r) => r.id)}::bigint[]) ORDER BY sort_order, id
  `);
  return prace.map((r) => ({
    id: r.public_id, nazev: r.nazev, druh: popisDruhuPrace(r.druh), rok: r.rok, popis: r.popis,
    fotky: fotky.filter((f) => f.prace === r.id).map((f) => ({ id: f.id, missing: f.missing })),
  }));
}

/**
 * Obrázky prací a ukázek práce pro kartu poptávky, jedním dotazem pro všechny
 * oslovené pletařky. Počítají se jen obrázky, které na disku jsou. Nejdřív
 * práce od nejnovější s názvem, potom ukázky (název prázdný), nejvýš `nejvys`.
 * Vrací Map: id pletařky → { pocet, obrazky: [{ id: číslo přílohy, nazev }] };
 * pletařka bez obrázku v ní není.
 */
export async function ukazkyPletarek(sql, pletarkaIds, { nejvys = 12 } = {}) {
  const vysledek = new Map();
  if (!pletarkaIds.length) return vysledek;
  const obrazky = markMissingFiles(await sql`
    SELECT a.id, a.path, a.pletarka_id, COALESCE(r.nazev, '') AS nazev
      FROM attachments a
      LEFT JOIN pletarky_reference r ON r.id = a.pletarka_reference_id
     WHERE a.pletarka_id = ANY(${pletarkaIds.map(String)}) AND a.mime ~ '^image/(jpeg|png|webp|gif)$'
     ORDER BY r.id DESC NULLS LAST, a.sort_order, a.id
  `);
  for (const o of obrazky) {
    if (o.missing) continue;
    if (!vysledek.has(o.pletarka_id)) vysledek.set(o.pletarka_id, { pocet: 0, obrazky: [] });
    const u = vysledek.get(o.pletarka_id);
    u.pocet += 1;
    if (u.obrazky.length < nejvys) u.obrazky.push({ id: o.id, nazev: o.nazev });
  }
  return vysledek;
}

// ── Zápis prací ────────────────────────────────────────────────

/** Živý profil pod zámkem, kterým začíná každý zápis prací. Null = není, nebo z něj zbyl jen záznam. */
async function zamkniProfil(tx, pletarkaId) {
  const [p] = await tx`SELECT id, stav, email_overen_at, profil_smazan_at FROM pletarky WHERE id = ${String(pletarkaId)} FOR UPDATE`;
  return p && !p.profil_smazan_at ? p : null;
}

const prepisPraci = (tx, id, { nazev, druh, rok, popis }) => tx`
  UPDATE pletarky_reference SET nazev = ${nazev}, druh = ${druh}, rok = ${rok}, popis = ${popis}, modified_at = NOW() WHERE id = ${id}
`;

/** Zakázka, ze které práce vzniká: její, upletená a ještě bez práce. Vrací { id } | { chyba }. */
async function zakazkaKPraci(tx, pletarkaId, zakazka) {
  const id = ciselneId(zakazka);
  const [o] = id ? await tx`
    SELECT o.id, o.stav, q.stav AS stav_poptavky,
           EXISTS (SELECT 1 FROM pletarky_reference r WHERE r.osloveni_id = o.id) AS ma_praci
      FROM poptavky_pletarky o
      JOIN poptavky q ON q.id = o.poptavka_id
      JOIN pletarky p ON p.id = o.pletarka_id AND p.shop_id = q.shop_id
     WHERE o.id = ${id} AND o.pletarka_id = ${pletarkaId}
  ` : [];
  if (!o || !jeUpletena(o)) return { chyba: 'zakazka-nenalezena' };
  return o.ma_praci ? { chyba: 'zakazka-ma-referenci' } : { id: o.id };
}

/**
 * Nová práce (POST …/reference), tělo { externiId, nazev, druh, rok, popis,
 * zakazka? }. `zakazka` je číslo oslovení (:rid zakázek), null nebo chybějící =
 * bez vazby. p = profil z pletarkaProEshop().
 * Vrací { ok: true, nova, prace } | { chyba, chyby? }.
 */
export async function zalozPraci(sql, p, telo, { now = new Date() } = {}) {
  const { externiId, zakazka = null } = objekt(telo);
  const { data, chyby } = normalizujPraci(telo, { now });
  if (typeof externiId !== 'string' || !EXTERNI_ID.test(externiId)) chyby.externiId = 'neplatne';
  if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };

  try {
    return await sql.begin(async (tx) => {
      const profil = await zamkniProfil(tx, p.id);
      if (!profil) return { chyba: 'pletarka-nenalezena' };
      const [uz] = await tx`
        SELECT id, public_id, nazev, druh, rok, popis FROM pletarky_reference WHERE pletarka_id = ${p.id} AND externi_id = ${externiId}
      `;
      if (uz) {
        if (Object.keys(data).some((pole) => uz[pole] !== data[pole])) {
          if (!maPlnyPristup(profil)) return { chyba: 'reference-zamcene' };
          await prepisPraci(tx, uz.id, data);
        }
        return { ok: true, nova: false, prace: await jednaPrace(tx, p.id, uz.public_id) };
      }

      if (!maPlnyPristup(profil)) return { chyba: 'reference-zamcene' };
      const zdroj = zakazka === null ? { id: null } : await zakazkaKPraci(tx, p.id, zakazka);
      if (zdroj.chyba) return zdroj;
      const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM pletarky_reference WHERE pletarka_id = ${p.id}`;
      if (n >= LIMITY_PRACE.praci) return { chyba: 'reference-plno' };

      const [r] = await tx`
        INSERT INTO pletarky_reference (pletarka_id, osloveni_id, externi_id, nazev, druh, rok, popis)
        VALUES (${p.id}, ${zdroj.id}, ${externiId}, ${data.nazev}, ${data.druh}, ${data.rok}, ${data.popis})
        RETURNING public_id
      `;
      return { ok: true, nova: true, prace: await jednaPrace(tx, p.id, r.public_id) };
    });
  } catch (err) {
    // Poptávku někdo smazal mezi kontrolou a zápisem.
    if (err?.code === '23503' && err.constraint_name === 'pletarky_reference_osloveni_id_fkey') return { chyba: 'zakazka-nenalezena' };
    throw err;
  }
}

/**
 * Úprava práce (PATCH …/reference/:ref), tělo { nazev, druh, rok, popis }.
 * Vrací { ok: true, prace } | { chyba, chyby? }.
 */
export async function upravitPraci(sql, p, ref, telo, { now = new Date() } = {}) {
  if (!jeVerejneId(ref)) return { chyba: 'reference-nenalezena' };
  const { data, chyby } = normalizujPraci(telo, { now });
  return sql.begin(async (tx) => {
    const profil = await zamkniProfil(tx, p.id);
    if (!profil) return { chyba: 'pletarka-nenalezena' };
    const id = await cisloPrace(tx, p.id, ref);
    if (!id) return { chyba: 'reference-nenalezena' };
    if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };
    if (!maPlnyPristup(profil)) return { chyba: 'reference-zamcene' };
    await prepisPraci(tx, id, data);
    return { ok: true, prace: await jednaPrace(tx, p.id, ref) };
  });
}

/**
 * Smazání práce i s fotkami, z účtu (POST …/reference/:ref/smazat) i z CRM.
 * `ref` je veřejné ID práce, hledá se jen u téhle pletařky.
 * Vrací { ok: true, fotek } | { chyba: 'pletarka-nenalezena' | 'reference-nenalezena' }.
 */
export async function smazatPraci(sql, pletarkaId, ref) {
  if (!jeVerejneId(ref)) return { chyba: 'reference-nenalezena' };
  const v = await sql.begin(async (tx) => {
    const profil = await zamkniProfil(tx, pletarkaId);
    if (!profil) return { chyba: 'pletarka-nenalezena' };
    const id = await cisloPrace(tx, profil.id, ref);
    if (!id) return { chyba: 'reference-nenalezena' };
    const fotky = (await tx`SELECT path FROM attachments WHERE pletarka_reference_id = ${id}`).map((x) => x.path);
    // Řádky fotek jdou s prací (ON DELETE CASCADE).
    await tx`DELETE FROM pletarky_reference WHERE id = ${id}`;
    return { fotek: fotky.length, soubory: await volneSoubory(tx, fotky) };
  });
  if (v.chyba) return v;
  for (const soubor of v.soubory) await deleteAttachment(soubor);
  return { ok: true, fotek: v.fotek };
}

// ── Zápis fotek ────────────────────────────────────────────────

/**
 * Smí k práci přibýt fotka s tímhle otiskem? { uzJe: true } = v práci už je,
 * { poradi } = smí a kam patří, jinak { chyba }.
 */
async function mistoProFotku(sql, profil, praceId, sha) {
  const [f] = await sql`
    SELECT COUNT(*)::int AS pocet, COALESCE(BOOL_OR(sha256 = ${sha}), FALSE) AS uz_je, COALESCE(MAX(sort_order) + 1, 0) AS poradi
      FROM attachments WHERE pletarka_reference_id = ${praceId}
  `;
  if (f.uz_je) return { uzJe: true };
  if (!maPlnyPristup(profil)) return { chyba: 'reference-zamcene' };
  return f.pocet >= LIMITY_PRACE.fotek ? { chyba: 'fotky-plno' } : { poradi: f.poradi };
}

/**
 * Nová fotka práce (POST …/reference/:ref/fotky), tělo { obsahBase64 }. Otisk
 * je z přijatých dat, ne z převedených: podle něj se pozná druhé nahrání téže
 * fotky. Jméno souboru z telefonu se neukládá, může nést osobní údaj.
 * `sharp` jde předat (test bez knihovny).
 * Vrací { ok: true, nova, prace } | { chyba, chyby? }.
 */
export async function pridatFotku(sql, p, ref, telo, { sharp, log = null } = {}) {
  if (!jeVerejneId(ref)) return { chyba: 'reference-nenalezena' };
  const praceId = await cisloPrace(sql, p.id, ref);
  if (!praceId) return { chyba: 'reference-nenalezena' };
  const vstup = fotkaZTela(telo);
  if (vstup.chyba) return vstup;
  const sha = createHash('sha256').update(vstup.buf).digest('hex');
  const predem = await mistoProFotku(sql, p, praceId, sha);
  if (predem.chyba) return predem;
  if (predem.uzJe) {
    const prace = await jednaPrace(sql, p.id, ref);
    return prace ? { ok: true, nova: false, prace } : { chyba: 'reference-nenalezena' };
  }

  const prevod = await prevedFotku(vstup.buf, { sharp });
  if (prevod.chyba) return prevod;
  const soubor = await saveAttachment(prevod.buf, 'image/jpeg', nazevSouboruUkazky(), { archive: true, log });
  let zapsana = false;
  try {
    return await sql.begin(async (tx) => {
      const profil = await zamkniProfil(tx, p.id);
      if (!profil) return { chyba: 'pletarka-nenalezena' };
      const id = await cisloPrace(tx, p.id, ref);
      if (!id) return { chyba: 'reference-nenalezena' };
      const misto = await mistoProFotku(tx, profil, id, sha);
      if (misto.chyba) return misto;
      if (!misto.uzJe) {
        await tx`
          INSERT INTO attachments (path, original_name, mime, size, sha256, category, sort_order, pletarka_id, pletarka_reference_id)
          VALUES (${soubor.filename}, 'fotka.jpg', ${soubor.mime}, ${soubor.size}, ${sha}, 'reference', ${misto.poradi}, ${p.id}, ${id})
        `;
      }
      const prace = await jednaPrace(tx, p.id, ref);
      zapsana = !misto.uzJe;
      return { ok: true, nova: zapsana, prace };
    });
  } finally {
    // Po zápisu zbývá jen potvrzení transakce. Když při něm spadne spojení,
    // řádek v databázi být může: radši soubor navíc než fotka bez souboru.
    if (!zapsana) await deleteAttachment(soubor.filename);
  }
}

/**
 * Smazání jedné fotky z účtu (POST …/reference/:ref/fotky/:fid/smazat).
 * Vrací { ok: true, prace } | { chyba: 'reference-nenalezena' | 'priloha-nenalezena' }.
 */
export async function smazatFotkuPrace(sql, p, ref, fid) {
  if (!jeVerejneId(ref)) return { chyba: 'reference-nenalezena' };
  if (!jeVerejneId(fid)) return { chyba: 'priloha-nenalezena' };
  const smazane = (await sql`
    DELETE FROM attachments a USING pletarky_reference r
     WHERE r.public_id = ${ref} AND r.pletarka_id = ${p.id} AND a.pletarka_reference_id = r.id AND a.public_id = ${fid}
    RETURNING a.path
  `).map((x) => x.path);
  for (const soubor of await volneSoubory(sql, smazane)) await deleteAttachment(soubor);
  const prace = await jednaPrace(sql, p.id, ref);
  if (!prace) return { chyba: 'reference-nenalezena' };
  return smazane.length ? { ok: true, prace } : { chyba: 'priloha-nenalezena' };
}
