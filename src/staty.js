/**
 * Kód státu (ISO 3166) z názvu nebo z DIČ.
 *
 * Firma i doklad mají stát jako text: z ARES „Česká republika“, ručně „Irsko“,
 * „Ireland“ i „IE“. POHODA chce zkratku z číselníku zemí a uzávěrka potřebuje
 * poznat zahraničního dodavatele. Názvy dá Intl (čeština a angličtina),
 * ručně jsou jen běžné zápisy, které v něm nejsou.
 */

const KODY = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR '
  + 'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP '
  + 'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT '
  + 'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW '
  + 'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ '
  + 'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' ');

const klic = (s) => String(s ?? '').normalize('NFD').replace(/[\p{Diacritic}.]/gu, '').toLowerCase()
  .replace(/[^a-z]+/g, ' ').trim().replace(/^the /, '');

// Mají přednost před kódy: „ČR“ není Kostarika (CR) a „SR“ Surinam.
const RUCNE = [
  ['ceska republika', 'CZ'], ['czech republic', 'CZ'], ['cr', 'CZ'],
  ['slovenska republika', 'SK'], ['slovak republic', 'SK'], ['sr', 'SK'],
  ['irska republika', 'IE'], ['republic of ireland', 'IE'],
  ['usa', 'US'], ['spojene staty americke', 'US'], ['united states of america', 'US'],
  ['uk', 'GB'], ['velka britanie', 'GB'], ['great britain', 'GB'], ['anglie', 'GB'], ['england', 'GB'],
  ['deutschland', 'DE'], ['osterreich', 'AT'], ['polska', 'PL'],
  ['holandsko', 'NL'], ['nizozemi', 'NL'], ['hongkong', 'HK'], ['hong kong', 'HK'], ['turkey', 'TR'], ['el', 'GR'],
];
const PODLE_NAZVU = new Map();
for (const jazyk of ['cs', 'en']) {
  const nazvy = new Intl.DisplayNames([jazyk], { type: 'region' });
  for (const kod of KODY) PODLE_NAZVU.set(klic(nazvy.of(kod)), kod).set(kod.toLowerCase(), kod);
}
for (const [nazev, kod] of RUCNE) PODLE_NAZVU.set(nazev, kod);

/** „Irsko“, „Ireland“ i „ie“ → „IE“. Neznámý nebo prázdný název → null. */
export const kodStatu = (nazev) => PODLE_NAZVU.get(klic(nazev)) ?? null;

export const jeCesko = (nazev) => kodStatu(nazev) === 'CZ';

// Číslo za předponou DIČ, jak ho chce kontrolní hlášení (struktura DPHKH1 z 20. 11. 2026, vatid_dod).
const TVARY_DIC = {
  AT: /^U\d{8}$/, BE: /^\d{10}$/, BG: /^\d{9,10}$/, CY: /^\d{8}[A-Z]$/, CZ: /^\d{8,10}$/, DE: /^\d{9}$/, DK: /^\d{8}$/, EE: /^\d{9}$/,
  EL: /^\d{9}$/, ES: /^([A-Z]\d{8}|\d{8}[A-Z]|[A-Z]\d{7}[A-Z])$/, FI: /^\d{8}$/, FR: /^[0-9A-HJ-NP-Z]{2}\d{9}$/, GB: /^(\d{9}|\d{12}|(GD|HA)\d{3})$/,
  HR: /^\d{11}$/, HU: /^\d{8}$/, IE: /^(\d{7}[A-Z]{1,2}|\d[A-Z]\d{5}[A-Z])$/, IT: /^\d{11}$/, LT: /^(\d{9}|\d{12})$/, LU: /^\d{8}$/, LV: /^\d{11}$/,
  MT: /^\d{8}$/, NL: /^(\d{9}B\d{2}|[0-9A-Z+*]{10}\d{2})$/, PL: /^\d{10}$/, PT: /^\d{9}$/, RO: /^\d{2,10}$/, SE: /^\d{12}$/, SI: /^\d{8}$/, SK: /^\d{10}$/,
  XI: /^(\d{9}|\d{12}|(GD|HA)\d{3})$/,
};
// Severní Irsko (XI) je v EU jen pro zboží, u služeb platí jako Británie.
const JINY_KOD = { EL: 'GR', XI: 'GB' };
const EU = Object.keys(TVARY_DIC).map((k) => JINY_KOD[k] ?? k).filter((k) => !['CZ', 'GB'].includes(k));

/** Členský stát EU kromě Česka. */
export const clenEu = (kod) => EU.includes(kod);

// I „VAT ID: IE…“, jak DIČ uvádějí zahraniční faktury.
const ocistiDic = (dic) => String(dic ?? '').replace(/[\s.:-]+/g, '').toUpperCase().replace(/^VAT(ID|NO)*(?=[A-Z]{2})/, '');

/**
 * DIČ, které může na doklad: předpona státu a číslo v jeho tvaru, bez mezer
 * a pomlček. V CRM se najde i „neplátce“, název státu, číslo faktury nebo
 * překlep, to do daňového dokladu nesmí. Ani číslo z režimu OSS (EU…): mají ho
 * firmy mimo EU, které DIČ nemají. Vrací '' místo nepoužitelné hodnoty.
 */
export function dicNaDoklad(dic) {
  const v = ocistiDic(dic);
  return TVARY_DIC[v.slice(0, 2)]?.test(v.slice(2)) ? v : '';
}

/** Stát podle předpony DIČ, bez použitelného DIČ null. */
export function statZDic(dic) {
  const predpona = dicNaDoklad(dic).slice(0, 2);
  return JINY_KOD[predpona] ?? (predpona || null);
}

/** DIČ do kontrolního hlášení: české nebo z EU, britské v něm být nemá. */
export const dicDoHlaseni = (dic) => (statZDic(dic) === 'GB' ? '' : dicNaDoklad(dic));

/** DIČ s cizí předponou, i když nemá platný tvar: překlep, švýcarské „CHE…“. Text „neplátce“ ne. */
export const maCiziPredponu = (dic) => /^(?!CZ)[A-Z]{2,3}\d/.test(ocistiDic(dic));

/** Číslo z režimu OSS („EU 372 041 333“): dodavatel je mimo EU. */
export const jeCisloOss = (dic) => /^EU\d/.test(ocistiDic(dic));

/**
 * Cizí stát dodavatele přijaté faktury, u tuzemského null. Faktura mívá stát
 * předvyplněný na Česko i u ciziny (migrace 013), proto rozhoduje i předpona DIČ.
 */
export const cizihoStatu = (f) =>
  [kodStatu(f.supplier_country), statZDic(f.supplier_dic)].find((kod) => kod && kod !== 'CZ') ?? null;
