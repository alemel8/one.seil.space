// Zadání poptávky pro pletařky (etapa 2, migrace 066): co smí pletařce odejít.
//
// Pletařka dostane zadání e-mailem (src/pletarky-rozeslani.js) a později
// i v administraci e-shopu přes API (GET …/pletarky/:userId/poptavky/:rid).
// Obě cesty berou obsah odsud, ať je bílý seznam na jednom místě:
//
//   • číslo poptávky, co uplést, velikost a míry, příze, termín a poznámka
//     zákazníka (zprava); zboží jen jako název a počet z poptavky_polozky;
//   • nikdy jméno, e-mail, telefon, firma, IČO, název poptávky (nese jméno
//     zákazníka), poznámka obsluhy, historie, ceny ani údaj „kosik“ (e-shop
//     do něj píše i ceny, src/lib/zakazky/kosik.ts v e-shopu).
//
// Volné texty píše zákazník a automatika je pošle bez kontroly obsluhy.
// Proto vycistiText(): pryč jdou e-mailové adresy, telefonní čísla a ceny
// a přesné výskyty údajů té poptávky (celé jméno i jeho slova delší než
// 2 znaky, firma, IČO, e-mail, telefon i bez mezer a předvolby) se nahradí
// „…“ bez ohledu na velikost písmen a diakritiku. IČO se nahradí i nalepené
// na písmena (DIČ „CZ12345678“) a číslice IČO a telefonu i s jinými
// oddělovači („777 – 123 – 456“, „123 45 678“), telefon i s 00420/00421 nebo
// s domácí nulou („0905 123 456“). Skloňované tvary jména
// („Nováková“ → „Novákové“) se nepoznají; poznámku se jménem v jiném pádě
// musí zachytit obsluha, automatika ji pošle.
//
// Texty, které píše obsluha k dotazům pletařek (src/pletarky-otazky.js), se
// neposílají čištěné, jen se kontrolují: nalezyTextu() řekne, co by
// vycistiText() vynechal (jde i o velikosti 110/116/122, proto to obsluha
// smí potvrdit), obsahujeKontakt() hledá e-mail, telefon a IČO té osoby
// a takový text neodejde nikdy.
//
// Předloha = přílohy poptávky s kategorií predloha (podklady obsluhy nikdy).
// Posílají se jen obrázky JPEG, PNG a WebP podle prvních bajtů, vždy
// přeuložené přes sharp: rotate() srovná orientaci a bez withMetadata()
// zmizí EXIF (GPS z mobilu), XMP i ICC. Jméno je vždy predloha-<n>.<ext>
// (n = pořadí mezi předlohami poptávky), nikdy original_name. PDF, SVG, HTML,
// HEIC, neznámý typ, chybějící soubor, chybějící sharp nebo nečitelný obrázek
// se nepřikládá nikdy a výsledek řekne proč (karta: „předlohu pošlete ručně“).

import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { MEDIA_DIR, loadSharp } from './attachments.js';
import { STROP_PRILOH_B } from './email.js';
import { banner, cta, emailShell, esc, infoBlock, infoRow, sectionLabel } from './email-templates.js';
import { typSouboru } from './poptavky.js';
import { PLATNOST_NABIDKY_DNU } from './pletarky-dohoda.js';

// ── Bílý seznam ────────────────────────────────────────────────

/**
 * Údaje poptávky, které pletařka vidí: [klíč v udaje, pole zadání, popisek].
 * Klíče posílá formulář Dílny „Upleteme za vás“ a stejné mají poptávky
 * převzaté z Airtable. Cokoli jiného z udaje (kosik, email_neplatny, …) se
 * nepřebírá.
 */
export const UDAJE_ZADANI = Object.freeze([
  ['druh', 'coUplest', 'Co uplést'],
  ['velikost', 'velikost', 'Velikost a míry'],
  ['prize', 'prize', 'Příze'],
  ['termin', 'termin', 'Termín zákazníka'],
]);

// ── Čištění volných textů ──────────────────────────────────────

const ELIPSA = '…';
const ZNAK_SLOVA = /[\p{L}\p{N}]/u;
const CISLICE = /\p{N}/u;
const JEN_CISLICE = /^\p{N}+$/u;
// Běh číslic s oddělovači uvnitř („0905 123 456“, „777 – 123 – 456“, „123 45 678“).
const BEH_CISLIC = /(?<!\p{N})\p{N}(?:[ \t .\-/–()]*\p{N})*/gu;
/** Číslo bez předvolby 420/421 (i s 00) a bez domácí nuly, když zbude 9 číslic. */
const narodniCislo = (cislice) => cislice.replace(/^(?:(?:00)?42[01]|0)(?=\d{9}$)/, '');
// Řídicí znaky a obracení směru textu (stejně jako radek() v src/poptavky.js).
const RIDICI = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F‪-‮⁦-⁩]/g;

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu;
// Telefon: 9 číslic po trojicích (nebo 3-2-2-2) s nejvýš jedním oddělovačem
// mezi skupinami, volitelně s předvolbou (+420, 00420, 420). Datum ani míry
// („do 20. 12. 2026“, „96 cm“) tomu neodpovídají.
const ODD = '[ \\u00a0.\\-/]?';
const TELEFON = new RegExp(
  `(?<![\\p{N}+])(?:(?:\\+|00)\\d{1,3}${ODD}|42[01]${ODD})?`
  + `\\(?\\d{3}\\)?(?:${ODD}\\d{3}${ODD}\\d{3}|${ODD}\\d{2}${ODD}\\d{2}${ODD}\\d{2})(?!\\p{N})`,
  'gu',
);
// Ceny: částka s měnou, „1 500,-“ a samotná měna.
const CASTKA_S_MENOU = /\d[\d  .,]*\s?(?:,-\s?)?(?:kč|kc|czk|korun\p{L}*|eur|€)(?!\p{L})/giu;
const CASTKA_S_CARKOU = /\d[\d  .]*,-/gu;
const MENA = /(?<!\p{L})(?:kč|czk|eur)(?!\p{L})|€/giu;

/** Text bez diakritiky malými písmeny a ke každé jeho jednotce úsek v originálu. */
function slozit(text) {
  let s = '';
  const od = [];
  const po = [];
  for (let i = 0; i < text.length;) {
    const znak = String.fromCodePoint(text.codePointAt(i));
    const slozeny = znak.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
    for (let k = 0; k < slozeny.length; k++) {
      od.push(i);
      po.push(i + znak.length);
    }
    s += slozeny;
    i += znak.length;
  }
  return { s, od, po };
}

const slozeny = (text) => slozit(String(text ?? '')).s;

/** Nahradí „…“ (nebo tím, co vrátí `nahrad`) výskyty hledaných (už složených) řetězců jako celá slova. */
function nahradVyskyty(text, hledane, nahrad = () => ELIPSA) {
  if (!text || !hledane.length) return text;
  const { s, od, po } = slozit(text);
  const useky = [];
  for (const h of hledane) {
    // IČO a číslice telefonu hlídají hranici jen proti číslicím: DIČ „CZ12345678“ je IČO s předponou.
    const hranice = JEN_CISLICE.test(h) ? CISLICE : ZNAK_SLOVA;
    for (let i = s.indexOf(h); i !== -1; i = s.indexOf(h, i + 1)) {
      const konec = i + h.length;
      const pred = i > 0 ? s[i - 1] : '';
      const za = konec < s.length ? s[konec] : '';
      if (hranice.test(pred) || hranice.test(za)) continue;
      useky.push([od[i], po[konec - 1]]);
    }
  }
  if (!useky.length) return text;
  useky.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const spojene = [];
  for (const [a, b] of useky) {
    const posledni = spojene[spojene.length - 1];
    if (posledni && a <= posledni[1]) posledni[1] = Math.max(posledni[1], b);
    else spojene.push([a, b]);
  }
  let vysledek = '';
  let pozice = 0;
  for (const [a, b] of spojene) {
    vysledek += text.slice(pozice, a) + nahrad(text.slice(a, b));
    pozice = b;
  }
  return vysledek + text.slice(pozice);
}

/**
 * Údaje zákazníka té poptávky, které se ve volném textu nahradí „…“: celé
 * jméno a jeho slova delší než 2 znaky, firma, IČO (i bez úvodních nul)
 * a e-mail a telefon (i bez mezer, jen číslice, bez předvolby 420/421 a bez
 * domácí nuly). Čistě číselné údaje (IČO, číslice telefonu) vycistiText()
 * hledá i nalepené na písmena a s jinými oddělovači. Vrací složené řetězce
 * (bez diakritiky, malými písmeny) od nejdelšího, vstup pro vycistiText().
 */
export function citliveUdaje(poptavka = {}) {
  const hodnoty = new Set();
  const pridej = (hodnota, nejmene = 3) => {
    const t = String(hodnota ?? '').replace(/\s+/g, ' ').trim();
    if (t.length >= nejmene) hodnoty.add(slozeny(t));
  };
  const jmeno = String(poptavka.jmeno ?? '');
  pridej(jmeno);
  for (const slovo of jmeno.split(/[^\p{L}\p{N}]+/u)) if (slovo.length > 2) pridej(slovo);
  pridej(poptavka.firma);
  pridej(poptavka.ico, 5);
  // IČO se ukládá doplněné nulou (normalizujIco), zákazník ho píše i bez ní.
  pridej(String(poptavka.ico ?? '').replace(/^0+/, ''), 5);
  pridej(poptavka.email);
  const telefon = String(poptavka.telefon ?? '').trim();
  if (telefon) {
    const cislice = telefon.replace(/\D/g, '');
    pridej(telefon, 6);
    pridej(telefon.replace(/\s+/g, ''), 6);
    pridej(cislice, 6);
    pridej(narodniCislo(cislice), 6);
    if (cislice.length > 9) pridej(cislice.slice(-9), 9);
  }
  return [...hodnoty].sort((a, b) => b.length - a.length);
}

/**
 * Volný text pro pletařku: bez e-mailových adres, telefonních čísel a cen,
 * s „…“ místo údajů zákazníka (`citlive` z citliveUdaje()). Zalomení řádků
 * zůstávají.
 */
export function vycistiText(text, citlive = []) {
  let t = String(text ?? '').replace(/\r\n?/g, '\n').replace(RIDICI, '');
  t = t.replace(EMAIL, ELIPSA).replace(TELEFON, ELIPSA);
  t = nahradVyskyty(t, citlive);
  // Číslice IČO a telefonu zákazníka i s jinými oddělovači a s předvolbou nebo domácí nulou.
  const cisla = new Set(citlive.filter((h) => JEN_CISLICE.test(h)));
  if (cisla.size) {
    t = t.replace(BEH_CISLIC, (beh) => {
      const c = beh.replace(/\D/g, '');
      return cisla.has(c) || cisla.has(narodniCislo(c)) ? ELIPSA : beh;
    });
  }
  t = t.replace(CASTKA_S_MENOU, ELIPSA).replace(CASTKA_S_CARKOU, ELIPSA).replace(MENA, ELIPSA);
  return t.replace(/…(?:[ \t]*…)+/g, ELIPSA).trim();
}

// ── Kontrola textů obsluhy ─────────────────────────────────────

/** Text bez e-mailových adres (první krok vycistiText()), každou nahradí tím, co vrátí `nahrad`. */
export const bezEmailu = (text, nahrad = () => ELIPSA) => String(text ?? '').replace(EMAIL, nahrad);

/**
 * Co by vycistiText() z textu vynechal: [{ druh, text }] v pořadí jeho kroků,
 * úryvek v původním znění. druh 'email', 'telefon', 'udaj' (jméno, firma, IČO
 * a další z `citlive`), 'castka'. Prázdné pole = text by zůstal beze změny
 * (kroky jsou tytéž, hlídá test).
 */
export function nalezyTextu(text, citlive = []) {
  const nalezy = [];
  const zapis = (druh) => (uryvek) => {
    nalezy.push({ druh, text: uryvek.trim() });
    return ELIPSA;
  };
  let t = String(text ?? '').replace(/\r\n?/g, '\n').replace(RIDICI, '');
  t = t.replace(EMAIL, zapis('email')).replace(TELEFON, zapis('telefon'));
  t = nahradVyskyty(t, citlive, zapis('udaj'));
  const cisla = new Set(citlive.filter((h) => JEN_CISLICE.test(h)));
  if (cisla.size) {
    t = t.replace(BEH_CISLIC, (beh) => {
      const c = beh.replace(/\D/g, '');
      return cisla.has(c) || cisla.has(narodniCislo(c)) ? zapis('udaj')(beh) : beh;
    });
  }
  t.replace(CASTKA_S_MENOU, zapis('castka')).replace(CASTKA_S_CARKOU, zapis('castka')).replace(MENA, zapis('castka'));
  return nalezy;
}

// Číslice s jakýmkoli oddělovačem do tří znaků („777, 123, 456“, nezlomitelné mezery).
const BEH_VOLNY = /\p{N}(?:[^\p{L}\p{N}]{0,3}\p{N})*/gu;
/** Nejvíc číslic v telefonu: 00 a 15 číslic mezinárodního čísla. */
const NEJVIC_CISLIC = 17;

/** Čísla složená z po sobě jdoucích skupin číslic: „do 20. 12. 777 123 456“ dá mezi jinými „777123456“. */
function* cislaVTextu(text) {
  for (const [beh] of String(text ?? '').matchAll(BEH_VOLNY)) {
    const skupiny = beh.match(/\p{N}+/gu);
    for (let i = 0; i < skupiny.length; i++) {
      let cislo = '';
      for (let j = i; j < skupiny.length && cislo.length + skupiny[j].length <= NEJVIC_CISLIC; j++) {
        cislo += skupiny[j];
        yield cislo;
      }
    }
  }
}

const bezMezerAdresy = (text) => String(text ?? '').replace(/\s*([@.])\s*/g, '$1');

/**
 * Je v textu e-mail, telefon nebo IČO té osoby? Hledají se jen její údaje,
 * žádné obecné vzory (velikosti 110/116/122 vypadají jako telefon), zato
 * v jakémkoli zápisu: jiná velikost písmen, mezery kolem zavináče, čísla po
 * skupinách, s předvolbou i bez ní, nalepená na písmena (DIČ) i za jiným
 * číslem. V poli telefonu může být čísel víc.
 */
export function obsahujeKontakt(text, { email = '', telefon = '', ico = '' } = {}) {
  const t = String(text ?? '').replace(RIDICI, '');
  const adresa = bezMezerAdresy(email).trim();
  if (adresa.includes('@')) {
    const spojeny = bezMezerAdresy(t);
    if (nahradVyskyty(spojeny, citliveUdaje({ email: adresa })) !== spojeny) return true;
  }
  const cisla = new Set(citliveUdaje({ telefon, ico }).filter((h) => JEN_CISLICE.test(h)));
  for (const c of cislaVTextu(telefon)) if (c.length >= 9) cisla.add(c.slice(-9));
  if (!cisla.size) return false;
  for (const c of cislaVTextu(t)) if (cisla.has(c) || (c.length > 9 && cisla.has(c.slice(-9)))) return true;
  return false;
}

// ── Zadání ─────────────────────────────────────────────────────

export const jednoradkove = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

/**
 * Zadání zakázky pro pletařku (e-mail i API) podle bílého seznamu.
 *
 * poptavka: { cislo, jmeno, email, telefon, firma, ico, zprava, udaje }
 *           (osobní údaje jen kvůli čištění, ven nejdou)
 * polozky:  řádky poptavky_polozky [{ nazev, pocet }] (cena se nečte)
 *
 * Vrací { cislo, coUplest, velikost, prize, termin, poznamka,
 *         zbozi: [{ nazev, pocet }] }; chybějící údaj je ''.
 */
export function zadaniProPletarku(poptavka = {}, polozky = []) {
  const citlive = citliveUdaje(poptavka);
  const udaje = Array.isArray(poptavka.udaje) ? poptavka.udaje : [];
  const zadani = { cislo: jednoradkove(poptavka.cislo) };
  for (const [klic, pole] of UDAJE_ZADANI) {
    const udaj = udaje.find((u) => u && u.klic === klic);
    zadani[pole] = vycistiText(udaj?.hodnota ?? '', citlive);
  }
  zadani.coUplest = jednoradkove(zadani.coUplest);
  zadani.poznamka = vycistiText(poptavka.zprava ?? '', citlive);
  zadani.zbozi = (Array.isArray(polozky) ? polozky : [])
    .map((r) => ({ nazev: jednoradkove(vycistiText(r?.nazev ?? '', citlive)), pocet: Math.max(1, Number.parseInt(r?.pocet, 10) || 1) }))
    .filter((r) => r.nazev && r.nazev !== ELIPSA);
  return zadani;
}

/** Předmět e-mailu o zakázce: `nazev`, co uplést a číslo. Nikdy z `nazev` poptávky (nese jméno zákazníka). */
export function predmetZakazky(nazev, zadani = {}) {
  const co = jednoradkove(zadani.coUplest).slice(0, 80);
  const cislo = jednoradkove(zadani.cislo);
  return co ? `${nazev}: ${co} (${cislo})` : `${nazev} (${cislo})`;
}

/** Předmět e-mailu se zadáním. */
export const predmetZadani = (zadani = {}) => predmetZakazky('Nová zakázka k upletení', zadani);

/**
 * Společná upřesnění poptávky od nejstaršího: [{ dotaz, odpoved }]. Odpovědi
 * obsluhy, které dostaly všechny oslovené (řádky poptavky_otazky bez
 * oslovení, migrace 106). Dostane je se zadáním i pletařka oslovená později.
 */
export async function upresneniPoptavky(sql, poptavkaId) {
  const vsechna = await sql`
    SELECT text, odpoved FROM poptavky_otazky
     WHERE poptavka_id = ${String(poptavkaId)} AND osloveni_id IS NULL
     ORDER BY odpoved_at, id
  `;
  return vsechna.map((r) => ({ dotaz: r.text, odpoved: r.odpoved }));
}

/** Adresa stránky e-shopu z nastavení: bez lomítka na konci, jen http(s), jinak ''. */
export function adresaStranky(hodnota) {
  const odkaz = String(hodnota ?? '').trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(odkaz) ? odkaz : '';
}

/**
 * Adresa zakázek v účtu pletařky (Nastavení → Eshopy → Poptávky,
 * shop_poptavky.pletarky_odkaz) bez lomítka na konci, nebo ''. Prázdná
 * znamená, že e-shop stránky ještě nemá: e-maily pak zůstanou bez tlačítka.
 */
export async function odkazDoUctu(sql, shopId) {
  const [r] = await sql`SELECT pletarky_odkaz FROM shop_poptavky WHERE shop_id = ${shopId ?? null} AND vyrobni_kroky`;
  return adresaStranky(r?.pletarky_odkaz);
}

/** Adresa Podmínek spolupráce na webu e-shopu (shop_poptavky.podminky_odkaz), nebo ''. Znění má adresu `<odkaz>/<verze>`. */
export async function odkazNaPodminky(sql, shopId) {
  const [r] = await sql`SELECT podminky_odkaz FROM shop_poptavky WHERE shop_id = ${shopId ?? null} AND vyrobni_kroky`;
  return adresaStranky(r?.podminky_odkaz);
}

// ── Předloha ───────────────────────────────────────────────────

/** Typy, které se pletařce pošlou (podle prvních bajtů), a jejich přípona. */
export const TYPY_PREDLOHY = Object.freeze({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' });

/** Proč se předloha nepřiložila (karta, historie). */
export const DUVODY_PREDLOHY = Object.freeze({
  soubor: 'soubor chybí na disku',
  pdf: 'PDF se pletařkám automaticky neposílá',
  typ: 'jiný typ než obrázek JPEG, PNG nebo WebP',
  sharp: 'chybí převod obrázků (sharp)',
  necitelny: 'obrázek nejde přečíst',
  velikost: 'příliš velká na e-mail',
});

/** Jméno přílohy pro pletařku: predloha-<n>.<ext>. */
export function nazevPredlohy(n, mime) {
  return `predloha-${n}.${TYPY_PREDLOHY[mime] ?? 'jpg'}`;
}

/** Přílohy poptávky s kategorií predloha v pořadí karty: [{ id, path, mime, size, sort_order }]. */
export async function predlohyPoptavky(sql, poptavkaId) {
  return sql`
    SELECT id, path, mime, size, sort_order
      FROM attachments
     WHERE poptavka_id = ${String(poptavkaId)} AND category = 'predloha'
     ORDER BY sort_order, id
  `;
}

/**
 * Jedna předloha připravená k odeslání. `n` = pořadí mezi předlohami poptávky
 * (od 1), `nacti` = loader sharpu (test podstrčí chybějící).
 * Vrací { ok: true, n, filename, mime, buf }, nebo { ok: false, n, duvod }
 * s důvodem z DUVODY_PREDLOHY.
 */
export async function pripravPredlohu(priloha, n, { nacti = loadSharp } = {}) {
  const jmeno = path.basename(String(priloha?.path ?? ''));
  if (!/^[A-Za-z0-9._-]+$/.test(jmeno)) return { ok: false, n, duvod: 'soubor' };
  let vstup;
  try {
    vstup = await readFile(path.join(MEDIA_DIR, jmeno));
  } catch {
    return { ok: false, n, duvod: 'soubor' };
  }
  const typ = typSouboru(vstup);
  if (!TYPY_PREDLOHY[typ]) return { ok: false, n, duvod: typ === 'application/pdf' ? 'pdf' : 'typ' };
  const sharp = await nacti();
  if (!sharp) return { ok: false, n, duvod: 'sharp' };
  try {
    // Bez withMetadata(): sharp zahodí EXIF (i GPS), XMP a ICC.
    const obraz = sharp(vstup).rotate();
    const vystup = typ === 'image/png' ? obraz.png()
      : typ === 'image/webp' ? obraz.webp({ quality: 85 })
        : obraz.jpeg({ quality: 85, mozjpeg: true });
    const buf = await vystup.toBuffer();
    return { ok: true, n, filename: nazevPredlohy(n, typ), mime: typ, buf };
  } catch {
    return { ok: false, n, duvod: 'necitelny' };
  }
}

/**
 * Všechny předlohy poptávky jako přílohy e-mailu. Co se nevejde pod `strop`
 * (součet příloh), se nepřiloží s důvodem 'velikost'.
 * Vrací { pocet, prilohy: [{ filename, content }], vynechano: [{ n, duvod }] }.
 */
export async function predlohaProPletarky(sql, poptavkaId, { nacti = loadSharp, strop = STROP_PRILOH_B } = {}) {
  const radky = await predlohyPoptavky(sql, poptavkaId);
  const prilohy = [];
  const vynechano = [];
  let velikost = 0;
  for (const [i, radek] of radky.entries()) {
    const p = await pripravPredlohu(radek, i + 1, { nacti });
    if (!p.ok) {
      vynechano.push({ n: p.n, duvod: p.duvod });
    } else if (velikost + p.buf.length > strop) {
      vynechano.push({ n: p.n, duvod: 'velikost' });
    } else {
      velikost += p.buf.length;
      prilohy.push({ filename: p.filename, content: p.buf });
    }
  }
  return { pocet: radky.length, prilohy, vynechano };
}

/**
 * Jedna předloha podle id přílohy (API administrace, část B): jméno a obsah
 * stejně jako v e-mailu. Null, když příloha není předlohou té poptávky.
 * Oprávnění (oslovení, stav) kontroluje volající.
 */
export async function predlohaPodleId(sql, poptavkaId, prilohaId, { nacti = loadSharp } = {}) {
  const radky = await predlohyPoptavky(sql, poptavkaId);
  const i = radky.findIndex((r) => String(r.id) === String(prilohaId));
  if (i === -1) return null;
  return pripravPredlohu(radky[i], i + 1, { nacti });
}

// ── E-mail ─────────────────────────────────────────────────────

/** Odstavec e-mailu; `html` je hotové (volající escapuje). */
export const odstavec = (html, styl = 'font-size:14px;color:#334155;line-height:1.6;margin:0 0 16px') =>
  `<p style="${styl}">${html}</p>`;
/** Odkaz uvnitř věty e-mailu v barvě značky. */
export const odkazVeVete = (brand, adresa, text) => `<a href="${esc(adresa)}" style="color:${brand.color_primary}">${esc(text)}</a>`;
/** Text člověka do e-mailu: escapovaný, zalomení řádků zůstanou. */
export const radky = (text) => esc(text).replace(/\n/g, '<br>');
/** Šedý blok e-mailu s nadpisem; `html` je hotové (volající escapuje). */
const blok = (nadpis, html) => `<div style="background:#f4f4f5;border-radius:10px;padding:16px 20px;margin-bottom:20px">
          ${sectionLabel(nadpis)}
          ${html}
        </div>`;
/** Volný text v šedém bloku e-mailu, zalomení řádků zůstanou. */
export const blokTextu = (nadpis, text) =>
  blok(nadpis, `<div style="font-size:14px;color:#18181b;line-height:1.55">${radky(text)}</div>`);

/** Věta pod tlačítkem do účtu. */
export const VETA_PRIHLASENI = 'Přihlásíte se adresou, na kterou vám tento e-mail přišel. '
  + 'Když heslo nemáte nebo neznáte, zvolte Zapomenuté heslo.';

/** Tlačítko do účtu pletařky a pod ním menším písmem, jak se přihlásit. */
export const tlacitkoDoUctu = (brand, adresa, popisek) =>
  `${cta(brand, adresa, popisek)}\n${odstavec(esc(VETA_PRIHLASENI), 'font-size:12px;color:#64748b;line-height:1.5;text-align:center;margin:0 0 16px')}`;

/**
 * Obálka e-mailu pletařce ve vzhledu zákaznických e-mailů značky e-shopu
 * (emailShell). Bez právní řádky vystavovatele: pletařka jedná s e-shopem,
 * identita SEIL se jí neukazuje. `telo` je hotové HTML (volající escapuje).
 * Pro e-maily po rozhodnutí (src/pletarky-zakazky.js) stejně jako pro zadání;
 * `ton` = barva banneru (green, blue, amber, red).
 */
export function obalkaEmailuPletarce({ brand, subject, nadpis, podnadpis = '', telo, ton = 'blue' }) {
  return emailShell({
    brand,
    title: subject,
    bannerHtml: banner({ tone: ton, icon: '🧶', title: nadpis, subtitle: podnadpis }),
    body: telo,
  });
}

/**
 * Blok se zadáním zakázky (HTML) pro e-mail; zboží jako „počet × název“.
 * `doplneni` = společná upřesnění [{ dotaz, odpoved }] z upresneniPoptavky(),
 * bez nich je blok beze změny.
 */
export function blokZadani(zadani, { doplneni = [] } = {}) {
  const radek = (popisek, hodnota) => (hodnota ? infoRow(popisek, radky(hodnota)) : '');
  const udaje = [
    radek('Číslo zakázky', zadani.cislo),
    ...UDAJE_ZADANI.map(([, pole, popisek]) => radek(popisek, zadani[pole])),
  ].join('');
  const poznamka = zadani.poznamka ? blokTextu('Poznámka zákazníka', zadani.poznamka) : '';
  const zbozi = zadani.zbozi?.length
    ? blok('Zboží k zakázce', zadani.zbozi.map((r) => `<div style="font-size:14px;color:#18181b;padding:2px 0">${esc(`${r.pocet} × ${r.nazev}`)}</div>`).join(''))
    : '';
  const upresneni = doplneni.length
    ? blok('Upřesnění zadání', doplneni.map((d) => `<div style="font-size:14px;color:#18181b;line-height:1.55;padding:4px 0">
            <div style="color:#52525b">Dotaz: ${radky(d.dotaz)}</div>
            <div>Odpověď: ${radky(d.odpoved)}</div>
          </div>`).join(''))
    : '';
  return `${infoBlock('Zadání', udaje)}${poznamka}${zbozi}${upresneni}`;
}

/**
 * Věta o předloze podle výsledku predlohaProPletarky().
 * predloha: { povolena, pocet, prilohy, vynechano }; povolena = poptávka
 * s predloha_pletarkam (jinak předlohu dostane až vybraná pletařka).
 */
export function vetaOPredloze(predloha = {}) {
  const pocet = predloha.pocet || 0;
  const prilozeno = predloha.prilohy?.length || 0;
  const velka = (predloha.vynechano || []).some((v) => v.duvod === 'velikost');
  if (!pocet) return 'Zákazník předlohu nepřiložil.';
  if (!predloha.povolena) return 'Předlohu od zákazníka pošleme pletařce, které zakázku zadáme.';
  if (prilozeno === pocet) return pocet === 1 ? 'Předlohu od zákazníka najdete v příloze.' : 'Předlohy od zákazníka najdete v příloze.';
  if (!prilozeno) return velka ? 'Předloha je na e-mail příliš velká, pošleme vám ji zvlášť.' : 'Předlohu od zákazníka vám pošleme zvlášť.';
  return velka
    ? 'Část předlohy najdete v příloze, zbytek je na e-mail příliš velký a pošleme vám ho zvlášť.'
    : 'Část předlohy najdete v příloze, zbytek vám pošleme zvlášť.';
}

/**
 * Souhlas, který do odpovědi opíše pletařka bez účtu: všechno, co bez něj nejde
 * uložit (ulozSouhlas()), tedy podmínky, komu patří příze a kus, a bez IČO
 * i prohlášení. `zneni` upřesní, které podmínky (' ze dne …').
 */
export const souhlasKOdepsani = ({ zneni = '', bezIco = false } = {}) =>
  `Souhlasím s Podmínkami spolupráce${zneni} a s tím, že příze i kus patří SEIL s.r.o. (bod 4.2)${bezIco ? ', a potvrzuji prohlášení z bodu 13.2' : ''}.`;

/**
 * E-mail se zadáním zakázky pro pletařku. Čistá funkce (testy, náhled);
 * odesílá ho sendEmailPletarce() v src/email.js. S `odkaz` (odkazDoUctu())
 * nese tlačítko na seznam zakázek v účtu: id oslovení se v té chvíli teprve
 * zapisuje. `doplneni` = společná upřesnění. S `podminkyOdkaz`
 * (odkazNaPodminky()) k tomu řekne, do kdy nabídka platí, co je termín a jak
 * odsouhlasit podmínky, pletařce bez IČO (`bezIco`) i s prohlášením. Bez toho
 * všeho beze změny.
 * Vrací { subject, html }.
 */
export function emailZadaniPletarce({
  brand, zadani, predloha = {}, odkaz = '', doplneni = [], podminkyOdkaz = '', bezIco = false,
}) {
  const subject = predmetZadani(zadani);
  const telo = [
    odstavec('Dobrý den,', 'font-size:15px;color:#334155;margin:0 0 12px'),
    odstavec('máme novou zakázku k upletení. Posíláme zadání od zákazníka. Jeho jméno ani kontakt nepředáváme, domluva jde přes nás.'),
    blokZadani(zadani, { doplneni }),
    odstavec(esc(vetaOPredloze(predloha))),
    ...(odkaz ? [
      odstavec('<strong>Máte o zakázku zájem?</strong> Ve svém účtu nabídnete cenu za práci a termín, zeptáte se na podrobnosti, nebo zakázku odmítnete. Můžete také odpovědět na tento e-mail.'),
      tlacitkoDoUctu(brand, odkaz, 'Otevřít moje zakázky'),
      ...(podminkyOdkaz ? [
        odstavec(`Nabídka platí ${PLATNOST_NABIDKY_DNU} dnů. Termín je den, kdy kus předáte dopravci.`),
        odstavec(`Před první nabídkou prosím odsouhlaste ${odkazVeVete(brand, podminkyOdkaz, 'Podmínky spolupráce')} v účtu, nebo do odpovědi připište: <strong>${esc(souhlasKOdepsani({ bezIco }))}</strong>`),
      ] : []),
    ] : [
      odstavec('<strong>Máte o zakázku zájem?</strong> Prosíme, odpovězte na tento e-mail cenou za práci a termínem, nebo napište, že zakázku nechcete.'),
    ]),
  ].join('\n');
  const html = obalkaEmailuPletarce({ brand, subject, nadpis: 'Nová zakázka k upletení', podnadpis: zadani.cislo, telo });
  return { subject, html };
}
