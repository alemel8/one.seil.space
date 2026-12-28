/**
 * Fotky katalogu e-shopů (migrace 070): zpracování nahraného obrázku,
 * soubory na disku, mazání a odeslání souboru administraci i webu e-shopu.
 *
 * Úložiště je vlastní složka `data/katalog/` (trvalý svazek /app/data),
 * ne data/media ani tabulka attachments:
 *   master/<32hex>.jpg            zdroj 2400 px pro pozdější přepočet
 *   fotky/<32hex>-<šířka>.webp|jpg velikosti pro web (WebP 400/800/1600, JPEG 1200)
 * Jméno je začátek SHA-256 obsahu souboru: stejný obsah = stejné jméno,
 * změna = nové jméno, takže web i Cloudflare můžou soubor držet napořád.
 *
 * Šetrnost ke sdílenému VPS (běží na něm i Toneráček):
 *  - modulový zámek: v procesu se zpracovává nebo maže vždy jen jedna fotka;
 *  - sharp s concurrency(1) a bez cache, výstupy postupně, ne Promise.all;
 *  - velikosti pro web se počítají z už zmenšeného masteru;
 *  - limit 40 Mpx chrání před dekompresní bombou, EXIF ani GPS se neukládají.
 *
 * Mazání souborů běží pod týmž zámkem jako zpracování a soubor se smaže,
 * jen když na jeho jméno po commitu neukazuje žádný řádek: souběžné
 * „smazat u Aky / nahrát totéž k Shiro“ tak nesmaže soubor nové fotky.
 *
 * Uvnitř transakce se nevolá sharp ani nic na disku, jen `tx`.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, writeFile, rename, unlink, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSharp } from './attachments.js';
import { typSouboru } from './poptavky.js';
import { limityTransakce, zamkniKatalog, zvysVerziKatalogu, VZOR_SOUBORU_FOTKY } from './katalog.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const KATALOG_DIR = path.join(projectRoot, 'data/katalog');
export const MASTER_DIR = path.join(KATALOG_DIR, 'master');
export const FOTKY_DIR = path.join(KATALOG_DIR, 'fotky');

export const MAX_FOTEK_PRODUKTU = 12;
export const MAX_BAJTU_FOTKY = 20 * 1024 * 1024;
export const MAX_PIXELU = 40_000_000;
export const MIN_KRATSI_STRANA = 800;
const MASTER_HRANA = 2400;
const POVOLENE_TYPY = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);

/** Velikosti pro web: šířka, typ, kvalita. Bez zvětšování; stejná šířka a typ jen jednou. */
export const VYSTUPY = Object.freeze([
  { sirka: 400, typ: 'image/webp', kvalita: 80 },
  { sirka: 800, typ: 'image/webp', kvalita: 80 },
  { sirka: 1600, typ: 'image/webp', kvalita: 80 },
  { sirka: 1200, typ: 'image/jpeg', kvalita: 82 },
]);

/** Druh fotky (CHECK v migraci 070) → popisek v administraci. */
export const DRUHY_FOTEK = Object.freeze({
  __proto__: null,
  sada: 'Sada', cepel: 'Čepel', rukojet: 'Rukojeť', baleni: 'Balení', detail: 'Detail', jina: 'Jiná',
});

/** Vzor jména masteru (CHECK v migraci 070). */
const VZOR_MASTERU = /^[0-9a-f]{32}\.jpg$/;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// ── Zámek modulu ────────────────────────────────────────────────

let fronta = Promise.resolve();

/**
 * Spustí `fn` až po doběhnutí předchozí práce s fotkami v tomto procesu.
 * Chyba jedné práce frontu nezastaví.
 */
export function podZamkemFotek(fn) {
  const vysledek = fronta.then(() => fn());
  fronta = vysledek.catch(() => {});
  return vysledek;
}

// ── sharp ───────────────────────────────────────────────────────

let sharpNastaven = false;

/**
 * sharp pro fotky katalogu a prací pletařek (src/pletarky-fotky.js), nebo
 * null. Při prvním použití nastaví jedno vlákno a vypne cache; nastavení je
 * globální, compressImage() příloh tím jen zpomalí, což je na sdíleném VPS
 * v pořádku.
 */
export async function sharpProFotky() {
  const sharp = await loadSharp();
  if (sharp && !sharpNastaven) {
    sharp.concurrency(1);
    sharp.cache(false);
    sharpNastaven = true;
  }
  return sharp;
}

/**
 * Zpracuje nahraný obrázek: kontrola typu a rozměrů, otočení podle EXIF,
 * sRGB, bez metadat, master JPEG 2400 px a z něj velikosti pro web.
 * Nic nezapisuje. Vrací { chyba } (kód pro hlášku), nebo
 * { zdrojSha256, master: { nazev, buf, sirka, vyska }, soubory: [{ nazev, buf, sirka, vyska, typ, bajtu }] }.
 *
 * `sharp` jde předat (test bez knihovny); `undefined` = načíst.
 */
export async function zpracujFotku(buf, { sharp } = {}) {
  if (sharp === undefined) sharp = await sharpProFotky();
  if (!sharp) return { chyba: 'sharp-chybi' };
  if (!buf?.length) return { chyba: 'soubor' };
  if (buf.length > MAX_BAJTU_FOTKY) return { chyba: 'velka' };
  if (!POVOLENE_TYPY.includes(typSouboru(buf))) return { chyba: 'typ' };

  const volby = { limitInputPixels: MAX_PIXELU, failOn: 'error' };
  let meta;
  try {
    // Rozměry z hlavičky bez limitu pixelů (nic se nedekóduje): s limitem
    // by sharp velkou fotku odmítl už tady a hlásila by se jako poškozená.
    meta = await sharp(buf, { ...volby, limitInputPixels: false }).metadata();
  } catch {
    return { chyba: 'poskozena' };
  }
  if (!meta.width || !meta.height) return { chyba: 'poskozena' };
  if (meta.width * meta.height > MAX_PIXELU) return { chyba: 'velka' };
  if (Math.min(meta.width, meta.height) < MIN_KRATSI_STRANA) return { chyba: 'mala' };

  try {
    // Bez withMetadata(): EXIF (i GPS) ani ICC se do výstupu nedostanou.
    const { data: masterBuf, info } = await sharp(buf, volby)
      .rotate()
      .resize({ width: MASTER_HRANA, height: MASTER_HRANA, fit: 'inside', withoutEnlargement: true })
      .toColorspace('srgb')
      .jpeg({ quality: 85, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    const master = { nazev: `${sha256(masterBuf).slice(0, 32)}.jpg`, buf: masterBuf, sirka: info.width, vyska: info.height };

    const soubory = [];
    const hotove = new Set();
    for (const v of VYSTUPY) {
      const sirka = Math.min(v.sirka, master.sirka);
      if (hotove.has(`${sirka}:${v.typ}`)) continue;
      hotove.add(`${sirka}:${v.typ}`);
      const zaklad = sharp(masterBuf).resize({ width: sirka, withoutEnlargement: true });
      const vystup = v.typ === 'image/webp'
        ? zaklad.webp({ quality: v.kvalita })
        : zaklad.jpeg({ quality: v.kvalita, mozjpeg: true });
      const { data, info: i } = await vystup.toBuffer({ resolveWithObject: true });
      const pripona = v.typ === 'image/webp' ? 'webp' : 'jpg';
      soubory.push({
        nazev: `${sha256(data).slice(0, 32)}-${i.width}.${pripona}`,
        buf: data, sirka: i.width, vyska: i.height, typ: v.typ, bajtu: data.length,
      });
    }
    return { zdrojSha256: sha256(buf), master, soubory };
  } catch {
    return { chyba: 'poskozena' };
  }
}

// ── Disk ────────────────────────────────────────────────────────

/** Zapíše soubor pod dočasným jménem a přejmenuje; existující jméno přeskočí (stejný obsah). */
async function zapisAtomicky(adresar, nazev, buf) {
  const cil = path.join(adresar, nazev);
  if (existsSync(cil)) return false;
  await mkdir(adresar, { recursive: true });
  const docasny = path.join(adresar, `.${nazev}.${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(docasny, buf, { flag: 'wx' });
  await rename(docasny, cil);
  return true;
}

/**
 * Smaže soubory, na které po commitu neukazuje žádný řádek. Volat jen pod
 * zámkem fotek (podZamkemFotek), jinak by mohl smazat soubor, který právě
 * vzniká pro jinou fotku. Vrací počet smazaných.
 */
async function smazNepouzite(sql, { mastery = [], soubory = [] }, log) {
  let smazano = 0;
  const m = mastery.filter((n) => VZOR_MASTERU.test(n));
  const s = soubory.filter((n) => VZOR_SOUBORU_FOTKY.test(n));
  const pouziteM = m.length ? new Set((await sql`SELECT master FROM katalog_fotky WHERE master = ANY(${m})`).map((r) => r.master)) : new Set();
  const pouziteS = s.length ? new Set((await sql`SELECT nazev FROM katalog_fotky_soubory WHERE nazev = ANY(${s})`).map((r) => r.nazev)) : new Set();
  for (const [adresar, jmena, pouzite] of [[MASTER_DIR, m, pouziteM], [FOTKY_DIR, s, pouziteS]]) {
    for (const nazev of jmena) {
      if (pouzite.has(nazev)) continue;
      try {
        await unlink(path.join(adresar, nazev));
        smazano++;
      } catch (err) {
        if (err.code !== 'ENOENT') log?.warn({ err: { code: err.code, message: err.message }, nazev }, 'soubor fotky katalogu se nepodařilo smazat');
      }
    }
  }
  return smazano;
}

/** Soubory fotek produktů (pro smazání po smazání produktu): { mastery, soubory }. */
export async function souboryProduktu(db, produktId) {
  const fotky = await db`SELECT id, master FROM katalog_fotky WHERE produkt_id = ${produktId}`;
  const ids = fotky.map((f) => f.id);
  const soubory = ids.length ? await db`SELECT nazev FROM katalog_fotky_soubory WHERE fotka_id = ANY(${ids})` : [];
  return { mastery: fotky.map((f) => f.master), soubory: soubory.map((r) => r.nazev) };
}

/** Po smazání produktu (commit už proběhl): pod zámkem smaže jeho nepoužité soubory. */
export function uklidSouboryPoSmazani(sql, jmena, log) {
  return podZamkemFotek(() => smazNepouzite(sql, jmena, log));
}

// ── Přidání a smazání fotky ─────────────────────────────────────

/**
 * Přidá fotku k produktu: zpracování, zápis souborů, krátká transakce
 * (zámek katalogu → produkt, strop počtu, řádky fotky a souborů, verze,
 * událost). Celé pod zámkem fotek. Vrací { id } nebo { chyba }.
 */
export function pridejFotku(sql, produktId, buf, { uzivatelId = null, puvodniNazev = '', log } = {}) {
  return podZamkemFotek(async () => {
    const z = await zpracujFotku(buf);
    if (z.chyba) return z;

    const [p] = await sql`SELECT id, shop_id FROM katalog_produkty WHERE id = ${produktId}`;
    if (!p) return { chyba: 'produkt' };
    const [dup] = await sql`SELECT 1 FROM katalog_fotky WHERE produkt_id = ${produktId} AND zdroj_sha256 = ${z.zdrojSha256}`;
    if (dup) return { chyba: 'duplicita' };

    await zapisAtomicky(MASTER_DIR, z.master.nazev, z.master.buf);
    for (const s of z.soubory) await zapisAtomicky(FOTKY_DIR, s.nazev, s.buf);

    let vysledek;
    try {
      vysledek = await sql.begin(async (tx) => {
        await limityTransakce(tx);
        if (!(await zamkniKatalog(tx, p.shop_id))) return { chyba: 'produkt' };
        const [produkt] = await tx`SELECT id FROM katalog_produkty WHERE id = ${produktId} FOR UPDATE`;
        if (!produkt) return { chyba: 'produkt' };
        const [{ pocet, dalsi }] = await tx`
          SELECT count(*)::int AS pocet, COALESCE(max(poradi), 0) + 10 AS dalsi FROM katalog_fotky WHERE produkt_id = ${produktId}`;
        if (pocet >= MAX_FOTEK_PRODUKTU) return { chyba: 'fotek' };
        const [f] = await tx`
          INSERT INTO katalog_fotky (produkt_id, poradi, zdroj_sha256, master, sirka, vyska, puvodni_nazev, created_by)
          VALUES (${produktId}, ${dalsi}, ${z.zdrojSha256}, ${z.master.nazev}, ${z.master.sirka}, ${z.master.vyska},
                  ${String(puvodniNazev ?? '').slice(0, 200)}, ${uzivatelId})
          ON CONFLICT (produkt_id, zdroj_sha256) DO NOTHING
          RETURNING id`;
        if (!f) return { chyba: 'duplicita' };
        await tx`INSERT INTO katalog_fotky_soubory ${tx(z.soubory.map((s) => ({
          fotka_id: f.id, nazev: s.nazev, sirka: s.sirka, vyska: s.vyska, typ: s.typ, bajtu: s.bajtu,
        })), 'fotka_id', 'nazev', 'sirka', 'vyska', 'typ', 'bajtu')}`;
        await tx`
          INSERT INTO katalog_udalosti (shop_id, produkt_id, druh, text, detail, created_by)
          VALUES (${p.shop_id}, ${produktId}, 'fotka', 'Nahrána fotka', ${tx.json({ fotka: f.id })}, ${uzivatelId})`;
        await zvysVerziKatalogu(tx, p.shop_id);
        return { id: f.id };
      });
    } catch (err) {
      await smazNepouzite(sql, { mastery: [z.master.nazev], soubory: z.soubory.map((s) => s.nazev) }, log);
      throw err;
    }
    if (vysledek.chyba) {
      await smazNepouzite(sql, { mastery: [z.master.nazev], soubory: z.soubory.map((s) => s.nazev) }, log);
    }
    return vysledek;
  });
}

/**
 * Smaže fotku produktu: transakce (zámek katalogu → fotka, verze, událost),
 * po commitu pod zámkem fotek soubory, na které už nic neukazuje.
 * Vrací { ok } nebo { chyba: 'fotka' }.
 */
export function smazFotku(sql, produktId, fotkaId, { uzivatelId = null, log } = {}) {
  return podZamkemFotek(async () => {
    const [p] = await sql`SELECT shop_id FROM katalog_produkty WHERE id = ${produktId}`;
    if (!p) return { chyba: 'fotka' };
    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      if (!(await zamkniKatalog(tx, p.shop_id))) return { chyba: 'fotka' };
      const [f] = await tx`SELECT id, master, popisek FROM katalog_fotky WHERE id = ${fotkaId} AND produkt_id = ${produktId} FOR UPDATE`;
      if (!f) return { chyba: 'fotka' };
      const soubory = (await tx`SELECT nazev FROM katalog_fotky_soubory WHERE fotka_id = ${f.id}`).map((r) => r.nazev);
      await tx`DELETE FROM katalog_fotky WHERE id = ${f.id}`;
      await tx`
        INSERT INTO katalog_udalosti (shop_id, produkt_id, druh, text, detail, created_by)
        VALUES (${p.shop_id}, ${produktId}, 'fotka', ${`Smazána fotka${f.popisek ? ` „${f.popisek.slice(0, 120)}“` : ''}`},
                ${tx.json({ fotka: f.id })}, ${uzivatelId})`;
      await zvysVerziKatalogu(tx, p.shop_id);
      return { ok: true, jmena: { mastery: [f.master], soubory } };
    });
    if (v.ok) await smazNepouzite(sql, v.jmena, log);
    return v.ok ? { ok: true } : v;
  });
}

// ── Odeslání souboru ────────────────────────────────────────────

/**
 * Pošle soubor fotky proudem. Jméno musí odpovídat vzoru (jinak 404) a
 * `typ`/`bajtu` jsou z databáze. Hlavičky: immutable cache (jméno je obsah),
 * ETag = jméno a 304 při shodě, nosniff. Chybějící soubor = 404.
 * `cache` je hodnota Cache-Control (administrace i API: private).
 * Vrací Promise s odpovědí; `poOdeslani` se zavolá po dokončení nebo
 * přerušení spojení (semafor API).
 */
export function posliFotku(request, reply, { nazev, typ, bajtu }, { cache = 'private, max-age=31536000, immutable', poOdeslani } = {}) {
  const hotovo = (() => {
    let zavolano = false;
    return () => { if (!zavolano) { zavolano = true; poOdeslani?.(); } };
  })();
  if (!VZOR_SOUBORU_FOTKY.test(nazev)) { hotovo(); return reply.code(404).send('Fotka nenalezena'); }
  const etag = `"${nazev}"`;
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Cache-Control', cache);
  reply.header('ETag', etag);
  const ifNoneMatch = String(request.headers['if-none-match'] ?? '');
  if (ifNoneMatch.split(',').map((s) => s.trim().replace(/^W\//, '')).includes(etag)) {
    hotovo();
    return reply.code(304).send();
  }
  const cesta = path.join(FOTKY_DIR, path.basename(nazev));
  if (!existsSync(cesta)) {
    hotovo();
    reply.removeHeader('ETag');
    reply.header('Cache-Control', 'no-store');
    return reply.code(404).send('Fotka nenalezena');
  }
  const proud = createReadStream(cesta);
  proud.on('close', hotovo);
  proud.on('error', hotovo);
  reply.raw.on('close', hotovo);
  reply.header('Content-Type', typ);
  if (bajtu) reply.header('Content-Length', bajtu);
  return reply.send(proud);
}

// ── Kontroly ────────────────────────────────────────────────────

/**
 * Po startu serveru: existují soubory, na které ukazuje databáze? Jen
 * existsSync nad jmény z DB, žádné procházení adresáře; chybějící adresář
 * nebo soubory se jen zalogují, proces nikdy neskončí.
 */
export async function kontrolaSouboruKatalogu(sql, log) {
  const radky = await sql`
    SELECT nazev, 'fotky' AS kde FROM katalog_fotky_soubory
    UNION ALL SELECT master, 'master' FROM katalog_fotky`;
  if (!radky.length) return { celkem: 0, chybi: 0 };
  const chybi = radky.filter((r) => !existsSync(path.join(r.kde === 'master' ? MASTER_DIR : FOTKY_DIR, r.nazev)));
  if (!chybi.length) log?.info(`[katalog] ${radky.length} souborů fotek v ${KATALOG_DIR} – vše na místě`);
  else log?.warn(`[katalog] chybí ${chybi.length} z ${radky.length} souborů fotek v ${KATALOG_DIR}: ${chybi.slice(0, 5).map((r) => r.nazev).join(', ')}`);
  return { celkem: radky.length, chybi: chybi.length };
}

/**
 * Úklid sirotků (denní kontrola obchodu): soubory v data/katalog, na které
 * neukazuje žádný řádek a jsou starší než `stariMs` (výchozí 24 h). Pod
 * zámkem fotek. Vrací počet smazaných.
 */
export function uklidSirotku(sql, log, { stariMs = 24 * 3600_000 } = {}) {
  return podZamkemFotek(async () => {
    const hranice = Date.now() - stariMs;
    const stare = async (adresar, vzor) => {
      let jmena;
      try {
        jmena = await readdir(adresar);
      } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
      }
      const vysledek = [];
      for (const n of jmena) {
        if (!vzor.test(n)) continue;
        const s = await stat(path.join(adresar, n)).catch(() => null);
        if (s && s.mtimeMs < hranice) vysledek.push(n);
      }
      return vysledek;
    };
    const mastery = await stare(MASTER_DIR, VZOR_MASTERU);
    const soubory = await stare(FOTKY_DIR, VZOR_SOUBORU_FOTKY);
    const smazano = await smazNepouzite(sql, { mastery, soubory }, log);
    if (smazano) log?.info(`[katalog] úklid: smazáno ${smazano} souborů fotek bez záznamu`);
    return smazano;
  });
}
