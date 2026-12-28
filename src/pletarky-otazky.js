// Dotazy pletařek k zakázkám (migrace 106) – jádro bez Fastify.
//
// Pletařka se ptá k oslovení (řádek poptavky_pletarky) v účtu e-shopu, nebo
// e-mailem a dotaz zapíše obsluha na kartě poptávky (zapsatOtazku). Obsluha
// odpoví jen jí, nebo všem, které se ještě rozhodují (odpovedetNaOtazku);
// co sama neví, na to se zeptá zákazníka (zeptatSeZakaznika) a jeho odpověď
// ze schránky obchodu pak předá pletařce. Sdílí to karta poptávky
// (src/routes/poptavky.js) i API e-shopu přes src/pletarky-zakazky.js.
//
// Odpověď všem založí společné upřesnění: řádek poptavky_otazky bez oslovení
// se zněním dotazu pro ostatní. Vidí ho všechny oslovené v účtu, dostanou ho
// i pletařky oslovené později se zadáním (src/pletarky-zadani.js) a přežije
// zrušení registrace té, která se ptala. Komu jde dotaz zapsat a odpovědět,
// rozhoduje jediná podmínka „ve hře“ (src/pletarky-podminky.js).
//
// ## Zámky
//
// Všechny tři zápisy: řádek poptávky (zamkniPoptavku) → řádek oslovení
// FOR UPDATE → stav pletařky jen čtením → řádek dotazu FOR UPDATE. Nikdy
// dotaz před oslovením: smazání profilu (src/pletarky.js) zamyká profil,
// pak oslovení a dotazy maže kaskádou, opačné pořadí by uvázlo. Když po
// zámku oslovení nebo dotaz chybí, smazání doběhlo dřív (nenalezeno).
//
// Dvojklik a opakovaný požadavek nic nezdvojí: dotaz má ID odeslání, stejná
// odpověď (i stejný dotaz zákazníkovi) podruhé je úspěch bez e-mailu.
//
// ## Texty a osobní údaje
//
// Pletařka nesmí dostat údaje zákazníka, zákazník a ostatní pletařky údaje
// té, která se ptala. Obsluha píše texty sama, proto se nemění, jen
// kontrolují, a to podle příjemce: odpověď jen jí proti údajům zákazníka,
// odpověď všem a znění dotazu pro ostatní proti údajům obou, dotaz
// zákazníkovi jen proti údajům pletařky (oslovit zákazníka jménem jde).
//   1. E-mail, telefon a IČO neprojdou nikdy, ani s potvrzením (kontakt).
//   2. Co by vycistiOtazku() vynechala (jméno, u pletařky i její oslovení,
//      firma, cizí kontakt, odkaz, přezdívka, částka) a znak „…“ obsluha
//      potvrdí (zkontrolujte): vypadají tak i velikosti 110/116/122. Po
//      potvrzení odejde přesně její text.
// Dotaz, který napsala pletařka, se jí vrací v původním znění; zapsaný
// obsluhou se pro ni čistí jako zadání (zneniProPletarku), protože v něm
// může být jméno zákazníka. Do logu, historie a pushe jen id, čísla poptávek,
// počty a kódy, nikdy text dotazu ani odpovědi.
//
// ## E-maily
//
// Odesílatel jen značka e-shopu. Odpověď odejde pletařce, která se ptala, hned
// v požadavku, ostatním na pozadí po jednom s odstupem; těsně před každým se
// ověří, že oslovení je pořád ve hře. Neodeslané jdou do historie poptávky
// (počet a id), odpověď zůstane uložená a v účtu. Vypnutí serveru rozesílání
// zastaví a neposlané zapíše do historie stejně (dokoncitUpresneni), tvrdé
// zabití procesu ne. Dotaz zákazníkovi se odešle a zapíše v jedné transakci
// pod zámkem poptávky: když e-mail neodejde, nic se neuloží.

import { sendDotazZakaznikovi, sendEmailPletarce } from './email.js';
import { esc } from './email-templates.js';
import { rozdelAdresy } from './fakturacni-email.js';
import { prazskeDatum } from './prazsky-cas.js';
import { jeVerejneId } from './verejne-id.js';
import { jmenoVyrizujiciho, platnyEmail, smazatPoPoZprave, text as normalizuj, zapisUdalost } from './poptavky.js';
import { EXTERNI_ID } from './pletarky.js';
import { ciselneId, dotazOsloveniSql, jeVeHre, jinaVybranaSql, novaOdpovedSql, procNeniVeHre, veHreSql } from './pletarky-podminky.js';
import {
  ODSTUP_MS, pushObsluze, rozesilaSe, textChyby, zamkniPoptavku, znackaProPletarky,
} from './pletarky-rozeslani.js';
import {
  bezEmailu, blokTextu, citliveUdaje, nalezyTextu, obalkaEmailuPletarce, obsahujeKontakt, odkazDoUctu, predmetZakazky,
  tlacitkoDoUctu, vycistiText, zadaniProPletarku,
} from './pletarky-zadani.js';

/** Dotaz, jeho znění pro ostatní i text zákazníkovi (znaky). */
export const MAX_OTAZKA = 2000;
/** Odpověď obsluhy (znaky). */
export const MAX_ODPOVED = 4000;
/** Kolik dotazů bez odpovědi smí mít pletařka u jednoho oslovení. Jen dotazy z účtu, obsluhu neomezuje. */
export const MAX_NEZODPOVEZENYCH = 5;

/** Věty k chybám vstupu podle pole (formuláře na kartě poptávky). */
export const CHYBY_OTAZEK = Object.freeze({
  text: 'Napište text, nejvýš 2 000 znaků.',
  odpoved: 'Napište odpověď, nejvýš 4 000 znaků.',
  proVsechny: 'Vyberte, komu odpověď pošlete.',
  textOstatnim: 'Napište znění dotazu pro ostatní, nejvýš 2 000 znaků.',
  externiId: 'Formulář je neplatný, načtěte stránku znovu.',
});

/** Proč dotaz, odpověď nebo e-mail neprošly: kód → věta pro kartu poptávky. */
export const DUVODY_OTAZEK = Object.freeze({
  nenalezeno: 'Pletařka mezitím zrušila registraci nebo má smazaný profil, u zakázky už není.',
  uzavrena: 'Poptávka je hotová nebo zrušená.',
  vybrana: 'Pletařka už je vybraná, ostatním se neodpovídá.',
  stav: 'Oslovení už je uzavřené (nevybraná, zrušené, nebo e-mail pletařce neodešel).',
  nespolupracuje: 'Pletařka už nespolupracuje.',
  mnoho: `Na odpověď čeká už ${MAX_NEZODPOVEZENYCH} dotazů.`,
  bezi: 'Poptávka se právě rozesílá, zkuste to za chvíli.',
  zmenena: 'Pletařka mezitím odpověď změnila. Zkontrolujte ji a potvrďte znovu.',
  znacka: 'E-shop nemá vyplněnou identitu e-mailů (Nastavení → Eshopy), nic neodešlo ani se neuložilo.',
  kontakt: 'Text obsahuje e-mail, telefon nebo IČO zákazníka (nebo pletařky). Takový text neodejde, vymažte je.',
  zkontrolujte: 'V textu je něco, co vypadá jako kontakt, jméno nebo cena. Zkontrolujte ho a potvrďte.',
  'uz-odpovezeno': 'Na dotaz už je odpovězeno.',
  'uz-predano': 'Zákazníka se na to už někdo zeptal, podruhé to odsud nejde. Dál mu pište e-mailem.',
  'bez-emailu': 'Poptávka nemá platný e-mail zákazníka.',
  email: 'E-mail zákazníkovi neodešel a nic se neuložilo. Zkuste to znovu.',
  'externi-id-obsazeno': 'Tenhle formulář už jiný dotaz zapsal. Načtěte stránku znovu.',
});

/** Druhy e-mailů k dotazům: začátek předmětu a nadpis, tón banneru. */
export const DRUHY_EMAILU_OTAZEK = Object.freeze({
  odpoved:   Object.freeze({ nazev: 'Odpověď na váš dotaz', ton: 'green' }),
  upresneni: Object.freeze({ nazev: 'Upřesnění zakázky', ton: 'blue' }),
});

const pockej = (ms) => new Promise((res) => setTimeout(res, ms));
const iso = (d) => (d ? new Date(d).toISOString() : null);

/** Výsledek, který vrátí zpět i to, co už transakce zapsala. */
class Zpet extends Error {
  constructor(vysledek) {
    super(vysledek.duvod || vysledek.chyba);
    this.vysledek = vysledek;
  }
}

/** sql.begin(), ze které jde z rozdělané práce vycouvat výsledkem: throw new Zpet({ chyba }). */
async function vTransakci(sql, prace) {
  try {
    return await sql.begin(prace);
  } catch (err) {
    if (err instanceof Zpet) return err.vysledek;
    throw err;
  }
}

// ── Vstup ──────────────────────────────────────────────────────

/**
 * Text z formuláře nebo API: jen řetězec, konce řádků LF, bez řídicích znaků,
 * oříznutý; délka se měří až potom. Osamocená polovina znaku mimo základní
 * rovinu (uříznuté emoji) se nahradí hned, jako by to udělala databáze, ať
 * opakované odeslání porovnává totéž. Vrací { hodnota } | { chyba: 'povinne' | 'neplatne' | 'dlouhe' }.
 */
export function poleTextu(vstup, nejvic) {
  if (vstup === undefined || vstup === null) return { chyba: 'povinne' };
  if (typeof vstup !== 'string') return { chyba: 'neplatne' };
  const hodnota = normalizuj(vstup).toWellFormed();
  if (!hodnota) return { chyba: 'povinne' };
  return hodnota.length > nejvic ? { chyba: 'dlouhe' } : { hodnota };
}

// ── Čištění a kontrola textů ───────────────────────────────────

const ELIPSA = '…';

// Webové adresy: s https://, s www. i holé („fler.cz/jana“). Holá doména jen
// se známou koncovkou, nebo když za ní pokračuje cesta: „svetr.co s tím“ je
// chybějící mezera za tečkou, ne adresa. Tečka za adresou zůstane.
const KONEC_ADRESY = '[\\p{L}\\p{N}/=&_#-]';
const KONCOVKY = 'cz|sk|com|eu|net|org|info|de|pl|hu|uk|fr|it|io|shop|store|online|site|app|page|link|blog|club';
const ADRESA_WWW = new RegExp(`(?<![\\p{L}\\p{N}])(?:https?://|www\\.)[^\\s…]*${KONEC_ADRESY}`, 'giu');
const ADRESA_HOLA = new RegExp(
  '(?<![\\p{L}\\p{N}@._-])(?:(?=[\\p{N}-]*\\p{L})[\\p{L}\\p{N}-]+\\.)+'
  + `(?:(?:${KONCOVKY}|${KONCOVKY.toUpperCase()})(?![\\p{L}\\p{N}@_-])(?:[/?#:][^\\s…]*${KONEC_ADRESY})?`
  + `|[a-z]{2,}/[^\\s…]*${KONEC_ADRESY})`,
  'gu',
);

// Přezdívky: „@jmeno“, „jmeno_123“ a jméno za názvem sítě („IG: jmeno“,
// „FB - Jana Nováková“, „instagram jmeno“, „na Fleru jako jmeno“).
const SITE = [
  'ig', 'insta', 'instagram', 'fb', 'facebook', 'messenger', 'whatsapp', 'whats app', 'viber', 'telegram', 'tiktok', 'tik tok',
  'pinterest', 'ravelry', 'fler', 'skype', 'nick', 'přezdívka', 'prezdivka',
];
// Bez příznaku i: s ním by \p{Lu} platilo i pro malá písmena.
const bezVelikosti = (s) => s.replace(/\p{L}/gu, (z) => `[${z.toLowerCase()}${z.toUpperCase()}]`);
const ZBYTEK_SLOVA = '[\\p{L}\\p{N}_]*(?:[.:-][\\p{L}\\p{N}_]+)*';
const VELKE_SLOVO = `\\p{Lu}${ZBYTEK_SLOVA}`;
const PREZDIVKA_U_SITE = new RegExp(
  `(?<![\\p{L}\\p{N}_@.])(?:${SITE.map(bezVelikosti).join('|')})(u|em|e|a)?([ \\t]*[:=/–-][ \\t]*|[ \\t]+)`
  + '((?:jako|pod[ \\t]+(?:jménem|přezdívkou|názvem))[ \\t]+)?'
  + `(@?(?:${VELKE_SLOVO}(?:[ \\t]+${VELKE_SLOVO}){0,2}|[\\p{L}_]${ZBYTEK_SLOVA}))`,
  'gu',
);
const PREZDIVKA_ZAVINAC = new RegExp(`(?<![\\p{L}\\p{N}._%+-])@[\\p{L}\\p{N}_]${ZBYTEK_SLOVA}`, 'gu');
// Aspoň jedno malé písmeno: „IMG_2041“ je název fotky, ne přezdívka.
const PREZDIVKA_PODTRZITKO = /(?<![\p{L}\p{N}_.@-])(?=[\p{L}\p{N}_]*\p{Ll})[\p{L}\p{N}]+(?:_[\p{L}\p{N}]+)+(?![\p{L}\p{N}_])/gu;

/** Co za názvem sítě stojí v běžné větě a přezdívka to není („Facebook nemám“, „IG/FB“, „na Ravelry návod“). */
const BEZNA_SLOVA = new Set([
  ...SITE.flatMap((s) => s.split(' ')),
  ...('a aby ale ani asi az bude by byl byla bylo bych co dekuji do ho i jak jako je jen jeste jestli ji jsem jsme jsou jste k kde kdy ke '
    + 'ktera ktere ktery ma mam mame mate me mi mit mne muze na najdete najdu nebo nechci nejde nejsem nema nemam neni nepouzivam ne o od on ona '
    + 'pak po pod podle posilam posilate posle poslu pouzivam prosim pro pri protoze s se si tady tak take taky tam ten to tu u uz v ve vam vas '
    + 'z za zase ze album clanek fotka fotku fotky foto navod navody odkaz profil profilu prispevek skupina skupine stranka strance stranku stranky '
    + 'strih ucet ucte ukazu video vzor zprava zpravu').split(' '),
]);
const slozene = (s) => s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();

/** Text bez e-mailů, webových adres a přezdívek; `nahrad(druh)` vrací funkci, která dostane úryvek. */
function bezAdresAPrezdivek(text, nahrad = () => () => ELIPSA) {
  return bezEmailu(text, nahrad('email'))
    .replace(ADRESA_WWW, nahrad('adresa'))
    .replace(ADRESA_HOLA, nahrad('adresa'))
    .replace(PREZDIVKA_U_SITE, (cele, koncovka, oddelovac, spojka, jmeno) => {
      if (!/[@\d_.]/.test(jmeno)) {
        if (BEZNA_SLOVA.has(slozene(jmeno.split(/[^\p{L}]/u)[0]))) return cele;
        // „Na Instagramu Dílny“: po skloňovaném názvu bez dvojtečky a „jako“ jde o větu.
        if (koncovka && !spojka && !oddelovac.trim()) return cele;
      }
      return nahrad('prezdivka')(cele);
    })
    .replace(PREZDIVKA_ZAVINAC, nahrad('prezdivka'))
    .replace(PREZDIVKA_PODTRZITKO, nahrad('prezdivka'));
}

/**
 * Text dotazu nebo odpovědi pro cizí oči: vycistiText() (e-maily, telefony,
 * částky a údaje z `citlive`) a navíc webové adresy a přezdívky, všechno
 * „…“. Slouží jako návrh znění na kartě i ke kontrole toho, co obsluha
 * napsala.
 */
export function vycistiOtazku(text, citlive = []) {
  return vycistiText(bezAdresAPrezdivek(normalizuj(text ?? '')), citlive);
}

/** Co by vycistiOtazku() vynechala: [{ druh, text }] bez opakování. Druhy jako nalezyTextu() a 'adresa', 'prezdivka', 'vynechavka' („…“), 'jine'. */
function nalezyOtazky(text, citlive) {
  const nalezy = [];
  const zapis = (druh) => (uryvek) => {
    nalezy.push({ druh, text: uryvek.trim() });
    return ELIPSA;
  };
  if (text.includes(ELIPSA)) nalezy.push({ druh: 'vynechavka', text: ELIPSA });
  nalezy.push(...nalezyTextu(bezAdresAPrezdivek(text, zapis), citlive));
  if (!nalezy.length && vycistiOtazku(text, citlive) !== text) nalezy.push({ druh: 'jine', text: '' });
  return nalezy.filter((n, i) => nalezy.findIndex((x) => x.druh === n.druh && x.text === n.text) === i);
}

/** Údaje osob pro vycistiOtazku(): spojené citliveUdaje() bez opakování. */
const citliveOsob = (osoby) => [...new Set(osoby.flatMap((o) => citliveUdaje(o)))];

/**
 * Dva stupně kontroly textů obsluhy (hlavička modulu). `texty` = { pole:
 * normalizovaný text }, `osoby` = čí údaje příjemce nesmí dostat. Vrací null
 * (smí odejít), { chyba: 'kontakt', pole: [pole] }, nebo bez potvrzení
 * { chyba: 'zkontrolujte', nalezy: [{ pole, druh, text }], navrh: { pole: vyčištěný text } }.
 */
export function zkontrolujTexty(texty, osoby, potvrzeno) {
  const pole = Object.keys(texty);
  const sKontaktem = pole.filter((k) => osoby.some((o) => obsahujeKontakt(texty[k], o)));
  if (sKontaktem.length) return { chyba: 'kontakt', pole: sKontaktem };
  if (potvrzeno === true) return null;
  const citlive = citliveOsob(osoby);
  const nalezy = pole.flatMap((k) => nalezyOtazky(texty[k], citlive).map((n) => ({ pole: k, ...n })));
  if (!nalezy.length) return null;
  return { chyba: 'zkontrolujte', nalezy, navrh: Object.fromEntries(pole.map((k) => [k, vycistiOtazku(texty[k], citlive)])) };
}

/**
 * Znění vlastního dotazu pro pletařku (účet i e-mail): co napsala sama,
 * dostane v původním znění, dotaz zapsaný obsluhou bez údajů zákazníka
 * (`citlive` z citliveUdaje() té poptávky).
 */
export const zneniProPletarku = (otazka, citlive) => (otazka.z_uctu ? otazka.text : vycistiText(otazka.text, citlive));

// ── Společné čtení pro zápisy ──────────────────────────────────

const zakaznik = (q) => ({ jmeno: q.jmeno, email: q.email, telefon: q.telefon, firma: q.firma, ico: q.ico });

/**
 * Oslovení křestním jménem: „Dobrý den, Aleno“ prozradí, kdo se ptal, stejně
 * jako „Alena“. Jména, která nekončí na -a, se v oslovení nemění.
 */
const osloveniJmenem = (jmeno) => String(jmeno ?? '').split(/\s+/).filter((slovo) => /a$/i.test(slovo))
  .map((slovo) => `${slovo.slice(0, -1)}o`).join(' ');

/** Údaje pletařky, které nesmí dostat zákazník ani ostatní: z účtu e-shopu i z kontaktu (můžou se lišit). */
async function udajePletarky(sql, pletarkaId) {
  const [p] = await sql`
    SELECT p.firma_ares, p.ico, c.email, c.first_name, c.last_name, c.phone,
           cs.first_name AS ucet_jmeno, cs.last_name AS ucet_prijmeni, cs.phone AS ucet_telefon
      FROM pletarky p
      LEFT JOIN crm_contacts c       ON c.id = p.contact_id
      LEFT JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
     WHERE p.id = ${pletarkaId}
  `;
  const cele = (...casti) => casti.filter(Boolean).join(' ');
  return p ? [
    { jmeno: cele(p.first_name, p.last_name), email: p.email, telefon: p.phone, firma: p.firma_ares, ico: p.ico },
    { jmeno: cele(p.ucet_jmeno, p.ucet_prijmeni), telefon: p.ucet_telefon },
    { jmeno: cele(osloveniJmenem(p.first_name), osloveniJmenem(p.ucet_jmeno)) },
  ] : [];
}

/**
 * Dotaz podle veřejného id, jen v poptávce z adresy karty, i s poptávkou
 * a stavem oslovení (řádek pro procNeniVeHre()). Společné upřesnění se
 * nenajde, odpovídá se jen na dotaz pletařky. Bez zámku. Null = nenalezeno.
 */
async function nactiOtazku(sql, verejneId, poptavkaId) {
  if (!jeVerejneId(verejneId) || poptavkaId === undefined || poptavkaId === null) return null;
  const [r] = await sql`
    SELECT t.id, t.public_id, t.text, t.z_uctu, t.osloveni_id, o.pletarka_id, o.stav, p.stav AS pletarka_stav, p.profil_smazan_at,
           ${jinaVybranaSql(sql)} AS jina_vybrana,
           q.id AS poptavka_id, q.cislo, q.stav AS stav_poptavky, q.shop_id, q.jmeno, q.email, q.telefon, q.firma, q.ico, q.udaje
      FROM poptavky_otazky t
      JOIN poptavky_pletarky o ON o.id = t.osloveni_id
      JOIN poptavky q          ON q.id = o.poptavka_id
      JOIN pletarky p          ON p.id = o.pletarka_id
     WHERE t.public_id = ${verejneId} AND t.poptavka_id = ${String(poptavkaId)}
  `;
  return r ?? null;
}

/**
 * Zámky všech zápisů v pořadí z hlavičky: poptávka → oslovení, pak stav
 * pletařky jen čtením (změna na Nespolupracuje zamyká oslovení, takže co
 * doběhlo dřív, je tu vidět). Vrací { p, r }: p ze zamkniPoptavku(), r řádek
 * pro procNeniVeHre(); null = poptávka nebo oslovení už není.
 */
async function zamkniOsloveni(tx, poptavkaId, osloveniId) {
  const p = await zamkniPoptavku(tx, poptavkaId);
  if (!p) return null;
  const [o] = await tx`SELECT id, pletarka_id, stav FROM poptavky_pletarky WHERE id = ${osloveniId} AND poptavka_id = ${p.id} FOR UPDATE`;
  if (!o) return null;
  const [k] = await tx`
    SELECT p.stav AS pletarka_stav, p.profil_smazan_at, ${jinaVybranaSql(tx)} AS jina_vybrana
      FROM poptavky_pletarky o JOIN pletarky p ON p.id = o.pletarka_id WHERE o.id = ${o.id}
  `;
  return { p, r: { ...o, ...k, stav_poptavky: p.stav } };
}

/** Co už se s dotazem stalo: odpověď, kdo a komu, a co odešlo zákazníkovi. `zamek` = řádek dotazu FOR UPDATE. */
async function stavOtazky(sql, id, { zamek = false } = {}) {
  const [t] = await sql`
    SELECT t.id, t.odpoved, t.odpoved_at, t.odpovedel, t.spolecna_id, t.zakaznikovi_text, t.zakaznikovi_at
      FROM poptavky_otazky t WHERE t.id = ${id} ${zamek ? sql`FOR UPDATE` : sql``}
  `;
  return t ?? null;
}

const jmenoUzivatele = async (sql, id) => {
  if (!id) return null;
  const [u] = await sql`SELECT first_name, last_name, email FROM users WHERE id = ${id}`;
  return u ? jmenoVyrizujiciho(u) : null;
};

/** Na dotaz už někdo odpověděl: kdo, kdy a co (kartu to zajímá, i když mezitím píše jinou odpověď). */
async function uzOdpovezeno(sql, t) {
  return {
    chyba: 'uz-odpovezeno', kdo: await jmenoUzivatele(sql, t.odpovedel), kdy: iso(t.odpoved_at),
    odpoved: t.odpoved, iOstatnim: t.spolecna_id !== null,
  };
}

// ── Dotaz ──────────────────────────────────────────────────────

/**
 * Zapíše dotaz pletařky k oslovení: z účtu e-shopu (zUctu: true), nebo ho
 * za ni zapíše obsluha (zapsal = id uživatele).
 *
 * Parametry: osloveniId (povinné), poptavkaId (karta: musí sedět),
 * pletarkaId (API: oslovení musí být její), text, externiId (ID odeslání,
 * 8–100 znaků A-Za-z0-9_-; z účtu povinné), zUctu, zapsal, push (výchozí
 * pushObsluze), log.
 *
 * ID odeslání patří k přesnému textu: opakování téhož je úspěch, i když se
 * stav mezitím změnil, jiný text pod stejným ID se nezapíše. Jinak musí být
 * oslovení ve hře a z účtu nejvýš MAX_NEZODPOVEZENYCH dotazů bez odpovědi.
 *
 * Vrací { ok: true, nova, otazkaId (veřejné id) }, nebo
 * { chyba: 'neplatna-data', chyby: { text?, externiId? } } | { chyba: 'nenalezeno' }
 * | { chyba: 'externi-id-obsazeno' } | { chyba: 'konflikt', duvod: 'uzavrena'
 * | 'vybrana' | 'stav' | 'nespolupracuje' | 'mnoho' }.
 */
export async function zapsatOtazku(sql, {
  osloveniId, poptavkaId = null, pletarkaId = null, text, externiId = null, zUctu = false, zapsal = null,
  push = pushObsluze, log = null,
} = {}) {
  const oid = ciselneId(osloveniId);
  if (!oid) return { chyba: 'nenalezeno' };
  const chyby = {};
  const { hodnota: zneni, chyba } = poleTextu(text, MAX_OTAZKA);
  if (chyba) chyby.text = chyba;
  const odeslani = externiId === undefined || externiId === '' ? null : externiId;
  if (odeslani === null ? zUctu : typeof odeslani !== 'string' || !EXTERNI_ID.test(odeslani)) {
    chyby.externiId = odeslani === null ? 'povinne' : 'neplatne';
  }
  if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };

  const [o] = await sql`SELECT poptavka_id, pletarka_id FROM poptavky_pletarky WHERE id = ${oid}`;
  if (!o || (poptavkaId != null && o.poptavka_id !== String(poptavkaId))
      || (pletarkaId != null && o.pletarka_id !== String(pletarkaId))) return { chyba: 'nenalezeno' };

  const krok = await sql.begin(async (tx) => {
    const zamceno = await zamkniOsloveni(tx, o.poptavka_id, oid);
    if (!zamceno) return { chyba: 'nenalezeno' };
    const { p, r } = zamceno;
    if (odeslani) {
      const [uz] = await tx`SELECT public_id, text FROM poptavky_otazky WHERE osloveni_id = ${oid} AND externi_id = ${odeslani}`;
      if (uz) return uz.text === zneni ? { otazkaId: uz.public_id, nova: false } : { chyba: 'externi-id-obsazeno' };
    }
    const duvod = procNeniVeHre(r);
    if (duvod) return { chyba: 'konflikt', duvod };
    if (zUctu) {
      const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM poptavky_otazky WHERE osloveni_id = ${oid} AND odpoved_at IS NULL`;
      if (n >= MAX_NEZODPOVEZENYCH) return { chyba: 'konflikt', duvod: 'mnoho' };
    }
    // Čas až po zámku a po milisekundách jako odpověď: pořadí dotazů pak sedí s tím, co web ukazuje.
    const [t] = await tx`
      INSERT INTO poptavky_otazky (poptavka_id, osloveni_id, externi_id, text, z_uctu, zapsal, polozena_at)
      VALUES (${p.id}, ${oid}, ${odeslani}, ${zneni}, ${Boolean(zUctu)}, ${zapsal}, date_trunc('milliseconds', clock_timestamp()))
      RETURNING public_id
    `;
    await zapisUdalost(tx, p.id, 'pletarky', 'Dotaz pletařky',
      { akce: 'dotaz', pletarka_ids: [r.pletarka_id], otazka: t.public_id, zapsala_obsluha: !zUctu }, zapsal);
    return { p, otazkaId: t.public_id, nova: true };
  });
  if (krok.chyba) return krok;

  if (krok.nova) {
    await push(sql, krok.p, { body: 'Pletařka má k zakázce dotaz.' }, { log, krome: zapsal });
    log?.info?.({ poptavka: krok.p.id, osloveni: oid, otazka: krok.otazkaId, zapsala_obsluha: !zUctu }, 'Dotaz pletařky zapsán');
  }
  return { ok: true, nova: krok.nova, otazkaId: krok.otazkaId };
}

// ── E-maily pletařkám ──────────────────────────────────────────

const odstavec = (html, styl = 'font-size:14px;color:#334155;line-height:1.6;margin:0 0 16px') =>
  `<p style="${styl}">${html}</p>`;

/**
 * E-mail k dotazu. Čistá funkce (testy, náhled).
 *   druh 'odpoved'   – „Odpověď na váš dotaz“ té, která se ptala;
 *   druh 'upresneni' – „Upřesnění zakázky“ ostatním. Že se ptala jiná
 *                      pletařka, v něm není; `nabidla` přidá větu o úpravě
 *                      nabídnuté ceny a termínu.
 * zadani = { cislo, coUplest } z bílého seznamu, dotaz a odpoved hotové texty
 * pro příjemkyni, odkaz z odkazDoUctu() (tlačítko na zakázku `osloveniId`);
 * bez něj jde další dotaz i změna nabídky jen odpovědí na e-mail.
 * Vrací { subject, html }.
 */
export function emailOdpovedi(druh, { brand, zadani = {}, dotaz, odpoved, odkaz = '', osloveniId = null, nabidla = false } = {}) {
  const d = DRUHY_EMAILU_OTAZEK[druh];
  if (!d) throw new Error(`Neznámý druh e-mailu k dotazu: ${druh}`);
  const zakazka = `<strong>${esc(zadani.cislo ?? '')}</strong>${zadani.coUplest ? ` (${esc(zadani.coUplest)})` : ''}`;
  const casti = [odstavec('Dobrý den,', 'font-size:15px;color:#334155;margin:0 0 12px')];
  if (druh === 'odpoved') {
    casti.push(
      odstavec(`posíláme odpověď na váš dotaz k zakázce ${zakazka}.`),
      blokTextu('Váš dotaz', dotaz),
      blokTextu('Odpověď', odpoved),
    );
  } else {
    casti.push(
      odstavec(`k zakázce ${zakazka} posíláme upřesnění.`),
      blokTextu('Dotaz', dotaz),
      blokTextu('Odpověď', odpoved),
    );
    if (nabidla) casti.push(odstavec(`Jestli upřesnění mění vaši cenu nebo termín, ${odkaz ? 'upravte prosím svou odpověď' : 'napište nám to v odpovědi na tento e-mail'}.`));
  }
  if (odkaz) casti.push(tlacitkoDoUctu(brand, `${odkaz}/${osloveniId}`, 'Otevřít zakázku'));
  casti.push(odstavec(odkaz ? 'Můžete také odpovědět na tento e-mail.' : 'Když máte další dotaz, odpovězte na tento e-mail.'));
  const subject = predmetZakazky(d.nazev, zadani);
  const html = obalkaEmailuPletarce({ brand, subject, nadpis: d.nazev, podnadpis: zadani.cislo, telo: casti.join('\n'), ton: d.ton });
  return { subject, html };
}

/**
 * Pošle e-mail k dotazu jedné pletařce. Těsně předtím ověří, že oslovení je
 * pořád ve hře (mezitím mohla obsluha vybrat jinou nebo poptávku zrušit) a že
 * upřesnění nejde té, která mezitím odmítla. Nevyhodí.
 * Vrací { pletarkaId, odeslano: true } | { pletarkaId, vynechano: true } | { pletarkaId, chyba }.
 */
async function posliPletarce(sql, osloveni, druh, obsah, { posli }) {
  const { id, pletarkaId } = osloveni;
  try {
    const [r] = await sql`
      SELECT o.stav, q.stav AS stav_poptavky, p.stav AS pletarka_stav, p.profil_smazan_at, ${jinaVybranaSql(sql)} AS jina_vybrana, c.email
        FROM poptavky_pletarky o
        JOIN poptavky q          ON q.id = o.poptavka_id
        JOIN pletarky p          ON p.id = o.pletarka_id
        LEFT JOIN crm_contacts c ON c.id = p.contact_id
       WHERE o.id = ${id}
    `;
    if (!r || !jeVeHre(r) || (druh === 'upresneni' && r.stav === 'odmitla')) return { pletarkaId, vynechano: true };
    if (!r.email) return { pletarkaId, chyba: 'pletařka nemá e-mail' };
    const { subject, html } = emailOdpovedi(druh, { ...obsah, osloveniId: id, nabidla: r.stav === 'nabidla' });
    await posli({ brand: obsah.brand, to: r.email, subject, html });
    return { pletarkaId, odeslano: true };
  } catch (err) {
    return { pletarkaId, chyba: textChyby(err) };
  }
}

const neodeslo = (m) => (m === 1 ? 'E-mail pletařce neodešel' : m < 5 ? `${m} e-maily pletařkám neodešly` : `${m} e-mailů pletařkám neodešlo`);

/** Neodeslané e-maily do historie poptávky (počet a id) a do logu. Nevyhodí. */
async function zapisNeodeslane(sql, poptavkaId, druh, chyby, { log, uzivatelId }) {
  log?.warn?.({ poptavka: poptavkaId, druh, chyby: chyby.length, chyba: chyby[0].chyba }, 'E-mail pletařce k dotazu neodešel');
  try {
    await zapisUdalost(sql, poptavkaId, 'pletarky', `${neodeslo(chyby.length)}: ${DRUHY_EMAILU_OTAZEK[druh].nazev}`,
      { akce: 'email', druh, pletarka_ids: chyby.map((c) => c.pletarkaId), chyby: chyby.length }, uzivatelId);
  } catch (err) {
    log?.error?.({ poptavka: poptavkaId, chyba: err?.code || err?.name }, 'Událost o neodeslaném e-mailu se nezapsala');
  }
}

// Odpovědi, které tenhle proces právě zapisuje a rozesílá, a jestli se už vypíná.
const bezici = new Set();
let vypinaSe = false;

/**
 * Vypnutí serveru (src/server.js), než se zavře databáze: další upřesnění
 * neodejde a neposlaná se zapíšou do historie poptávky jako neodeslaná. Na
 * rozdělanou odpověď počká nejvýš `nejvyseMs`. Platí do konce procesu. Nevyhodí.
 */
export async function dokoncitUpresneni(nejvyseMs = 5000) {
  vypinaSe = true;
  if (bezici.size) await Promise.race([Promise.all(bezici), pockej(nejvyseMs)]);
}

/** Upřesnění ostatním po jednom s odstupem, i před prvním: odpověď pletařce, která se ptala, právě odešla. Nevyhodí. */
async function posliOstatnim(sql, poptavkaId, ostatni, obsah, { posli, log, uzivatelId, odstupMs, cekej }) {
  const vysledky = [];
  for (const o of ostatni) {
    if (!vypinaSe) await cekej(odstupMs);
    vysledky.push(vypinaSe ? { pletarkaId: o.pletarkaId, chyba: 'server se vypínal' } : await posliPletarce(sql, o, 'upresneni', obsah, { posli }));
  }
  const chyby = vysledky.filter((v) => v.chyba);
  if (chyby.length) await zapisNeodeslane(sql, poptavkaId, 'upresneni', chyby, { log, uzivatelId });
  const odeslano = vysledky.filter((v) => v.odeslano).length;
  log?.info?.({ poptavka: poptavkaId, odeslano, chyby: chyby.length, vynechano: vysledky.length - odeslano - chyby.length }, 'Upřesnění zakázky pletařkám');
  return { odeslano, chyby };
}

// ── Odpověď ────────────────────────────────────────────────────

/** Je uložená odpověď tatáž, jakou obsluha posílá (text, komu i znění pro ostatní)? */
async function stejnaOdpoved(sql, t, { odpoved, proVsechny, ostatnim }) {
  if (t.odpoved !== odpoved || (t.spolecna_id !== null) !== proVsechny) return false;
  if (!proVsechny) return true;
  const [s] = await sql`SELECT text FROM poptavky_otazky WHERE id = ${t.spolecna_id}`;
  return s?.text === ostatnim;
}

/**
 * Obsluha odpoví na dotaz (karta poptávky): jen té, která se ptala, nebo
 * i všem, které se ještě rozhodují (proVsechny).
 *
 * Parametry: otazka (veřejné id), poptavkaId (z adresy karty, musí sedět),
 * odpoved, proVsechny (boolean, povinné), textOstatnim (znění dotazu pro
 * ostatní, povinné s proVsechny), potvrzeno (obsluha prošla nálezy),
 * uzivatelId, posli (výchozí sendEmailPletarce), znacka, rozesila (výchozí
 * rozesilaSe), log, odstupMs, cekej.
 *
 * Bez značky e-shopu se nic neuloží. Odpověď všem jde, jen dokud není vybraná
 * žádná a dokud poptávku tenhle proces právě nerozesílá (rozesilaSe).
 * Čas odpovědi se čte až po zámcích a na celé milisekundy: web ho vrací po
 * milisekundách a podle něj se pozná, co pletařka už viděla.
 *
 * Vrací { ok: true, bezeZmeny: false, email (odešel té, která se ptala?),
 * ostatnim (kolika ostatním se posílá), pozadi (promise s { odeslano, chyby },
 * nikdy nevyhodí; routa na ni nečeká) }, stejná odpověď podruhé
 * { ok: true, bezeZmeny: true }, nebo { chyba }:
 *   'neplatna-data' (chyby: { odpoved?, proVsechny?, textOstatnim? }), 'nenalezeno',
 *   'uz-odpovezeno' (kdo, kdy, odpoved, iOstatnim), 'znacka' (chybi),
 *   'konflikt' (duvod 'uzavrena' | 'vybrana' | 'stav' | 'nespolupracuje' | 'bezi'),
 *   'kontakt' (pole: [pole]), 'zkontrolujte' (nalezy: [{ pole, druh, text }],
 *   navrh: { pole: text }).
 */
export function odpovedetNaOtazku(sql, volby) {
  // Mezi běžící patří od zápisu až po poslední e-mail: vypnutí serveru na ni počká (dokoncitUpresneni).
  const odpoved = zapisOdpovedAPosli(sql, volby);
  const beh = odpoved.then((v) => v.pozadi).catch(() => {}).finally(() => bezici.delete(beh));
  bezici.add(beh);
  return odpoved;
}

async function zapisOdpovedAPosli(sql, {
  otazka, poptavkaId, odpoved, proVsechny, textOstatnim, potvrzeno = false, uzivatelId = null,
  posli = sendEmailPletarce, znacka = znackaProPletarky, rozesila = rozesilaSe, log = null,
  odstupMs = ODSTUP_MS, cekej = pockej,
} = {}) {
  const chyby = {};
  const { hodnota: znelo, chyba: chybaOdpovedi } = poleTextu(odpoved, MAX_ODPOVED);
  if (chybaOdpovedi) chyby.odpoved = chybaOdpovedi;
  if (typeof proVsechny !== 'boolean') chyby.proVsechny = 'povinne';
  const { hodnota: ostatnim = null, chyba: chybaZneni } = proVsechny === true ? poleTextu(textOstatnim, MAX_OTAZKA) : {};
  if (chybaZneni) chyby.textOstatnim = chybaZneni;
  if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };
  const nova = { odpoved: znelo, proVsechny, ostatnim };

  const q = await nactiOtazku(sql, otazka, poptavkaId);
  if (!q) return { chyba: 'nenalezeno' };
  // Dvojklik a kolega, který byl rychlejší: ještě před značkou a kontrolou textu, pod zámkem znovu.
  const pred = await stavOtazky(sql, q.id);
  if (pred?.odpoved_at) return await stejnaOdpoved(sql, pred, nova) ? { ok: true, bezeZmeny: true } : uzOdpovezeno(sql, pred);
  const mimoHru = procNeniVeHre(q);
  if (mimoHru) return { chyba: 'konflikt', duvod: mimoHru };
  const z = await znacka(q.shop_id);
  if (z.duvod) return { chyba: 'znacka', chybi: z.chybi || [] };
  const nalez = zkontrolujTexty(
    proVsechny ? { odpoved: znelo, textOstatnim: ostatnim } : { odpoved: znelo },
    proVsechny ? [zakaznik(q), ...await udajePletarky(sql, q.pletarka_id)] : [zakaznik(q)],
    potvrzeno,
  );
  if (nalez) return nalez;

  const krok = await vTransakci(sql, async (tx) => {
    const zamceno = await zamkniOsloveni(tx, q.poptavka_id, q.osloveni_id);
    if (!zamceno) return { chyba: 'nenalezeno' };
    const { p, r } = zamceno;
    const t = await stavOtazky(tx, q.id, { zamek: true });
    if (!t) return { chyba: 'nenalezeno' };
    if (t.odpoved_at) return await stejnaOdpoved(tx, t, nova) ? { bezeZmeny: true } : uzOdpovezeno(tx, t);
    const duvod = procNeniVeHre(r);
    if (duvod) return { chyba: 'konflikt', duvod };
    // Vybraná může být i ta, která se ptala: ostatním už odpověď k ničemu není.
    if (proVsechny && r.stav === 'vybrana') return { chyba: 'konflikt', duvod: 'vybrana' };
    const [{ ted }] = await tx`SELECT date_trunc('milliseconds', clock_timestamp()) AS ted`;
    let spolecna = null;
    let ostatni = [];
    if (proVsechny) {
      [spolecna] = await tx`
        INSERT INTO poptavky_otazky (poptavka_id, text, polozena_at, odpoved, odpoved_at, odpovedel)
        VALUES (${p.id}, ${ostatnim}, ${ted}, ${znelo}, ${ted}, ${uzivatelId})
        RETURNING id
      `;
      ostatni = await tx`
        SELECT o.id, o.pletarka_id
          FROM poptavky_pletarky o
          JOIN poptavky q ON q.id = o.poptavka_id
          JOIN pletarky p ON p.id = o.pletarka_id
         WHERE o.poptavka_id = ${p.id} AND o.id <> ${r.id} AND o.stav IN ('odeslano', 'nabidla') AND ${veHreSql(tx)}
         ORDER BY o.id
      `;
    }
    await tx`
      UPDATE poptavky_otazky
         SET odpoved = ${znelo}, odpoved_at = ${ted}, odpovedel = ${uzivatelId}, spolecna_id = ${spolecna?.id ?? null}
       WHERE id = ${t.id}
    `;
    await zapisUdalost(tx, p.id, 'pletarky',
      proVsechny ? `Odpověď na dotaz pletařky (i ostatním: ${ostatni.length})` : 'Odpověď na dotaz pletařky',
      { akce: 'dotaz-odpoved', pletarka_ids: [r.pletarka_id], otazka: q.public_id, ...(proVsechny ? { ostatnim: ostatni.length } : {}) }, uzivatelId);
    // Schválně až na konci: rozeslání mohlo začít i během téhle transakce.
    if (proVsechny && rozesila(p.id)) throw new Zpet({ chyba: 'konflikt', duvod: 'bezi' });
    return { p, ostatni: ostatni.map((o) => ({ id: Number(o.id), pletarkaId: o.pletarka_id })) };
  });
  if (krok.chyba) return krok;
  if (krok.bezeZmeny) return { ok: true, bezeZmeny: true };

  // Po commitu: odpověď je uložená a v účtu, e-mail ji jen oznamuje.
  const { p, ostatni } = krok;
  log?.info?.({ poptavka: p.id, otazka: q.public_id, ostatnim: ostatni.length, proVsechny, userId: uzivatelId }, 'Odpověď na dotaz pletařky zapsána');
  const obsah = {
    brand: z.brand, zadani: zadaniProPletarku(q), odpoved: znelo,
    odkaz: await odkazDoUctu(sql, q.shop_id).catch(() => ''),
  };
  const v = await posliPletarce(sql, { id: Number(q.osloveni_id), pletarkaId: q.pletarka_id }, 'odpoved',
    { ...obsah, dotaz: zneniProPletarku(q, citliveUdaje(q)) }, { posli });
  if (v.chyba) await zapisNeodeslane(sql, p.id, 'odpoved', [v], { log, uzivatelId });
  const pozadi = ostatni.length
    ? posliOstatnim(sql, p.id, ostatni, { ...obsah, dotaz: ostatnim }, { posli, log, uzivatelId, odstupMs, cekej })
      .catch((err) => {
        log?.error?.({ poptavka: p.id, chyba: err?.code || err?.name }, 'Upřesnění zakázky pletařkám selhalo');
        return { odeslano: 0, chyby: [] };
      })
    : Promise.resolve({ odeslano: 0, chyby: [] });
  return { ok: true, bezeZmeny: false, email: Boolean(v.odeslano), ostatnim: ostatni.length, pozadi };
}

// ── Dotaz zákazníkovi ──────────────────────────────────────────

/** Jediná platná adresa zákazníka, na kterou jde poslat e-mail (i pro kartu poptávky). */
export const maEmail = (email) => platnyEmail(String(email ?? '')) && rozdelAdresy(email).length === 1;

/**
 * Obsluha se na dotaz pletařky zeptá zákazníka (karta poptávky). E-mail
 * i zápis v jedné transakci pod zámkem poptávky, ať dvojklik nepošle dva;
 * když e-mail neodejde, nic se neuloží. Zákazník odpovídá do schránky
 * obchodu, kam jde i kopie. Lhůta uchování poptávky se posune jako po každé
 * zprávě zákazníkovi (smazatPoPoZprave).
 *
 * Parametry: otazka (veřejné id), poptavkaId (z adresy karty, musí sedět),
 * text, potvrzeno, uzivatelId, posli (výchozí sendDotazZakaznikovi), znacka,
 * now, log.
 *
 * Vrací { ok: true, bezeZmeny } (stejný text podruhé = bez e-mailu), nebo { chyba }:
 *   'neplatna-data' (chyby: { text }), 'nenalezeno', 'uz-predano' (kdy, text),
 *   'uz-odpovezeno' (kdo, kdy, odpoved, iOstatnim), 'konflikt' (duvod 'uzavrena'
 *   | 'vybrana' | 'stav' | 'nespolupracuje'), 'bez-emailu', 'znacka' (chybi),
 *   'kontakt' (pole), 'zkontrolujte' (nalezy, navrh), 'email'.
 */
export async function zeptatSeZakaznika(sql, {
  otazka, poptavkaId, text, potvrzeno = false, uzivatelId = null,
  posli = sendDotazZakaznikovi, znacka = znackaProPletarky, now = new Date(), log = null,
} = {}) {
  const { hodnota: zneni, chyba } = poleTextu(text, MAX_OTAZKA);
  if (chyba) return { chyba: 'neplatna-data', chyby: { text: chyba } };
  const q = await nactiOtazku(sql, otazka, poptavkaId);
  if (!q) return { chyba: 'nenalezeno' };

  /** Proč dotaz odeslat nejde (null = jde); stejné před kontrolou textu i pod zámkem. */
  const prekazka = async (db, t, r) => {
    if (t.zakaznikovi_at) {
      return t.zakaznikovi_text === zneni ? { bezeZmeny: true } : { chyba: 'uz-predano', kdy: iso(t.zakaznikovi_at), text: t.zakaznikovi_text };
    }
    if (t.odpoved_at) return uzOdpovezeno(db, t);
    const duvod = procNeniVeHre(r);
    return duvod ? { chyba: 'konflikt', duvod } : null;
  };
  const pred = await prekazka(sql, await stavOtazky(sql, q.id) ?? {}, q);
  if (pred) return pred.bezeZmeny ? { ok: true, bezeZmeny: true } : pred;
  if (!maEmail(q.email)) return { chyba: 'bez-emailu' };
  const z = await znacka(q.shop_id);
  if (z.duvod) return { chyba: 'znacka', chybi: z.chybi || [] };
  const nalez = zkontrolujTexty({ text: zneni }, await udajePletarky(sql, q.pletarka_id), potvrzeno);
  if (nalez) return nalez;
  const [issuer = {}] = await sql`SELECT name, address, zip, city, ico FROM company_settings LIMIT 1`;

  const krok = await vTransakci(sql, async (tx) => {
    const zamceno = await zamkniOsloveni(tx, q.poptavka_id, q.osloveni_id);
    if (!zamceno) return { chyba: 'nenalezeno' };
    const { p, r } = zamceno;
    const t = await stavOtazky(tx, q.id, { zamek: true });
    if (!t) return { chyba: 'nenalezeno' };
    const proc = await prekazka(tx, t, r);
    if (proc) return proc;
    // Adresa a jazyk až po zámku: obsluha je mohla mezitím opravit.
    const [k] = await tx`SELECT email, jazyk, smazat_po FROM poptavky WHERE id = ${p.id}`;
    if (!maEmail(k.email)) return { chyba: 'bez-emailu' };
    await tx`
      UPDATE poptavky_otazky SET zakaznikovi_text = ${zneni}, zakaznikovi_at = clock_timestamp(), zakaznikovi_poslal = ${uzivatelId}
       WHERE id = ${t.id}
    `;
    const [{ mesicu }] = await tx`
      SELECT COALESCE((SELECT uchovani_mesicu FROM shop_poptavky WHERE shop_id = ${p.shop_id}), 12) AS mesicu
    `;
    await tx`
      UPDATE poptavky SET smazat_po = ${smazatPoPoZprave(k.smazat_po, prazskeDatum(now), mesicu)}, modified_by = ${uzivatelId}, modified_at = NOW()
       WHERE id = ${p.id}
    `;
    await zapisUdalost(tx, p.id, 'pletarky', 'Dotaz odeslán zákazníkovi',
      { akce: 'dotaz-zakaznikovi', pletarka_ids: [r.pletarka_id], otazka: q.public_id }, uzivatelId);
    // E-mail až po zápisech: odejde, jen když se dotaz do databáze opravdu vejde.
    try {
      await posli({ brand: z.brand, issuer, poptavka: { cislo: p.cislo, email: k.email, jazyk: k.jazyk }, text: zneni });
    } catch (err) {
      log?.warn?.({ poptavka: p.id, otazka: q.public_id, chyba: textChyby(err) }, 'Dotaz zákazníkovi neodešel');
      throw new Zpet({ chyba: 'email' });
    }
    return { odeslano: true };
  });
  if (krok.chyba) return krok;
  if (krok.odeslano) log?.info?.({ poptavka: q.poptavka_id, otazka: q.public_id, userId: uzivatelId }, 'Dotaz odeslán zákazníkovi');
  return { ok: true, bezeZmeny: Boolean(krok.bezeZmeny) };
}

// ── Čtení ──────────────────────────────────────────────────────

/**
 * Dotazy a společná upřesnění pro detail zakázky v účtu pletařky (API), podle
 * času položení. `r` = řádek oslovení i s údaji zákazníka (radkyZakazek()
 * v src/pletarky-zakazky.js), ty jen kvůli čištění. Výslovný seznam polí:
 * { id, text, polozena, vlastni, zapsalaDilna, odpoved | null, odpovezeno | null, nova }.
 * Dotaz, ze kterého vzniklo upřesnění, je tu jednou, jako vlastní.
 */
export async function otazkyProApi(sql, r) {
  const radky = await sql`
    SELECT t.public_id, t.osloveni_id, t.text, t.z_uctu, t.polozena_at, t.odpoved, t.odpoved_at, ${novaOdpovedSql(sql)} AS nova
      FROM poptavky_pletarky o
      JOIN poptavky_otazky t ON ${dotazOsloveniSql(sql)}
     WHERE o.id = ${r.id}
     ORDER BY t.polozena_at, t.id
  `;
  const citlive = citliveUdaje(zakaznik(r));
  return radky.map((t) => {
    const vlastni = t.osloveni_id !== null;
    return {
      id: t.public_id,
      text: vlastni ? zneniProPletarku(t, citlive) : t.text,
      polozena: iso(t.polozena_at),
      vlastni,
      zapsalaDilna: vlastni && !t.z_uctu,
      odpoved: t.odpoved_at ? t.odpoved : null,
      odpovezeno: iso(t.odpoved_at),
      nova: t.nova,
    };
  });
}

/**
 * Dotazy poptávky pro kartu Pletařky. Původní znění, jména a časy jsou jen
 * pro obsluhu.
 *
 * Vrací {
 *   ceka:     kolik dotazů čeká na odpověď (jen oslovení ve hře),
 *   veHre:    [id oslovení], ke kterým jde zapsat dotaz,
 *   otazky:   dotazy pletařek podle času: { id (veřejné), osloveni_id, pletarka_id,
 *             jmeno (null po zrušené registraci), ve_hre, text, z_uctu, polozena_at,
 *             zapsal_jmeno, zakaznikovi_text, zakaznikovi_at, zakaznikovi_jmeno,
 *             odpoved, odpoved_at (null = čeká), odpovedel_jmeno, i_ostatnim } a u čekajících
 *             ve hře navíc lze_vsem (nikdo není vybraný), ostatnich (kolik jiných se
 *             ještě rozhoduje), navrh_ostatnim a navrh_zakaznikovi (vyčištěné
 *             znění dotazu pro ostatní a pro zákazníka),
 *   spolecne: upřesnění pro všechny: { id, text, odpoved, odpoved_at, odpovedel_jmeno }
 * }.
 */
export async function kartaOtazek(sql, poptavkaId) {
  const id = String(poptavkaId);
  const [q] = await sql`SELECT jmeno, email, telefon, firma, ico FROM poptavky WHERE id = ${id}`;
  if (!q) return { ceka: 0, veHre: [], otazky: [], spolecne: [] };
  const osloveni = await sql`
    SELECT o.id, o.pletarka_id, o.stav, ${veHreSql(sql)} AS ve_hre
      FROM poptavky_pletarky o
      JOIN poptavky q ON q.id = o.poptavka_id
      JOIN pletarky p ON p.id = o.pletarka_id
     WHERE o.poptavka_id = ${id} ORDER BY o.id
  `;
  const radky = await sql`
    SELECT t.public_id AS id, t.osloveni_id, o.pletarka_id, t.text, t.z_uctu, t.polozena_at,
           t.zakaznikovi_text, t.zakaznikovi_at, t.odpoved, t.odpoved_at, (t.spolecna_id IS NOT NULL) AS i_ostatnim,
           CASE WHEN p.profil_smazan_at IS NULL THEN
             NULLIF(TRIM(COALESCE(cs.first_name, c.first_name, '') || ' ' || COALESCE(cs.last_name, c.last_name, '')), '')
           END AS jmeno,
           t.zapsal, t.zakaznikovi_poslal, t.odpovedel
      FROM poptavky_otazky t
      LEFT JOIN poptavky_pletarky o  ON o.id = t.osloveni_id
      LEFT JOIN pletarky p           ON p.id = o.pletarka_id
      LEFT JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      LEFT JOIN crm_contacts c       ON c.id = p.contact_id
     WHERE t.poptavka_id = ${id}
     ORDER BY t.polozena_at, t.id
  `;
  const kdo = [...new Set(radky.flatMap((t) => [t.zapsal, t.zakaznikovi_poslal, t.odpovedel]).filter(Boolean))];
  const jmena = new Map((kdo.length ? await sql`SELECT id, first_name, last_name, email FROM users WHERE id = ANY(${kdo})` : [])
    .map((u) => [u.id, jmenoVyrizujiciho(u)]));
  const jmeno = (uid) => jmena.get(uid) ?? null;

  const podleId = new Map(osloveni.map((o) => [o.id, o]));
  const vybrana = osloveni.some((o) => o.stav === 'vybrana');
  const rozhodujiSe = osloveni.filter((o) => o.ve_hre && ['odeslano', 'nabidla'].includes(o.stav));
  const udaje = new Map();
  const otazky = [];
  for (const { zapsal, zakaznikovi_poslal: poslal, odpovedel, ...t } of radky.filter((x) => x.osloveni_id !== null)) {
    const o = podleId.get(t.osloveni_id);
    const radek = {
      ...t, osloveni_id: Number(t.osloveni_id), ve_hre: Boolean(o?.ve_hre),
      zapsal_jmeno: jmeno(zapsal), zakaznikovi_jmeno: jmeno(poslal), odpovedel_jmeno: jmeno(odpovedel),
    };
    if (radek.ve_hre && !t.odpoved_at) {
      if (!udaje.has(t.pletarka_id)) udaje.set(t.pletarka_id, await udajePletarky(sql, t.pletarka_id));
      const tazatelka = udaje.get(t.pletarka_id);
      radek.lze_vsem = !vybrana;
      radek.ostatnich = rozhodujiSe.filter((x) => x.id !== t.osloveni_id).length;
      radek.navrh_ostatnim = vycistiOtazku(t.text, citliveOsob([zakaznik(q), ...tazatelka]));
      radek.navrh_zakaznikovi = vycistiOtazku(t.text, citliveOsob(tazatelka));
    }
    otazky.push(radek);
  }
  return {
    ceka: otazky.filter((t) => t.ve_hre && !t.odpoved_at).length,
    veHre: osloveni.filter((o) => o.ve_hre).map((o) => Number(o.id)),
    otazky,
    spolecne: radky.filter((x) => x.osloveni_id === null)
      .map((t) => ({ id: t.id, text: t.text, odpoved: t.odpoved, odpoved_at: t.odpoved_at, odpovedel_jmeno: jmeno(t.odpovedel) })),
  };
}
