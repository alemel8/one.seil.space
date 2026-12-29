// Pletařky Dílny Vlněnky (CRM → Pletařky) – jádro bez Fastify.
//
// Pletařka = registrovaný účet e-shopu (crm_contact_shops) a k němu profil
// v tabulce pletarky (migrace 065), 1:1 k účtu. Do crm_contacts se kvůli
// pletařkám nic nového nepíše. Stavy jsou jen dva: spolupracuje (výchozí,
// registrovaná pletařka spolupracuje hned) a nespolupracuje (bez slevy
// a poptávek, zákaznický účet zůstává).
//
// Kudy profil vzniká (všechny cesty zakládají účet přes registrujUcetEshopu()
// a profil přes zalozPletarku()):
//   • registrace z formuláře e-shopu   POST /api/eshop/pletarky (registrujPletarku)
//   • ručně obsluhou v CRM → Pletařky  (src/routes/pletarky.js)
//   • import z Airtable                (jednorázově 7. 12. 2026, skript už není)
//
// One SEIL je zdroj pravdy pro pletařky. Hesla, tokeny a potvrzení adres drží
// e-shop; potvrzení adresy pletařky nahlásí sem (potvrdEmail).
//
// Osobní údaje: do logu jen id, nikdy jméno, e-mail ani telefon. Ukázky
// práce mají v názvu souboru náhodnou část (nazevSouboruUkazky) a stahují se
// jen s právem crm.pletarky: celé přes /doklady/priloha (pravidlo
// v src/attachments.js), zmenšené jako náhled na detailu (src/routes/pletarky.js).
//
// Etapa 2 (migrace 066, rozesílání poptávek, src/pletarky-rozeslani.js
// a src/pletarky-zakazky.js) sem přidává oslovení pletařky: počty zakázek
// (poctyZakazek), rozpracovanou zakázku (maAktivniZakazku brání smazání
// profilu) a změnu na Nespolupracuje, která pletařce uzavře otevřená
// oslovení. Pořadí zámků: kód tady zamyká profil pletařky (K) a řádky jejích
// oslovení, nikdy řádek poptávky; události historie k poptávkám píše až po
// commitu (hlavička src/pletarky-rozeslani.js). Dotazy pletařky k zakázkám
// (migrace 106, src/pletarky-otazky.js) mizí s profilem, společná upřesnění
// poptávky, která z nich vznikla, zůstávají. S profilem mizí i práce, které si
// pletařka uložila v účtu (migrace 107, src/pletarky-reference.js). Smlouvy,
// nabídky, odmítnutí a souhlasy té, která odsouhlasila podmínky spolupráce,
// zůstanou v archivu (migrace 109, src/pletarky-archiv.js).

import { randomBytes, createHash } from 'node:crypto';
import { generateId } from './db.js';
import { saveAttachment, deleteAttachment, loadAttachments } from './attachments.js';
import { prazskeDatum, jenDatum } from './prazsky-cas.js';
import { normalizujIco } from './ares.js';
import { escapujLike, normalizujDotaz } from './hledani.js';
import { pridejMesice, radek, text, platnyEmail, typSouboru, zapisUdalost } from './poptavky.js';
import {
  LZE_ODPOVEDET, UZAVRENE, cekaNaDilnuSql, dotazOsloveniSql, novaOdpovedSql, plnyPristupSql, viditelnaSql, zuzenaSql,
} from './pletarky-podminky.js';
import { platnaDohoda, podminkyProApi } from './pletarky-dohoda.js';
import { prevedFotku } from './pletarky-fotky.js';

// ── Číselníky ──────────────────────────────────────────────────

export const PRAVO_PLETARKY = 'crm.pletarky';

/**
 * Co pletařka umí. Kódy a popisky jsou kopie DOVEDNOSTI z e-shopu Dílny
 * (src/content/formulare.ts, `hodnota` a `popisek`); e-shop posílá kódy.
 * Změna číselníku = změna na obou stranách (a u importu mapování popisků).
 */
export const DOVEDNOSTI = Object.freeze([
  ['svetry',    'Svetry'],
  ['cardigany', 'Cardigany'],
  ['cepice',    'Čepice'],
  ['ponozky',   'Ponožky'],
  ['saly',      'Šály a nákrčníky'],
  ['amigurumi', 'Amigurumi'],
  ['detske',    'Dětské oblečení'],
]);

/** Kolik kusů měsíčně zvládne. Kopie KAPACITY z e-shopu Dílny. */
export const KAPACITY = Object.freeze([
  ['1',   '1 kus'],
  ['2-3', '2-3 kusy'],
  ['4+',  '4 a více'],
]);

export const STAVY_PLETAREK = Object.freeze([
  ['spolupracuje',   'Spolupracuje'],
  ['nespolupracuje', 'Nespolupracuje'],
]);

/** Záložky seznamu CRM → Pletařky. */
export const ZALOZKY_PLETAREK = Object.freeze([
  ['nove',           'Nové'],
  ['spolupracuje',   'Spolupracuje'],
  ['nespolupracuje', 'Nespolupracuje'],
  ['ke-smazani',     'Ke smazání'],
  ['vse',            'Všechny'],
]);

/** Odkud profil přišel (sloupec zdroj). */
export const ZDROJE_PLETAREK = Object.freeze([
  ['formular-novy', 'Formulář e-shopu, nový účet'],
  ['formular-ucet', 'Formulář e-shopu z účtu'],
  ['obsluha',       'Založila obsluha'],
  ['import',        'Import z Airtable'],
]);

/** Kategorie příloh pletařky a jejich popisky (prilohy.ejs bere mapu klíč → popisek). */
export const KATEGORIE_PRILOH_PLETARKY = Object.freeze({ ukazka: 'Ukázka práce' });

/** Ukázka práce z e-shopu: jen tyhle obrázky (TYPY_PRILOHY e-shopu), typ podle prvních bajtů. */
export const TYPY_UKAZKY = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);

/**
 * Délky polí. Profil a účet podle PLETARKA v src/content/formulare.ts
 * e-shopu (příjmení nejvýš 100, IČO 8 číslic, firma z ARES 200); ukázka
 * nejvýš 5 MB jako MAX_PRILOHA_B e-shopu.
 */
export const LIMITY_PLETARKY = Object.freeze({
  jmeno: 100, prijmeni: 100, email: 254, telefon: 30,
  region: 100, zkusenost: 100, oSobe: 2000, ico: 8, firmaAres: 200,
  vydejniMistoId: 12, vydejniMisto: 300,
  souhlasText: 2000, poznamkaObsluhy: 10_000, nazevUkazky: 255,
  ukazka: 5 * 1024 * 1024,
});

/**
 * Lhůta uchování profilu: registrace + 2 roky. Jen pletařce, která odsouhlasila
 * podmínky spolupráce, ji souhlas, výběr a dokončení zakázky posunou na dva roky
 * od té chvíle (prodluzLhutu); ostatním zásady slíbily dva roky od registrace.
 */
export const LHUTA_MESICU = 24;

/** Záložka Nové a filtr „Nové s nákupem“: registrace za posledních tolik dní. */
export const NOVE_DNI = 30;

/** Sloupec Nákupy se slevou: objednávky s řádkem SLEVA-REG pro pletařky za tolik dní. */
export const NAKUPY_DNI = 90;

/**
 * Jmenný prostor advisory zámku registrace (52_001 vyřízení objednávky,
 * 52_002 opakované odeslání poptávky i připomínka platby, 52_003 člověk
 * systému poptávek); druhý klíč je hashtext(shop_id || ':' || externiId).
 */
export const ZAMEK_REGISTRACE_PLETARKY = 52_005;

/** Co smí měnit pletařka (PATCH z administrace e-shopu): jen profil. */
export const SLOUPCE_PROFILU = Object.freeze([
  'dovednosti', 'kapacita', 'region', 'zkusenost', 'o_sobe', 'ico', 'firma_ares',
  'vydejni_misto_id', 'vydejni_misto',
]);

/** Co zapisuje formulář detailu v One SEIL (plán A4). Ostatní sloupce jsou jen ke čtení. */
export const SLOUPCE_FORMULARE = Object.freeze([...SLOUPCE_PROFILU, 'platce_dph', 'stav', 'smazat_po', 'poznamka_obsluhy']);

/** Na detailu jen ke čtení (`stale`): routa uložení je nečte. */
export const STALE_SLOUPCE = Object.freeze([
  'email_overen_at', 'souhlas_text', 'souhlas_at', 'registrovana_at', 'zdroj', 'externi_id',
  'airtable_ids', 'pozvanka_odeslana_at',
]);

/** Pole profilu v API e-shopu → sloupec. */
const PROFIL_API = Object.freeze([
  ['dovednosti', 'dovednosti'], ['kapacita', 'kapacita'], ['region', 'region'],
  ['zkusenost', 'zkusenost'], ['oSobe', 'o_sobe'], ['ico', 'ico'], ['firmaAres', 'firma_ares'],
  ['vydejniMistoId', 'vydejni_misto_id'], ['vydejniMisto', 'vydejni_misto'],
]);
const KLIC_API = Object.fromEntries(PROFIL_API.map(([klic, sloupec]) => [sloupec, klic]));

const KODY_DOVEDNOSTI = new Set(DOVEDNOSTI.map(([k]) => k));
const KODY_KAPACITY = new Set(KAPACITY.map(([k]) => k));
const KODY_STAVU = new Set(STAVY_PLETAREK.map(([k]) => k));

export const popisDovednosti = (kod) => (DOVEDNOSTI.find(([k]) => k === kod) || [, kod])[1];
export const popisKapacity = (kod) => (KAPACITY.find(([k]) => k === kod) || [, kod])[1];
export const popisStavuPletarky = (stav) => (STAVY_PLETAREK.find(([k]) => k === stav) || [, stav])[1];

/** Stejná pravidla jako telefon ve formulářích e-shopu: číslice, mezery, + ( ) / - a aspoň 9 číslic. */
const TELEFON = /^[+0-9 ()/-]+$/;
const BCRYPT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
/** ID odeslání z prohlížeče (registrace, dotaz k zakázce, práce): druhé odeslání téhož nic nezdvojí. */
export const EXTERNI_ID = /^[A-Za-z0-9_-]{8,100}$/;
export const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

// ── Čištění vstupu ─────────────────────────────────────────────

const objekt = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/**
 * Hodnota textového pole: řetězec (číslo se převede), null a undefined = ''.
 * Cokoli jiného (objekt, pole, boolean) je null = neplatné. Jednořádkové
 * pole bez řídicích znaků a se sbalenými mezerami, víceřádkové s \n.
 */
export function textPole(v, { viceradkove = false } = {}) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' && Number.isFinite(v) ? String(v) : v;
  if (typeof s !== 'string') return null;
  return viceradkove ? text(s) : radek(s).replace(/\s{2,}/g, ' ');
}

/** Telefon: '' smí (nepovinný), jinak tvar jako v e-shopu. Null = neplatný. */
function telefonPole(v) {
  const t = textPole(v);
  if (t === null || t.length > LIMITY_PLETARKY.telefon) return null;
  if (t && !(TELEFON.test(t) && (t.match(/\d/g)?.length ?? 0) >= 9)) return null;
  return t;
}

const TEXTOVA_POLE = Object.freeze({
  region:           { limit: LIMITY_PLETARKY.region },
  zkusenost:        { limit: LIMITY_PLETARKY.zkusenost },
  o_sobe:           { limit: LIMITY_PLETARKY.oSobe, viceradkove: true },
  firma_ares:       { limit: LIMITY_PLETARKY.firmaAres },
  vydejni_misto:    { limit: LIMITY_PLETARKY.vydejniMisto },
  poznamka_obsluhy: { limit: LIMITY_PLETARKY.poznamkaObsluhy, viceradkove: true },
});

/**
 * Sloupce pletařky z formuláře nebo API, každý zkontrolovaný zvlášť.
 * Čte jen sloupce z `povolene`, které ve vstupu jsou (undefined = beze změny);
 * ostatní klíče vstupu ignoruje.
 *
 *  - dovednosti: kód nebo pole kódů z DOVEDNOSTI, bez opakování, aspoň
 *    `minDovednosti` (API 1, obsluha 0: prázdný výběr = {}). Uloží se
 *    v pořadí číselníku. Prázdné hodnoty se vynechají: formulář posílá
 *    vedle zaškrtávátek skryté prázdné pole téhož jména, aby šel uložit
 *    i prázdný výběr (nezaškrtnuté pole v těle chybí úplně).
 *  - kapacita: kód z KAPACITY, nebo prázdná; tu jde zakázat (`prazdnaKapacita: false`).
 *  - ico: 8 číslic s platným kontrolním součtem, nebo prázdné.
 *  - vydejni_misto_id: jen číslice (ID výdejního místa Zásilkovny), nebo prázdné.
 *  - platce_dph: zaškrtávátko ('1' nebo 'on') se skrytým prázdným polem jako
 *    u dovedností, nebo true/false. Že je bez IČO vždy FALSE, hlídá ulozPletarku().
 *  - stav, smazat_po (platné datum), texty s limity LIMITY_PLETARKY.
 *
 * Vrací { data: { sloupec: hodnota }, chyby: { sloupec: kód } }.
 */
export function normalizujPole(vstup, { povolene = SLOUPCE_FORMULARE, minDovednosti = 0, prazdnaKapacita = true } = {}) {
  const data = {};
  const chyby = {};
  const v = objekt(vstup) || {};
  for (const sloupec of povolene) {
    if (!Object.hasOwn(v, sloupec) || v[sloupec] === undefined) continue;
    const hodnota = v[sloupec];
    switch (sloupec) {
      case 'dovednosti': {
        const kody = (Array.isArray(hodnota) ? hodnota : [hodnota]).filter((k) => k !== null && k !== '');
        if (kody.length > DOVEDNOSTI.length || !kody.every((k) => typeof k === 'string' && KODY_DOVEDNOSTI.has(k))) {
          chyby.dovednosti = 'neznamy-kod';
        } else if (new Set(kody).size !== kody.length) {
          chyby.dovednosti = 'opakovani';
        } else if (kody.length < minDovednosti) {
          chyby.dovednosti = 'povinne';
        } else {
          data.dovednosti = DOVEDNOSTI.map(([k]) => k).filter((k) => kody.includes(k));
        }
        break;
      }
      case 'kapacita': {
        const kod = hodnota === null ? '' : hodnota;
        if (kod === '' && prazdnaKapacita) data.kapacita = '';
        else if (typeof kod === 'string' && KODY_KAPACITY.has(kod)) data.kapacita = kod;
        else chyby.kapacita = kod === '' ? 'povinne' : 'neznamy-kod';
        break;
      }
      case 'ico': {
        const t = textPole(hodnota);
        const ico = t === null ? null : t.replace(/\s+/g, '');
        if (ico === null) chyby.ico = 'neplatne';
        else if (ico && !(/^\d{8}$/.test(ico) && normalizujIco(ico) === ico)) chyby.ico = 'ico';
        else data.ico = ico;
        break;
      }
      case 'vydejni_misto_id': {
        const t = textPole(hodnota);
        if (t === null) chyby.vydejni_misto_id = 'neplatne';
        else if (t.length > LIMITY_PLETARKY.vydejniMistoId) chyby.vydejni_misto_id = 'dlouhe';
        else if (t && !/^\d+$/.test(t)) chyby.vydejni_misto_id = 'jen-cislice';
        else data.vydejni_misto_id = t;
        break;
      }
      case 'platce_dph': {
        const vyplneno = (Array.isArray(hodnota) ? hodnota : [hodnota]).filter((x) => x !== null && x !== '' && x !== false);
        if (vyplneno.every((x) => x === true || x === '1' || x === 'on')) data.platce_dph = vyplneno.length > 0;
        else chyby.platce_dph = 'neplatne';
        break;
      }
      case 'stav':
        if (typeof hodnota === 'string' && KODY_STAVU.has(hodnota)) data.stav = hodnota;
        else chyby.stav = 'neznamy-kod';
        break;
      case 'smazat_po': {
        const den = typeof hodnota === 'string' || hodnota instanceof Date ? jenDatum(hodnota) : null;
        if (den) data.smazat_po = den;
        else chyby.smazat_po = 'datum';
        break;
      }
      default: {
        const pravidla = TEXTOVA_POLE[sloupec];
        if (!pravidla) break;
        const t = textPole(hodnota, pravidla);
        if (t === null) chyby[sloupec] = 'neplatne';
        else if (t.length > pravidla.limit) chyby[sloupec] = 'dlouhe';
        else data[sloupec] = t;
      }
    }
  }
  return { data, chyby };
}

/**
 * Profil z API e-shopu (klíče jako v docs/api.md) na sloupce pro
 * normalizujPole(). Bez `castecne` (registrace) chybějící pole = prázdné;
 * s `castecne` (PATCH) jen pole, která přišla. Null, když profil není objekt.
 */
export function sloupceZProfiluApi(profil, { castecne = false } = {}) {
  const p = objekt(profil);
  if (!p) return null;
  const vstup = {};
  for (const [klic, sloupec] of PROFIL_API) {
    if (Object.hasOwn(p, klic) && p[klic] !== undefined) vstup[sloupec] = p[klic];
    else if (!castecne) vstup[sloupec] = null;
  }
  return vstup;
}

/** Pravidla profilu z API: aspoň jedna dovednost, kapacita z číselníku nebo prázdná (web se na ni už neptá). */
export const PRAVIDLA_API = Object.freeze({ povolene: SLOUPCE_PROFILU, minDovednosti: 1, prazdnaKapacita: true });

/** Vadná pole jako cesty v těle API („profil.oSobe“) pro text chyby. */
export function polaApi(chyby, predpona = 'profil.') {
  return Object.keys(chyby).map((sloupec) => `${predpona}${KLIC_API[sloupec] ?? sloupec}`);
}

/**
 * Tělo POST /api/eshop/pletarky (kontrakt v docs/api.md) na data pro
 * registrujPletarku(). Přísně: e-shop kontroluje formulář stejnými limity,
 * takže cokoli navíc je chyba odesílatele, ne zákazníka.
 *
 * Vrací { data }, nebo { chyba: { status, kod, error } } se stavem 400
 * (neplatna-data), 413 (ukázka nad 5 MB) nebo 415 (ukázka jiného typu).
 */
export function registraceZApi(telo) {
  const b = objekt(telo) || {};
  const vadna = [];

  const externiId = typeof b.externiId === 'string' ? b.externiId : '';
  if (!EXTERNI_ID.test(externiId)) vadna.push('externiId');

  const varianta = b.varianta;
  let ucet = null;
  let userId = null;
  let telefon = '';
  let emailOveren = false;
  if (varianta === 'novy') {
    const u = objekt(b.ucet) || {};
    const email = (textPole(u.email) ?? '').toLowerCase();
    if (!email || email.length > LIMITY_PLETARKY.email || !platnyEmail(email)) vadna.push('ucet.email');
    const jmeno = textPole(u.jmeno);
    if (!jmeno || jmeno.length > LIMITY_PLETARKY.jmeno) vadna.push('ucet.jmeno');
    const prijmeni = textPole(u.prijmeni);
    if (prijmeni === null || prijmeni.length > LIMITY_PLETARKY.prijmeni) vadna.push('ucet.prijmeni');
    const tel = telefonPole(u.telefon);
    if (tel === null) vadna.push('ucet.telefon');
    const pwdhash = typeof u.pwdhash === 'string' && BCRYPT.test(u.pwdhash) ? u.pwdhash : null;
    if (!pwdhash) vadna.push('ucet.pwdhash');
    ucet = { email, jmeno: jmeno ?? '', prijmeni: prijmeni ?? '', telefon: tel ?? '', pwdhash };
  } else if (varianta === 'ucet') {
    userId = typeof b.userId === 'string' ? b.userId.trim() : '';
    if (!platneUserId(userId)) vadna.push('userId');
    telefon = telefonPole(b.telefon);
    if (telefon === null) vadna.push('telefon');
    if (b.emailOveren !== undefined && b.emailOveren !== null && typeof b.emailOveren !== 'boolean') vadna.push('emailOveren');
    emailOveren = b.emailOveren === true;
  } else {
    vadna.push('varianta');
  }

  const sloupce = sloupceZProfiluApi(b.profil);
  let profil = {};
  if (!sloupce) vadna.push('profil');
  else {
    const { data, chyby } = normalizujPole(sloupce, PRAVIDLA_API);
    vadna.push(...polaApi(chyby));
    profil = data;
  }

  const souhlas = objekt(b.souhlas) || {};
  const souhlasText = typeof souhlas.text === 'string' ? text(souhlas.text) : '';
  if (!souhlasText || souhlasText.length > LIMITY_PLETARKY.souhlasText) vadna.push('souhlas.text');
  const souhlasAt = typeof souhlas.cas === 'string' ? new Date(souhlas.cas) : null;
  if (!souhlasAt || Number.isNaN(souhlasAt.getTime())) vadna.push('souhlas.cas');

  // Ukázka práce: typ z těla i podle prvních bajtů jen z TYPY_UKAZKY.
  let ukazka = null;
  if (b.ukazka !== undefined && b.ukazka !== null) {
    const u = objekt(b.ukazka);
    if (!u) vadna.push('ukazka');
    else {
      if (!TYPY_UKAZKY.includes(u.typ)) {
        return { chyba: { status: 415, kod: 'nepodporovany-typ', error: 'Ukázka práce musí být obrázek JPEG, PNG nebo WebP' } };
      }
      const obsah = typeof u.obsahBase64 === 'string'
        ? u.obsahBase64.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '') : '';
      const buf = obsah && BASE64.test(obsah) ? Buffer.from(obsah, 'base64') : null;
      if (!buf?.length) vadna.push('ukazka.obsahBase64');
      else if (buf.length > LIMITY_PLETARKY.ukazka) {
        return { chyba: { status: 413, kod: 'prilis-velke', error: 'Ukázka práce je větší než 5 MB' } };
      } else {
        const mime = typSouboru(buf);
        if (!TYPY_UKAZKY.includes(mime)) {
          return { chyba: { status: 415, kod: 'nepodporovany-typ', error: 'Ukázka práce musí být obrázek JPEG, PNG nebo WebP' } };
        }
        const nazev = (textPole(u.nazev) ?? '').slice(0, LIMITY_PLETARKY.nazevUkazky) || 'ukazka';
        ukazka = { buf, mime, nazev };
      }
    }
  }

  if (vadna.length) {
    return { chyba: { status: 400, kod: 'neplatna-data', error: `Neplatná data registrace pletařky: ${vadna.join(', ')}` } };
  }
  // zdrojUrl z těla se nečte: profil nemá kam ho uložit (migrace 065).
  return { data: { externiId, varianta, ucet, userId, telefon, emailOveren, profil, souhlasText, souhlasAt, ukazka } };
}

// ── Účet e-shopu ───────────────────────────────────────────────

/** Pole profilu účtu: klíč v API e-shopu → sloupec (stejný v crm_contacts i crm_contact_shops). */
export const PROFIL_UCTU = Object.freeze([
  ['jmeno', 'first_name'], ['prijmeni', 'last_name'], ['telefon', 'phone'],
  ['firma', 'company_name'], ['ulice', 'address'], ['mesto', 'city'], ['psc', 'zip'],
]);

/** Registrace narazila na existující účet v tomtéž e-shopu – jen pro rollback transakce. */
export class UzRegistrovan extends Error {}

/** Účet už profil pletařky (nebo záznam po vyřazení) má. */
export class UzPletarka extends Error {}

/**
 * Založení účtu e-shopu, vytažené beze změny chování z POST /api/eshop/users
 * (sdílí ho registrace pletařky, ruční založení i import). Volá se
 * v transakci volajícího `tx`; vyhozená UzRegistrovan ji má vrátit.
 *
 * Registrace v TOMHLE e-shopu. Kontakt se stejným e-mailem v CRM být
 * může – zákazník Toneráčku, host z objednávky, obchodní partner – a to
 * registraci nebrání. UzRegistrovan znamená jen „už má účet tady“.
 *
 * Profil z registrace jde jen do účtu e-shopu (crm_contact_shops), do
 * existujícího kontaktu ne. E-shop účet zakládá dřív, než zákazník
 * potvrdí e-mail, takže kdokoli může zkusit registraci s cizí adresou –
 * a firma či adresa odtud by jinak doplnila účet Toneráčku a jeho pokladna
 * by je předvyplnila na další objednávku a fakturu.
 *
 * Se zámkem kontaktu: dvě souběžné registrace téhož e-mailu nesmí obě
 * projít a založit dva účty.
 *
 * udaje: tělo /users – email (povinný řetězec), jmeno, prijmeni, telefon,
 *        firma, ulice, mesto, psc, souhlasGdpr, souhlasMarketing.
 * pwdhash: bcrypt hash hesla; zapíše se jako password_backup 'PWDHASH:…',
 *        ale jen u účtu, který tímto požadavkem vznikl nebo byl povýšen
 *        z hosta. Bez něj se záložní hash maže jako dřív (nová registrace =
 *        nové heslo, e-shop ho po /users zapíše přes PATCH … { poznamka }).
 * existujici: true = už registrovaný účet není chyba; vrátí ho beze změny
 *        hesla i profilu (novyUcet: false). Pro ruční založení a import,
 *        které k existujícímu účtu jen připojí profil.
 *
 * Vrací { contactId, novy, novyUcet }:
 *   novy     – vznikl nový řádek crm_contacts (/users podle toho vrací 201/200);
 *   novyUcet – tento požadavek účet v e-shopu založil nebo povýšil z hosta
 *              (nový kontakt, nový řádek účtu i host z objednávky).
 */
export async function registrujUcetEshopu(tx, shop, udaje, { pwdhash = null, existujici = false } = {}) {
  const email = udaje.email.toLowerCase();
  const profil = Object.fromEntries(PROFIL_UCTU.map(([klic, sloupec]) => [sloupec, udaje[klic] || '']));

  let [contact] = await tx`
    SELECT id FROM crm_contacts WHERE LOWER(email) = ${email}
    ORDER BY created_at LIMIT 1 FOR UPDATE
  `;
  let novy = false;

  if (!contact) {
    // Sdílené příznaky (is_registered, marketing_consent, gdpr_consent_at,
    // notes) zůstávají na výchozích hodnotách – patří účtu Toneráčku.
    [contact] = await tx`
      INSERT INTO crm_contacts
        (id, first_name, last_name, email, phone, company_name, address, city, zip,
         is_registered, active, source)
      VALUES (${generateId()}, ${profil.first_name}, ${profil.last_name}, ${email},
              ${profil.phone}, ${profil.company_name}, ${profil.address}, ${profil.city},
              ${profil.zip}, FALSE, TRUE, ${shop.name})
      ON CONFLICT (email) DO NOTHING
      RETURNING id
    `;
    if (contact) novy = true;
    else [contact] = await tx`SELECT id FROM crm_contacts WHERE email = ${email} FOR UPDATE`;
  } else {
    // Jen zdroj kontaktu, který ho nemá – a nikdy u účtu Toneráčku.
    await tx`
      UPDATE crm_contacts SET source = ${shop.name}
      WHERE id = ${contact.id} AND source IS NULL AND is_registered = FALSE
    `;
  }

  // Upsert, který projde jen u hosta nebo nového řádku. Registrovaný
  // účet podmínku WHERE nesplní a RETURNING vrátí nic → UzRegistrovan.
  // Záložní hash se přepíše (bez pwdhash smaže): nová registrace = nové
  // heslo a starý hash by jinak dál otevíral záložní přihlášení v e-shopu.
  const souhlasGdpr = Boolean(udaje.souhlasGdpr);
  const zaloha = pwdhash ? `PWDHASH:${pwdhash}` : '';
  const [ucet] = await tx`
    INSERT INTO crm_contact_shops
      (contact_id, shop_id, is_registered, registered_at, marketing_consent,
       notifications_consent, gdpr_consent_at, active, password_backup,
       first_name, last_name, phone, company_name, address, city, zip, modified_at)
    VALUES (${contact.id}, ${shop.id}, TRUE, NOW(), ${Boolean(udaje.souhlasMarketing)},
            FALSE, ${souhlasGdpr ? tx`NOW()` : null}, TRUE, ${zaloha},
            ${profil.first_name}, ${profil.last_name}, ${profil.phone}, ${profil.company_name},
            ${profil.address}, ${profil.city}, ${profil.zip}, NOW())
    ON CONFLICT (contact_id, shop_id) DO UPDATE SET
      is_registered     = TRUE,
      registered_at     = NOW(),
      marketing_consent = EXCLUDED.marketing_consent,
      gdpr_consent_at   = ${souhlasGdpr
        ? tx`COALESCE(crm_contact_shops.gdpr_consent_at, NOW())`
        : tx`crm_contact_shops.gdpr_consent_at`},
      active            = TRUE,
      password_backup   = EXCLUDED.password_backup,
      first_name   = EXCLUDED.first_name,   last_name = EXCLUDED.last_name,
      phone        = EXCLUDED.phone,        company_name = EXCLUDED.company_name,
      address      = EXCLUDED.address,      city = EXCLUDED.city,
      zip          = EXCLUDED.zip,
      modified_at  = NOW()
    WHERE crm_contact_shops.is_registered = FALSE
    RETURNING contact_id
  `;
  if (!ucet) {
    if (!existujici) throw new UzRegistrovan();
    return { contactId: contact.id, novy, novyUcet: false };
  }
  return { contactId: contact.id, novy, novyUcet: true };
}

/**
 * Účet podle e-mailu (malými písmeny) tak, jak ho najde registrujUcetEshopu()
 * (nejstarší kontakt s tou adresou), i s údaji, které e-shop u účtu ukazuje
 * (účet e-shopu, prázdné NULL = z kontaktu). `zamknout` zamkne řádek kontaktu
 * (FOR UPDATE OF c): tentýž, který pak v téže transakci zamyká
 * registrujUcetEshopu(), takže druhý zámek jen projde. Null, když kontakt není.
 */
export async function ucetPodleEmailu(sql, shopId, email, { zamknout = false } = {}) {
  const [u] = await sql`
    SELECT c.id AS contact_id, (cs.contact_id IS NOT NULL) AS ma_ucet,
           COALESCE(cs.is_registered, FALSE) AS registrovany, COALESCE(cs.active, FALSE) AS aktivni,
           COALESCE(cs.marketing_consent, FALSE) AS marketing,
           COALESCE(cs.first_name, c.first_name, '') AS jmeno, COALESCE(cs.last_name, c.last_name, '') AS prijmeni,
           COALESCE(cs.phone, c.phone, '') AS telefon, COALESCE(cs.company_name, c.company_name, '') AS firma,
           COALESCE(cs.address, c.address, '') AS ulice, COALESCE(cs.city, c.city, '') AS mesto,
           COALESCE(cs.zip, c.zip, '') AS psc
      FROM crm_contacts c
      LEFT JOIN crm_contact_shops cs ON cs.contact_id = c.id AND cs.shop_id = ${shopId}
     WHERE LOWER(c.email) = ${email}
     ORDER BY c.created_at
     LIMIT 1
     ${zamknout ? sql`FOR UPDATE OF c` : sql``}
  `;
  return u ?? null;
}

/**
 * Druh účtu z ucetPodleEmailu(): novy (kontakt není), kontakt (kontakt
 * z CRM bez účtu v tomhle e-shopu), host (z objednávky, neregistrovaný),
 * registrovany.
 */
export const druhUctu = (u) => (!u ? 'novy' : !u.ma_ucet ? 'kontakt' : u.registrovany ? 'registrovany' : 'host');

// ── Profil ─────────────────────────────────────────────────────

// Sloupce vyjmenované: připravený dotaz se SELECT * by po přidání sloupce
// migrací za běhu skončil chybou „cached plan must not change result type“.
const SLOUPCE_PLETARKY = Object.freeze([
  'id', 'contact_id', 'shop_id', 'stav', 'email_overen_at', 'dovednosti', 'kapacita', 'region',
  'zkusenost', 'o_sobe', 'ico', 'firma_ares', 'platce_dph', 'vydejni_misto_id', 'vydejni_misto', 'souhlas_text',
  'souhlas_at', 'registrovana_at', 'smazat_po', 'profil_smazan_at', 'poznamka_obsluhy',
  'pozvanka_odeslana_at', 'zdroj', 'externi_id', 'airtable_ids', 'novy_ucet',
  'created_by', 'modified_by', 'created_at', 'modified_at',
]);
const sloupceP = (sql) => sql(SLOUPCE_PLETARKY.map((s) => `p.${s}`));

/**
 * Založí profil k existujícímu účtu (contactId, shopId) v transakci volajícího.
 * Účet už profil nebo záznam po vyřazení má → UzPletarka.
 *
 * profil: sloupce z normalizujPole() (dovednosti, kapacita, region, …).
 * registrovanaAt: výchozí teď; smazatPo: výchozí registrace + LHUTA_MESICU
 * (pražské datum). emailOverenAt: čas potvrzení adresy, nebo null.
 *
 * Vrací řádek { id, contact_id, shop_id, stav, novy_ucet, registrovana_at, smazat_po }.
 */
export async function zalozPletarku(tx, {
  contactId, shopId, zdroj, profil = {}, stav = 'spolupracuje', emailOverenAt = null,
  souhlasText = '', souhlasAt = null, registrovanaAt = null, smazatPo = null,
  poznamkaObsluhy = '', externiId = null, airtableIds = [], novyUcet = false, uzivatelId = null,
}) {
  if (!KODY_STAVU.has(stav)) throw new Error(`Neznámý stav pletařky: ${stav}`);
  const registrovana = registrovanaAt ? new Date(registrovanaAt) : new Date();
  const lhuta = jenDatum(smazatPo) ?? pridejMesice(prazskeDatum(registrovana), LHUTA_MESICU);
  const hodnoty = {
    id: generateId(), contact_id: contactId, shop_id: shopId, stav, zdroj,
    email_overen_at: emailOverenAt, souhlas_text: souhlasText || '', souhlas_at: souhlasAt,
    registrovana_at: registrovana, smazat_po: lhuta, poznamka_obsluhy: poznamkaObsluhy || '',
    externi_id: externiId || null, airtable_ids: airtableIds, novy_ucet: Boolean(novyUcet),
    created_by: uzivatelId, modified_by: uzivatelId,
  };
  for (const sloupec of SLOUPCE_PROFILU) {
    if (profil[sloupec] !== undefined) hodnoty[sloupec] = profil[sloupec];
  }
  const [radek] = await tx`
    INSERT INTO pletarky ${tx(hodnoty)}
    ON CONFLICT (contact_id, shop_id) DO NOTHING
    RETURNING id, contact_id, shop_id, stav, novy_ucet, registrovana_at, smazat_po
  `;
  if (!radek) throw new UzPletarka();
  return radek;
}

/**
 * Profil podle id: { pletarka, ukazky }, nebo null. Ukázky jsou bez fotek
 * prací z účtu, ty čte praceProObsluhu() (src/pletarky-reference.js).
 */
export async function pletarkaDetail(sql, id) {
  const [pletarka] = await sql`
    SELECT ${sloupceP(sql)},
           c.email, COALESCE(cs.first_name, c.first_name) AS jmeno,
           COALESCE(cs.last_name, c.last_name) AS prijmeni, COALESCE(cs.phone, c.phone) AS telefon,
           cs.is_registered AS ucet_registrovany, cs.active AS ucet_aktivni,
           (cs.password_backup <> '') AS ma_heslo, cs.registered_at AS ucet_od,
           s.name AS eshop_nazev, s.slug AS eshop_slug
      FROM pletarky p
      JOIN crm_contacts c       ON c.id = p.contact_id
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      JOIN shops s              ON s.id = p.shop_id
     WHERE p.id = ${String(id)}
  `;
  if (!pletarka) return null;
  return { pletarka, ukazky: await loadAttachments(sql, 'pletarka', pletarka.id) };
}

/** Nákupy se slevou pro pletařky (řádek SLEVA-REG „Sleva pro pletařky…“) za NAKUPY_DNI. */
const nakupySql = (sql) => sql`
  LEFT JOIN LATERAL (
    SELECT COUNT(DISTINCT o.id)::int AS objednavek,
           COALESCE(-SUM(i.price * i.quantity), 0)::int AS sleva
      FROM shop_orders o
      JOIN shop_order_items i ON i.order_id = o.id
     WHERE o.shop_id = p.shop_id
       AND (o.crm_contact_id = p.contact_id OR (COALESCE(c.email, '') <> '' AND LOWER(o.email) = LOWER(c.email)))
       AND o.created_at >= NOW() - make_interval(days => ${NAKUPY_DNI})
       AND o.status <> 'Stornována'
       AND i.sku = 'SLEVA-REG' AND i.name LIKE 'Sleva pro pletařky%'
  ) n ON TRUE`;

const nova = (sql) => sql`(p.profil_smazan_at IS NULL AND p.registrovana_at >= NOW() - make_interval(days => ${NOVE_DNI}))`;

function podminkaZalozky(sql, zalozka, dnes) {
  switch (zalozka) {
    case 'nove':           return nova(sql);
    case 'spolupracuje':   return sql`(p.profil_smazan_at IS NULL AND p.stav = 'spolupracuje')`;
    case 'nespolupracuje': return sql`p.stav = 'nespolupracuje'`;
    case 'ke-smazani':     return sql`p.smazat_po <= ${dnes}::date`;
    default:               return null;
  }
}

/**
 * Podmínky filtru seznamu (bez záložky). Čte aliasy p, c, cs a n.
 * filtry: dovednost (kód), kapacita (kód), region (část textu), nakupy
 * (true = „Nové (30 dní) s nákupem“ se slevou pro pletařky), hledani
 * (jméno, e-mail, telefon i bez mezer, region), shopId.
 */
function podminkaPletarek(sql, { dovednost = '', kapacita = '', region = '', nakupy = false, hledani = '', shopId = null, eshopy = null } = {}) {
  const kde = [];
  if (shopId) kde.push(sql`p.shop_id = ${shopId}`);
  // Rozsah e-shopů uživatele (src/rozsah-eshopu.js): pole id, null = všechny.
  if (Array.isArray(eshopy)) kde.push(sql`p.shop_id = ANY(${eshopy}::int[])`);
  if (KODY_DOVEDNOSTI.has(dovednost)) kde.push(sql`${dovednost} = ANY(p.dovednosti)`);
  if (KODY_KAPACITY.has(kapacita)) kde.push(sql`p.kapacita = ${kapacita}`);
  const reg = normalizujDotaz(region);
  if (reg) kde.push(sql`p.region ILIKE ${`%${escapujLike(reg)}%`}`);
  if (nakupy) kde.push(sql`(${nova(sql)} AND n.objednavek > 0)`);
  const q = normalizujDotaz(hledani);
  if (q) {
    const vzor = `%${escapujLike(q)}%`;
    const cislice = q.replace(/\D/g, '');
    const vzorTelefonu = cislice.length >= 3 ? `%${cislice}%` : null;
    kde.push(sql`(c.email ILIKE ${vzor}
                  OR (COALESCE(cs.first_name, c.first_name) || ' ' || COALESCE(cs.last_name, c.last_name)) ILIKE ${vzor}
                  OR COALESCE(cs.phone, c.phone) ILIKE ${vzor} OR p.region ILIKE ${vzor}
                  OR (${vzorTelefonu}::text IS NOT NULL
                      AND regexp_replace(COALESCE(cs.phone, c.phone, ''), '\\D', '', 'g') LIKE ${vzorTelefonu}))`);
  }
  return kde;
}

const kdeSql = (sql, casti) => {
  const platne = casti.filter(Boolean);
  return platne.length ? platne.reduce((a, b) => sql`${a} AND ${b}`, sql`WHERE TRUE`) : sql``;
};

/**
 * Stránka seznamu CRM → Pletařky, od nejnovější registrace.
 * filtry: { zalozka: nove|spolupracuje|nespolupracuje|ke-smazani|vse,
 *           dovednost, kapacita, region, nakupy, hledani, shopId }.
 * Řádek: id, contact_id, shop_id, stav, email_overen_at, dovednosti, kapacita,
 * region, registrovana_at, smazat_po, profil_smazan_at, zdroj, email, jmeno,
 * prijmeni, telefon, ma_heslo, ucet_aktivni, eshop_nazev, nakupy_objednavek,
 * nakupy_sleva (Kč za NAKUPY_DNI).
 */
export async function seznamPletarek(sql, filtry = {}, { limit = 50, offset = 0, dnes = prazskeDatum(new Date()) } = {}) {
  return sql`
    SELECT p.id, p.contact_id, p.shop_id, p.stav, p.email_overen_at, p.dovednosti, p.kapacita,
           p.region, p.registrovana_at, p.smazat_po, p.profil_smazan_at, p.zdroj,
           c.email, COALESCE(cs.first_name, c.first_name) AS jmeno,
           COALESCE(cs.last_name, c.last_name) AS prijmeni, COALESCE(cs.phone, c.phone) AS telefon,
           (cs.password_backup <> '') AS ma_heslo, (cs.is_registered AND cs.active) AS ucet_aktivni,
           s.name AS eshop_nazev, n.objednavek AS nakupy_objednavek, n.sleva AS nakupy_sleva
      FROM pletarky p
      JOIN crm_contacts c       ON c.id = p.contact_id
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      JOIN shops s              ON s.id = p.shop_id
      ${nakupySql(sql)}
      ${kdeSql(sql, [...podminkaPletarek(sql, filtry), podminkaZalozky(sql, filtry.zalozka, dnes)])}
     ORDER BY p.registrovana_at DESC, p.id DESC
     LIMIT ${limit} OFFSET ${offset}
  `;
}

/** Počty záložek nad týmž filtrem: { nove, spolupracuje, nespolupracuje, 'ke-smazani', vse }. */
export async function poctyPletarek(sql, filtry = {}, dnes = prazskeDatum(new Date())) {
  const [r] = await sql`
    SELECT COUNT(*) FILTER (WHERE ${nova(sql)})::int                                        AS nove,
           COUNT(*) FILTER (WHERE p.profil_smazan_at IS NULL AND p.stav = 'spolupracuje')::int AS spolupracuje,
           COUNT(*) FILTER (WHERE p.stav = 'nespolupracuje')::int                             AS nespolupracuje,
           COUNT(*) FILTER (WHERE p.smazat_po <= ${dnes}::date)::int                         AS ke_smazani,
           COUNT(*)::int                                                                    AS vse
      FROM pletarky p
      JOIN crm_contacts c       ON c.id = p.contact_id
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      ${filtry.nakupy ? nakupySql(sql) : sql``}
      ${kdeSql(sql, podminkaPletarek(sql, filtry))}
  `;
  return { nove: r.nove, spolupracuje: r.spolupracuje, nespolupracuje: r.nespolupracuje, 'ke-smazani': r.ke_smazani, vse: r.vse };
}

/**
 * Změna stavu v transakci volajícího (řádek profilu už zamčený, `p` =
 * { id, stav }). Přechod na Nespolupracuje uzavře otevřená oslovení pletařky
 * (odeslano, nabidla, chyba → zrusena) bez e-mailu, pod zámkem profilu
 * a bez zámku poptávky (pořadí zámků v hlavičce). Vybraná zakázka zůstává,
 * pletařka ji dokončí. Odmítnutá oslovení zůstávají, jen se zamknou: odpověď,
 * která je právě mění na zájem, doběhne dřív a UPDATE ji uzavře; pozdější
 * odpověď stav pletařky přečte až po zámku řádku oslovení (zapsatOdpoved
 * v src/pletarky-zakazky.js) a skončí konfliktem. Vrací null, když se stav
 * nezměnil, jinak řádky uzavřených oslovení [{ id, poptavka_id }] pro
 * zapisUzavreniOsloveni().
 */
async function zmenStav(tx, p, stav, uzivatelId) {
  if (p.stav === stav) return null;
  await tx`
    UPDATE pletarky SET stav = ${stav}, modified_by = ${uzivatelId}, modified_at = NOW()
     WHERE id = ${p.id}
  `;
  if (stav !== 'nespolupracuje') return [];
  // Odmítnutí se nepřepisují, jen zamknou: odpověď, která drží řádek oslovení
  // (odmítnutí → zájem), doběhne dřív a UPDATE níž (nový snímek) její nabídku
  // uzavře. Pořadí zámků se nemění (profil → řádky oslovení).
  await tx`SELECT 1 FROM poptavky_pletarky WHERE pletarka_id = ${p.id} AND stav = 'odmitla' FOR UPDATE`;
  return [...await tx`
    UPDATE poptavky_pletarky SET stav = 'zrusena', rozhodnuto_at = NOW()
     WHERE pletarka_id = ${p.id} AND stav IN ('odeslano', 'nabidla', 'chyba')
    RETURNING id, poptavka_id
  `];
}

/**
 * Po commitu změny na Nespolupracuje: událost historie ke každé dotčené
 * poptávce, každá vlastním příkazem (ne v transakci, která drží profil:
 * cizí klíč události sahá na řádek poptávky). Stav oslovení s rozhodnuto_at
 * je záznamem sám, selhání jde jen do logu.
 */
async function zapisUzavreniOsloveni(sql, pletarkaId, radky, { uzivatelId = null, log = null } = {}) {
  for (const poptavkaId of new Set(radky.map((r) => r.poptavka_id))) {
    try {
      await zapisUdalost(sql, poptavkaId, 'pletarky', 'Pletařka už nespolupracuje, oslovení je uzavřené',
        { akce: 'nespolupracuje', pletarka_ids: [pletarkaId] }, uzivatelId);
    } catch (err) {
      log?.error?.({ poptavka: poptavkaId, pletarka: pletarkaId, chyba: err?.code || err?.name }, 'Událost o uzavření oslovení se nezapsala');
    }
  }
}

/**
 * Nastaví stav (spolupracuje / nespolupracuje). Záznam po odvolání souhlasu
 * se nemění. Nespolupracuje uzavře otevřená oslovení (zmenStav) a po commitu
 * zapíše historii poptávek. Vrací { zmeneno } a k tomu `zruseno` (počet
 * uzavřených oslovení), když nějaká byla; nebo null (nenalezena) či { chyba }.
 */
export async function nastavStav(sql, id, stav, { uzivatelId = null, log = null } = {}) {
  if (!KODY_STAVU.has(stav)) return { chyba: 'neznamy-stav' };
  const vysledek = await sql.begin(async (tx) => {
    const [p] = await tx`SELECT id, stav, profil_smazan_at FROM pletarky WHERE id = ${String(id)} FOR UPDATE`;
    if (!p) return null;
    if (p.profil_smazan_at) return { chyba: 'profil-smazan' };
    const zruseno = await zmenStav(tx, p, stav, uzivatelId);
    return { pletarkaId: p.id, zmeneno: zruseno !== null, zruseno: zruseno ?? [] };
  });
  if (!vysledek || vysledek.chyba) return vysledek;
  if (!vysledek.zruseno.length) return { zmeneno: vysledek.zmeneno };
  await zapisUzavreniOsloveni(sql, vysledek.pletarkaId, vysledek.zruseno, { uzivatelId, log });
  return { zmeneno: vysledek.zmeneno, zruseno: vysledek.zruseno.length };
}

/**
 * Uloží změny profilu. Čte jen sloupce z `povolene` (výchozí SLOUPCE_FORMULARE
 * z plánu A4; API e-shopu SLOUPCE_PROFILU s PRAVIDLA_API), každý zkontroluje
 * normalizujPole(). Změna stavu jde přes tutéž logiku jako nastavStav().
 * Záznam po odvolání souhlasu se neupravuje.
 *
 * Lhůtu uchování ručně posunout dál nejde: smazat_po smí být nejvýš pozdější
 * z registrace + LHUTA_MESICU a uložené hodnoty, jinak chyba 'po-lhute'.
 * Uložená může být pozdější, posunula ji prodluzLhutu() nebo přišla z importu,
 * a formulář ji posílá s každým uložením.
 *
 * Plátce DPH je jen pletařka s IČO: bez něj se uloží FALSE, i když IČO smazala
 * ona sama v účtu. S IČO se naopak hned smaže datum narození z údajů k výplatě
 * (src/pletarky-odmeny.js), na jejích dokladech už nebude.
 *
 * Vrací { ok: true, zmeneno: [sloupce] }, { chyby: { sloupec: kód } } (vadná
 * pole, nic se neuložilo), { chyba: 'profil-smazan' } (záznam po odvolání),
 * nebo null, když pletařka není. Uzavřená oslovení (změna na Nespolupracuje)
 * zapíše do historie poptávek až po commitu; `log` dostane jen selhání.
 */
export async function ulozPletarku(sql, id, zmeny, {
  uzivatelId = null, povolene = SLOUPCE_FORMULARE, minDovednosti = 0, prazdnaKapacita = true, log = null,
} = {}) {
  const { data, chyby } = normalizujPole(zmeny, { povolene, minDovednosti, prazdnaKapacita });
  if (Object.keys(chyby).length) return { chyby };
  const vysledek = await sql.begin(async (tx) => {
    const [p] = await tx`
      SELECT id, stav, ico, platce_dph, profil_smazan_at, registrovana_at, smazat_po FROM pletarky WHERE id = ${String(id)} FOR UPDATE
    `;
    if (!p) return null;
    if (p.profil_smazan_at) return { chyba: 'profil-smazan' };
    if (data.smazat_po > pridejMesice(prazskeDatum(p.registrovana_at), LHUTA_MESICU) && data.smazat_po > jenDatum(p.smazat_po)) {
      return { chyby: { smazat_po: 'po-lhute' } };
    }
    const { stav, ...sloupce } = data;
    if (!(sloupce.ico ?? p.ico) && (sloupce.platce_dph || p.platce_dph)) sloupce.platce_dph = false;
    const zmeneno = Object.keys(sloupce);
    const zruseno = stav === undefined ? null : await zmenStav(tx, p, stav, uzivatelId);
    if (zruseno) zmeneno.push('stav');
    if (Object.keys(sloupce).length) {
      await tx`
        UPDATE pletarky SET ${tx(sloupce)}, modified_by = ${uzivatelId}, modified_at = NOW()
         WHERE id = ${p.id}
      `;
    }
    if (sloupce.ico) {
      await tx`UPDATE pletarky_vyplatni_udaje SET narozeni = NULL, zmeneno_at = clock_timestamp() WHERE pletarka_id = ${p.id} AND narozeni IS NOT NULL`;
    }
    return { ok: true, zmeneno, pletarkaId: p.id, zruseno: zruseno ?? [] };
  });
  if (!vysledek?.ok) return vysledek;
  if (vysledek.zruseno.length) await zapisUzavreniOsloveni(sql, vysledek.pletarkaId, vysledek.zruseno, { uzivatelId, log });
  return { ok: true, zmeneno: vysledek.zmeneno };
}

/**
 * Posune lhůtu uchování profilu na dva roky ode dneška, zpátky nikdy. Jen
 * pletařce, která odsouhlasila podmínky spolupráce: řekly jí, že smlouvy
 * a doklady držíme déle. Ostatním platí dva roky od registrace.
 *
 * Volá se po souhlasu, po výběru a po dokončení zakázky. Kromě souhlasu, který
 * profil sám zamyká, vždy až po commitu: transakce, která drží poptávku nebo
 * oslovení, na profil psát nesmí (hlavička modulu).
 */
export async function prodluzLhutu(sql, pletarkaId, { now = new Date() } = {}) {
  await sql`
    UPDATE pletarky p SET smazat_po = GREATEST(p.smazat_po, ${pridejMesice(prazskeDatum(now), LHUTA_MESICU)}::date)
     WHERE p.id = ${String(pletarkaId)} AND p.profil_smazan_at IS NULL
       AND EXISTS (SELECT 1 FROM pletarky_podminky s WHERE s.pletarka_id = p.id)
  `;
}

/**
 * Potvrzený e-mail: zapíše email_overen_at, když ještě není (hlášení
 * z e-shopu, nebo ručně obsluha). Vypnout nejde. Vrací true, když zapsal.
 */
export async function potvrdEmail(sql, id, { uzivatelId = null } = {}) {
  const r = await sql`
    UPDATE pletarky SET email_overen_at = NOW(), modified_by = ${uzivatelId}, modified_at = NOW()
     WHERE id = ${String(id)} AND email_overen_at IS NULL AND profil_smazan_at IS NULL
    RETURNING id
  `;
  return r.length > 0;
}

/**
 * Má pletařka rozpracovanou zakázku (vybrané oslovení, poptávka není hotová
 * ani zrušená), odměnu, kterou jsme jí ještě nezaplatili, nebo doklad, ke
 * kterému ještě nevzniklo PDF? Brání smazání profilu a odvolání souhlasu.
 */
export async function maAktivniZakazku(sql, pletarkaId) {
  const [r] = await sql`
    SELECT 1 FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id
     WHERE o.pletarka_id = ${String(pletarkaId)} AND o.stav = 'vybrana' AND q.stav <> ALL(${UZAVRENE})
     LIMIT 1
  `;
  if (r) return true;
  // Až tady: ten modul bere pravidla odsud.
  const { chybiPdfDokladu, maNevyrizenouOdmenu } = await import('./pletarky-odmeny.js');
  return await maNevyrizenouOdmenu(sql, { pletarkaId }) || chybiPdfDokladu(sql, pletarkaId);
}

/** Kroky vybrané zakázky, ve kterých je na tahu pletařka (krokProPletarku()). */
const KROKY_K_VYRIZENI = Object.freeze(['souhlas', 'platnost', 'termin', 'doplnit', 'poslat']);

/**
 * Počty zakázek pro administraci pletařky v e-shopu (GET …/:userId) i detail
 * v CRM: cekaNaOdpoved = oslovení odeslano u poptávky, která není hotová
 * ani zrušená a nemá vybranou pletařku; rozpracovane = vybraná u poptávky,
 * která není hotová ani zrušená; kVyrizeni = zakázky, na které má pletařka
 * odpovědět (a nečeká u nich na odpověď Dílny), u nich má novou odpověď na
 * dotaz, nebo je vybraná a krokProPletarku() (src/pletarky-postup.js) čeká na
 * ni (KROKY_K_VYRIZENI). Každá jednou. Počítá jen ty, které v účtu vidí celé:
 * stejné podmínky má seznam zakázek v API (radkyZakazek a zakazkaProApi
 * v src/pletarky-zakazky.js).
 */
export async function poctyZakazek(sql, pletarkaId, { now = new Date() } = {}) {
  const id = String(pletarkaId);
  const [r] = await sql`
    SELECT COUNT(*) FILTER (
             WHERE o.stav = 'odeslano'
               AND NOT EXISTS (SELECT 1 FROM poptavky_pletarky v WHERE v.poptavka_id = o.poptavka_id AND v.stav = 'vybrana')
           )::int AS ceka,
           COUNT(*) FILTER (WHERE o.stav = 'vybrana')::int AS rozpracovane
      FROM poptavky_pletarky o
      JOIN poptavky q ON q.id = o.poptavka_id
     WHERE o.pletarka_id = ${id} AND q.stav <> ALL(${UZAVRENE})
  `;
  const zakazky = await sql`
    SELECT o.id, o.stav = 'vybrana' AND q.stav <> ALL(${UZAVRENE}) AS rozpracovana,
           ((o.stav = ANY(${LZE_ODPOVEDET}) AND o.odpoved_at IS NULL AND NOT ${cekaNaDilnuSql(sql)})
            OR EXISTS (SELECT 1 FROM poptavky_otazky t WHERE ${dotazOsloveniSql(sql)} AND ${novaOdpovedSql(sql)})) AS k_vyrizeni
      FROM poptavky_pletarky o
      JOIN pletarky p ON p.id = o.pletarka_id
      JOIN poptavky q ON q.id = o.poptavka_id AND q.shop_id = p.shop_id
     WHERE o.pletarka_id = ${id} AND ${viditelnaSql(sql, plnyPristupSql(sql))} AND NOT ${zuzenaSql(sql)}
  `;
  // Až tady: ten modul bere pravidla odsud.
  const { krokProPletarku, nactiZakazky } = await import('./pletarky-postup.js');
  const vybrane = zakazky.filter((z) => z.rozpracovana && !z.k_vyrizeni).map((z) => z.id);
  const naTahu = (vybrane.length ? await nactiZakazky(sql, { osloveniIds: vybrane }) : [])
    .filter((z) => KROKY_K_VYRIZENI.includes(krokProPletarku(z, { now })));
  return {
    cekaNaOdpoved: r.ceka, rozpracovane: r.rozpracovane, kVyrizeni: zakazky.filter((z) => z.k_vyrizeni).length + naTahu.length,
  };
}

/**
 * Poptávky, kterých se smazání profilu týká: otevřené (ne hotové ani zrušené), ve
 * kterých má pletařka oslovení, a uzavřené, od kterých má u sebe naši přízi (`sPrizi`,
 * id oslovení). K tomu, co se smazáním ztratí z očí: `nabidka` (nabídla cenu a termín),
 * `dotaz` (její dotaz čeká na odpověď) a `prize`. Tvar řádku bere pushObsluze().
 */
const dotcenePoptavky = async (tx, pletarkaId, sPrizi) => [...await tx`
  SELECT q.id, q.cislo, q.shop_id, q.vyrizuje, o.stav = 'nabidla' AS nabidka, ${cekaNaDilnuSql(tx)} AS dotaz, o.id = ANY(${sPrizi}) AS prize
    FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id
   WHERE o.pletarka_id = ${pletarkaId} AND (q.stav <> ALL(${UZAVRENE}) OR o.id = ANY(${sPrizi}))
   ORDER BY o.id
`];

/**
 * Po commitu smazání profilu: událost historie ke každé dotčené poptávce,
 * ať obsluha ví, proč na kartě pletařka chybí a jestli má ještě naši přízi. Bez
 * jména a bez pletarka_ids: z těch by karta jméno dohledávala. Selhání jen do logu.
 */
async function zapisSmazaniProfilu(sql, pletarkaId, poptavky, { uzivatelId, log }) {
  const kdo = uzivatelId === null ? 'Pletařka zrušila registraci' : 'Profil pletařky je smazaný';
  for (const p of poptavky) {
    try {
      await zapisUdalost(sql, p.id, 'pletarky', `${kdo}, její oslovení už neplatí${p.prize ? '. Naši přízi má ještě u sebe' : ''}`,
        { akce: 'smazani-profilu', pletarka: pletarkaId, nabidka: p.nabidka, dotaz: p.dotaz, prize: p.prize }, uzivatelId);
    } catch (err) {
      log?.error?.({ poptavka: p.id, pletarka: pletarkaId, chyba: err?.code || err?.name }, 'Událost o smazání profilu pletařky se nezapsala');
    }
  }
}

/**
 * Smazání profilu (odvolání souhlasu z e-shopu, nebo obsluha). Zákaznický
 * účet zůstává. Práce z účtu, jejich fotky i ukázky práce zmizí vždy. Soubory
 * se mažou z disku až po commitu, a jen ty, na které už nic neukazuje (postup
 * jako smazání poptávky, src/routes/poptavky.js).
 *
 *  - Pletařce, která odsouhlasila podmínky spolupráce, se nejdřív uloží do
 *    archivu smlouvy, nabídky, odmítnutí a souhlasy (archivujProfil()
 *    v src/pletarky-archiv.js), ať se maže odkudkoli a jakkoli.
 *  - Stav Spolupracuje (nebo `uplne`): řádek zmizí celý, přílohy, práce,
 *    souhlasy, štítky s přízí, údaje k výplatě, oslovení, dotazy a zprávy
 *    k zakázkám kaskádou.
 *  - Stav Nespolupracuje: zůstane záznam jen se stavem, lhůtou
 *    a profil_smazan_at, bez osobních údajů profilu. Nová registrace účtu
 *    pak skončí 409 uz-pletarka. `uplne` (obsluha po lhůtě) smaže i záznam.
 *    Z oslovení zůstane stav a dny zakázky, cena a termín, jak platily
 *    naposled (platnaDohoda()). Co pletařka napsala (zpráva k odpovědi,
 *    dotazy), snímek smlouvy, živnost, souhlasy, zprávy k zakázkám i štítky
 *    s její adresou a údaje k výplatě se smažou ve stejné transakci.
 *  - Společná upřesnění poptávky (odpovědi obsluhy pro všechny) zůstávají.
 *  - Odměny s doklady (pletarky_odmeny) zůstávají vždycky, i se snímkem údajů.
 *  - S rozpracovanou zakázkou nebo nevyřízenou odměnou (maAktivniZakazku())
 *    { chyba: 'aktivni-zakazka' } a nic se nesmaže, a stejně, když zrovna
 *    odchází závazné potvrzení: smlouva by zmizela dřív, než se zapíše.
 *    Po zámku profilu zamkne i řádky oslovení pletařky a kontroluje až pak:
 *    souběžný výběr (zámek poptávky a řádek oslovení) buď doběhne dřív
 *    a smazání vybranou uvidí, nebo počká a smazaný řádek už nevybere.
 *    Totéž dotaz a odpověď na něj (src/pletarky-otazky.js).
 *
 * Do historie otevřených poptávek, kde měla oslovení, a těch, od kterých má u sebe
 * naši přízi, se po commitu zapíše událost (`log` dostane jen selhání). Vrací
 * { ok: true, zachovanZaznam, archivovano (teď se něco uložilo do archivu), priloh
 * (ukázky i fotky prací), poptavky: [{ id, cislo, shop_id, vyrizuje, nabidka, dotaz,
 * prize }] } (ty poptávky, pro pushZrusenaRegistrace()), { chyba }, nebo null (nenalezena).
 */
export async function smazatPletarku(sql, id, { uplne = false, uzivatelId = null, now = new Date(), log = null } = {}) {
  // Až tady: ty moduly berou pravidla odsud.
  const { cekaSeNaPrizi, nactiZakazky, odesilaSePotvrzeni } = await import('./pletarky-postup.js');
  const { archivujProfil } = await import('./pletarky-archiv.js');
  const vysledek = await sql.begin(async (tx) => {
    const [p] = await tx`SELECT id, stav, profil_smazan_at FROM pletarky WHERE id = ${String(id)} FOR UPDATE`;
    if (!p) return null;
    const osloveni = await tx`
      SELECT id, cena_prace, termin, potvrzeni, zmeny, prize_prijata_dne FROM poptavky_pletarky WHERE pletarka_id = ${p.id} ORDER BY id FOR UPDATE`;
    if (await maAktivniZakazku(tx, p.id) || await odesilaSePotvrzeni(tx, osloveni.map((o) => o.id))) return { chyba: 'aktivni-zakazka' };
    // Ukázky i fotky prací: vlastníkem obojích je pletařka.
    const soubory = (await tx`SELECT path FROM attachments WHERE pletarka_id = ${p.id}`).map((x) => x.path);
    const sPrizi = (await nactiZakazky(tx, { osloveniIds: osloveni.map((o) => o.id), iVypnute: true })).filter(cekaSeNaPrizi).map((z) => z.osloveni_id);
    // Záznam po odvolání už v historii poptávek je, jeho pozdější smazání tam nic nového neřekne.
    const poptavky = p.profil_smazan_at ? [] : await dotcenePoptavky(tx, p.id, sPrizi);
    const archivovano = await archivujProfil(tx, p.id, { now });
    const zachovat = p.stav === 'nespolupracuje' && !uplne;
    if (zachovat) {
      await tx`DELETE FROM attachments WHERE pletarka_id = ${p.id}`;
      await tx`DELETE FROM pletarky_reference WHERE pletarka_id = ${p.id}`;
      await tx`DELETE FROM pletarky_podminky WHERE pletarka_id = ${p.id}`;
      await tx`DELETE FROM pletarky_stitky WHERE pletarka_id = ${p.id}`;
      await tx`DELETE FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${p.id}`;
      await tx`DELETE FROM poptavky_otazky WHERE osloveni_id IN (SELECT id FROM poptavky_pletarky WHERE pletarka_id = ${p.id})`;
      await tx`DELETE FROM pletarky_zpravy WHERE osloveni_id IN (SELECT id FROM poptavky_pletarky WHERE pletarka_id = ${p.id})`;
      for (const o of osloveni.filter((x) => x.potvrzeni)) {
        const { cena, termin } = platnaDohoda(o);
        await tx`UPDATE poptavky_pletarky SET cena_prace = ${cena}, termin = ${termin}, zmeny = '[]' WHERE id = ${o.id}`;
      }
      await tx`UPDATE poptavky_pletarky SET zprava = '', potvrzeni = NULL, zivnost = NULL, doplnit_text = '' WHERE pletarka_id = ${p.id}`;
      await tx`
        UPDATE pletarky SET
          dovednosti = '{}', kapacita = '', region = '', zkusenost = '', o_sobe = '', ico = '',
          firma_ares = '', platce_dph = FALSE, vydejni_misto_id = '', vydejni_misto = '', souhlas_text = '',
          souhlas_at = NULL, email_overen_at = NULL, poznamka_obsluhy = '', pozvanka_odeslana_at = NULL,
          externi_id = NULL, airtable_ids = '{}',
          profil_smazan_at = COALESCE(profil_smazan_at, NOW()),
          modified_by = ${uzivatelId}, modified_at = NOW()
         WHERE id = ${p.id}
      `;
    } else {
      // Přílohy, práce, souhlasy, štítky, údaje k výplatě, oslovení, dotazy i zprávy jdou s profilem (ON DELETE CASCADE).
      await tx`DELETE FROM pletarky WHERE id = ${p.id}`;
    }
    // Soubor, na který ještě něco ukazuje, zůstane.
    const drzene = new Set((await tx`SELECT path FROM attachment_files WHERE path = ANY(${soubory})`).map((x) => x.path));
    return {
      pletarkaId: p.id, zachovanZaznam: zachovat, archivovano, soubory: soubory.filter((c) => !drzene.has(c)), priloh: soubory.length, poptavky,
    };
  });
  if (!vysledek || vysledek.chyba) return vysledek;
  const { pletarkaId, zachovanZaznam, archivovano, priloh, poptavky } = vysledek;
  for (const cesta of vysledek.soubory) await deleteAttachment(cesta);
  await zapisSmazaniProfilu(sql, pletarkaId, poptavky, { uzivatelId, log });
  return { ok: true, zachovanZaznam, archivovano, priloh, poptavky };
}

// ── Ukázky práce ───────────────────────────────────────────────

/**
 * Základ jména souboru ukázky: vždy s náhodnou částí, ať přijde z registrace,
 * importu nebo od obsluhy. Vydává se jen přes /doklady/priloha s právem,
 * ale výchozí jméno z addAttachment jde uhodnout a do 13. 12. 2026 ho
 * podle jména vydávalo i /media/.
 */
export const nazevSouboruUkazky = () => `pletarka-${randomBytes(8).toString('hex')}`;

/**
 * Uloží soubor ukázky na disk (mimo transakci). archive: true = beze změny
 * (z API e-shopu, typ ověřený podle prvních bajtů, metadata odstranil web);
 * false = nový JPEG bez metadat jako u fotek prací (ruční nahrání obsluhou,
 * src/pletarky-fotky.js), k originálu se nevrací. Otisk je z přijatých dat.
 * `sharp` jde předat (test bez knihovny).
 * Vrací { filename, mime, size, sha }, u převodu i { chyba } z prevedFotku().
 */
export async function ulozSouborUkazky(buf, mime, { log = null, archive = true, sharp } = {}) {
  const prevod = archive ? { buf } : await prevedFotku(buf, { sharp });
  if (prevod.chyba) return prevod;
  const saved = await saveAttachment(prevod.buf, archive ? mime : 'image/jpeg', nazevSouboruUkazky(), { log, archive: true });
  return { ...saved, sha: createHash('sha256').update(buf).digest('hex') };
}

/** Řádek přílohy k uloženému souboru ukázky (v transakci volajícího). Kategorie 'ukazka'. */
export async function zapisUkazku(tx, pletarkaId, soubor, { originalName = '', uzivatelId = null, airtableId = null } = {}) {
  const nazev = radek(originalName).slice(0, LIMITY_PLETARKY.nazevUkazky) || soubor.filename;
  const [row] = await tx`
    INSERT INTO attachments
      (path, original_name, mime, size, sha256, category, sort_order, pletarka_id, airtable_id, uploaded_by)
    VALUES (${soubor.filename}, ${nazev}, ${soubor.mime}, ${soubor.size}, ${soubor.sha}, 'ukazka',
            COALESCE((SELECT MAX(sort_order) + 1 FROM attachments WHERE pletarka_id = ${pletarkaId}), 0),
            ${pletarkaId}, ${airtableId}, ${uzivatelId})
    RETURNING id, path, original_name, mime, size, category, sort_order
  `;
  return row;
}

/**
 * Ukázka k existujícímu profilu najednou: soubor na disk, pak řádek. Pro
 * nahrání obsluhou. Převod trvá i sekundy, proto se profil zamkne a ověří až
 * po něm: když ho mezitím někdo smazal, zbyl z něj třeba jen záznam a cizí
 * klíč by ukázku nezastavil. Když se řádek nezapíše, soubor se smaže; když
 * spadne spojení až při potvrzení transakce, zůstane, řádek v databázi být může.
 * Vrací řádek přílohy, nebo { chyba }: 'profil-smazan', nebo kód převodu
 * z ulozSouborUkazky().
 */
export async function pridejUkazku(sql, pletarkaId, { buf, mime, originalName = '', uzivatelId = null, airtableId = null, archive = false, sharp, log = null }) {
  const soubor = await ulozSouborUkazky(buf, mime, { log, archive, sharp });
  if (soubor.chyba) return soubor;
  let ukazka = null;
  try {
    await sql.begin(async (tx) => {
      const [p] = await tx`SELECT profil_smazan_at FROM pletarky WHERE id = ${pletarkaId} FOR UPDATE`;
      if (p && !p.profil_smazan_at) ukazka = await zapisUkazku(tx, pletarkaId, soubor, { originalName, uzivatelId, airtableId });
    });
  } finally {
    if (!ukazka) await deleteAttachment(soubor.filename);
  }
  return ukazka ?? { chyba: 'profil-smazan' };
}

/** Smaže jednu ukázku pletařky (jen její vlastní) a po zápisu i soubor. Vrací true, když byla. */
export async function smazatUkazku(sql, pletarkaId, prilohaId) {
  const id = Number(prilohaId);
  if (!Number.isInteger(id) || id <= 0) return false;
  const [row] = await sql`DELETE FROM attachments WHERE id = ${id} AND pletarka_id = ${String(pletarkaId)} RETURNING path`;
  if (!row) return false;
  const [drzeny] = await sql`SELECT 1 FROM attachment_files WHERE path = ${row.path} LIMIT 1`;
  if (!drzeny) await deleteAttachment(row.path);
  return true;
}

// ── API e-shopu ────────────────────────────────────────────────

/** Má e-shop pletařky? Brána API: jen e-shop s výrobními kroky poptávek (Dílna). */
export async function maPletarky(sql, shopId) {
  const [r] = await sql`SELECT vyrobni_kroky FROM shop_poptavky WHERE shop_id = ${shopId}`;
  return Boolean(r?.vyrobni_kroky);
}

/**
 * Tvar id účtu z e-shopu (crm_contacts.id): neprázdné, nejvýš 100 znaků, bez
 * bílých a řídicích znaků. NUL by Postgres u textového parametru odmítl
 * (22021) a API by vrátilo 500 místo 404. Sdílí registrace i routy :userId.
 */
export function platneUserId(userId) {
  const id = typeof userId === 'string' ? userId : '';
  return Boolean(id) && id.length <= 100 && !/[\s\x00-\x1F\x7F]/.test(id);
}

/**
 * Profil pro API e-shopu: `userId` = crm_contacts.id registrovaného a aktivního
 * účtu téhož e-shopu s profilem (ne záznamem po odvolání). Jinak null, i pro
 * id nepřípustného tvaru (platneUserId).
 */
export async function pletarkaProEshop(sql, shopId, userId) {
  if (!platneUserId(userId)) return null;
  const [p] = await sql`
    SELECT ${sloupceP(sql)}
      FROM pletarky p
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
     WHERE p.contact_id = ${String(userId)} AND p.shop_id = ${shopId}
       AND cs.is_registered AND cs.active AND p.profil_smazan_at IS NULL
  `;
  return p ?? null;
}

/**
 * GET /api/eshop/pletarky/:userId: výslovný seznam polí. Nikdy
 * poznamka_obsluhy, airtable_ids, externi_id, created_by, modified_by ani text
 * souhlasu z registrace. `souhlas` = souhlas s podmínkami spolupráce (hodnota
 * ze stavPodminek()).
 */
export function pletarkaProApi(p, pocty = { cekaNaOdpoved: 0, rozpracovane: 0, kVyrizeni: 0 }, souhlas = null) {
  return {
    id: p.id,
    stav: p.stav,
    emailOveren: p.email_overen_at !== null && p.email_overen_at !== undefined,
    registrovana: new Date(p.registrovana_at).toISOString(),
    smazatPo: jenDatum(p.smazat_po),
    profil: {
      dovednosti: [...(p.dovednosti || [])],
      kapacita: p.kapacita,
      region: p.region,
      zkusenost: p.zkusenost,
      oSobe: p.o_sobe,
      ico: p.ico,
      firmaAres: p.firma_ares,
      vydejniMistoId: p.vydejni_misto_id,
      vydejniMisto: p.vydejni_misto,
    },
    pocty: { cekaNaOdpoved: pocty.cekaNaOdpoved, rozpracovane: pocty.rozpracovane, kVyrizeni: pocty.kVyrizeni },
    podminky: podminkyProApi(p, souhlas),
  };
}

/** Odpověď registrace (201 i opakování 200): výslovný seznam polí. */
export function odpovedRegistrace(p) {
  return {
    id: p.id,
    userId: p.contact_id,
    novyUcet: Boolean(p.novy_ucet),
    stav: p.stav,
    adresa: `/crm/pletarky/${p.id}`,
  };
}

/**
 * Seznam pro slevu v e-shopu: profily s aktivním registrovaným účtem
 * e-shopu, bez záznamů po odvolání. sleva = stav Spolupracuje a lhůta
 * neprošla. Potvrzení e-mailu tu není, to kontroluje e-shop sám.
 * Vrací [{ email (malými písmeny), sleva }].
 */
export async function seznamProEshop(sql, shopId, dnes = prazskeDatum(new Date())) {
  // Jeden řádek na adresu: e-shop hledá účet podle e-mailu a bere nejstarší kontakt.
  const radky = await sql`
    SELECT DISTINCT ON (LOWER(c.email)) LOWER(c.email) AS email,
           (p.stav = 'spolupracuje' AND p.smazat_po >= ${dnes}::date) AS sleva
      FROM pletarky p
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      JOIN crm_contacts c       ON c.id = p.contact_id
     WHERE p.shop_id = ${shopId} AND p.profil_smazan_at IS NULL
       AND cs.is_registered AND cs.active AND COALESCE(c.email, '') <> ''
     ORDER BY LOWER(c.email), c.created_at, c.id
  `;
  return radky.map((r) => ({ email: r.email, sleva: r.sleva }));
}

/** Odmítnutá registrace (stav a kód API); vyhazuje se z transakce, ať se vrátí. */
class OdmitnutaRegistrace extends Error {
  constructor(status, kod) {
    super(kod);
    this.status = status;
    this.kod = kod;
  }
}

/** Dřívější registrace podle klíče odesílatele i s e-mailem účtu, nebo null. */
async function podleExternihoId(sql, shopId, externiId) {
  const [p] = await sql`
    SELECT p.id, p.contact_id, p.stav, p.novy_ucet, LOWER(c.email) AS email
      FROM pletarky p JOIN crm_contacts c ON c.id = p.contact_id
     WHERE p.shop_id = ${shopId} AND p.externi_id = ${externiId}
  `;
  return p ?? null;
}

/** Opakování se stejným externiId: totéž tělo (200), nebo jiný účet (409). */
function opakovani(drive, data) {
  const sedi = data.varianta === 'novy' ? drive.email === data.ucet.email : drive.contact_id === data.userId;
  return sedi ? { status: 200, body: odpovedRegistrace(drive) } : { status: 409, kod: 'externi-id-obsazeno' };
}

/**
 * Registrace pletařky z formuláře e-shopu (data z registraceZApi()).
 *
 * Pořadí kroků (plán A3):
 *  1. Profil podle (shop_id, externi_id): sedí-li e-mail (novy) nebo userId
 *     (ucet), vrátí 200 s týmž tělem jako napoprvé, jinak 409.
 *  2. Soubor ukázky na disk, pak transakce se zámkem
 *     pg_advisory_xact_lock(52_005, hashtext(shop_id || ':' || externiId))
 *     a znovu krok 1. Bez zámku by druhý souběžný pokus narazil na už
 *     registrovaný účet a dostal 409 ucet-existuje.
 *  3. Teprve pak účet: varianta novy registrujUcetEshopu() i s hashem hesla
 *     (existující registrovaný účet = vždy 409 ucet-existuje, ať se nedá
 *     zjistit, že adresa patří pletařce); varianta ucet ověří userId
 *     (registrovaný a aktivní účet tohoto e-shopu, jinak 404 ucet-nenalezen)
 *     a 409 uz-pletarka, když účet profil nebo záznam po vyřazení má.
 *     Neprázdný telefon přepíše telefon účtu e-shopu, emailOveren zapíše
 *     potvrzení. Pak profil (stav Spolupracuje) a řádek ukázky.
 *
 * Účet, hash hesla i profil vzniknou v jedné transakci. Soubor ukázky se
 * při odmítnutí, opakování nebo chybě smaže.
 *
 * Vrací { status: 201|200, body } nebo { status, kod } (409/404).
 */
export async function registrujPletarku(sql, shop, data, { log = null } = {}) {
  const drive = await podleExternihoId(sql, shop.id, data.externiId);
  if (drive) return opakovani(drive, data);

  const soubor = data.ukazka ? await ulozSouborUkazky(data.ukazka.buf, data.ukazka.mime, { log, archive: true }) : null;
  const smazSoubor = () => (soubor ? deleteAttachment(soubor.filename).catch(() => {}) : null);

  let vysledek;
  try {
    vysledek = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${ZAMEK_REGISTRACE_PLETARKY}::int, hashtext(${String(shop.id)}::text || ':' || ${data.externiId}::text))`;
      const znovu = await podleExternihoId(tx, shop.id, data.externiId);
      if (znovu) return opakovani(znovu, data);

      let contactId;
      let novyUcet = false;
      let emailOverenAt = null;
      if (data.varianta === 'novy') {
        try {
          ({ contactId, novyUcet } = await registrujUcetEshopu(tx, shop, data.ucet, { pwdhash: data.ucet.pwdhash }));
        } catch (err) {
          if (err instanceof UzRegistrovan) throw new OdmitnutaRegistrace(409, 'ucet-existuje');
          throw err;
        }
      } else {
        const [ucet] = await tx`
          SELECT contact_id FROM crm_contact_shops
           WHERE contact_id = ${data.userId} AND shop_id = ${shop.id} AND is_registered AND active
           FOR UPDATE
        `;
        if (!ucet) throw new OdmitnutaRegistrace(404, 'ucet-nenalezen');
        contactId = ucet.contact_id;
        const [profil] = await tx`SELECT 1 FROM pletarky WHERE contact_id = ${contactId} AND shop_id = ${shop.id}`;
        if (profil) throw new OdmitnutaRegistrace(409, 'uz-pletarka');
        // Telefon zadala právě teď: jen do účtu e-shopu, nikdy do crm_contacts.
        if (data.telefon) {
          await tx`
            UPDATE crm_contact_shops SET phone = ${data.telefon}, modified_at = NOW()
             WHERE contact_id = ${contactId} AND shop_id = ${shop.id}
          `;
        }
        if (data.emailOveren) emailOverenAt = new Date();
      }

      let p;
      try {
        p = await zalozPletarku(tx, {
          contactId, shopId: shop.id, zdroj: data.varianta === 'novy' ? 'formular-novy' : 'formular-ucet',
          profil: data.profil, emailOverenAt, souhlasText: data.souhlasText, souhlasAt: data.souhlasAt,
          externiId: data.externiId, novyUcet,
        });
      } catch (err) {
        // Profil u účtu, který nebyl registrovaný (host s profilem): u nového
        // účtu se navenek nesmí lišit od existujícího účtu.
        if (err instanceof UzPletarka) throw new OdmitnutaRegistrace(409, data.varianta === 'novy' ? 'ucet-existuje' : 'uz-pletarka');
        throw err;
      }
      if (soubor) await zapisUkazku(tx, p.id, soubor, { originalName: data.ukazka.nazev });
      return { status: 201, body: odpovedRegistrace(p) };
    });
  } catch (err) {
    await smazSoubor();
    if (err instanceof OdmitnutaRegistrace) return { status: err.status, kod: err.kod };
    throw err;
  }
  if (vysledek.status !== 201) await smazSoubor();
  return vysledek;
}

// ── Obrazovky CRM (src/routes/pletarky.js, detail kontaktu) ─────

/** E-shopy s pletařkami (výrobní kroky poptávek, dnes Dílna): kam jde pletařku založit ručně. */
export async function eshopyPletarek(sql) {
  return sql`
    SELECT s.id, s.name, s.slug, s.active
      FROM shops s JOIN shop_poptavky sp ON sp.shop_id = s.id
     WHERE sp.vyrobni_kroky
     ORDER BY s.id
  `;
}

/**
 * Formulář ručního založení (modal na seznamu CRM → Pletařky): účet e-shopu
 * (email, jmeno, prijmeni, telefon), profil (SLOUPCE_PROFILU a
 * poznamka_obsluhy, nepovinný, doplní se i na detailu) a povinně, jak a kdy
 * pletařka dala souhlas (souhlas_text a den souhlas_den, ne v budoucnosti).
 * Dnešní souhlas dostane čas zápisu, starší poledne svého dne (jako ručně
 * zapsaná poptávka). `dnes` je pražské datum.
 *
 * Vrací { data: { ucet, profil, poznamkaObsluhy, souhlasText, souhlasAt },
 * chyby: { pole: kód } } s kódy povinne, email, telefon, dlouhe, neplatne,
 * datum, budoucnost a kódy normalizujPole().
 */
export function zalozeniZFormulare(vstup, { dnes = prazskeDatum(new Date()), ted = new Date() } = {}) {
  const v = objekt(vstup) || {};
  const chyby = {};

  const email = (textPole(v.email) ?? '').toLowerCase();
  if (!email) chyby.email = 'povinne';
  else if (email.length > LIMITY_PLETARKY.email || !platnyEmail(email)) chyby.email = 'email';
  const jmeno = textPole(v.jmeno);
  if (jmeno === null) chyby.jmeno = 'neplatne';
  else if (!jmeno) chyby.jmeno = 'povinne';
  else if (jmeno.length > LIMITY_PLETARKY.jmeno) chyby.jmeno = 'dlouhe';
  const prijmeni = textPole(v.prijmeni);
  if (prijmeni === null) chyby.prijmeni = 'neplatne';
  else if (prijmeni.length > LIMITY_PLETARKY.prijmeni) chyby.prijmeni = 'dlouhe';
  const telefon = telefonPole(v.telefon);
  if (telefon === null) chyby.telefon = 'telefon';

  const { data: profil, chyby: chybyProfilu } = normalizujPole(v, { povolene: [...SLOUPCE_PROFILU, 'poznamka_obsluhy'] });
  Object.assign(chyby, chybyProfilu);

  const souhlasText = typeof v.souhlas_text === 'string' ? text(v.souhlas_text) : '';
  if (!souhlasText) chyby.souhlas_text = 'povinne';
  else if (souhlasText.length > LIMITY_PLETARKY.souhlasText) chyby.souhlas_text = 'dlouhe';
  const den = typeof v.souhlas_den === 'string' ? jenDatum(v.souhlas_den.trim()) : null;
  if (!den) chyby.souhlas_den = 'datum';
  else if (den > dnes) chyby.souhlas_den = 'budoucnost';
  const souhlasAt = den && den <= dnes ? (den === dnes ? ted : new Date(`${den}T12:00:00Z`)) : null;

  const { poznamka_obsluhy: poznamkaObsluhy = '', ...sloupceProfilu } = profil;
  return {
    data: {
      ucet: { email, jmeno: jmeno ?? '', prijmeni: prijmeni ?? '', telefon: telefon ?? '' },
      profil: sloupceProfilu, poznamkaObsluhy, souhlasText, souhlasAt,
    },
    chyby,
  };
}

/**
 * Ruční založení obsluhou v jedné transakci: účet e-shopu přes
 * registrujUcetEshopu() s `existujici` (už registrovaný účet se jen použije,
 * heslo ani profil účtu se nemění) a profil se zdrojem 'obsluha'. Heslo si
 * pletařka nastaví z pozvánky (src/pletarky-pozvanka.js).
 *
 * Host z objednávky se povýší na registrovaný účet. registrujUcetEshopu()
 * by jeho účet přepsal jen tím, co dostane: nevyplněné příjmení a telefon
 * by jako '' zakryly údaje z objednávky, firma a adresa by zmizely a souhlas
 * s marketingem by se vypnul. Host proto dostane své dosavadní údaje (jako
 * u importu), jen vyplněné jméno, příjmení a telefon z modalu mají přednost,
 * protože je obsluha zadala teď.
 *
 * Kontakt z CRM bez účtu v tomhle e-shopu dostane nový účet. Prázdné jméno,
 * příjmení a telefon z modalu se doplní z kontaktu (jinak by je '' v účtu
 * zakrylo); firma, adresa ani souhlas s marketingem se z kontaktu nepřebírají,
 * ty patří účtu jiného e-shopu nebo obchodnímu vztahu.
 *
 * shop = { id, name } z eshopyPletarek(), data ze zalozeniZFormulare().
 * Vrací { id, contactId, novyUcet }, nebo { chyba: 'uz-pletarka', id }, když
 * účet už profil nebo záznam po odvolání souhlasu má (id toho profilu).
 */
export async function zalozPletarkuObsluhou(sql, shop, data, { uzivatelId = null } = {}) {
  try {
    return await sql.begin(async (tx) => {
      // Zámek drží týž řádek kontaktu, který pak zamyká registrujUcetEshopu().
      const puvodni = await ucetPodleEmailu(tx, shop.id, data.ucet.email, { zamknout: true });
      const druh = druhUctu(puvodni);
      const doplnene = druh === 'host' || druh === 'kontakt'
        ? {
          email: data.ucet.email,
          jmeno: data.ucet.jmeno || puvodni.jmeno,
          prijmeni: data.ucet.prijmeni || puvodni.prijmeni,
          telefon: data.ucet.telefon || puvodni.telefon,
        }
        : null;
      const udaje = druh === 'host'
        ? {
          ...doplnene,
          firma: puvodni.firma, ulice: puvodni.ulice, mesto: puvodni.mesto, psc: puvodni.psc,
          souhlasMarketing: puvodni.marketing,
        }
        : doplnene ?? data.ucet;
      const { contactId, novyUcet } = await registrujUcetEshopu(tx, shop, udaje, { existujici: true });
      const p = await zalozPletarku(tx, {
        contactId, shopId: shop.id, zdroj: 'obsluha', profil: data.profil,
        souhlasText: data.souhlasText, souhlasAt: data.souhlasAt, poznamkaObsluhy: data.poznamkaObsluhy,
        novyUcet, uzivatelId,
      });
      return { id: p.id, contactId, novyUcet };
    });
  } catch (err) {
    if (!(err instanceof UzPletarka)) throw err;
    // Týž kontakt jako v registrujUcetEshopu(): nejstarší s touto adresou.
    const [p] = await sql`
      SELECT p.id
        FROM crm_contacts c JOIN pletarky p ON p.contact_id = c.id AND p.shop_id = ${shop.id}
       WHERE LOWER(c.email) = ${data.ucet.email}
       ORDER BY c.created_at LIMIT 1
    `;
    return { chyba: 'uz-pletarka', id: p?.id ?? null };
  }
}

/**
 * Profil pletařky kontaktu pro záložku Pletařka v detailu kontaktu (jen ke
 * čtení) a odznak. Kontakt má profil nejvýš v jednom e-shopu s pletařkami;
 * kdyby jich bylo víc, přednost má živý profil před záznamem po odvolání
 * souhlasu a pak nejnovější registrace. Null, když profil není.
 */
export async function pletarkaKontaktu(sql, contactId) {
  const [p] = await sql`
    SELECT p.id, p.shop_id, p.stav, p.email_overen_at, p.dovednosti, p.kapacita, p.region,
           p.registrovana_at, p.smazat_po, p.profil_smazan_at,
           (cs.password_backup <> '') AS ma_heslo, s.name AS eshop_nazev
      FROM pletarky p
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      JOIN shops s              ON s.id = p.shop_id
     WHERE p.contact_id = ${String(contactId)}
     ORDER BY (p.profil_smazan_at IS NULL) DESC, p.registrovana_at DESC, p.id DESC
     LIMIT 1
  `;
  return p ?? null;
}
