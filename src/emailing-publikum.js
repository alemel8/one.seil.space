/**
 * Publikum e-shopu pro Marketing → Emailing (migrace 089).
 *
 * Zákazníci z objednávek v One SEIL jsou v shop_orders. Historické zákazníky
 * a odběratele novinek starého obchodu One SEIL nezná: obsluha je nahraje
 * souborem CSV do emailing_kontakty. Každé nahrání má popisek (`zdroj`)
 * a jde celé smazat; adresa ze dvou nahrání má dva řádky a segment ji vezme
 * jednou (src/rozesilky.js, SEGMENTY).
 *
 * ## Soubor
 *
 * CSV v UTF-8 (BOM nevadí), oddělovač středník, čárka nebo tabulátor podle
 * první řádky, uvozovky jako v Excelu. První řádka jsou názvy sloupců, velikost
 * písmen, diakritika a mezery nerozhodují:
 *
 *   email                povinný
 *   jmeno                nepovinné (oslovení v budoucích personalizovaných e-mailech)
 *   objednavek           počet objednávek; 0 nebo prázdné = jen odběratel
 *   posledni_objednavka  datum (2023-07-30, 30.7.2023)
 *   souhlas              datum udělení souhlasu s obchodními sděleními, prázdné = bez souhlasu
 *   odhlaseno            cokoli neprázdného (1, ano, datum) = adresa už je odhlášená;
 *                        jde mezi odhlášené (rozesilky_adresy, zdroj 'import') a nedostane nic
 *   firma                1/ano = nákup na firmu (IČO)
 *
 * Řádky bez platné adresy se přeskočí a stránka řekne kolik. Osobní údaje
 * nikdy nejdou do gitu: soubor se nahrává jen v administraci.
 */

import { normalizujEmail, odhlasitAdresu } from './rozesilky.js';

export const MAX_RADKU = 20_000;
export const MAX_ZDROJ = 80;

const PLATNY_EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/;

/** Název sloupce bez diakritiky, mezer a velikosti písmen („Poslední objednávka“ → posledniobjednavka). */
function klicSloupce(nazev) {
  return String(nazev ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const SLOUPCE = {
  email: ['email', 'e-mail', 'mail'],
  jmeno: ['jmeno', 'jmenoaprijmeni', 'name'],
  objednavek: ['objednavek', 'pocetobjednavek', 'objednavky'],
  posledni_objednavka: ['posledniobjednavka', 'posledninakup'],
  souhlas: ['souhlas', 'souhlasat', 'datumudelenisouhlasu', 'souhlasudelen'],
  odhlaseno: ['odhlaseno', 'odhlasen', 'datumodebranisouhlasu', 'zakazan'],
  firma: ['firma', 'nafirmu'],
};
const KLIC_NA_POLE = new Map(Object.entries(SLOUPCE).flatMap(([pole, nazvy]) => nazvy.map((n) => [klicSloupce(n), pole])));

/**
 * Rozdělí CSV na řádky polí. Uvozovky jako v Excelu ("" uvnitř = "),
 * konec řádku uvnitř uvozovek patří do pole. Oddělovač podle první řádky.
 */
export function rozdelCsv(text) {
  const t = String(text ?? '').replace(/^﻿/, '');
  const prvni = t.split(/\r?\n/, 1)[0] ?? '';
  const pocty = [';', ',', '\t'].map((z) => [z, prvni.split(z).length]);
  const oddelovac = pocty.sort((a, b) => b[1] - a[1])[0][0];
  const radky = [];
  let radek = [];
  let pole = '';
  let vUvozovkach = false;
  for (let i = 0; i < t.length; i++) {
    const z = t[i];
    if (vUvozovkach) {
      if (z === '"' && t[i + 1] === '"') { pole += '"'; i++; } else if (z === '"') vUvozovkach = false;
      else pole += z;
    } else if (z === '"' && pole === '') vUvozovkach = true;
    else if (z === oddelovac) { radek.push(pole); pole = ''; }
    else if (z === '\n' || z === '\r') {
      if (z === '\r' && t[i + 1] === '\n') i++;
      radek.push(pole); pole = '';
      if (radek.some((p) => p.trim() !== '')) radky.push(radek);
      radek = [];
    } else pole += z;
  }
  radek.push(pole);
  if (radek.some((p) => p.trim() !== '')) radky.push(radek);
  return radky;
}

/** Datum z ISO (2023-07-30, i s časem) nebo českého zápisu (30.7.2023); jinak null. */
export function nactiDatum(hodnota) {
  const s = String(hodnota ?? '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  let rok, mesic, den;
  if (m) [rok, mesic, den] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else {
    m = s.match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
    if (!m) return null;
    [den, mesic, rok] = [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  const d = new Date(Date.UTC(rok, mesic - 1, den));
  if (rok < 1990 || rok > 2100 || d.getUTCMonth() !== mesic - 1 || d.getUTCDate() !== den) return null;
  return d.toISOString().slice(0, 10);
}

const ANO = (hodnota) => /^(1|a|ano|y|yes|true|x)$/i.test(String(hodnota ?? '').trim());

/**
 * Kontakty z textu CSV. Vrací { kontakty, preskoceno, chybiSloupec }:
 * kontakty bez duplicit (stejná adresa dvakrát = jeden řádek se sloučenými
 * údaji), preskoceno = řádky bez platné adresy, chybiSloupec = true, když
 * soubor nemá sloupec email.
 */
export function kontaktyZCsv(text) {
  const radky = rozdelCsv(text);
  if (!radky.length) return { kontakty: [], preskoceno: 0, chybiSloupec: true };
  const hlavicka = radky[0].map((n) => KLIC_NA_POLE.get(klicSloupce(n)) ?? null);
  // Víc sloupců pro jedno pole (export má „Souhlas udělen“ i „Datum udělení
  // souhlasu“): platí první neprázdná hodnota v řádku.
  const indexy = (pole) => hlavicka.flatMap((p, i) => (p === pole ? [i] : []));
  if (!indexy('email').length) return { kontakty: [], preskoceno: 0, chybiSloupec: true };

  const hodnota = (radek, pole) => indexy(pole).map((i) => String(radek[i] ?? '').trim()).find(Boolean) ?? '';
  const podleAdresy = new Map();
  let preskoceno = 0;
  for (const radek of radky.slice(1, MAX_RADKU + 1)) {
    const email = normalizujEmail(hodnota(radek, 'email'));
    if (!PLATNY_EMAIL.test(email) || email.length > 254) { preskoceno++; continue; }
    const objednavek = Math.max(0, Math.min(100_000, Math.floor(Number(hodnota(radek, 'objednavek').replace(/\s/g, '')) || 0)));
    const k = {
      email,
      jmeno: hodnota(radek, 'jmeno').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').slice(0, 200),
      objednavek,
      posledni_objednavka: nactiDatum(hodnota(radek, 'posledni_objednavka')),
      souhlas_at: nactiDatum(hodnota(radek, 'souhlas')),
      odhlaseno: hodnota(radek, 'odhlaseno') !== '' && !/^(0|ne|no|false)$/i.test(hodnota(radek, 'odhlaseno')),
      firma: ANO(hodnota(radek, 'firma')),
    };
    const dosavadni = podleAdresy.get(email);
    if (!dosavadni) { podleAdresy.set(email, k); continue; }
    // Stejná adresa podruhé (dva účty starého obchodu): sečíst objednávky,
    // vzít novější datum a odhlášení vyhrává.
    dosavadni.jmeno ||= k.jmeno;
    dosavadni.objednavek += k.objednavek;
    dosavadni.posledni_objednavka = [dosavadni.posledni_objednavka, k.posledni_objednavka].filter(Boolean).sort().pop() ?? null;
    dosavadni.souhlas_at = [dosavadni.souhlas_at, k.souhlas_at].filter(Boolean).sort().pop() ?? null;
    dosavadni.odhlaseno ||= k.odhlaseno;
    dosavadni.firma ||= k.firma;
  }
  preskoceno += Math.max(0, radky.length - 1 - MAX_RADKU);
  return { kontakty: [...podleAdresy.values()], preskoceno, chybiSloupec: false };
}

/** Popisek nahrání: jeden řádek, bez řídicích znaků, nejvýš MAX_ZDROJ znaků. */
export function normalizujZdroj(zdroj) {
  return String(zdroj ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_ZDROJ);
}

/**
 * Zapíše kontakty jednoho nahrání (jedna transakce). Opakované nahrání se
 * stejným popiskem řádky přepíše. Odhlášené adresy jdou mezi odhlášené
 * a do publika se nezapíšou. Vrací { zapsano, odhlaseno }.
 */
export async function nahrajKontakty(sql, shopId, kontakty, { zdroj, userId = null } = {}) {
  const popisek = normalizujZdroj(zdroj);
  if (!popisek) throw new RangeError('Chybí popisek nahrání');
  return sql.begin(async (tx) => {
    let zapsano = 0;
    let odhlaseno = 0;
    for (const k of kontakty) {
      if (k.odhlaseno) {
        await odhlasitAdresu(tx, shopId, k.email, 'import');
        await tx`DELETE FROM emailing_kontakty WHERE shop_id = ${shopId} AND email = ${k.email}`;
        odhlaseno++;
        continue;
      }
      await tx`
        INSERT INTO emailing_kontakty (shop_id, email, jmeno, zdroj, objednavek, posledni_objednavka, souhlas_at, firma, nahral)
        VALUES (${shopId}, ${k.email}, ${k.jmeno}, ${popisek}, ${k.objednavek}, ${k.posledni_objednavka}, ${k.souhlas_at}, ${k.firma}, ${userId})
        ON CONFLICT (shop_id, zdroj, email) DO UPDATE SET
          jmeno = EXCLUDED.jmeno, objednavek = EXCLUDED.objednavek, posledni_objednavka = EXCLUDED.posledni_objednavka,
          souhlas_at = EXCLUDED.souhlas_at, firma = EXCLUDED.firma, nahrano_at = NOW(), nahral = EXCLUDED.nahral`;
      zapsano++;
    }
    return { zapsano, odhlaseno };
  });
}

/** Smaže celé nahrání podle popisku. Odhlášení z něj zůstanou. Vrací počet řádků. */
export async function smazNahrani(sql, shopId, zdroj) {
  const { count } = await sql`DELETE FROM emailing_kontakty WHERE shop_id = ${shopId} AND zdroj = ${normalizujZdroj(zdroj)}`;
  return count;
}

/**
 * Přehled publika pro stránku: zákazníci z objednávek v One SEIL a nahrání
 * po popiscích (kolik adres, s objednávkou, se souhlasem, odhlášených).
 */
export async function prehledPublika(sql, shopId) {
  const [objednavky] = await sql`
    SELECT COUNT(DISTINCT LOWER(TRIM(email)))::int AS adres, COUNT(*)::int AS objednavek,
           MIN(created_at) AS od, MAX(created_at) AS do
      FROM shop_orders
     WHERE shop_id = ${shopId} AND status <> 'Stornována' AND TRIM(email) LIKE '%_@_%'`;
  const nahrani = await sql`
    SELECT k.zdroj, COUNT(*)::int AS adres,
           COUNT(*) FILTER (WHERE k.objednavek > 0)::int AS zakazniku,
           COUNT(*) FILTER (WHERE k.souhlas_at IS NOT NULL)::int AS se_souhlasem,
           COUNT(*) FILTER (WHERE r.odhlaseno_at IS NOT NULL)::int AS odhlasenych,
           MIN(k.posledni_objednavka) AS nakup_od, MAX(k.posledni_objednavka) AS nakup_do,
           MAX(k.nahrano_at) AS nahrano_at
      FROM emailing_kontakty k
      LEFT JOIN rozesilky_adresy r ON r.shop_id = k.shop_id AND r.email = k.email
     WHERE k.shop_id = ${shopId}
     GROUP BY k.zdroj
     ORDER BY MAX(k.nahrano_at) DESC, k.zdroj`;
  return { objednavky, nahrani };
}
