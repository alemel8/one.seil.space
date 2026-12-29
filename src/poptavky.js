// Přijaté poptávky (Účetnictví → Poptávky → Přijaté poptávky) – jádro bez Fastify.
//
// Poptávka přichází třemi cestami a všechny končí v zalozPoptavku():
//   • API e-shopu   POST /api/eshop/poptavky   (src/routes/eshop-api.js)
//   • veřejný formulář statické stránky  POST /api/formular/:klic  (src/routes/formular.js)
//   • ručně v administraci  POST /ucetnictvi/poptavky/vytvorit  (src/routes/poptavky.js)
// a jednorázově import z Airtable (6. 12. 2026, skript už není).
//
// Opakované odeslání téže poptávky (e-shop zkusí znovu po timeoutu) ji
// nezdvojí: odesílatel posílá externí klíč a podle něj se vrátí už uložená
// poptávka.
//
// Kdo poptávku vidí, určuje rozsahPoptavek() níž: člověk přiřazený k systému
// (e-shopu) vidí poptávky systému, každý ty, které vyřizuje, a všechny jen
// ten, kdo má podprávo Všechny systémy (jednatel).

import { randomBytes, createHash } from 'node:crypto';
import { generateId } from './db.js';
import { saveAttachment, deleteAttachment } from './attachments.js';
import { prazskeDatum, jenDatum } from './prazsky-cas.js';
import { normalizujIco } from './ares.js';
import { sendPushOpravnenym } from './push.js';
import { isAllowed } from './access.js';
import { jeOmezeny, vRozsahu, vidiEshop } from './rozsah-eshopu.js';
import { cekaDotazSql } from './pletarky-podminky.js';

// ── Stavy ──────────────────────────────────────────────────────

/** Všechny stavy v pořadí průběhu. Výrobní kroky má jen e-shop s vyrobni_kroky (Dílna). */
export const STAVY_POPTAVEK = [
  ['nova',                 'Nová'],
  ['domlouva_se',          'Domlouvá se'],
  ['nabidka_odeslana',     'Nabídka odeslaná'],
  ['objednana',            'Objednaná'],
  ['prize_odeslana',       'Příze odeslaná'],
  ['poslat_zakaznikovi',   'Poslat zákazníkovi'],
  ['odeslana_zakaznikovi', 'Odeslaná zákazníkovi'],
  ['hotova',               'Hotová'],
  ['zrusena',              'Zrušená'],
];

export const VYROBNI_STAVY = new Set(['prize_odeslana', 'poslat_zakaznikovi', 'odeslana_zakaznikovi']);
const KONECNE_STAVY = new Set(['hotova', 'zrusena']);
const PORADI = new Map(STAVY_POPTAVEK.map(([klic], i) => [klic, i]));

export function popisStavu(stav) {
  return (STAVY_POPTAVEK.find(s => s[0] === stav) || [, stav])[1];
}

export function jeStav(stav) {
  return PORADI.has(stav);
}

/**
 * Stavy do výběru u jedné poptávky. Bez výrobních kroků e-shopu je výběr
 * nenabízí; stav, ve kterém poptávka už je, zůstane vybraný i tak (pole.ejs
 * drží hodnotu mimo možnosti).
 */
export function stavyProEshop(nastaveni) {
  return nastaveni?.vyrobni_kroky ? STAVY_POPTAVEK : STAVY_POPTAVEK.filter(([k]) => !VYROBNI_STAVY.has(k));
}

/**
 * Automatická změna stavu (odeslaná nabídka, objednávka) jde jen dopředu:
 * poptávku, kterou už někdo posunul dál nebo uzavřel, nevrací zpátky.
 * Vrací nový stav, nebo ten původní.
 */
export function posunStavu(aktualni, cil) {
  if (!PORADI.has(cil) || KONECNE_STAVY.has(aktualni)) return aktualni;
  return (PORADI.get(cil) > (PORADI.get(aktualni) ?? -1)) ? cil : aktualni;
}

// ── Záložky seznamu ────────────────────────────────────────────

export const ZALOZKY_POPTAVEK = [
  ['nove',         'Nové'],
  ['rozpracovane', 'Rozpracované'],
  ['uzavrene',     'Uzavřené'],
  ['ke-smazani',   'Ke smazání'],
  ['vse',          'Vše'],
];

const ROZPRACOVANE = ['domlouva_se', 'nabidka_odeslana', 'objednana', 'prize_odeslana', 'poslat_zakaznikovi', 'odeslana_zakaznikovi'];
const UZAVRENE = ['hotova', 'zrusena'];

export const ZDROJE_POPTAVEK = [
  ['eshop',    'E-shop'],
  ['formular', 'Formulář na webu'],
  ['rucne',    'Ručně'],
];

/** Kanál ručně zapsané poptávky (do údajů poptávky). */
export const KANALY = [
  ['telefon', 'Telefon'],
  ['email',   'E-mail'],
  ['osobne',  'Osobně'],
  ['jine',    'Jinak'],
];

/** Kategorie příloh poptávky a jejich popisky (prilohy.ejs bere mapu klíč → popisek). */
export const KATEGORIE_PRILOH_POPTAVKY = {
  predloha: 'Předloha od zákazníka',
  podklad:  'Podklad',
  jine:     'Ostatní',
};

/**
 * Fotky hotového kusu od pletařky (src/pletarky-kus.js) a jejich popisky.
 * Zvlášť od druhů nahoře: ty nabízí výběr při nahrání a bere je i příjem
 * poptávky z API, a fotku kusu smí přidat jen zakázka pletařky.
 */
export const KATEGORIE_FOTEK_KUSU = Object.freeze({
  'hotovy-kus':    'Hotový kus',
  'hotovy-stitek': 'Přišitý štítek',
});

// ── Nastavení po e-shopech ─────────────────────────────────────

/** Výchozí hodnoty, když e-shop řádek v shop_poptavky nemá (a pro poptávky bez e-shopu). */
export const VYCHOZI_NASTAVENI = Object.freeze({
  vyrobni_kroky: false,
  uchovani_mesicu: 12,
  formular_aktivni: false,
  formular_klic: null,
  povolene_domeny: [],
  email_upozorneni: '',
  vyrizuje: null,
  // Automatické rozeslání nových poptávek pletařkám (migrace 066, src/pletarky-rozeslani.js).
  pletarky_automaticky: false,
  // Web e-shopu umí balík pletařce a odpis skladu po zaplacení (migrace 069,
  // src/nabidky-objednavka.js, src/nabidky-po-zaplaceni.js).
  zakazky_z_nabidky: false,
  // Adresa zakázek v účtu pletařky pro tlačítko v e-mailech (migrace 106,
  // src/pletarky-zadani.js). Prázdná = e-maily bez tlačítka.
  pletarky_odkaz: '',
  // Práce pletařek (migrace 110), jen u e-shopu s výrobními kroky: přirážka
  // k ceně práce v procentech, zakázek bez IČO za 12 měsíců, adresa podmínek
  // spolupráce (prázdná = závazná potvrzení neodcházejí), adresa PDF k nabídce
  // na míru a podací štítek v e-mailu pletařce.
  prirazka_prace: 0,
  zakazek_bez_ico: 2,
  podminky_odkaz: '',
  nabidka_priloha: '',
  stitek_v_emailu: true,
  // Odměny pletařkám (migrace 117), jen u e-shopu s výrobními kroky: adresa
  // Peněženky v účtu na webu (prázdná = e-maily o ní nemluví, výzva k údajům
  // ani připomínky odměn neodcházejí), e-mail pro jejich faktury (prázdný =
  // adresa pro odpovědi e-shopu) a zkratky z POHODY pro doklady o odměně.
  penezenka_odkaz: '',
  faktury_email: '',
  odmeny_predkontace: '',
  odmeny_cleneni_dph: '',
});

// Sloupce vyjmenované: připravený dotaz se SELECT * by po přidání sloupce
// migrací za běhu skončil chybou „cached plan must not change result type“
// a uvnitř transakce (založení poptávky) by ho postgres.js nezopakoval.
export async function nastaveniPoptavek(sql, shopId) {
  if (!shopId) return { ...VYCHOZI_NASTAVENI };
  const [radek] = await sql`
    SELECT shop_id, vyrobni_kroky, uchovani_mesicu, formular_aktivni, formular_klic,
           povolene_domeny, email_upozorneni, vyrizuje, pletarky_automaticky, zakazky_z_nabidky,
           pletarky_odkaz, prirazka_prace, zakazek_bez_ico, podminky_odkaz, nabidka_priloha,
           stitek_v_emailu, penezenka_odkaz, faktury_email, odmeny_predkontace, odmeny_cleneni_dph,
           modified_at
      FROM shop_poptavky WHERE shop_id = ${shopId}
  `;
  return radek ? { ...VYCHOZI_NASTAVENI, ...radek } : { ...VYCHOZI_NASTAVENI, shop_id: shopId };
}

// ── Kdo poptávky vidí a vyřizuje ───────────────────────────────
//
// Rozhodnutí majitele 5. 12. 2026: poptávku vyřizuje člověk přiřazený
// k systému, ze kterého přišla (shop_poptavky.vyrizuje, Nastavení → Eshopy
// → Poptávky), jeden na systém. S právem Přijaté poptávky vidí každý poptávky
// svých systémů a ty, které vyřizuje; všechny jen s podprávem Všechny systémy
// (jednatel, src/access.js). Platí všude, kudy poptávka vyjde ven: seznam,
// detail a jeho akce, hledání, CRM, přílohy, odkaz z objednávky i push.

export const PRAVO_POPTAVKY = 'ucetnictvi.poptavky';
export const PRAVO_VSECHNY_SYSTEMY = 'ucetnictvi.poptavky-vse';

/** Vidí uživatel poptávky všech systémů? Podpráva platí jen spolu s právem Přijaté poptávky. */
export function vidiVsechnyPoptavky(user) {
  return isAllowed(user, PRAVO_VSECHNY_SYSTEMY);
}

/**
 * Vidí všechny poptávky bez jakéhokoli omezení: Všechny systémy a zároveň
 * ne jen vybrané e-shopy (src/rozsah-eshopu.js). Jen pro zkratky, které
 * kontrolu jednotlivé poptávky přeskakují.
 */
export function vidiPoptavkyBezOmezeni(user) {
  return vidiVsechnyPoptavky(user) && !jeOmezeny(user);
}

/**
 * Podmínka viditelnosti nad aliasem p. Kdo vidí všechny systémy, dostane
 * TRUE; ostatní poptávky, které vyřizují, a poptávky systémů, ke kterým
 * jsou přiřazení. Poptávka bez e-shopu a bez vyřizujícího se nerovná ničemu.
 */
export function rozsahPoptavek(sql, user) {
  // Rozsah e-shopů (src/rozsah-eshopu.js) platí navíc v obou větvích: omezený
  // s Všemi systémy vidí všechny poptávky svých e-shopů, ne cizích, a nikdy
  // poptávku bez e-shopu. Bez omezení je to TRUE.
  if (vidiVsechnyPoptavky(user)) return vRozsahu(sql, user, sql`p.shop_id`);
  const uid = Number.isInteger(user?.id) ? user.id : null;
  const svoje = sql`(p.vyrizuje = ${uid}::int
              OR p.shop_id IN (SELECT sp.shop_id FROM shop_poptavky sp WHERE sp.vyrizuje = ${uid}::int))`;
  return jeOmezeny(user) ? sql`(${vRozsahu(sql, user, sql`p.shop_id`)} AND ${svoje})` : svoje;
}

/** Smí uživatel poptávku vidět? Neexistující poptávka = false. */
export async function poptavkaViditelna(sql, user, id) {
  const [r] = await sql`SELECT 1 FROM poptavky p WHERE p.id = ${String(id)} AND ${rozsahPoptavek(sql, user)}`;
  return Boolean(r);
}

/**
 * Lidé, kterým jde poptávku nebo systém přidělit: aktivní s právem Přijaté
 * poptávky a k tomu ten, kdo ji má teď (i neaktivní nebo bez práva, jinak by ho
 * výběr potichu přepsal; `muzeVyrizovat: false` mu ve výběru přidá
 * vysvětlení). Podle příjmení.
 */
export async function lideProPoptavky(sql, soucasnyId = null) {
  const lide = await sql`
    SELECT u.id, u.public_id, u.first_name, u.last_name, u.email, u.is_active, u.is_admin,
           COALESCE((SELECT jsonb_object_agg(a.access_key, a.allowed)
                       FROM user_access a WHERE a.user_id = u.id), '{}'::jsonb) AS access
      FROM users u
     WHERE u.is_active OR u.id = ${soucasnyId}::int
     ORDER BY u.last_name, u.first_name, u.id
  `;
  return lide
    .map(u => ({ ...u, muzeVyrizovat: Boolean(u.is_active && isAllowed(u, PRAVO_POPTAVKY)) }))
    .filter(u => u.id === soucasnyId || u.muzeVyrizovat);
}

/** Jméno člověka do historie a hlášek; bez člověka „nikdo“. */
export function jmenoVyrizujiciho(u) {
  if (!u) return 'nikdo';
  return [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.email || 'neznámý uživatel';
}

/**
 * Jmenný prostor advisory zámku „člověk systému“ (52_001 vyřízení objednávky,
 * 52_002 opakované odeslání poptávky), druhý klíč je id e-shopu. Založení
 * poptávky ho drží sdíleně, uložení nastavení Poptávek výhradně.
 */
export const ZAMEK_SYSTEMU_POPTAVEK = 52_003;

/**
 * Kdo vyřizuje poptávky systému: přiřazený člověk, ale jen aktivní a s právem
 * Přijaté poptávky (jinak by poptávku dostal někdo, kdo ji neotevře). Null = nikdo,
 * poptávky systému pak hlídá ten, kdo vidí všechny systémy.
 *
 * `zamknout` (v transakci založení poptávky) drží sdílený zámek systému do
 * commitu: výměna člověka v nastavení (výhradní zámek téhož systému) počká,
 * až poptávka vznikne, a převede i ji; nebo poptávka počká na výměnu
 * a dostane nového. Zámek nestojí na řádku nastavení, takže platí i pro
 * systém, který ho ještě nemá (první uložení záložky Poptávky).
 */
export async function vyrizujiciSystemu(sql, shopId, { zamknout = false } = {}) {
  if (!shopId) return null;
  if (zamknout) await sql`SELECT pg_advisory_xact_lock_shared(${ZAMEK_SYSTEMU_POPTAVEK}::int, ${shopId}::int)`;
  const [sp] = await sql`SELECT vyrizuje FROM shop_poptavky WHERE shop_id = ${shopId}`;
  if (!sp?.vyrizuje) return null;
  const [u] = await sql`
    SELECT u.id, u.is_admin,
           COALESCE((SELECT jsonb_object_agg(a.access_key, a.allowed)
                       FROM user_access a WHERE a.user_id = u.id), '{}'::jsonb) AS access
      FROM users u
     WHERE u.id = ${sp.vyrizuje} AND u.is_active
  `;
  return u && isAllowed(u, PRAVO_POPTAVKY) ? u.id : null;
}

/**
 * Výměna člověka systému (v transakci uložení nastavení): jeho poptávky
 * systému a ty, které nikdo nevyřizuje, převezme nový. Bez nového zůstanou
 * nepřiřazené a vidí je jen ten, kdo vidí všechny systémy. Převádí se
 * i uzavřené: původní člověk k nim tím ztratí přístup. Každá převedená
 * poptávka dostane záznam do historie. Vrací počet převedených.
 */
export async function prevedPoptavkySystemu(tx, { shopId, z = null, na = null, uzivatelId = null }) {
  if (z === na) return 0;
  const lide = await tx`SELECT id, first_name, last_name, email FROM users WHERE id = ANY(${[z, na].filter(Boolean)}::int[])`;
  const jmeno = (id) => jmenoVyrizujiciho(lide.find(u => u.id === id));
  const prevedene = await tx`
    WITH puvodni AS (
      SELECT id, vyrizuje FROM poptavky
       WHERE shop_id = ${shopId}
         AND (vyrizuje IS NULL OR vyrizuje = ${z}::int)
         AND vyrizuje IS DISTINCT FROM ${na}::int
       FOR UPDATE
    )
    UPDATE poptavky p SET vyrizuje = ${na}::int, modified_by = ${uzivatelId}, modified_at = NOW()
      FROM puvodni WHERE p.id = puvodni.id
    RETURNING p.id, puvodni.vyrizuje AS predtim
  `;
  for (const r of prevedene) {
    await zapisUdalost(tx, r.id, 'vyrizuje', `Vyřizuje: ${jmeno(r.predtim)} → ${jmeno(na)} (změna v nastavení systému)`,
      { z: r.predtim, na }, uzivatelId);
  }
  return prevedene.length;
}

/** Nejvýš tolik povolených domén veřejného formuláře. */
export const MAX_DOMEN = 20;

/**
 * Povolené domény veřejného formuláře z textu formuláře nastavení (jedna na
 * řádek; čárka a mezera oddělí taky) na přesné originy, jak je posílá
 * prohlížeč: „https://isvana.seil.cz/en/“ → „https://isvana.seil.cz“.
 * Jen http(s) se schématem (http a https jsou dva různé originy), bez
 * opakování, nejvýš MAX_DOMEN. Neplatný řádek → null, nic se neuloží.
 */
export function normalizujDomeny(vstup) {
  const casti = String(Array.isArray(vstup) ? vstup.join('\n') : vstup ?? '').split(/[\s,]+/).filter(Boolean);
  const domeny = [];
  for (const cast of casti) {
    if (!/^https?:\/\/[^/]/i.test(cast)) return null;
    let origin;
    try { origin = new URL(cast).origin; } catch { return null; }
    if (!origin || origin === 'null') return null;
    if (!domeny.includes(origin)) domeny.push(origin);
  }
  return domeny.length > MAX_DOMEN ? null : domeny;
}

/** Nejvýš tolik znaků odkazu do účtu pletařky. */
export const MAX_ODKAZ_PLETAREK = 300;

/** Doména adresy webu bez www, nebo '' (prázdná nebo neplatná adresa). */
const domenaWebu = (adresa) => {
  try { return new URL(adresa).hostname.replace(/^www\./, ''); } catch { return ''; }
};

/**
 * Adresa na webu e-shopu jako URL, jinak null: https:// bez hesla, s doménou
 * jako `web` (shops.url), na www nezáleží; bez `web` se doména neporovnává.
 * Mimo produkci projde i http:// na tenhle počítač, aby šel vyzkoušet místní web.
 */
export function adresaNaWebu(adresa, { produkce = process.env.NODE_ENV === 'production', web = '' } = {}) {
  let u;
  try { u = new URL(adresa); } catch { return null; }
  if (u.username || u.password) return null;
  const mistni = !produkce && ['http:', 'https:'].includes(u.protocol) && ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !mistni) return null;
  const domena = domenaWebu(web);
  return !domena || mistni || domenaWebu(u) === domena ? u : null;
}

/**
 * Odkaz do účtu pletařky z formuláře nastavení (pletarky_odkaz, tlačítko
 * v e-mailech pletařkám): prázdný, nebo adresa stránky (s cestou) na webu
 * e-shopu (adresaNaWebu) bez dotazu a kotvy; lomítko na konci se odřízne.
 * Na cizí doméně neprojde: s překlepem by tlačítko vedlo na cizí web.
 * Neplatný → null, nic se neuloží.
 */
export function normalizujOdkazPletarek(vstup, { produkce, web } = {}) {
  const text = String(Array.isArray(vstup) ? vstup[0] : vstup ?? '').trim();
  if (!text) return '';
  if (!/^https?:\/\/[^/]/i.test(text) || /[\s?#]/.test(text)) return null;
  const u = adresaNaWebu(text, { produkce, web });
  if (!u) return null;
  const odkaz = (u.origin + u.pathname).replace(/\/+$/, '');
  return odkaz === u.origin || odkaz.length > MAX_ODKAZ_PLETAREK ? null : odkaz;
}

// ── Data ───────────────────────────────────────────────────────

/**
 * „2026-12-04“ + 12 měsíců → „2027-12-04“; 31. 1. + 1 → 28. 2. (poslední den
 * měsíce). Bere řetězec i hodnotu sloupce DATE; neplatné datum dá null.
 */
export function pridejMesice(datum, mesicu) {
  const den = jenDatum(datum);
  if (!den) return null;
  const [r, m, d] = den.split('-').map(Number);
  const prvni = new Date(Date.UTC(r, m - 1 + Number(mesicu), 1));
  const posledni = new Date(Date.UTC(prvni.getUTCFullYear(), prvni.getUTCMonth() + 1, 0)).getUTCDate();
  prvni.setUTCDate(Math.min(d, posledni));
  return prvni.toISOString().slice(0, 10);
}

/**
 * Nová lhůta po další zprávě zákazníkovi (odeslaná nabídka): rok od poslední
 * zprávy, ale nikdy kratší než dosavadní. Poptávka s objednávkou (NULL) se
 * řídí objednávkou a zůstane bez lhůty.
 */
export function smazatPoPoZprave(dosavadni, dnes, mesicu) {
  if (dosavadni === null) return null;
  const nova = pridejMesice(dnes, mesicu);
  const stara = jenDatum(dosavadni);
  return stara && stara > nova ? stara : nova;
}

// ── Čištění vstupu ─────────────────────────────────────────────

export const LIMITY = Object.freeze({
  jmeno: 200, email: 254, telefon: 50, firma: 200, ico: 20, typ: 100, nazev: 300,
  zprava: 10_000, zdrojUrl: 2000, souhlasText: 2000,
  udaju: 50, klic: 100, popisek: 200, hodnota: 5000,
  polozek: 200, polozkaNazev: 300, sku: 100, polozkaPoznamka: 500,
  pocet: 100_000, cena: 10_000_000,
});

// Řídicí znaky a obracení směru textu pryč; uvozovky a < > zůstávají (šablony escapují).
const RIDICI = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F‪-‮⁦-⁩]/g;

/** Jeden řádek: bez řídicích znaků, zalomení na mezeru, oříznutý. */
export function radek(hodnota) {
  const s = Array.isArray(hodnota) ? hodnota[0] : hodnota;
  return String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(RIDICI, '').trim();
}

/** Víc řádků: \r\n → \n, bez řídicích znaků, okraje oříznuté. */
export function text(hodnota) {
  const s = Array.isArray(hodnota) ? hodnota[0] : hodnota;
  return String(s ?? '').replace(/\r\n?/g, '\n').replace(RIDICI, '').trim();
}

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

export function platnyEmail(email) {
  return EMAIL.test(email) && email.length <= LIMITY.email;
}

/** Jen http(s) adresa, jinak ''. Odkaz se na detailu vykreslí jako <a href>. */
export function bezpecnaUrl(hodnota) {
  const s = radek(hodnota);
  if (!s) return '';
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString().slice(0, LIMITY.zdrojUrl) : '';
  } catch {
    return '';
  }
}

/** Typ souboru podle prvních bajtů – přípona ani hlavička odesílatele se nečtou. */
export function typSouboru(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

/**
 * Vstup od odesílatele na data pro zalozPoptavku().
 *
 * Přísný režim (ruční formulář) chyby vrací v `chyby` (pole → kód). Mírný
 * režim (API e-shopu) poptávku neodmítá kvůli maličkostem: delší text
 * zkrátí, nadbytečné řádky přesune do údajů, neplatný e-mail nebo IČO
 * odloží do údajů – a všechno to vrátí v `upozorneni`. Odmítnout jde jen
 * poptávka, na kterou se nedá odpovědět (bez e-mailu i telefonu).
 */
export function normalizujPoptavku(vstup = {}, { mirne = false } = {}) {
  const upozorneni = [];
  const chyby = {};
  const udaje = [];

  const omez = (pole, hodnota, limit, popis) => {
    if (hodnota.length <= limit) return hodnota;
    if (!mirne) { chyby[pole] = 'dlouhe'; return hodnota; }
    upozorneni.push(`Pole „${popis}“ bylo delší než ${limit} znaků a je zkrácené.`);
    return hodnota.slice(0, limit);
  };

  const jmeno = omez('jmeno', radek(vstup.jmeno), LIMITY.jmeno, 'Jméno');
  const firma = omez('firma', radek(vstup.firma), LIMITY.firma, 'Firma');
  const telefon = omez('telefon', radek(vstup.telefon), LIMITY.telefon, 'Telefon');
  const typ = omez('typ', radek(vstup.typ), LIMITY.typ, 'Typ');
  const zprava = omez('zprava', text(vstup.zprava), LIMITY.zprava, 'Zpráva');

  let email = radek(vstup.email);
  if (email && !platnyEmail(email)) {
    if (!mirne) chyby.email = 'email';
    else {
      upozorneni.push('E-mail nemá platný tvar, je uložený jen v údajích.');
      udaje.push({ klic: 'email_neplatny', popisek: 'E-mail (neplatný tvar)', hodnota: email.slice(0, LIMITY.hodnota) });
    }
    email = mirne ? '' : email;
  }

  let ico = radek(vstup.ico);
  if (ico) {
    const platne = normalizujIco(ico);
    if (platne) ico = platne;
    else if (!mirne) chyby.ico = 'ico';
    else {
      upozorneni.push('IČO neprošlo kontrolou, je uložené jen v údajích.');
      udaje.push({ klic: 'ico_neplatne', popisek: 'IČO (neprošlo kontrolou)', hodnota: ico.slice(0, LIMITY.hodnota) });
      ico = '';
    }
  }

  const jazyk = /^[a-z]{2}$/.test(radek(vstup.jazyk).toLowerCase()) ? radek(vstup.jazyk).toLowerCase() : 'cs';

  const zdrojUrlVstup = radek(vstup.zdrojUrl);
  const zdrojUrl = bezpecnaUrl(zdrojUrlVstup);
  if (zdrojUrlVstup && !zdrojUrl) upozorneni.push('Adresa, odkud poptávka přišla, není http(s) a neuložila se.');

  // Údaje formuláře v pořadí odesílatele, prázdné pryč.
  const vstupniUdaje = Array.isArray(vstup.udaje) ? vstup.udaje : [];
  const platneUdaje = [];
  for (const u of vstupniUdaje) {
    if (!u || typeof u !== 'object') continue;
    const hodnota = text(u.hodnota).slice(0, LIMITY.hodnota);
    if (!hodnota) continue;
    platneUdaje.push({
      klic: radek(u.klic).slice(0, LIMITY.klic),
      popisek: (radek(u.popisek) || radek(u.klic) || 'Údaj').slice(0, LIMITY.popisek),
      hodnota,
    });
  }
  if (platneUdaje.length > LIMITY.udaju) {
    const zbytek = platneUdaje.splice(LIMITY.udaju - 1);
    platneUdaje.push({
      klic: 'dalsi_udaje', popisek: 'Další údaje',
      hodnota: zbytek.map(u => `${u.popisek}: ${u.hodnota}`).join('\n').slice(0, LIMITY.hodnota),
    });
    upozorneni.push(`Údajů bylo víc než ${LIMITY.udaju}, zbytek je spojený do jednoho.`);
  }

  // Řádky (košík u Dílny, nabídka u ruční poptávky).
  const polozky = [];
  const navic = [];
  const vstupniPolozky = Array.isArray(vstup.polozky) ? vstup.polozky : [];
  for (const p of vstupniPolozky) {
    const nazev = radek(p?.nazev).slice(0, LIMITY.polozkaNazev);
    const pocet = Number(p?.pocet);
    const cena = Number(p?.cenaZaKus ?? 0);
    if (!nazev || !Number.isInteger(pocet) || pocet < 1 || pocet > LIMITY.pocet
        || !Number.isFinite(cena) || Math.abs(cena) > LIMITY.cena) {
      if (!mirne) { chyby.polozky = 'polozky'; continue; }
      upozorneni.push(`Řádek „${nazev || '?'}“ nemá platný název, počet nebo cenu a vynechal se.`);
      continue;
    }
    const polozka = {
      sku: radek(p.sku).slice(0, LIMITY.sku),
      nazev, pocet,
      cenaZaKus: Math.round(cena),
      poznamka: radek(p.poznamka).slice(0, LIMITY.polozkaPoznamka),
    };
    if (polozky.length < LIMITY.polozek) polozky.push(polozka);
    else navic.push(polozka);
  }
  if (navic.length) {
    platneUdaje.push({
      klic: 'dalsi_polozky', popisek: 'Další položky',
      hodnota: navic.map(p => `${p.pocet}× ${p.nazev}${p.sku ? ` (${p.sku})` : ''} à ${p.cenaZaKus} Kč`).join('\n').slice(0, LIMITY.hodnota),
    });
    upozorneni.push(`Řádků bylo víc než ${LIMITY.polozek}, zbylých ${navic.length} je v údajích.`);
  }

  const souhlasText = text(vstup.souhlasText).slice(0, LIMITY.souhlasText);
  const souhlasCas = vstup.souhlasAt ? new Date(vstup.souhlasAt) : null;
  const souhlasAt = souhlasCas && !Number.isNaN(souhlasCas.getTime()) ? souhlasCas : null;

  if (!email && !telefon) chyby.kontakt = 'kontakt';
  if (!mirne && !jmeno && !firma) chyby.jmeno = 'jmeno';

  const kdo = jmeno || firma || email || telefon;
  const nazev = omez('nazev', radek(vstup.nazev), LIMITY.nazev, 'Název') || `${typ || 'Poptávka'}: ${kdo}`.slice(0, LIMITY.nazev);

  return {
    data: {
      typ, nazev, jmeno, email, telefon, firma, ico, jazyk, zprava,
      udaje: [...platneUdaje, ...udaje],
      zdrojUrl, souhlasText, souhlasAt, polozky,
    },
    upozorneni,
    chyby,
  };
}

// ── Vstup z API e-shopu ────────────────────────────────────────

/** Přílohy z API: nejvýš tři, dohromady do 5 MB (Dílna posílá jednu předlohu do 5 MB). */
export const API_PRILOHY = Object.freeze({ pocet: 3, celkem: 5 * 1024 * 1024 });
const EXTERNI_ID = /^[\w.:-]{1,100}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Jen řetězec nebo číslo; objekt by se jinak uložil jako „[object Object]“. */
const hodnotaApi = (v) => (typeof v === 'string' || typeof v === 'number' ? v : '');
const objektApi = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/**
 * Tělo POST /api/eshop/poptavky (kontrakt v docs/api.md) na data pro
 * zalozPoptavku(). Mírný režim: přílohu navíc, vadnou nebo nad součet
 * velikostí vynechá s upozorněním, typ pozná podle prvních bajtů (JPEG, PNG,
 * WebP, PDF) a soubor uloží beze změny. Odmítne jen poptávku, na kterou se
 * nedá odpovědět (bez e-mailu i telefonu).
 *
 * `predlohaPletarkam` (jen true; cokoli jiného i chybějící = false): poptávka
 * odeslaná s novým textem formuláře a zásad, předlohu smí dostat všechny
 * oslovené pletařky (src/pletarky-rozeslani.js). Jde dál v `data`.
 *
 * Vrací { data, prilohy, upozorneni, externiId }, nebo { chyba: { error, pole } }.
 */
export function poptavkaZApi(telo) {
  const b = objektApi(telo);
  const z = objektApi(b.zakaznik);
  const souhlas = objektApi(b.souhlas);
  const { data, upozorneni, chyby } = normalizujPoptavku({
    jmeno: hodnotaApi(z.jmeno), email: hodnotaApi(z.email), telefon: hodnotaApi(z.telefon),
    firma: hodnotaApi(z.firma), ico: hodnotaApi(z.ico),
    typ: hodnotaApi(b.typ), nazev: hodnotaApi(b.nazev), zprava: hodnotaApi(b.zprava), jazyk: hodnotaApi(b.jazyk),
    udaje: b.udaje, polozky: b.polozky, zdrojUrl: hodnotaApi(b.zdrojUrl),
    souhlasText: hodnotaApi(souhlas.text), souhlasAt: hodnotaApi(souhlas.cas),
  }, { mirne: true });
  if (chyby.kontakt) {
    return { chyba: { error: 'Poptávka nemá platný e-mail ani telefon, není kam odpovědět.', pole: ['zakaznik.email', 'zakaznik.telefon'] } };
  }

  let externiId = null;
  const klic = typeof b.externiId === 'string' ? b.externiId.trim() : '';
  if (EXTERNI_ID.test(klic)) externiId = klic;
  else if (b.externiId !== undefined && b.externiId !== null && b.externiId !== '') {
    upozorneni.push('externiId nemá platný tvar (nejvýš 100 znaků: písmena, číslice, . _ : -), opakované odeslání téže poptávky se nepozná.');
  }

  const prilohy = [];
  let celkem = 0;
  const vstupni = Array.isArray(b.prilohy) ? b.prilohy : [];
  for (const [i, puvodni] of vstupni.entries()) {
    const p = objektApi(puvodni);
    const nazev = (radek(hodnotaApi(p.puvodniNazev)) || radek(hodnotaApi(p.nazev))).slice(0, 255) || `priloha-${i + 1}`;
    if (prilohy.length >= API_PRILOHY.pocet) {
      upozorneni.push(`Příloh bylo víc než ${API_PRILOHY.pocet}, „${nazev}“ se neuložila.`);
      continue;
    }
    const obsah = typeof p.obsahBase64 === 'string' ? p.obsahBase64.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '') : '';
    const buf = obsah && BASE64.test(obsah) ? Buffer.from(obsah, 'base64') : null;
    if (!buf?.length) {
      upozorneni.push(`Příloha „${nazev}“ nemá obsah v base64 a neuložila se.`);
      continue;
    }
    const mime = typSouboru(buf);
    if (!mime) {
      upozorneni.push(`Příloha „${nazev}“ není JPEG, PNG, WebP ani PDF a neuložila se.`);
      continue;
    }
    if (celkem + buf.length > API_PRILOHY.celkem) {
      upozorneni.push(`Přílohy dohromady přesáhly 5 MB, „${nazev}“ se neuložila.`);
      continue;
    }
    celkem += buf.length;
    prilohy.push({ buf, mime, originalName: nazev, category: 'predloha', bezeZmeny: true });
  }

  return { data: { ...data, predlohaPletarkam: b.predlohaPletarkam === true }, prilohy, upozorneni, externiId };
}

// ── Vstup z veřejného formuláře ────────────────────────────────

// Pole, která formulář statické stránky zná jménem; ostatní (bez „_“ na
// začátku) jdou do údajů poptávky, jak je zákazník vyplnil.
const POLE_FORMULARE = new Set(['jmeno', 'email', 'telefon', 'firma', 'ico', 'zprava', 'typ', 'jazyk',
  'souhlas', 'souhlas_text', 'externi_id', 'web']);
const KLIC_UDAJE = /^[A-Za-z][\w-]{0,49}$/;

/**
 * Pole formuláře (application/x-www-form-urlencoded, POST /api/formular/:klic)
 * na data pro zalozPoptavku(). Přísně: zákazník na stránce chybu opraví, proto
 * se nic tiše nezkracuje. Povinný je platný e-mail a souhlas (jakákoli
 * neprázdná hodnota: česká stránka posílá „ano“, anglická „yes“), jméno ne.
 * Každé pole se zúží na jeden řetězec. Odkud poptávka přišla, dosadí volající
 * z ověřeného originu, z formuláře se to nečte.
 *
 * Vrací { data, externiId, upozorneni }, nebo { pole: [názvy vadných polí] }.
 */
export function poptavkaZFormulare(telo) {
  const b = objektApi(telo);
  const udaje = [];
  for (const [klic, hodnota] of Object.entries(b)) {
    if (POLE_FORMULARE.has(klic) || klic.startsWith('_') || !KLIC_UDAJE.test(klic)) continue;
    udaje.push({ klic, popisek: (klic.charAt(0).toUpperCase() + klic.slice(1)).replace(/[_-]+/g, ' '), hodnota });
  }

  // Název v seznamu: model (Isvana) řekne víc než typ, který je u formuláře pořád stejný.
  const model = radek(b.model);
  const kdo = radek(b.jmeno) || radek(b.firma) || radek(b.email);
  const { data, upozorneni, chyby } = normalizujPoptavku({
    jmeno: b.jmeno, email: b.email, telefon: b.telefon, firma: b.firma, ico: b.ico,
    typ: b.typ, zprava: b.zprava, jazyk: b.jazyk, udaje,
    nazev: model && kdo ? `${model}: ${kdo}`.slice(0, LIMITY.nazev) : '',
    souhlasText: b.souhlas_text,
  });
  // Jméno ani telefon formulář nevyžaduje (jen e-mail); příliš dlouhé jméno ale zůstává chybou.
  if (chyby.jmeno === 'jmeno') delete chyby.jmeno;
  delete chyby.kontakt;
  if (!data.email && !chyby.email) chyby.email = 'email';
  const souhlas = radek(b.souhlas);
  if (!souhlas) chyby.souhlas = 'souhlas';
  const pole = Object.keys(chyby);
  if (pole.length) return { pole };

  const klic = radek(b.externi_id);
  return {
    data: { ...data, souhlasAt: new Date(), zdrojUrl: '' },
    externiId: EXTERNI_ID.test(klic) ? klic : null,
    upozorneni,
  };
}

// ── Upozornění ─────────────────────────────────────────────────

/**
 * Komu jde push o nové poptávce systému: `vyber` pro sendPushOpravnenym
 * (řádek s id, is_admin, access). Člověk systému, když nějaký je; jinak
 * a u poptávky bez e-shopu ti, kdo vidí všechny systémy. Nezáleží na tom,
 * jestli má člověk systému zařízení nebo push vypnutý: jednatel je jen
 * záloha pro systém bez člověka (rozhodnutí majitele 5. 12. 2026).
 */
export async function vyberPrijemcuPoptavky(sql, shopId) {
  const vyrizujici = await vyrizujiciSystemu(sql, shopId);
  // Kdo vidí všechny systémy, ale je omezený na e-shopy, dostane jen poptávku
  // svého e-shopu (src/rozsah-eshopu.js); člověk systému ji vidí vždy.
  const zalozni = u => vidiVsechnyPoptavky(u) && vidiEshop(u, shopId);
  return { vyrizujici, vyber: vyrizujici ? (u => u.id === vyrizujici) : zalozni };
}

/**
 * Push o nové poptávce se zapnutým typem (Můj profil → Notifikace) člověku
 * přiřazenému k systému. Když systém nikoho nemá a u poptávky bez e-shopu
 * dostanou push ti, kdo vidí všechny systémy (jednatel). Autor ruční
 * poptávky ho nedostane. Volající na něj nečeká, výsledek jde jen do logu
 * (bez jména zákazníka); vrácený promise je pro testy.
 *
 * `shopId` je povinný (null = poptávka bez e-shopu): bez něj by push potichu
 * dostal jednatel místo člověka systému, proto se pak neodešle nikomu.
 */
export function pushNovaPoptavka(sql, p, { shopId, eshop, kdo, typ, krome = null, log = null }) {
  if (shopId === undefined) {
    log?.error({ poptavka: p.id }, 'Push o nové poptávce: volající nepředal shopId, neodešel');
    return Promise.resolve();
  }
  const payload = {
    title: `Nová poptávka – ${eshop || 'SEIL'}`,
    body: [p.cislo, kdo, typ].filter(Boolean).join(' · '),
    url: `/ucetnictvi/poptavky/${p.id}`,
  };
  return vyberPrijemcuPoptavky(sql, shopId)
    .then(async ({ vyrizujici, vyber }) => {
      // Poptávku zapsal sám vyřizující systému: o ní ví a jednatel ji nepotřebuje.
      if (vyrizujici && vyrizujici === krome) return { odeslano: 1 };
      return sendPushOpravnenym({ pravo: PRAVO_POPTAVKY, pref: 'nova_poptavka', krome, vyber }, payload);
    })
    .then(({ odeslano, selhalo, duvod }) => {
      if (!odeslano) log?.warn({ poptavka: p.id, selhalo, duvod }, 'Push o nové poptávce neodešel');
    })
    .catch(err => log?.error({ err, poptavka: p.id }, 'Push o nové poptávce selhal'));
}

// ── Založení ───────────────────────────────────────────────────

// Jmenný prostor advisory zámku (src/vyrizeni-objednavky.js má 52_001).
const ZAMEK_POPTAVKY = 52_002;

/** Už uložená poptávka podle klíče odesílatele, nebo null. */
async function existujici(sql, { shopId, externiId, airtableId }) {
  if (airtableId) {
    const [p] = await sql`SELECT id, cislo, stav FROM poptavky WHERE airtable_id = ${airtableId}`;
    if (p) return p;
  }
  if (externiId && shopId) {
    const [p] = await sql`SELECT id, cislo, stav FROM poptavky WHERE shop_id = ${shopId} AND externi_id = ${externiId}`;
    if (p) return p;
  }
  return null;
}

/** Kontakt v CRM podle e-mailu (nejstarší se shodnou adresou) a jeho firma. */
export async function kontaktPodleEmailu(sql, email) {
  if (!email) return { contactId: null, companyId: null };
  const [c] = await sql`
    SELECT id, company_id FROM crm_contacts
     WHERE LOWER(email) = LOWER(${email})
     ORDER BY created_at, id LIMIT 1
  `;
  return { contactId: c?.id ?? null, companyId: c?.company_id ?? null };
}

async function smazSoubory(ulozene) {
  for (const f of ulozene) await deleteAttachment(f.filename).catch(() => {});
}

/**
 * Založí poptávku i s řádky, přílohami a první událostí historie.
 *
 * data: výstup normalizujPoptavku() doplněný o shopId, zdroj, externiId,
 *       prijatoAt, udalost (text první události) a predlohaPletarkam (API
 *       e-shopu, viz poptavkaZApi). airtableId, stav, smazatPo, zhotovitel,
 *       nabidkaPlatiDo a poznamkaObsluhy plnil jen import z Airtable.
 * prilohy: [{ buf, mime, originalName, category, airtableId, bezeZmeny }]
 *          bezeZmeny: soubor z API e-shopu se uloží, jak přišel (typ je ověřený
 *          podle prvních bajtů); ruční nahrání se zmenšuje jako doklady.
 *
 * nahradniVyrizujici: kdo poptávku vyřizuje, když systém nikoho přiřazeného
 *          nemá (ruční zápis: autor, ať o poptávku nepřijde). Jinak ji dostane
 *          člověk systému (vyrizujiciSystemu), bez něj nikdo.
 *
 * Rozeslání pletařkám (migrace 066): poptávka z API e-shopu s výrobními
 * kroky (Dílna) dostane v téže transakci řádek poptavky_rozeslani, ne až po
 * odpovědi (dodatečný zápis by se při pádu ztratil). rozeslat = přepínač
 * e-shopu pletarky_automaticky, predloha_pletarkam = příznak z těla.
 * Převzaté z Airtable (airtableId) a ruční ho nedostanou, ty se rozesílají
 * jen tlačítkem na kartě poptávky.
 *
 * Vrací { id, cislo, stav, nova, rozeslat }. nova: false = poptávka s tímtéž
 * klíčem už byla uložená a vrací se ta (bez nového čísla, bez nových souborů,
 * bez rozeslat). rozeslat: true = nová poptávka, kterou má rozeslat automatika.
 */
export async function zalozPoptavku(sql, data, { prilohy = [], uzivatelId = null, nahradniVyrizujici = null, upozorneni = [], log = null } = {}) {
  // 1) Opakované odeslání se pozná ještě před zápisem souborů.
  const drive = await existujici(sql, data);
  if (drive) return { ...drive, nova: false };

  // 2) Soubory na disk. Jméno má náhodnou část: časové razítko samo by šlo
  //    uhodnout, i když soubor vydává jen /doklady/priloha s kontrolou práva.
  const ulozene = [];
  try {
    for (const p of prilohy) {
      const saved = await saveAttachment(p.buf, p.mime, `poptavka-${randomBytes(8).toString('hex')}`, { log, archive: p.bezeZmeny === true });
      ulozene.push({
        ...saved,
        sha: createHash('sha256').update(p.buf).digest('hex'),
        originalName: radek(p.originalName).slice(0, 255) || saved.filename,
        category: KATEGORIE_PRILOH_POPTAVKY[p.category] ? p.category : 'predloha',
        airtableId: p.airtableId ?? null,
      });
    }

    const vysledek = await sql.begin(async tx => {
      // 3) Pod zámkem znovu: dva souběžné pokusy se stejným klíčem projdou bodem 1 oba.
      if (data.externiId || data.airtableId) {
        const klic = data.airtableId ? `at:${data.airtableId}` : `${data.shopId}:${data.externiId}`;
        await tx`SELECT pg_advisory_xact_lock(${ZAMEK_POPTAVKY}, hashtext(${klic}))`;
        const znovu = await existujici(tx, data);
        if (znovu) return { ...znovu, nova: false };
      }

      const nastaveni = await nastaveniPoptavek(tx, data.shopId);
      const vyrizuje = (await vyrizujiciSystemu(tx, data.shopId, { zamknout: true })) ?? nahradniVyrizujici ?? null;
      const prijato = data.prijatoAt ? new Date(data.prijatoAt) : new Date();
      const den = prazskeDatum(prijato);
      const [{ cislo }] = await tx`SELECT dalsi_interni_cislo('POP', ${den}::date) AS cislo`;
      const id = generateId();
      const crm = await kontaktPodleEmailu(tx, data.email);
      const stav = jeStav(data.stav) ? data.stav : 'nova';
      const smazatPo = data.smazatPo !== undefined
        ? jenDatum(data.smazatPo)
        : pridejMesice(den, nastaveni.uchovani_mesicu);

      await tx`
        INSERT INTO poptavky ${tx({
          id, cislo, shop_id: data.shopId ?? null, zdroj: data.zdroj || 'rucne',
          typ: data.typ || '', nazev: data.nazev || '', stav,
          jmeno: data.jmeno || '', email: data.email || '', telefon: data.telefon || '',
          firma: data.firma || '', ico: data.ico || '', jazyk: data.jazyk || 'cs',
          zprava: data.zprava || '', udaje: tx.json(data.udaje || []),
          zdroj_url: data.zdrojUrl || '', souhlas_text: data.souhlasText || '', souhlas_at: data.souhlasAt ?? null,
          crm_contact_id: crm.contactId, crm_company_id: crm.companyId, vyrizuje,
          zhotovitel: data.zhotovitel || '', nabidka_plati_do: jenDatum(data.nabidkaPlatiDo) ?? null,
          poznamka_obsluhy: data.poznamkaObsluhy || '',
          smazat_po: smazatPo, externi_id: data.externiId || null, airtable_id: data.airtableId || null,
          prijato_at: prijato, created_by: uzivatelId, modified_by: uzivatelId,
        })}
      `;

      await zapisRadky(tx, id, data.polozky || []);

      for (const [i, f] of ulozene.entries()) {
        await tx`
          INSERT INTO attachments
            (path, original_name, mime, size, sha256, category, sort_order, poptavka_id, airtable_id, uploaded_by)
          VALUES (${f.filename}, ${f.originalName}, ${f.mime}, ${f.size}, ${f.sha}, ${f.category}, ${i},
                  ${id}, ${f.airtableId}, ${uzivatelId})
        `;
      }

      const proPletarky = data.zdroj === 'eshop' && !data.airtableId && Boolean(nastaveni.vyrobni_kroky);
      const rozeslat = proPletarky && Boolean(nastaveni.pletarky_automaticky);
      if (proPletarky) {
        await tx`
          INSERT INTO poptavky_rozeslani (poptavka_id, rozeslat, predloha_pletarkam)
          VALUES (${id}, ${rozeslat}, ${data.predlohaPletarkam === true})
        `;
      }

      await zapisUdalost(tx, id, 'prijata', data.udalost || 'Poptávka přijata', {}, uzivatelId);
      if (upozorneni.length) await zapisUdalost(tx, id, 'upozorneni', upozorneni.join('\n'), {}, null);
      if (crm.contactId) await zapisUdalost(tx, id, 'kontakt', 'Přiřazeno ke kontaktu v CRM podle e-mailu', { contact_id: crm.contactId }, null);

      return { id, cislo, stav, nova: true, rozeslat };
    });

    if (!vysledek.nova) await smazSoubory(ulozene);
    return vysledek;
  } catch (err) {
    await smazSoubory(ulozene);
    throw err;
  }
}

/** Řádky nabídky poptávky: celé přepsání (DELETE + INSERT) v transakci volajícího. */
export async function zapisRadky(tx, poptavkaId, polozky) {
  await tx`DELETE FROM poptavky_polozky WHERE poptavka_id = ${poptavkaId}`;
  for (const [i, p] of polozky.entries()) {
    await tx`
      INSERT INTO poptavky_polozky (poptavka_id, poradi, sku, nazev, pocet, cena_za_kus, poznamka)
      VALUES (${poptavkaId}, ${i}, ${p.sku || ''}, ${p.nazev}, ${p.pocet}, ${p.cenaZaKus}, ${p.poznamka || ''})
    `;
  }
}

export async function zapisUdalost(sql, poptavkaId, druh, textUdalosti, detail = {}, uzivatelId = null) {
  await sql`
    INSERT INTO poptavky_udalosti (poptavka_id, druh, text, detail, created_by)
    VALUES (${poptavkaId}, ${druh}, ${textUdalosti}, ${sql.json(detail)}, ${uzivatelId})
  `;
}

// ── Seznam a detail ────────────────────────────────────────────

/**
 * Podmínka seznamu bez záložky (záložky mají vlastní počty nad stejným
 * filtrem). Hledá v týchž sloupcích jako skupina Přijaté poptávky v globálním
 * hledání (src/hledani.js). Čte alias p. `uzivatel` je povinný: seznam
 * ukáže jen poptávky, které smí vidět (rozsahPoptavek).
 */
export function podminkaPoptavek(sql, { uzivatel, q = '', shopId = null, zdroj = '', kontakt = '', firma = '' } = {}) {
  if (uzivatel === undefined) throw new Error('podminkaPoptavek: chybí uživatel, seznam by ukázal všechny poptávky');
  const kde = [rozsahPoptavek(sql, uzivatel)];
  if (q) {
    const vzor = `%${q}%`;
    const cislice = q.replace(/\D/g, '');
    const vzorTelefonu = cislice.length >= 3 ? `%${cislice}%` : null;
    kde.push(sql`(p.cislo ILIKE ${vzor} OR p.jmeno ILIKE ${vzor} OR p.email ILIKE ${vzor}
                  OR p.telefon ILIKE ${vzor} OR p.firma ILIKE ${vzor} OR p.nazev ILIKE ${vzor}
                  OR (${vzorTelefonu}::text IS NOT NULL
                      AND regexp_replace(p.telefon, '\\D', '', 'g') LIKE ${vzorTelefonu}))`);
  }
  if (shopId) kde.push(sql`p.shop_id = ${shopId}`);
  if (zdroj) kde.push(sql`p.zdroj = ${zdroj}`);
  if (kontakt) kde.push(sql`p.crm_contact_id = ${kontakt}`);
  if (firma) kde.push(sql`p.crm_company_id = ${firma}`);
  return kde;
}

function podminkaZalozky(sql, zalozka, dnes) {
  switch (zalozka) {
    case 'nove':         return sql`p.stav = 'nova'`;
    case 'rozpracovane': return sql`p.stav = ANY(${ROZPRACOVANE})`;
    case 'uzavrene':     return sql`p.stav = ANY(${UZAVRENE})`;
    case 'ke-smazani':   return sql`p.smazat_po <= ${dnes}::date`;
    default:             return null;
  }
}

function kde(sql, casti) {
  const platne = casti.filter(Boolean);
  return platne.length ? platne.reduce((a, b) => sql`${a} AND ${b}`, sql`WHERE TRUE`) : sql``;
}

/** Počty záložek nad společným filtrem: { nove, rozpracovane, uzavrene, 'ke-smazani', vse }. */
export async function poctyZalozek(sql, filtry, dnes) {
  const [r] = await sql`
    SELECT COUNT(*) FILTER (WHERE p.stav = 'nova')::int                  AS nove,
           COUNT(*) FILTER (WHERE p.stav = ANY(${ROZPRACOVANE}))::int    AS rozpracovane,
           COUNT(*) FILTER (WHERE p.stav = ANY(${UZAVRENE}))::int        AS uzavrene,
           COUNT(*) FILTER (WHERE p.smazat_po <= ${dnes}::date)::int     AS ke_smazani,
           COUNT(*)::int                                                AS vse
      FROM poptavky p
      ${kde(sql, podminkaPoptavek(sql, filtry))}
  `;
  return { nove: r.nove, rozpracovane: r.rozpracovane, uzavrene: r.uzavrene, 'ke-smazani': r.ke_smazani, vse: r.vse };
}

/**
 * Čeká u poptávky (alias p) dotaz pletařky, na který jde z karty odpovědět?
 * Oslovení musí být ve hře (src/pletarky-podminky.js) a e-shop mít výrobní
 * kroky: bez nich detail kartu Pletařky nemá a upozornění by nevedlo nikam.
 */
const cekaDotazPletarky = (sql) => sql`(${cekaDotazSql(sql, sql`p.id`)}
  AND p.shop_id IN (SELECT n.shop_id FROM shop_poptavky n WHERE n.vyrobni_kroky))`;

/**
 * Stránka seznamu. ORDER BY končí id, jinak by stránkování mohlo řádek přeskočit.
 * Fotky hotového kusu se mezi přílohy nepočítají, dokud patří k oslovení: ukazuje je karta pletařky.
 */
export async function poptavkyPrehled(sql, filtry, { zalozka, dnes, limit, offset }) {
  return sql`
    SELECT p.id, p.cislo, p.shop_id, p.zdroj, p.typ, p.nazev, p.stav, p.jmeno, p.email,
           p.telefon, p.firma, p.prijato_at, p.smazat_po, p.shop_order_id,
           (SELECT COUNT(*)::int FROM attachments a WHERE a.poptavka_id = p.id AND a.osloveni_id IS NULL) AS priloh,
           ${cekaDotazPletarky(sql)} AS ceka_dotaz
      FROM poptavky p
      ${kde(sql, [...podminkaPoptavek(sql, filtry), podminkaZalozky(sql, zalozka, dnes)])}
     ORDER BY p.prijato_at DESC, p.id DESC
     LIMIT ${limit} OFFSET ${offset}
  `;
}

/**
 * Poptávky s dotazem pletařky, který čeká na odpověď, od nejstarší: řádek nad
 * seznamem na každé záložce. Jen v rozsahu uživatele, na filtru nezáleží,
 * jinak by dotaz schoval. Vrací [{ id, cislo }].
 */
export async function poptavkySDotazem(sql, uzivatel) {
  return sql`
    SELECT p.id, p.cislo
      FROM poptavky p
     WHERE ${rozsahPoptavek(sql, uzivatel)} AND ${cekaDotazPletarky(sql)}
     ORDER BY p.prijato_at, p.id
  `;
}

/** Počty po e-shopech na dlaždice z poptávek, které uživatel vidí: { celkem: {celkem, nove}, [shopId]: {…} }. */
export async function souhrnyEshopu(sql, uzivatel) {
  const radky = await sql`
    SELECT p.shop_id, COUNT(*)::int AS celkem, COUNT(*) FILTER (WHERE p.stav = 'nova')::int AS nove
      FROM poptavky p WHERE ${rozsahPoptavek(sql, uzivatel)} GROUP BY p.shop_id
  `;
  const souhrny = { celkem: { celkem: 0, nove: 0 } };
  for (const r of radky) {
    souhrny.celkem.celkem += r.celkem;
    souhrny.celkem.nove += r.nove;
    if (r.shop_id !== null) souhrny[r.shop_id] = { celkem: r.celkem, nove: r.nove };
  }
  return souhrny;
}

/**
 * Jedna poptávka se vším, co detail ukazuje. Null, když neexistuje. V `soubory`
 * nejsou fotky hotového kusu, které patří k oslovení (ukazuje je karta
 * pletařky); ty, o jejichž oslovení zrušená registrace připravila, tam jsou.
 */
export async function poptavkaDetail(sql, id) {
  const [poptavka] = await sql`
    SELECT p.*,
           s.name AS eshop_nazev, s.slug AS eshop_slug, s.active AS eshop_aktivni,
           COALESCE(sp.vyrobni_kroky, FALSE) AS vyrobni_kroky,
           COALESCE(sp.uchovani_mesicu, 12) AS uchovani_mesicu,
           c.first_name AS kontakt_jmeno, c.last_name AS kontakt_prijmeni, c.email AS kontakt_email,
           f.name AS crm_firma,
           o.order_number AS objednavka_cislo, o.status AS objednavka_stav,
           v.first_name AS vyrizuje_jmeno, v.last_name AS vyrizuje_prijmeni, v.public_id AS vyrizuje_public_id
      FROM poptavky p
      LEFT JOIN shops s           ON s.id = p.shop_id
      LEFT JOIN shop_poptavky sp  ON sp.shop_id = p.shop_id
      LEFT JOIN crm_contacts c    ON c.id = p.crm_contact_id
      LEFT JOIN crm_companies f   ON f.id = p.crm_company_id
      LEFT JOIN shop_orders o     ON o.id = p.shop_order_id
      LEFT JOIN users v           ON v.id = p.vyrizuje
     WHERE p.id = ${id}
  `;
  if (!poptavka) return null;
  const [polozky, soubory, udalosti] = await Promise.all([
    sql`SELECT id, poradi, sku, nazev, pocet, cena_za_kus, poznamka
          FROM poptavky_polozky WHERE poptavka_id = ${id} ORDER BY poradi, id`,
    sql`SELECT id, path, original_name, mime, size, category, sort_order
          FROM attachments WHERE poptavka_id = ${id} AND osloveni_id IS NULL ORDER BY sort_order, id`,
    sql`SELECT u.id, u.druh, u.text, u.detail, u.created_at,
               k.first_name AS kdo_jmeno, k.last_name AS kdo_prijmeni
          FROM poptavky_udalosti u LEFT JOIN users k ON k.id = u.created_by
         WHERE u.poptavka_id = ${id} ORDER BY u.created_at DESC, u.id DESC`,
  ]);
  return { poptavka, polozky, soubory, udalosti };
}

/** Součet řádků nabídky v celých korunách s DPH. */
export function soucetRadku(polozky) {
  return (polozky || []).reduce((s, p) => s + Number(p.pocet) * Number(p.cena_za_kus ?? p.cenaZaKus ?? 0), 0);
}
