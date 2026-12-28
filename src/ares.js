/**
 * ARES – Administrativní registr ekonomických subjektů (ares.gov.cz).
 *
 * Údaje firmy podle IČO pro CRM (založení a aktualizace firmy) a pro
 * dodavatele přijaté faktury. Základní záznam dává název, sídlo, DIČ,
 * právní formu, datum vzniku a stav registrací. Spisovou značku má jen
 * výpis z obchodního rejstříku, proto druhý dotaz – a jen u subjektu, který
 * v OR je. Právní forma přichází jako kód, názvy jsou v číselníku ARES,
 * který se drží den v paměti; když nejde načíst, platí záložní výběr níž.
 *
 * Chyby nesou kód: `neplatne` (IČO bez platné kontrolní číslice),
 * `nenalezeno` (ARES subjekt nezná) a `nedostupne` (výpadek, časový limit).
 *
 * U pletařky s IČO se ARES ptá jen na dvě věci: jestli jí běží volná živnost
 * (nactiZivnost) a jestli je plátce DPH (nactiPlatceDph). Obojí je pomůcka,
 * proto nikdy nevyhodí a na odpověď čeká kratší dobu. Výpis z živnostenského
 * rejstříku nese osoby a adresy: drží se z něj jen stav a den, nic jiného se
 * neukládá ani nezapisuje do logu.
 */

import { prazskeDatum } from './prazsky-cas.js';

// ARES_URL jen pro testy: napodobenina ARES (test/crm-ares.test.js), produkce ho nenastavuje.
const ZAKLAD = process.env.ARES_URL || 'https://ares.gov.cz/ekonomicke-subjekty-v-be/rest';
const CASOVY_LIMIT = 10_000;
const LIMIT_OVERENI = 5_000;
const DEN = 24 * 60 * 60 * 1000;
const PET_MINUT = 5 * 60 * 1000;

export class AresChyba extends Error {
  constructor(kod, zprava) {
    super(zprava);
    this.name = 'AresChyba';
    this.kod = kod;
  }
}

/**
 * IČO na osm číslic, nebo null. Mezery, „CZ“ a jiné znaky se zahodí,
 * kratší číslo se doplní nulami zleva (00006947 se píše i jako 6947).
 * Poslední číslice je kontrolní (vážený součet modulo 11) – překlep
 * v jedné číslici tak neskončí dotazem na cizí firmu.
 */
export function normalizujIco(vstup) {
  const cislice = String(vstup ?? '').replace(/\D/g, '');
  if (!cislice || cislice.length > 8) return null;
  const ico = cislice.padStart(8, '0');
  const soucet = [...ico.slice(0, 7)].reduce((s, c, i) => s + Number(c) * (8 - i), 0);
  return (11 - (soucet % 11)) % 10 === Number(ico[7]) ? ico : null;
}

// Záložní názvy právních forem z číselníku ARES (PravniForma, zdroj res),
// když se číselník nedá stáhnout nebo kód nezná. Jen formy, se kterými se
// SEIL reálně potká. 332 v číselníku ARES chybí, ARES ho přesto vrací
// (Národní filmový archiv); název je z klasifikace právních forem ČSÚ.
const ZALOZNI_FORMY = new Map(Object.entries({
  101: 'Fyzická osoba podnikající dle živnostenského zákona',
  105: 'Fyzická osoba podnikající dle jiných zákonů než živnostenského a zákona o zemědělství',
  107: 'Zemědělský podnikatel - fyzická osoba',
  111: 'Veřejná obchodní společnost',
  112: 'Společnost s ručením omezeným',
  113: 'Společnost komanditní',
  117: 'Nadace',
  118: 'Nadační fond',
  121: 'Akciová společnost',
  141: 'Obecně prospěšná společnost',
  145: 'Společenství vlastníků jednotek',
  161: 'Ústav',
  205: 'Družstvo',
  301: 'Státní podnik',
  325: 'Organizační složka státu',
  331: 'Příspěvková organizace',
  332: 'Státní příspěvková organizace',
  421: 'Odštěpný závod zahraniční právnické osoby',
  601: 'Vysoká škola (veřejná, státní)',
  706: 'Spolek',
  736: 'Pobočný spolek',
  801: 'Obec nebo městská část hlavního města Prahy',
  804: 'Kraj a hl.m.Praha',
  932: 'Evropská společnost',
}));

// Rejstříkové soudy (číselník SoudVr) ve druhém pádě pro „vedená u …“.
const SOUDY = {
  MSPH: 'Městského soudu v Praze',
  KSBR: 'Krajského soudu v Brně',
  KSCB: 'Krajského soudu v Českých Budějovicích',
  KSHK: 'Krajského soudu v Hradci Králové',
  KSOS: 'Krajského soudu v Ostravě',
  KSPL: 'Krajského soudu v Plzni',
  KSUL: 'Krajského soudu v Ústí nad Labem',
};

/**
 * Kód → název z odpovědi číselníku. Kód může mít víc položek s různou
 * platností (801 „Obec (obecní úřad)“ do roku 2001, pak „Obec nebo městská
 * část…“) – platí ta s nejpozdějším koncem platnosti.
 */
export function mapaPravnichForem(odpoved) {
  const mapa = new Map();
  const konce = new Map();
  for (const p of odpoved?.ciselniky?.[0]?.polozkyCiselniku ?? []) {
    const nazev = p.nazev?.find(n => n.kodJazyka === 'cs')?.nazev;
    const konec = p.platnostDo || '9999-12-31';
    if (!p.kod || !nazev || (konce.has(p.kod) && konce.get(p.kod) >= konec)) continue;
    mapa.set(p.kod, nazev);
    konce.set(p.kod, konec);
  }
  return mapa;
}

let ciselnik = null; // { mapa, platiDo }

async function pravniFormy(fetchImpl) {
  if (ciselnik && ciselnik.platiDo > Date.now()) return ciselnik.mapa;
  try {
    const res = await fetchImpl(`${ZAKLAD}/ciselniky-nazevniky/vyhledat`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kodCiselniku: 'PravniForma', zdrojCiselniku: 'res' }),
      signal: AbortSignal.timeout(CASOVY_LIMIT),
    });
    if (res.ok) {
      const mapa = mapaPravnichForem(await res.json());
      if (mapa.size) {
        ciselnik = { mapa, platiDo: Date.now() + DEN };
        return mapa;
      }
    }
  } catch { /* číselník je jen pro názvy, firma se načte i bez něj */ }
  return ZALOZNI_FORMY;
}

/** Jen pro testy: zapomene číselník v paměti. */
export function zapomenCiselnik() {
  ciselnik = null;
}

const text = (v) => (v === null || v === undefined ? '' : String(v).trim());

/** PSČ ve tvaru „170 00“; cokoli jiného než pět číslic zůstane, jak přišlo. */
export function formatPsc(psc) {
  const s = text(psc).replace(/\s+/g, '');
  return /^\d{5}$/.test(s) ? `${s.slice(0, 3)} ${s.slice(3)}` : text(psc);
}

/** Číslo domu: popisné (1), evidenční (2, „č. ev.“), za lomítkem orientační. */
function cisloDomu(s) {
  if (!s.cisloDomovni) return '';
  const domovni = Number(s.typCisloDomovni) === 2 ? `č. ev. ${s.cisloDomovni}` : String(s.cisloDomovni);
  const orientacni = s.cisloOrientacni ? `/${s.cisloOrientacni}${text(s.cisloOrientacniPismeno)}` : '';
  return domovni + orientacni;
}

/**
 * Sídlo jako ulice, obec, PSČ a stát. V obci bez ulic patří před číslo
 * název části obce („Nedašova Lhota 10“, ARES sám píše jen „č.p. 10“).
 * V Praze se jako obec bere obvod („Praha 7“) jako na poštovní adrese.
 * Nestandardizovaná adresa (cizina, chybí v RÚIAN) má jen text; z něj
 * se PSČ a obec vyčtou z posledního úseku za čárkou.
 */
export function adresaSidla(sidlo = {}) {
  const stat = text(sidlo.nazevStatu);
  if (!sidlo.nazevObce) {
    const usek = text(sidlo.textovaAdresa).split(',').map(s => s.trim()).filter(Boolean);
    const posledni = usek.at(-1)?.match(/^(\d{3}\s?\d{2})\s+(.+)$/);
    if (posledni) return { address: usek.slice(0, -1).join(', '), city: posledni[2], zip: formatPsc(posledni[1]), country: stat };
    return { address: usek.join(', '), city: '', zip: '', country: stat };
  }
  const cislo = cisloDomu(sidlo);
  const ulice = text(sidlo.nazevUlice) || (cislo ? text(sidlo.nazevCastiObce) || text(sidlo.nazevObce) : '');
  const praha = sidlo.nazevObce === 'Praha' && /^Praha \d+$/.test(text(sidlo.nazevMestskehoObvodu));
  return {
    address: [ulice, cislo].filter(Boolean).join(' '),
    city: praha ? text(sidlo.nazevMestskehoObvodu) : text(sidlo.nazevObce),
    zip: formatPsc(sidlo.psc),
    country: stat,
  };
}

/**
 * Spisová značka z výpisu obchodního rejstříku: „B 8573 vedená u Městského
 * soudu v Praze“. Platí zápis bez data výmazu, z více takových nejnovější.
 */
export function spisovaZnacka(vr) {
  const zaznamy = vr?.zaznamy ?? [];
  const zaznam = zaznamy.find(z => z.primarniZaznam) ?? zaznamy[0];
  const platne = (zaznam?.spisovaZnacka ?? [])
    .filter(s => s.oddil && s.vlozka && !s.datumVymazu)
    .sort((a, b) => text(b.datumZapisu).localeCompare(text(a.datumZapisu)));
  const s = platne[0];
  if (!s) return '';
  const soud = SOUDY[s.soud] || text(s.soud);
  return `${s.oddil} ${s.vlozka}${soud ? ` vedená u ${soud}` : ''}`;
}

/** Zaniklý subjekt má datum zániku; jinak rozhoduje, jestli je aktivní aspoň v jednom registru. */
function stavSubjektu(d) {
  if (d.datumZaniku) return 'Zaniklá';
  return Object.values(d.seznamRegistraci ?? {}).includes('AKTIVNI') ? 'Aktivní' : 'Neaktivní';
}

/**
 * Záznam ARES → sloupce crm_companies. Člen skupiny pro DPH nemá vlastní
 * DIČ, na fakturu patří DIČ skupiny (dicSkDph).
 */
export function prevedZAres(zaklad, { vr = null, pravniFormy: formy = ZALOZNI_FORMY } = {}) {
  const kodFormy = text(zaklad.pravniForma);
  return {
    ico: text(zaklad.ico),
    name: text(zaklad.obchodniJmeno),
    dic: text(zaklad.dic) || text(zaklad.dicSkDph),
    ...adresaSidla(zaklad.sidlo),
    // Číselník bez kódu (nová forma, neúplná odpověď): záložní název, jinak kód.
    legal_form: formy.get(kodFormy) || ZALOZNI_FORMY.get(kodFormy) || kodFormy,
    founded_date: text(zaklad.datumVzniku).slice(0, 10),
    registration_info: spisovaZnacka(vr),
    company_status: stavSubjektu(zaklad),
  };
}

/**
 * Testovací server bez napodobeniny na skutečný ARES nechodí: přijaté faktury
 * z testů by jinak zakládaly ve Firmách skutečné dodavatele (src/dodavatel-faktury.js).
 */
const vypnutyVTestech = (fetchImpl) => process.env.NODE_ENV === 'test' && !process.env.ARES_URL && fetchImpl === globalThis.fetch;

async function dotaz(fetchImpl, cesta, limit = CASOVY_LIMIT) {
  let res;
  try {
    res = await fetchImpl(`${ZAKLAD}${cesta}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(limit),
    });
  } catch (err) {
    const zprava = err?.name === 'TimeoutError' ? 'ARES neodpověděl včas' : 'ARES je nedostupný';
    throw new AresChyba('nedostupne', zprava);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new AresChyba('nedostupne', `ARES vrátil chybu ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new AresChyba('nedostupne', 'ARES vrátil nečitelnou odpověď');
  }
}

/**
 * Firma z ARES podle IČO: `{ udaje, raw }`. Údaje mají klíče sloupců
 * crm_companies, raw je základní záznam ARES pro `ares_data`. Výpis
 * z obchodního rejstříku se neukládá: nese jména a data narození
 * statutárů a společníků, CRM z něj potřebuje jen spisovou značku.
 */
export async function nactiFirmu(vstup, { fetchImpl = fetch } = {}) {
  const ico = normalizujIco(vstup);
  if (!ico) throw new AresChyba('neplatne', 'IČO nemá platnou kontrolní číslici');
  if (vypnutyVTestech(fetchImpl)) throw new AresChyba('nedostupne', 'ARES je v testech vypnutý (chybí ARES_URL)');
  const zaklad = await dotaz(fetchImpl, `/ekonomicke-subjekty/${ico}`);
  if (!zaklad) throw new AresChyba('nenalezeno', 'Subjekt s tímto IČO v ARES není');
  const vOr = ['AKTIVNI', 'HISTORICKY'].includes(zaklad.seznamRegistraci?.stavZdrojeVr);
  const [vr, formy] = await Promise.all([
    // Bez spisové značky se firma načte taky, výpadek výpisu z OR ji nezastaví.
    vOr ? dotaz(fetchImpl, `/ekonomicke-subjekty-vr/${ico}`).catch(() => null) : null,
    pravniFormy(fetchImpl),
  ]);
  return { udaje: prevedZAres(zaklad, { vr, pravniFormy: formy }), raw: zaklad };
}

/** HTTP status pro chybu z nactiFirmu. */
export function statusChyby(err) {
  return { neplatne: 400, nenalezeno: 404 }[err?.kod] ?? 502;
}

// ── Živnost a plátce DPH ───────────────────────────────────────

// Co už ARES řekl: 'zivnost:<IČO>' a 'dph:<IČO>' → { vysledek, zjisteno, platiDo }.
const overeno = new Map();

/** Jen pro testy: zapomene zjištěné živnosti a plátce DPH. */
export function zapomenOvereni() {
  overeno.clear();
}

/**
 * Zeptá se ARES na jednu věc o IČO. `precti` dostane tělo odpovědi (null = ARES
 * záznam nemá, 404) a pražský den a vrátí výsledek, nebo null, když odpověď
 * nemá čekaný tvar. Vrací { vysledek (null = nezjištěno), zjisteno (den) }.
 *
 * Výsledek platí den, neúspěch pět minut, ať se po výpadku nečeká na ARES při
 * každém otevření stránky.
 */
async function over(druh, vstup, cesta, precti, { fetchImpl = fetch, now = new Date() } = {}) {
  const dnes = prazskeDatum(now);
  const ico = normalizujIco(vstup);
  if (!ico || vypnutyVTestech(fetchImpl)) return { vysledek: null, zjisteno: dnes };
  const klic = `${druh}:${ico}`;
  const drivejsi = overeno.get(klic);
  if (drivejsi && drivejsi.platiDo > now.getTime()) return drivejsi;
  let vysledek = null;
  try {
    vysledek = precti(await dotaz(fetchImpl, `/${cesta}/${ico}`, LIMIT_OVERENI), dnes);
  } catch { /* výpadek nebo neznámý tvar odpovědi: nezjištěno */ }
  const nove = { vysledek, zjisteno: dnes, platiDo: now.getTime() + (vysledek === null ? PET_MINUT : DEN) };
  overeno.set(klic, nove);
  return nove;
}

/** Stav jedné živnosti ke dni `dnes`. */
function stavJedneZivnosti(z, dnes) {
  if (z.datumZaniku && z.datumZaniku <= dnes) return 'zanikla';
  const prerusena = (z.preruseniZivnosti ?? []).some((p) => p.platnostOd <= dnes && (!p.platnostDo || p.platnostDo >= dnes));
  return prerusena ? 'prerusena' : 'plati';
}

/** Volná živnost (druh L) z výpisu živnostenského rejstříku. Subjekt jich může mít víc, stačí jedna běžící. */
function stavVolneZivnosti(rzp, dnes) {
  const seznamy = rzp.zaznamy.map((z) => z.zivnosti).filter(Array.isArray);
  if (!seznamy.length) return null;
  const stavy = seznamy.flat().filter((z) => z.druhZivnosti === 'L').map((z) => stavJedneZivnosti(z, dnes));
  return ['plati', 'prerusena', 'zanikla'].find((s) => stavy.includes(s)) ?? 'neni';
}

/**
 * Běží subjektu s tímhle IČO volná živnost? { stav, zjisteno (pražský den) },
 * stav 'plati' | 'prerusena' | 'zanikla' | 'neni' (i bez záznamu v živnostenském
 * rejstříku), nebo 'nezjisteno' po výpadku. Nikdy nevyhodí.
 */
export async function nactiZivnost(ico, volby) {
  const { vysledek, zjisteno } = await over('zivnost', ico, 'ekonomicke-subjekty-rzp',
    (rzp, dnes) => (rzp ? stavVolneZivnosti(rzp, dnes) : 'neni'), volby);
  return { stav: vysledek ?? 'nezjisteno', zjisteno };
}

/** Je subjekt s tímhle IČO podle ARES plátce DPH? Null = nezjištěno. Nikdy nevyhodí. */
export async function nactiPlatceDph(ico, volby) {
  const { vysledek } = await over('dph', ico, 'ekonomicke-subjekty',
    (zaznam) => (zaznam?.seznamRegistraci ? zaznam.seznamRegistraci.stavZdrojeDph === 'AKTIVNI' : null), volby);
  return vysledek;
}
