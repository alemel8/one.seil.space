// Zakázky pletařek (etapa 2, migrace 066): odpovědi, výběr, zrušení a data
// pro administraci pletařky v e-shopu – jádro bez Fastify.
//
// Navazuje na rozeslání (src/pletarky-rozeslani.js): oslovení je řádek
// poptavky_pletarky. Pletařka odpoví cenou za práci a termínem, nebo zakázku
// odmítne (zapsatOdpoved: z API e-shopu, nebo za ni obsluha na kartě
// poptávky), obsluha jednu vybere (vybratPletarku) a zrušení poptávky
// uzavře oslovení (zrusitOsloveni v transakci uložení záznamu, e-maily
// poZruseniPoptavky až po commitu). Totéž stav Hotová bez vybrané pletařky
// (rozhodnutí majitele 7. 12. 2026): čekající oslovení se uzavřou jako
// zrušená, odmítnutá zůstanou. Sdílí to routy karty poptávky
// (src/routes/poptavky.js) i API e-shopu (src/routes/eshop-api.js).
//
// ## Zámky
//
// Odpověď, výběr i zrušení drží jen zámek řádku poptávky (P): odpověď a výběr
// FOR NO KEY UPDATE (zamkniPoptavku), uložení záznamu FOR UPDATE. Profil
// pletařky (K) nezamykají, jméno a stav jen čtou. Stav oslovení mění podmíněný
// UPDATE ve STEJNÉ transakci: druhý souběžný výběr počká na P a jeho UPDATE
// už vybranou uvidí (0 řádků = konflikt). Změna pletařky na Nespolupracuje
// (src/pletarky.js) ruší oslovení pod K bez P; s výběrem se potká jen na
// řádku oslovení, takže vyhraje, kdo ho zamkne první, a druhý podmínku
// znovu vyhodnotí. Totéž odpověď: Nespolupracuje zamyká i odmítnutá oslovení
// a odpověď čte stav pletařky až po zámku řádku oslovení, takže nespolupracující
// pletařce nezůstane nabídka. Smazání profilu zamkne po K i oslovení pletařky, proto
// buď výběr oslovení už nenajde (smazalo se s profilem), nebo smazání skončí
// chybou aktivni-zakazka.
//
// ## E-maily
//
// Až po commitu a podle řádků, které vrátil UPDATE: kdo e-mail dostane,
// rozhodl zámek, ne pozdější čtení. Těsně před každým e-mailem se ale ověří,
// že oslovení je pořád v očekávaném stavu: mezitím mohla obsluha poptávku
// zrušit (zrušení pošle vlastní e-mail) nebo zrušenou vrátit do práce
// a pletařku oslovit znovu. Takový e-mail se vynechá (jen do logu, není to
// chyba odeslání). Odesílatel jen značka e-shopu, bez skryté
// kopie, jedna adresa (sendEmailPletarce), předmět bez názvu poptávky, obsah
// jen z bílého seznamu (src/pletarky-zadani.js), bez cen. Vybraná dostane
// předlohu, pokud ji ještě nemá celou (predloha_odeslana). E-mail, který
// neodešel, jde do historie poptávky a vrátí se volajícímu; sám se znovu
// neposílá. Do logu jen id, čísla poptávek, počty a kódy; do historie navíc
// cena a termín odpovědi, nikdy jména ani adresy (pletařky jen jako id).
//
// ## API administrace
//
// Zakázky vidí jen pletařka ve stavu Spolupracuje s potvrzenou adresou; po
// Nespolupracuje jen rozpracovanou vybranou (poptávka není hotová ani
// zrušená). Oslovení, jehož e-mail neodešel, pletařka nevidí (nedostala ho).
// Po rozhodnutí (vybraná jiná, poptávka uzavřená, nebo oslovení nevybrané či
// zrušené) dostane nevybraná jen číslo, druh a výsledek, bez zadání
// a předlohy. Podmínky jsou v src/pletarky-podminky.js, dotazy k zakázkám
// v src/pletarky-otazky.js. Upletenou zakázku si pletařka smí uložit mezi svoje
// práce (src/pletarky-reference.js); detail jen řekne, jestli to jde, nebo
// která práce to je. Výslovné seznamy polí jsou v zakazkaProApi(),
// zakazkaDetailProApi() a docs/api.md.

import path from 'node:path';
import { open } from 'node:fs/promises';
import { MEDIA_DIR, loadSharp } from './attachments.js';
import { sendEmailPletarce } from './email.js';
import { cta, esc } from './email-templates.js';
import { ceskeDatum, jenDatum, prazskeDatum } from './prazsky-cas.js';
import { LIMITY, pridejMesice, text, typSouboru, zapisUdalost } from './poptavky.js';
import { ODSTUP_MS, pushObsluze, textChyby, zamkniPoptavku, znackaProPletarky } from './pletarky-rozeslani.js';
import {
  LZE_ODPOVEDET, UZAVRENE, cekaNaDilnuSql, ciselneId, dotazOsloveniSql, jeRozhodnuto, jeVeHre, jeZuzena, jinaVybranaSql,
  maPlnyPristup, novaOdpovedSql, viditelnaSql,
} from './pletarky-podminky.js';
import { otazkyProApi, zapsatOtazku } from './pletarky-otazky.js';
import {
  TYPY_PREDLOHY, blokZadani, citliveUdaje, nazevPredlohy, obalkaEmailuPletarce, odkazDoUctu, predlohaPodleId,
  predlohaProPletarky, predlohyPoptavky, predmetZakazky, upresneniPoptavky, vetaOPredloze, vycistiText, zadaniProPletarku,
} from './pletarky-zadani.js';

export { ciselneId };

/** Cena za práci v celých Kč: od 1 do MAX_CENA_PRACE. */
export const MAX_CENA_PRACE = 100_000;
/** Zpráva pletařky k odpovědi (znaky). */
export const MAX_ZPRAVA_ODPOVEDI = 2000;
/** Termín pletařky nejvýš tolik měsíců od dneška (pražské datum). */
export const TERMIN_NEJVYS_MESICU = 12;

/** Věty k chybám odpovědi podle pole (formulář na kartě poptávky). */
export const CHYBY_ODPOVEDI = Object.freeze({
  zajem: 'Vyberte, jestli má pletařka o zakázku zájem.',
  cena: 'Cena za práci musí být celé číslo v korunách od 1 do 100 000.',
  termin: `Termín musí být skutečné datum, ne v minulosti a nejvýš ${TERMIN_NEJVYS_MESICU} měsíců dopředu.`,
  zprava: `Zpráva může mít nejvýš ${MAX_ZPRAVA_ODPOVEDI} znaků.`,
});

/** Proč odpověď nebo výběr neprošly: kód → věta pro kartu poptávky. */
export const DUVODY_ZAKAZEK = Object.freeze({
  nenalezeno: 'Oslovení neexistuje.',
  uzavrena: 'Poptávka je hotová nebo zrušená.',
  vybrana: 'Pletařka už je vybraná, odpovědi ani výběr se už nemění.',
  stav: 'Oslovení už je uzavřené (nevybraná, zrušené, nebo e-mail pletařce neodešel).',
  znacka: 'E-shop nemá vyplněnou identitu e-mailů (Nastavení → Eshopy), pletařkám by nic neodešlo.',
});

const pockej = (ms) => new Promise((res) => setTimeout(res, ms));
const jednoradkove = (hodnota) => String(hodnota ?? '').replace(/\s+/g, ' ').trim();
const iso = (d) => (d ? new Date(d).toISOString() : null);

/**
 * Změnila pletařka odpověď od chvíle, kdy obsluha kartu otevřela? `videna` je
 * odpoved_at, jak ho karta vykreslila (ISO), '' = karta ukazovala „bez
 * odpovědi“, undefined = karta nic neposlala a nekontroluje se. Porovnává se
 * na milisekundy, víc jich karta neukáže; nečitelná hodnota je neshoda.
 */
function odpovedZmenena(videna, odpovedAt) {
  if (videna === undefined) return false;
  if (videna === null || videna === '') return odpovedAt !== null;
  return odpovedAt === null || Date.parse(videna) !== new Date(odpovedAt).getTime();
}

// ── Odpověď: kontrola vstupu ───────────────────────────────────

function cenaPrace(hodnota) {
  if (hodnota === null || hodnota === undefined || hodnota === '') return { chyba: 'povinne' };
  let n;
  if (typeof hodnota === 'number') n = hodnota;
  else if (typeof hodnota === 'string' && /^\d[\d  ]*$/.test(hodnota.trim())) n = Number(hodnota.replace(/[  ]/g, ''));
  else return { chyba: 'neplatne' };
  if (!Number.isSafeInteger(n)) return { chyba: 'neplatne' };
  if (n < 1 || n > MAX_CENA_PRACE) return { chyba: 'mimo-rozsah' };
  return { hodnota: n };
}

function terminPrace(hodnota, dnes) {
  if (hodnota === null || hodnota === undefined || hodnota === '') return { chyba: 'povinne' };
  const s = typeof hodnota === 'string' ? hodnota.trim() : '';
  // jenDatum() bere prvních 10 znaků; tady musí být datum celé a nic za ním.
  const datum = /^\d{4}-\d{2}-\d{2}$/.test(s) ? jenDatum(s) : null;
  if (!datum) return { chyba: 'neplatne' };
  if (datum < dnes) return { chyba: 'minulost' };
  if (datum > pridejMesice(dnes, TERMIN_NEJVYS_MESICU)) return { chyba: 'daleko' };
  return { hodnota: datum };
}

/**
 * Odpověď pletařky ze vstupu API nebo formuláře. `zajem` musí být boolean;
 * se zájmem je povinná cena za práci (celé Kč 1–100 000, číslo nebo číslice
 * s mezerami) a termín (YYYY-MM-DD, ne v minulosti a nejvýš
 * TERMIN_NEJVYS_MESICU měsíců dopředu, pražské datum vůči `now`). Bez zájmu
 * se cena a termín nečtou. Zpráva je volitelná, nejvýš MAX_ZPRAVA_ODPOVEDI
 * znaků bez řídicích znaků.
 *
 * Vrací { data: { zajem, cena, termin, zprava }, chyby: { pole: kód } };
 * kódy povinne, neplatne, mimo-rozsah, minulost, daleko, dlouhe.
 */
export function normalizujOdpoved(vstup, { now = new Date() } = {}) {
  const v = vstup && typeof vstup === 'object' && !Array.isArray(vstup) ? vstup : {};
  const chyby = {};
  const data = { zajem: v.zajem, cena: null, termin: null, zprava: '' };
  if (typeof v.zajem !== 'boolean') chyby.zajem = 'povinne';
  if (v.zprava !== undefined && v.zprava !== null && typeof v.zprava !== 'string') chyby.zprava = 'neplatne';
  else {
    data.zprava = text(v.zprava ?? '');
    if (data.zprava.length > MAX_ZPRAVA_ODPOVEDI) chyby.zprava = 'dlouhe';
  }
  if (v.zajem === true) {
    const cena = cenaPrace(v.cena);
    if (cena.chyba) chyby.cena = cena.chyba;
    else data.cena = cena.hodnota;
    const termin = terminPrace(v.termin, prazskeDatum(now));
    if (termin.chyba) chyby.termin = termin.chyba;
    else data.termin = termin.hodnota;
  }
  return { data, chyby };
}

/**
 * Tělo formuláře „Zapsat odpověď“ na kartě poptávky (část C) do tvaru pro
 * zapsatOdpoved(): zajem 'ano' / 'ne' → true / false (jinak undefined
 * a chyba zajem), ostatní pole jako text. Pole ?a=1&a=2 bere první hodnotu.
 */
export function odpovedZFormulare(telo = {}) {
  const prvni = (x) => (Array.isArray(x) ? x[0] : x);
  const zajem = prvni(telo?.zajem);
  const pole = (x) => (typeof prvni(x) === 'string' ? prvni(x) : '');
  return {
    zajem: zajem === 'ano' ? true : zajem === 'ne' ? false : undefined,
    cena: pole(telo?.cena),
    termin: pole(telo?.termin),
    zprava: pole(telo?.zprava),
  };
}

// ── Odpověď ────────────────────────────────────────────────────

const SLOUPCE_ODPOVEDI = (sql) => sql`id, pletarka_id, stav, cena_prace, termin, zprava, odpoved_at, zapsal`;

function textOdpovedi(stav, cena, termin, zmena) {
  const co = stav === 'nabidla'
    ? `nabídka ${cena.toLocaleString('cs-CZ')} Kč za práci, termín ${ceskeDatum(termin)}`
    : 'zakázku nechce';
  return `${zmena ? 'Změna odpovědi pletařky' : 'Odpověď pletařky'}: ${co}`;
}

/**
 * Zapíše odpověď pletařky na oslovení (API e-shopu, nebo obsluha za ni).
 *
 * Pod zámkem poptávky: UPDATE … WHERE id AND stav IN (odeslano, nabidla,
 * odmitla) AND NOT EXISTS (vybraná v téže poptávce) → nabidla (se zájmem)
 * nebo odmitla. Změna názoru jde, dokud nikdo není vybraný. Hotová nebo
 * zrušená poptávka odpověď nebere. Stejná odpověď podruhé (opakování
 * požadavku) nic nemění ani nepíše. Událost historie „pletarky“ (jen id)
 * a po commitu push obsluze (jen číslo poptávky; kromě toho, kdo odpověď
 * zapsal).
 *
 * Parametry: osloveniId (povinné), poptavkaId (karta: musí sedět),
 * pletarkaId (API: oslovení musí být její), zajem, cena, termin, zprava,
 * videnaOdpoved (karta: odpoved_at, jak ho vykreslila, viz odpovedZmenena();
 * jiná uložená odpověď = 'zmenena' a nic se nezapíše), zapsal (id uživatele
 * obsluhy, z API null), now, push (výchozí pushObsluze), log.
 *
 * Vrací { ok: true, osloveni: { id, pletarka_id, stav, cena_prace, termin
 * (YYYY-MM-DD nebo null), zprava, odpoved_at, zapsal }, zmena, bezeZmeny }, nebo
 * { chyba: 'neplatna-data', chyby: { pole: kód } } | { chyba: 'nenalezeno' }
 * | { chyba: 'konflikt', duvod: 'uzavrena' | 'vybrana' | 'stav' | 'nespolupracuje' | 'zmenena' }.
 */
export async function zapsatOdpoved(sql, {
  osloveniId, poptavkaId = null, pletarkaId = null, zajem, cena, termin, zprava, videnaOdpoved,
  zapsal = null, now = new Date(), push = pushObsluze, log = null,
} = {}) {
  const oid = ciselneId(osloveniId);
  if (!oid) return { chyba: 'nenalezeno' };
  const { data, chyby } = normalizujOdpoved({ zajem, cena, termin, zprava }, { now });
  if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };

  const [o] = await sql`SELECT poptavka_id, pletarka_id FROM poptavky_pletarky WHERE id = ${oid}`;
  if (!o || (poptavkaId != null && o.poptavka_id !== String(poptavkaId))
      || (pletarkaId != null && o.pletarka_id !== String(pletarkaId))) return { chyba: 'nenalezeno' };

  const stav = data.zajem ? 'nabidla' : 'odmitla';
  const krok = await sql.begin(async (tx) => {
    const p = await zamkniPoptavku(tx, o.poptavka_id);
    if (!p) return { chyba: 'nenalezeno' };
    if (UZAVRENE.includes(p.stav)) return { chyba: 'konflikt', duvod: 'uzavrena' };
    // Řádek oslovení zamčený. Změna pletařky na Nespolupracuje (src/pletarky.js,
    // bez zámku poptávky) zamyká i odmítnutá oslovení, proto na tuto odpověď
    // počká a nabídku pak uzavře.
    const [pred] = await tx`SELECT ${SLOUPCE_ODPOVEDI(tx)} FROM poptavky_pletarky WHERE id = ${oid} FOR UPDATE`;
    if (!pred) return { chyba: 'nenalezeno' };
    // Stav pletařky až po zámku řádku a jen čtením (profil se nezamyká): změna
    // na Nespolupracuje, která doběhla dřív, odpověď odmítne.
    const [k] = await tx`SELECT stav, profil_smazan_at FROM pletarky WHERE id = ${pred.pletarka_id}`;
    if (!k || k.profil_smazan_at || k.stav !== 'spolupracuje') return { chyba: 'konflikt', duvod: 'nespolupracuje' };
    const [jina] = await tx`SELECT 1 FROM poptavky_pletarky WHERE poptavka_id = ${p.id} AND stav = 'vybrana' LIMIT 1`;
    if (jina) return { chyba: 'konflikt', duvod: 'vybrana' };
    if (!LZE_ODPOVEDET.includes(pred.stav)) return { chyba: 'konflikt', duvod: 'stav' };
    if (pred.stav === stav && pred.cena_prace === data.cena && jenDatum(pred.termin) === data.termin && pred.zprava === data.zprava) {
      return { p, radek: pred, bezeZmeny: true };
    }
    // Až po shodě výš: dvojklik na kartě nese pořád původní čas, ale zapsal už totéž.
    if (odpovedZmenena(videnaOdpoved, pred.odpoved_at)) return { chyba: 'konflikt', duvod: 'zmenena' };
    const [radek] = await tx`
      UPDATE poptavky_pletarky o
         SET stav = ${stav}, cena_prace = ${data.cena}, termin = ${data.termin}, zprava = ${data.zprava},
             zapsal = ${zapsal}, odpoved_at = NOW()
       WHERE o.id = ${oid} AND o.stav IN ('odeslano', 'nabidla', 'odmitla')
         AND NOT EXISTS (SELECT 1 FROM poptavky_pletarky v WHERE v.poptavka_id = o.poptavka_id AND v.stav = 'vybrana')
      RETURNING ${SLOUPCE_ODPOVEDI(tx)}
    `;
    if (!radek) return { chyba: 'konflikt', duvod: 'stav' };
    const zmena = pred.stav !== 'odeslano';
    await zapisUdalost(tx, p.id, 'pletarky', textOdpovedi(stav, data.cena, data.termin, zmena),
      { akce: 'odpoved', pletarka_ids: [radek.pletarka_id], odpoved: stav, zmena, zapsala_obsluha: zapsal !== null }, zapsal);
    return { p, radek, zmena };
  });
  if (krok.chyba) return krok;

  const osloveni = { ...krok.radek, id: Number(krok.radek.id), termin: jenDatum(krok.radek.termin) };
  if (krok.bezeZmeny) return { ok: true, osloveni, zmena: false, bezeZmeny: true };
  const body = stav === 'nabidla'
    ? (krok.zmena ? 'Pletařka změnila odpověď: nabízí cenu a termín.' : 'Pletařka nabídla cenu a termín.')
    : (krok.zmena ? 'Pletařka změnila odpověď: zakázku nechce.' : 'Pletařka zakázku nechce.');
  await push(sql, krok.p, { body }, { log, krome: zapsal });
  log?.info?.({ poptavka: krok.p.id, osloveni: oid, stav, zapsala_obsluha: zapsal !== null }, 'Odpověď pletařky zapsána');
  return { ok: true, osloveni, zmena: krok.zmena, bezeZmeny: false };
}

// ── E-maily po rozhodnutí ──────────────────────────────────────

/** Druhy e-mailů po rozhodnutí: předmět a nadpis, tón banneru. */
export const DRUHY_EMAILU = Object.freeze({
  vybrana:    Object.freeze({ nazev: 'Zakázka je vaše', ton: 'green' }),
  nevybrana:  Object.freeze({ nazev: 'Zakázku jsme zadali jinde', ton: 'blue' }),
  neaktualni: Object.freeze({ nazev: 'Poptávka už není aktuální', ton: 'amber' }),
  zrusena:    Object.freeze({ nazev: 'Zakázka byla zrušena', ton: 'red' }),
});

const odstavec = (html, styl = 'font-size:14px;color:#334155;line-height:1.6;margin:0 0 16px') =>
  `<p style="${styl}">${html}</p>`;

/** Předmět: druh, co uplést a číslo; nikdy název poptávky (nese jméno zákazníka). */
export function predmetRozhodnuti(druh, zadani = {}) {
  const nazev = DRUHY_EMAILU[druh]?.nazev;
  if (!nazev) throw new Error(`Neznámý druh e-mailu pletařce: ${druh}`);
  return predmetZakazky(nazev, zadani);
}

/** Předmět a nadpis e-mailu vybrané, když e-shop má stránky pro pletařky: do zaplacení jde o rezervaci. */
const NAZEV_VYBRANE_S_UCTEM = 'Vybrali jsme vás';

/** Věta o předloze pro vybranou: už ji má, nebo podle toho, co se přiložilo. */
export function vetaPredlohyVybrane(predloha = {}) {
  if (predloha.uzMa) return 'Předlohu od zákazníka už máte z prvního e-mailu.';
  return vetaOPredloze({ ...predloha, povolena: true });
}

/**
 * E-mail pletařce po rozhodnutí. Čistá funkce (testy, náhled).
 *   druh 'vybrana'    – „Zakázka je vaše“: další kroky, zadání s upřesněními
 *                       (`doplneni`), věta o předloze (predloha: { uzMa }
 *                       nebo výsledek predlohaProPletarky()); s `odkaz`
 *                       (odkazDoUctu()) „Vybrali jsme vás“: zakázku držíme,
 *                       závazná je až po zaplacení, a tlačítko na zakázku
 *                       `osloveniId`;
 *   druh 'nevybrana'  – „Zakázku jsme zadali jinde“;
 *   druh 'neaktualni' – „Poptávka už není aktuální“ (zrušená, pletařka nevybraná);
 *   druh 'zrusena'    – „Zakázka byla zrušena“ (zrušená, pletařka vybraná).
 * Ostatní druhy `odkaz` ani `doplneni` nemění. Jen zadání z bílého seznamu,
 * žádné ceny. Vrací { subject, html }.
 */
export function emailRozhodnuti(druh, { brand, zadani = {}, predloha = {}, odkaz = '', osloveniId = null, doplneni = [] } = {}) {
  const sUctem = druh === 'vybrana' && Boolean(odkaz);
  const subject = sUctem ? predmetZakazky(NAZEV_VYBRANE_S_UCTEM, zadani) : predmetRozhodnuti(druh, zadani);
  const cislo = jednoradkove(zadani.cislo);
  const co = jednoradkove(zadani.coUplest);
  const zakazka = `<strong>${esc(cislo)}</strong>${co ? ` (${esc(co)})` : ''}`;
  const casti = [odstavec('Dobrý den,', 'font-size:15px;color:#334155;margin:0 0 12px')];
  if (sUctem) {
    casti.push(
      odstavec(`zakázku <strong>${esc(cislo)}</strong> pro vás držíme. Závazná bude, až ji zákazník zaplatí. Potom se vám ozveme a domluvíme, jak k vám dorazí příze.`),
      odstavec('Do té doby prosím nic nekupujte a nezačínejte plést.'),
      blokZadani(zadani, { doplneni }),
      odstavec(esc(vetaPredlohyVybrane(predloha))),
      cta(brand, `${odkaz}/${osloveniId}`, 'Otevřít zakázku'),
      odstavec('Když máte dotaz nebo si to rozmyslíte, napište nám v účtu, nebo odpovězte na tento e-mail.'),
    );
  } else if (druh === 'vybrana') {
    casti.push(
      odstavec(`zakázku ${zakazka} jsme se rozhodli zadat vám. Děkujeme!`),
      odstavec('<strong>Co bude dál:</strong> ozveme se vám s dalšími kroky a domluvíme, jak k vám dorazí příze. Plést můžete začít, až ji budete mít.'),
      blokZadani(zadani, { doplneni }),
      odstavec(esc(vetaPredlohyVybrane(predloha))),
      odstavec('Kdybyste zakázku nakonec nemohla vzít, nebo máte k zadání dotaz, odpovězte prosím na tento e-mail.'),
    );
  } else if (druh === 'nevybrana') {
    casti.push(
      odstavec(`zakázku ${zakazka} jsme tentokrát zadali jiné pletařce. Na e-mail se zadáním už nemusíte odpovídat.`),
      odstavec('Děkujeme, další zakázky vám pošleme, jak přijdou.'),
    );
  } else if (druh === 'neaktualni') {
    casti.push(
      odstavec(`poptávka ${zakazka} už není aktuální, zakázka se plést nebude. Na e-mail se zadáním už nemusíte odpovídat.`),
      odstavec('Děkujeme, další zakázky vám pošleme, jak přijdou.'),
    );
  } else {
    casti.push(
      odstavec(`zakázka ${zakazka}, kterou jsme vám zadali, byla zrušena. Prosíme, dál na ní nepracujte.`),
      odstavec('Pokud jste už začala plést nebo vám přišla příze, odpovězte prosím na tento e-mail a domluvíme se, co dál.'),
      odstavec('Omlouváme se za komplikace a děkujeme za pochopení.'),
    );
  }
  const d = DRUHY_EMAILU[druh];
  const html = obalkaEmailuPletarce({
    brand, subject, nadpis: sUctem ? NAZEV_VYBRANE_S_UCTEM : d.nazev, podnadpis: cislo, telo: casti.join('\n'), ton: d.ton,
  });
  return { subject, html };
}

/** Zadání poptávky pro e-maily (bílý seznam), nebo null. */
async function nactiZadani(sql, poptavkaId) {
  const [q] = await sql`
    SELECT id, cislo, shop_id, jmeno, email, telefon, firma, ico, zprava, udaje FROM poptavky WHERE id = ${String(poptavkaId)}
  `;
  if (!q) return null;
  const polozky = await sql`SELECT nazev, pocet FROM poptavky_polozky WHERE poptavka_id = ${q.id} ORDER BY poradi, id`;
  return { shopId: q.shop_id, cislo: q.cislo, zadani: zadaniProPletarku(q, polozky) };
}

const neodeslo = (m) => (m === 1 ? 'E-mail pletařce neodešel' : m < 5 ? `${m} e-maily pletařkám neodešly` : `${m} e-mailů pletařkám neodešlo`);

/** Zapíše událost mimo transakci volajícího; selhání jen do logu. */
async function udalostPoCommitu(sql, poptavkaId, textUdalosti, detail, uzivatelId, log) {
  try {
    await zapisUdalost(sql, String(poptavkaId), 'pletarky', textUdalosti, detail, uzivatelId);
  } catch (err) {
    log?.error?.({ poptavka: poptavkaId, chyba: err?.code || err?.name }, 'Událost o pletařkách se nezapsala');
  }
}

/**
 * Pošle e-maily po rozhodnutí podle řádků z UPDATE … RETURNING, po jednom
 * s odstupem. zpravy: [{ osloveniId, pletarkaId, druh, ocekavany?, prilohy?,
 * predloha?, odkaz?, doplneni? }]. S `ocekavany` se těsně před odesláním
 * přečte stav oslovení a jiný stav e-mail vynechá (mezitím zrušeno nebo znovu
 * osloveno).
 * Neodeslané zapíše do historie (jedna událost na druh) a vrátí.
 * Vrací { odeslano, chyby: [{ osloveniId, pletarkaId, druh, chyba }],
 * odeslane: [osloveniId], vynechane: [osloveniId] }.
 */
async function rozesliRozhodnuti(sql, poptavkaId, zpravy, {
  brand, zadani, posli, log, uzivatelId, odstupMs, cekej,
}) {
  const ids = [...new Set(zpravy.map((z) => z.pletarkaId))];
  const adresy = new Map((await sql`
    SELECT p.id, c.email FROM pletarky p JOIN crm_contacts c ON c.id = p.contact_id WHERE p.id = ANY(${ids})
  `).map((r) => [r.id, r.email]));
  const chyby = [];
  const odeslane = [];
  const vynechane = [];
  for (const [i, z] of zpravy.entries()) {
    if (i) await cekej(odstupMs);
    // Kdo e-mail dostane, rozhodly řádky z UPDATE; než odejde, mohla obsluha
    // poptávku zrušit (zrušení posílá vlastní e-mail) nebo pletařku oslovit
    // znovu. Oslovení, které už není v očekávaném stavu, e-mail nedostane.
    if (z.ocekavany) {
      const [o] = await sql`SELECT stav FROM poptavky_pletarky WHERE id = ${z.osloveniId}`;
      if (o?.stav !== z.ocekavany) { vynechane.push(z.osloveniId); continue; }
    }
    const to = adresy.get(z.pletarkaId);
    let chyba = '';
    if (!to) chyba = 'pletařka nemá e-mail';
    else {
      try {
        const { subject, html } = emailRozhodnuti(z.druh, {
          brand, zadani, predloha: z.predloha, odkaz: z.odkaz, osloveniId: z.osloveniId, doplneni: z.doplneni,
        });
        await posli({ brand, to, subject, html, attachments: z.prilohy?.length ? z.prilohy : undefined });
      } catch (err) {
        chyba = textChyby(err);
      }
    }
    if (chyba) chyby.push({ osloveniId: z.osloveniId, pletarkaId: z.pletarkaId, druh: z.druh, chyba });
    else odeslane.push(z.osloveniId);
  }
  for (const druh of Object.keys(DRUHY_EMAILU)) {
    const jeho = chyby.filter((c) => c.druh === druh);
    if (!jeho.length) continue;
    log?.warn?.({ poptavka: poptavkaId, druh, chyby: jeho.length }, 'E-mail pletařce po rozhodnutí neodešel');
    await udalostPoCommitu(sql, poptavkaId, `${neodeslo(jeho.length)}: ${DRUHY_EMAILU[druh].nazev}`,
      { akce: 'email', druh, pletarka_ids: jeho.map((c) => c.pletarkaId), chyby: jeho.length }, uzivatelId, log);
  }
  if (vynechane.length) {
    log?.info?.({ poptavka: poptavkaId, vynechano: vynechane.length }, 'E-mail pletařce vynechán: oslovení se mezitím změnilo');
  }
  return { odeslano: odeslane.length, chyby, odeslane, vynechane };
}

/** Neúplná značka po rozhodnutí: nic neodešlo, do historie jednou a volajícímu. */
async function bezZnacky(sql, poptavkaId, zpravy, z, { log, uzivatelId }) {
  log?.warn?.({ poptavka: poptavkaId, chybi: z.chybi }, 'E-maily pletařkám po rozhodnutí: neúplná značka e-shopu');
  await udalostPoCommitu(sql, poptavkaId, 'Pletařkám nic neodešlo: e-shop nemá vyplněnou identitu e-mailů',
    { akce: 'email', duvod: 'znacka', chybi: z.chybi || [], pletarka_ids: zpravy.map((x) => x.pletarkaId) }, uzivatelId, log);
  return {
    odeslano: 0, odeslane: [],
    chyby: zpravy.map((x) => ({ osloveniId: x.osloveniId, pletarkaId: x.pletarkaId, druh: x.druh, chyba: 'znacka' })),
  };
}

// ── Výběr ──────────────────────────────────────────────────────

/** Jméno pletařky pro zhotovitele: jméno a příjmení z účtu e-shopu nebo kontaktu (jako v CRM), jinak e-mail. */
async function jmenoPletarky(sql, pletarkaId) {
  const [r] = await sql`
    SELECT NULLIF(TRIM(COALESCE(cs.first_name, c.first_name, '') || ' ' || COALESCE(cs.last_name, c.last_name, '')), '') AS jmeno,
           c.email
      FROM pletarky p
      LEFT JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      LEFT JOIN crm_contacts c       ON c.id = p.contact_id
     WHERE p.id = ${pletarkaId}
  `;
  return jednoradkove(r?.jmeno || r?.email || 'Pletařka').slice(0, LIMITY.jmeno);
}

/**
 * Obsluha vybere pletařku (karta poptávky). Nejdřív značka e-shopu (bez ní
 * by nikomu nic neodešlo, proto se nevybírá). Pak pod zámkem poptávky
 * podmíněný UPDATE (stav odeslano nebo nabidla a žádná vybraná) → vybrana,
 * ostatní otevřené (odeslano, nabidla) → nevybrana s RETURNING, zhotovitel
 * = jméno pletařky, událost historie. Odmítnuté, chybové ani zrušené
 * oslovení se nemění; stav poptávky ani nabídka zákazníkovi také ne.
 * Po commitu e-maily podle vrácených řádků: vybraná „Zakázka je vaše“
 * (s předlohou, pokud ji ještě nemá celou; pak predloha_odeslana; když má
 * e-shop stránky pro pletařky, „Vybrali jsme vás“ s tlačítkem do účtu),
 * nevybrané „Zakázku jsme zadali jinde“.
 *
 * Parametry: poptavkaId (karta: musí sedět), osloveniId, videnaOdpoved
 * (odpoved_at, jak ho karta vykreslila, viz odpovedZmenena(): vybírá se podle
 * ceny a termínu na kartě, a když je pletařka mezitím změnila, nevybere se
 * nikdo a vrátí se 'zmenena'), uzivatelId, posli (výchozí sendEmailPletarce),
 * znacka, nacti (sharp), log, odstupMs, cekej.
 *
 * Vrací { ok: true, vybrana: { id, pletarkaId }, nevybrane: [pletarkaId],
 * zhotovitel, emaily: { odeslano, chyby: [{ osloveniId, pletarkaId, druh,
 * chyba }] }, predloha: { pocet, prilozeno } | null }, nebo
 * { chyba: 'nenalezeno' } | { chyba: 'znacka', chybi } |
 * { chyba: 'konflikt', duvod: 'uzavrena' | 'vybrana' | 'stav' | 'zmenena' }.
 */
export async function vybratPletarku(sql, {
  osloveniId, poptavkaId = null, videnaOdpoved, uzivatelId = null,
  posli = sendEmailPletarce, znacka = znackaProPletarky, nacti = loadSharp, log = null,
  odstupMs = ODSTUP_MS, cekej = pockej,
} = {}) {
  const oid = ciselneId(osloveniId);
  if (!oid) return { chyba: 'nenalezeno' };
  const [o] = await sql`
    SELECT o.poptavka_id, q.shop_id FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id WHERE o.id = ${oid}
  `;
  if (!o || (poptavkaId != null && o.poptavka_id !== String(poptavkaId))) return { chyba: 'nenalezeno' };
  const z = await znacka(o.shop_id);
  if (z.duvod) return { chyba: 'znacka', chybi: z.chybi || [] };

  const krok = await sql.begin(async (tx) => {
    const p = await zamkniPoptavku(tx, o.poptavka_id);
    if (!p) return { chyba: 'nenalezeno' };
    if (UZAVRENE.includes(p.stav)) return { chyba: 'konflikt', duvod: 'uzavrena' };
    if (videnaOdpoved !== undefined) {
      const [pred] = await tx`
        SELECT o.stav, o.odpoved_at, ${jinaVybranaSql(tx)} AS jina_vybrana FROM poptavky_pletarky o WHERE o.id = ${oid} FOR UPDATE
      `;
      // Jen dokud jde odpovědět: uzavřené oslovení a jinou vybranou řeší podmínka UPDATE níž.
      if (pred && LZE_ODPOVEDET.includes(pred.stav) && !pred.jina_vybrana && odpovedZmenena(videnaOdpoved, pred.odpoved_at)) {
        return { chyba: 'konflikt', duvod: 'zmenena' };
      }
    }
    const [vybrana] = await tx`
      UPDATE poptavky_pletarky o SET stav = 'vybrana', rozhodnuto_at = NOW()
       WHERE o.id = ${oid} AND o.poptavka_id = ${p.id} AND o.stav IN ('odeslano', 'nabidla')
         AND NOT EXISTS (SELECT 1 FROM poptavky_pletarky v WHERE v.poptavka_id = o.poptavka_id AND v.stav = 'vybrana')
      RETURNING o.id, o.pletarka_id, o.predloha_odeslana
    `;
    if (!vybrana) {
      const [r] = await tx`
        SELECT o.stav, EXISTS (SELECT 1 FROM poptavky_pletarky v WHERE v.poptavka_id = o.poptavka_id AND v.stav = 'vybrana') AS ma_vybranou
          FROM poptavky_pletarky o WHERE o.id = ${oid}
      `;
      if (!r) return { chyba: 'nenalezeno' };
      return { chyba: 'konflikt', duvod: r.ma_vybranou ? 'vybrana' : 'stav' };
    }
    const nevybrane = await tx`
      UPDATE poptavky_pletarky SET stav = 'nevybrana', rozhodnuto_at = NOW()
       WHERE poptavka_id = ${p.id} AND id <> ${oid} AND stav IN ('odeslano', 'nabidla')
      RETURNING id, pletarka_id
    `;
    const zhotovitel = await jmenoPletarky(tx, vybrana.pletarka_id);
    await tx`
      UPDATE poptavky SET zhotovitel = ${zhotovitel}, modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${p.id}
    `;
    await zapisUdalost(tx, p.id, 'pletarky',
      nevybrane.length ? `Pletařka vybrána, nevybraných ${nevybrane.length}` : 'Pletařka vybrána',
      { akce: 'vyber', pletarka_ids: [vybrana.pletarka_id], nevybrano: nevybrane.length }, uzivatelId);
    return { p, vybrana, nevybrane: [...nevybrane], zhotovitel };
  });
  if (krok.chyba) return krok;

  const { p, vybrana, nevybrane, zhotovitel } = krok;
  const vysledek = {
    ok: true,
    vybrana: { id: Number(vybrana.id), pletarkaId: vybrana.pletarka_id },
    nevybrane: nevybrane.map((r) => r.pletarka_id),
    zhotovitel,
    emaily: { odeslano: 0, chyby: [] },
    predloha: null,
  };
  log?.info?.({ poptavka: p.id, osloveni: oid, nevybrano: nevybrane.length, userId: uzivatelId }, 'Pletařka vybrána');

  // Po commitu: kdo e-mail dostane, rozhodly řádky z UPDATE výš.
  try {
    const nacteno = await nactiZadani(sql, p.id);
    if (!nacteno) return vysledek;
    let predloha = { uzMa: true };
    let prilohy = [];
    if (!vybrana.predloha_odeslana) {
      const pr = await predlohaProPletarky(sql, p.id, { nacti });
      predloha = { uzMa: false, ...pr };
      prilohy = pr.prilohy;
      vysledek.predloha = { pocet: pr.pocet, prilozeno: pr.prilohy.length };
    }
    const odkaz = await odkazDoUctu(sql, p.shop_id);
    // Vždycky: pletařce, která zakázku nejdřív odmítla, upřesnění zvlášť nepřišlo.
    const doplneni = await upresneniPoptavky(sql, p.id);
    const zpravy = [
      {
        osloveniId: Number(vybrana.id), pletarkaId: vybrana.pletarka_id, druh: 'vybrana', ocekavany: 'vybrana',
        prilohy, predloha, odkaz, doplneni,
      },
      ...nevybrane.map((r) => ({ osloveniId: Number(r.id), pletarkaId: r.pletarka_id, druh: 'nevybrana', ocekavany: 'nevybrana' })),
    ];
    const emaily = await rozesliRozhodnuti(sql, p.id, zpravy, {
      brand: z.brand, zadani: nacteno.zadani, posli, log, uzivatelId, odstupMs, cekej,
    });
    vysledek.emaily = { odeslano: emaily.odeslano, chyby: emaily.chyby };
    const kompletni = !predloha.uzMa && predloha.pocet > 0 && prilohy.length === predloha.pocet;
    if (kompletni && emaily.odeslane.includes(Number(vybrana.id))) {
      await sql`UPDATE poptavky_pletarky SET predloha_odeslana = TRUE WHERE id = ${vybrana.id}`;
    }
  } catch (err) {
    // Výběr je zapsaný; e-maily, které neodešly, jdou aspoň do logu a volajícímu.
    log?.error?.({ poptavka: p.id, chyba: err?.code || err?.name }, 'E-maily pletařkám po výběru selhaly');
    vysledek.emaily.chyby = [{ osloveniId: Number(vybrana.id), pletarkaId: vybrana.pletarka_id, druh: 'vybrana', chyba: textChyby(err) }];
  }
  return vysledek;
}

// ── Zrušení poptávky ───────────────────────────────────────────

/**
 * Zrušení poptávky v transakci volajícího (uložení záznamu se změnou stavu
 * na zrusena, řádek poptávky zamčený FOR UPDATE). Otevřená oslovení
 * (odeslano, nabidla), chybová (pletařka poptávku nedostala) i vybrané
 * → zrusena; odmítnutá a nevybraná zůstanou. Událost historie jen s id.
 *
 * duvod 'hotova' (uložení se změnou na hotova, rozhodnutí majitele
 * 7. 12. 2026): s vybranou pletařkou se nemění nic (zakázka skončila
 * u ní). Bez výběru se uzavřou odeslano, nabidla a chyba, odmítnutá
 * zůstanou; e-maily po commitu stejné jako po zrušení („Poptávka už
 * není aktuální“ čekajícím).
 *
 * Vrací [{ id, pletarkaId, puvodni }] pro poZruseniPoptavky() po commitu.
 */
export async function zrusitOsloveni(tx, poptavkaId, { uzivatelId = null, duvod = 'zruseni' } = {}) {
  const id = String(poptavkaId);
  const hotova = duvod === 'hotova';
  if (hotova) {
    const [vybrana] = await tx`SELECT 1 FROM poptavky_pletarky WHERE poptavka_id = ${id} AND stav = 'vybrana' LIMIT 1`;
    if (vybrana) return [];
  }
  const stavy = hotova ? ['odeslano', 'nabidla', 'chyba'] : ['odeslano', 'nabidla', 'chyba', 'vybrana'];
  const puvodni = await tx`
    SELECT id, pletarka_id, stav FROM poptavky_pletarky
     WHERE poptavka_id = ${id} AND stav = ANY(${stavy})
     ORDER BY id
       FOR UPDATE
  `;
  if (!puvodni.length) return [];
  await tx`
    UPDATE poptavky_pletarky SET stav = 'zrusena', rozhodnuto_at = NOW()
     WHERE id = ANY(${puvodni.map((r) => r.id)})
  `;
  const pletarkaIds = puvodni.map((r) => r.pletarka_id);
  if (hotova) {
    await zapisUdalost(tx, id, 'pletarky', `Poptávka hotová bez vybrané pletařky, oslovení uzavřeno (${puvodni.length})`,
      { akce: 'hotova', pletarka_ids: pletarkaIds, zruseno: puvodni.length }, uzivatelId);
  } else {
    const vybrana = puvodni.find((r) => r.stav === 'vybrana');
    await zapisUdalost(tx, id, 'pletarky', `Poptávka zrušena, oslovení pletařek uzavřeno (${puvodni.length})`,
      { akce: 'zruseni', pletarka_ids: pletarkaIds, zruseno: puvodni.length, vybrana: vybrana?.pletarka_id ?? null },
      uzivatelId);
  }
  return puvodni.map((r) => ({ id: Number(r.id), pletarkaId: r.pletarka_id, puvodni: r.stav }));
}

/**
 * Po commitu zrušení nebo hotové bez výběru: „Poptávka už není aktuální“
 * těm, které čekaly (odeslano, nabidla), „Zakázka byla zrušena“ vybrané;
 * chybovým nic.
 * Nikdy nevyhodí. Vrací { odeslano, chyby: [{ osloveniId, pletarkaId, druh, chyba }] }.
 */
export async function poZruseniPoptavky(sql, poptavkaId, zrusene = [], {
  posli = sendEmailPletarce, znacka = znackaProPletarky, log = null, uzivatelId = null,
  odstupMs = ODSTUP_MS, cekej = pockej,
} = {}) {
  const zpravy = zrusene
    .filter((r) => r.puvodni !== 'chyba')
    // ocekavany: obsluha mohla poptávku mezitím vrátit do práce a pletařku
    // oslovit znovu (zrusena → odeslano); po nové zakázce už „není aktuální“ nepřijde.
    .map((r) => ({ osloveniId: r.id, pletarkaId: r.pletarkaId, druh: r.puvodni === 'vybrana' ? 'zrusena' : 'neaktualni', ocekavany: 'zrusena' }));
  if (!zpravy.length) return { odeslano: 0, chyby: [] };
  try {
    const nacteno = await nactiZadani(sql, poptavkaId);
    if (!nacteno) return { odeslano: 0, chyby: [] };
    const z = await znacka(nacteno.shopId);
    const v = z.duvod
      ? await bezZnacky(sql, poptavkaId, zpravy, z, { log, uzivatelId })
      : await rozesliRozhodnuti(sql, poptavkaId, zpravy, { brand: z.brand, zadani: nacteno.zadani, posli, log, uzivatelId, odstupMs, cekej });
    log?.info?.({ poptavka: poptavkaId, odeslano: v.odeslano, chyby: v.chyby.length }, 'E-maily pletařkám po zrušení poptávky');
    return { odeslano: v.odeslano, chyby: v.chyby };
  } catch (err) {
    log?.error?.({ poptavka: poptavkaId, chyba: err?.code || err?.name }, 'E-maily pletařkám po zrušení poptávky selhaly');
    return { odeslano: 0, chyby: zpravy.map((x) => ({ ...x, chyba: textChyby(err) })) };
  }
}

/**
 * Brání oslovení smazání poptávky? Ano, když na ni pletařka čeká nebo ji
 * plete: oslovení odeslano, nabidla nebo vybrana a poptávka není hotová
 * ani zrušená. Hotovou jde smazat (zakázka skončila), zrušení oslovení
 * uzavře. V transakci mazání volat až po zámku řádku poptávky.
 */
export async function maOtevreneOsloveni(sql, poptavkaId) {
  const [r] = await sql`
    SELECT 1 FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id
     WHERE o.poptavka_id = ${String(poptavkaId)} AND o.stav IN ('odeslano', 'nabidla', 'vybrana')
       AND q.stav <> ALL(${UZAVRENE})
     LIMIT 1
  `;
  return Boolean(r);
}

// ── API administrace pletařky ──────────────────────────────────

/** Stav vybrané zakázky pro administraci podle stavu poptávky. */
const STAV_ZAKAZKY = Object.freeze({
  nova: 'ceka', domlouva_se: 'ceka', nabidka_odeslana: 'ceka',
  objednana: 'objednano', prize_odeslana: 'prize-odeslana',
  poslat_zakaznikovi: 'upleteno', odeslana_zakaznikovi: 'upleteno',
  hotova: 'hotovo', zrusena: 'zruseno',
});
export const stavZakazky = (stavPoptavky) => STAV_ZAKAZKY[stavPoptavky] ?? 'ceka';

/**
 * Upletla pletařka tuhle zakázku (je vybraná a zakázka je Upleteno nebo
 * Hotovo)? Jen takovou si smí uložit mezi svoje práce. Bere řádek oslovení
 * se stavem poptávky { stav, stav_poptavky }.
 */
export const jeUpletena = (r) => r.stav === 'vybrana' && ['upleteno', 'hotovo'].includes(stavZakazky(r.stav_poptavky));

/** 'plny' = Spolupracuje s potvrzenou adresou; jinak 'vybrana' (jen rozpracovaná vybraná zakázka). */
export const pristupKZakazkam = (p) => (maPlnyPristup(p) ? 'plny' : 'vybrana');

/**
 * Oslovení pletařky viditelná v administraci (bez zámku), i s počtem odpovědí
 * na dotazy, které si ještě nezobrazila, s tím, jestli její dotaz čeká na
 * odpověď, a s id práce, kterou si ze zakázky uložila. p = profil
 * z pletarkaProEshop(). Údaje zákazníka se čtou jen kvůli čištění zadání, ven
 * nejdou (zakazkaProApi). Stejnou viditelnost má kVyrizeni v poctyZakazek()
 * (src/pletarky.js).
 */
async function radkyZakazek(sql, p, shopId, { rid = null } = {}) {
  return sql`
    SELECT o.id, o.poptavka_id, o.stav, o.cena_prace, o.termin, o.zprava, o.zapsal, o.odeslano_at, o.odpoved_at,
           q.cislo, q.stav AS stav_poptavky, q.jmeno, q.email, q.telefon, q.firma, q.ico,
           q.zprava AS zprava_zakaznika, q.udaje,
           COALESCE(r.predloha_pletarkam, FALSE) AS predloha_pletarkam,
           ${jinaVybranaSql(sql)} AS jina_vybrana,
           (SELECT COUNT(*)::int FROM poptavky_otazky t
             WHERE ${dotazOsloveniSql(sql)} AND ${novaOdpovedSql(sql)}) AS nove_odpovedi,
           ${cekaNaDilnuSql(sql)} AS ceka_na_dilnu,
           (SELECT w.public_id FROM pletarky_reference w WHERE w.osloveni_id = o.id) AS prace
      FROM poptavky_pletarky o
      JOIN poptavky q                ON q.id = o.poptavka_id
      LEFT JOIN poptavky_rozeslani r ON r.poptavka_id = o.poptavka_id
     WHERE o.pletarka_id = ${p.id} AND q.shop_id = ${shopId} AND ${viditelnaSql(sql, maPlnyPristup(p))}
       ${rid !== null ? sql`AND o.id = ${rid}` : sql``}
     ORDER BY o.odeslano_at DESC, o.id DESC
  `;
}

/** Předloha smí: poptávka není zrušená a oslovení je vybrané, nebo (s predloha_pletarkam) ještě nerozhodnuté. */
const smiPredlohu = (r) => r.stav_poptavky !== 'zrusena'
  && (r.stav === 'vybrana' || (r.predloha_pletarkam && LZE_ODPOVEDET.includes(r.stav) && !jeRozhodnuto(r)));

function zadaniRadku(r, polozky = []) {
  return zadaniProPletarku({
    cislo: r.cislo, jmeno: r.jmeno, email: r.email, telefon: r.telefon, firma: r.firma, ico: r.ico,
    zprava: r.zprava_zakaznika, udaje: r.udaje,
  }, polozky);
}

/**
 * Položka seznamu zakázek pro API, výslovný seznam polí:
 *   zúžená (po rozhodnutí bez výběru): { id, cislo, coUplest, stavRozeslani, rozhodnuto: true };
 *   plná: { id, cislo, coUplest, termin (termín zákazníka ze zadání, text),
 *           stavRozeslani, stavZakazky (jen u vybrané, jinak null), rozhodnuto,
 *           lzeOdpovedet, odeslano (ISO), noveOdpovedi (kolik odpovědí na
 *           dotazy si ještě nezobrazila), cekaNaDilnu (její dotaz čeká na odpověď),
 *           odpoved: { zajem, cena, termin, zprava, kdy, zapsalaDilna } | null }.
 * Zprávu, kterou k odpovědi napsala sama, dostane v původním znění. Zapsanou
 * obsluhou (zapsalaDilna) vyčištěnou jako zadání (vycistiText: bez kontaktů,
 * jména zákazníka a částek s měnou). `zadani` (z detailu) se jen předá dál, ať
 * se nečistí dvakrát.
 */
export function zakazkaProApi(r, zadani = zadaniRadku(r)) {
  const zakladni = { id: Number(r.id), cislo: r.cislo, coUplest: zadani.coUplest, stavRozeslani: r.stav };
  if (jeZuzena(r)) return { ...zakladni, rozhodnuto: true };
  const rozhodnuto = jeRozhodnuto(r);
  return {
    ...zakladni,
    termin: zadani.termin,
    stavZakazky: r.stav === 'vybrana' ? stavZakazky(r.stav_poptavky) : null,
    rozhodnuto,
    lzeOdpovedet: LZE_ODPOVEDET.includes(r.stav) && !rozhodnuto,
    odeslano: iso(r.odeslano_at),
    noveOdpovedi: r.nove_odpovedi,
    cekaNaDilnu: r.ceka_na_dilnu,
    odpoved: r.odpoved_at ? {
      zajem: r.cena_prace !== null,
      cena: r.cena_prace,
      termin: jenDatum(r.termin),
      // Vlastní zpráva beze změny: web ji předvyplní do formuláře a vrátí zpátky.
      zprava: r.zapsal === null ? r.zprava ?? '' : vycistiText(r.zprava ?? '', citliveUdaje(r)),
      kdy: iso(r.odpoved_at),
      zapsalaDilna: r.zapsal !== null,
    } : null,
  };
}

/** Typ souboru podle prvních bajtů (seznam předloh bez převodu obrázku). */
async function typPodleZacatku(cesta) {
  const jmeno = path.basename(String(cesta ?? ''));
  if (!/^[A-Za-z0-9._-]+$/.test(jmeno)) return null;
  let soubor;
  try {
    soubor = await open(path.join(MEDIA_DIR, jmeno), 'r');
    const buf = Buffer.alloc(16);
    const { bytesRead } = await soubor.read(buf, 0, buf.length, 0);
    return typSouboru(buf.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await soubor?.close().catch(() => {});
  }
}

/**
 * Seznam zakázek pletařky (GET …/:userId/poptavky): [položka zakazkaProApi()],
 * od nejnovější. Null = pletařka bez plného přístupu a bez rozpracované
 * vybrané zakázky (404 zakazky-nedostupne).
 */
export async function zakazkyProApi(sql, p, shopId) {
  const radky = await radkyZakazek(sql, p, shopId);
  if (!radky.length && pristupKZakazkam(p) !== 'plny') return null;
  return radky.map((r) => zakazkaProApi(r));
}

/**
 * Detail zakázky (GET …/:userId/poptavky/:rid). Zúžená položka zůstane
 * zúžená (bez zadání). Plná navíc nese zadani (zadaniProPletarku: cislo,
 * coUplest, velikost, prize, termin, poznamka, zbozi [{ nazev, pocet }]),
 * predlohy [{ id, nazev, typ }] ke stažení (jen obrázky, které jde poslat),
 * predlohaPoVyberu (předlohu dostane až vybraná), predlohaZvlast (předlohu
 * smí dostat, ale některou nejde vydat jako obrázek, dostane ji zvlášť),
 * lzeSePtat (oslovení je ve hře), otazky (otazkyProApi()) a jen u vybrané
 * reference (id práce, kterou si z ní uložila, jinak null) a lzeReference
 * (smí si ji mezi práce uložit). Null = nenalezeno.
 */
export async function zakazkaDetailProApi(sql, p, shopId, rid) {
  const oid = ciselneId(rid);
  const [r] = oid ? await radkyZakazek(sql, p, shopId, { rid: oid }) : [];
  if (!r) return null;
  if (jeZuzena(r)) return zakazkaProApi(r);
  const polozky = await sql`SELECT nazev, pocet FROM poptavky_polozky WHERE poptavka_id = ${r.poptavka_id} ORDER BY poradi, id`;
  const zadani = zadaniRadku(r, polozky);
  const radkyPredloh = await predlohyPoptavky(sql, r.poptavka_id);
  const predlohy = [];
  if (smiPredlohu(r)) {
    for (const [i, priloha] of radkyPredloh.entries()) {
      const typ = await typPodleZacatku(priloha.path);
      if (TYPY_PREDLOHY[typ]) predlohy.push({ id: Number(priloha.id), nazev: nazevPredlohy(i + 1, typ), typ });
    }
  }
  return {
    ...zakazkaProApi(r, zadani),
    zadani,
    predlohy,
    predlohaPoVyberu: radkyPredloh.length > 0 && !smiPredlohu(r),
    predlohaZvlast: smiPredlohu(r) && predlohy.length < radkyPredloh.length,
    lzeSePtat: jeVeHre({ ...r, pletarka_stav: p.stav, profil_smazan_at: p.profil_smazan_at }),
    otazky: await otazkyProApi(sql, r),
    reference: r.stav === 'vybrana' ? r.prace : null,
    lzeReference: jeUpletena(r) && maPlnyPristup(p) && r.prace === null,
  };
}

/**
 * Soubor předlohy (GET …/:rid/prilohy/:aid): oslovení patří pletařce
 * a e-shopu, poptávka není zrušená, příloha je předlohou té poptávky
 * a oslovení je vybrané, nebo má poptávka predloha_pletarkam a oslovení je
 * odeslano, nabidla či odmitla a ještě není rozhodnuto. Jméno a obsah jako
 * v e-mailu (přeuložený obrázek predloha-<n>.<ext>).
 * Vrací { soubor: { filename, mime, buf } } | { chyba: 'zakazka-nenalezena' | 'priloha-nenalezena' }.
 */
export async function predlohaZakazkyProApi(sql, p, shopId, rid, aid, { nacti = loadSharp } = {}) {
  const oid = ciselneId(rid);
  const [r] = oid ? await radkyZakazek(sql, p, shopId, { rid: oid }) : [];
  if (!r) return { chyba: 'zakazka-nenalezena' };
  const prilohaId = ciselneId(aid);
  if (!prilohaId || !smiPredlohu(r)) return { chyba: 'priloha-nenalezena' };
  const predloha = await predlohaPodleId(sql, r.poptavka_id, prilohaId, { nacti });
  if (!predloha?.ok) return { chyba: 'priloha-nenalezena' };
  return { soubor: { filename: predloha.filename, mime: predloha.mime, buf: predloha.buf } };
}

/**
 * Odpověď z administrace (POST …/:rid/odpoved): oslovení musí být viditelné
 * pletařce v e-shopu klíče, pak zapsatOdpoved() bez `zapsal`.
 * Vrací { ok: true, zakazka: detail } | chyby zapsatOdpoved() (nenalezeno,
 * neplatna-data s `chyby`, konflikt).
 */
export async function odpovedZApi(sql, p, shopId, rid, telo, { now = new Date(), push = pushObsluze, log = null } = {}) {
  const oid = ciselneId(rid);
  const [r] = oid ? await radkyZakazek(sql, p, shopId, { rid: oid }) : [];
  if (!r) return { chyba: 'nenalezeno' };
  const t = telo && typeof telo === 'object' && !Array.isArray(telo) ? telo : {};
  const v = await zapsatOdpoved(sql, {
    osloveniId: oid, pletarkaId: p.id, zajem: t.zajem, cena: t.cena, termin: t.termin, zprava: t.zprava,
    zapsal: null, now, push, log,
  });
  if (v.chyba) return v;
  const zakazka = await zakazkaDetailProApi(sql, p, shopId, oid);
  return zakazka ? { ok: true, zakazka } : { chyba: 'nenalezeno' };
}

/**
 * Dotaz z administrace (POST …/:rid/otazky): oslovení musí být viditelné
 * pletařce v e-shopu klíče, pak zapsatOtazku() (src/pletarky-otazky.js) s ID
 * odeslání z těla { externiId, text }.
 * Vrací { ok: true, nova, zakazka: detail } | chyby zapsatOtazku() (nenalezeno,
 * neplatna-data s `chyby`, externi-id-obsazeno, konflikt).
 */
export async function otazkaZApi(sql, p, shopId, rid, telo, { push = pushObsluze, log = null } = {}) {
  const oid = ciselneId(rid);
  const [r] = oid ? await radkyZakazek(sql, p, shopId, { rid: oid }) : [];
  if (!r) return { chyba: 'nenalezeno' };
  const t = telo && typeof telo === 'object' && !Array.isArray(telo) ? telo : {};
  const v = await zapsatOtazku(sql, {
    osloveniId: oid, pletarkaId: p.id, text: t.text, externiId: t.externiId, zUctu: true, push, log,
  });
  if (v.chyba) return v;
  const zakazka = await zakazkaDetailProApi(sql, p, shopId, oid);
  return zakazka ? { ok: true, nova: v.nova, zakazka } : { chyba: 'nenalezeno' };
}

const CAS_ISO = /^([12]\d{3}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Pletařka si zobrazila odpovědi do času `do` včetně (POST …/:rid/otazky/videno,
 * tělo { do: ISO čas nejnovější zobrazené odpovědi }). Jde u každé plné
 * zakázky, i hotové. Čas se jen posouvá dopředu a nejvýš na teď: opožděný
 * požadavek nevrátí štítek a nová odpověď se neschová dřív, než přijde.
 * Slouží jen štítku v účtu pletařky, One SEIL ho nikde neukazuje.
 * Vrací { ok: true } | { chyba: 'nenalezeno' | 'neplatna-data', chyby }.
 */
export async function videnoZApi(sql, p, shopId, rid, telo) {
  const oid = ciselneId(rid);
  const [r] = oid ? await radkyZakazek(sql, p, shopId, { rid: oid }) : [];
  if (!r || jeZuzena(r)) return { chyba: 'nenalezeno' };
  const cas = typeof telo?.do === 'string' ? CAS_ISO.exec(telo.do) : null;
  // Date.parse() by 31. února posunul na březen, jenDatum() takový den nepustí.
  if (!cas || !jenDatum(cas[1]) || Number.isNaN(Date.parse(telo.do))) return { chyba: 'neplatna-data', chyby: { do: 'neplatne' } };
  await sql`
    UPDATE poptavky_pletarky SET otazky_videno_at = GREATEST(otazky_videno_at, LEAST(${new Date(telo.do)}, NOW())) WHERE id = ${oid}
  `;
  return { ok: true };
}
