/**
 * Feed dodavatele Vlna-Hep (XML ve formátu Heureky) → sortiment Dílny
 * v One SEIL (P2 převodu katalogů). Převzato z webu Dílny
 * (src/lib/sortiment/feed-vlnahep.ts, denní import do Airtable ve 4:07
 * z GitHub Actions); pravidla jsou stejná, mění se jen cíl: místo Airtable
 * záznamy sortiment_zaznamy se stejnými ID a klíči polí.
 *
 *   - ITEMGROUP_ID = produkt (řada příze, model jehlic), SHOPITEM = varianta;
 *   - PRICE_VAT je ceníková cena s DPH; nákupní cena s DPH (nakupCenaDph) je
 *     z ní po partnerské slevě produktu (slevaDodavatele, potvrzeno majitelem
 *     12. 12. 2026); produkt bez slevy nákupní ceny existujících variant
 *     nemění. Ceny bez DPH dopočítá vypocetVariantyDilny (÷ 1,21, vzorce
 *     v Airtable od 11. 12. 2026);
 *   - prodejní cenu (cena) nastavuje člověk, ceny Dílny jsou individuální
 *     (rozhodnutí majitele 12. 12. 2026): import ji u existující varianty
 *     nemění; novou variantu ocení cenou variant téhož produktu se stejnou
 *     nákupní cenou, a když taková není, nechá ji skrytou bez ceny;
 *   - STOCK_QUANTITY je sklad dodavatele, náš sklad (skladem) import nemění;
 *   - „Balení po N“ z popisu je nejmenší množství k objednání.
 *
 * Import u existujícího záznamu přepisuje jen POLE_FEEDU; všechno ostatní
 * (zobrazeno, skladem, název, popis, slug…) zapíše jen při založení. Co
 * z feedu zmizí, se nemaže, jen dostane nulový sklad dodavatele.
 *
 * Do přepnutí (sortiment_eshopu.zdroj = 'airtable') plní Airtable import
 * webu Dílny a One SEIL jen porovnává (naplanujVlnaHep nad zrcadlem Airtable
 * má dávat prázdný plán); zapisVlnaHep zapisuje až po přepnutí.
 */

import crypto from 'node:crypto';
import { ciste, stejneVypocty, vypocetVariantyDilny } from './sortiment-vypocty.js';
import { SCHEMA_DILNA } from './sortiment-schema-dilna.js';
import { VZOR_ID, tabulkaSchematu } from './sortiment.js';
import { ChybaImportu } from './sortiment-import-airtable.js';

/* ── Pomocníci převzatí z webu Dílny (ciselniky.ts, mapovani.ts, airtable-plan.ts) ── */

export const REZERVOVANA_SKU = ['SLEVA-REG', 'DOPRAVA', 'DOBIRKA'];

const bezDiakritiky = (text) => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
export const slugify = (text) => bezDiakritiky(text).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const GTIN = /^(\d{8}|\d{12}|\d{13}|\d{14})$/;
/** EAN/GTIN s platnou kontrolní číslicí (GS1: zprava váhy 3, 1, 3…). */
export function jePlatnyGtin(kod) {
  if (!GTIN.test(kod)) return false;
  const cislice = [...kod].map(Number);
  const kontrolni = cislice.pop();
  const soucet = cislice.reverse().reduce((s, c, i) => s + c * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (soucet % 10)) % 10 === kontrolni;
}

function text(v) {
  // Krátkou pomlčku majitel na webu nechce a v datech ji má feed dodavatele.
  if (typeof v === 'string') return v.replace(/–/g, '-').trim() || undefined;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}
/** SKU velkými písmeny a bez okrajových mezer. */
export const normalizujSku = (v) => text(v)?.toUpperCase();
/** Platné SKU: A-Z, 0-9, tečka, podtržítko, pomlčka, aspoň jedna číslice, ne rezervované. */
export const jePlatneSku = (sku) => /^[A-Z0-9][A-Z0-9._-]{1,39}$/.test(sku) && /\d/.test(sku) && !REZERVOVANA_SKU.includes(sku);

const typPole = (tabulka, klic) => tabulkaSchematu(SCHEMA_DILNA, tabulka)?.pole.find((p) => p.klic === klic)?.typ;
const retezce = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/** Rovnost hodnot tak, jak je vrací Airtable (nezaškrtnuté a prázdné pole chybí). */
export function stejnaHodnota(typ, a, b) {
  switch (typ) {
    case 'zaskrtavaci':
      return Boolean(a) === Boolean(b);
    case 'vypocet':
      return stejneVypocty(a, b);
    case 'cislo':
    case 'cena':
      return a === undefined || a === null || b === undefined || b === null ? (a ?? null) === (b ?? null) : Number(a) === Number(b);
    case 'viceVoleb': {
      const x = new Set(retezce(a));
      const y = new Set(retezce(b));
      return x.size === y.size && [...x].every((v) => y.has(v));
    }
    default:
      return String(a ?? '').trim() === String(b ?? '').trim();
  }
}

/* ── Čtení XML ─────────────────────────────────────────────────────────── */

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function hodnotaTagu(telo, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(telo);
  if (!m) return undefined;
  const cdata = /^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/.exec(m[1]);
  const t = cdata ? cdata[1] : m[1].replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ENTITY[e]);
  return t.trim() || undefined;
}

function platnyEan(t) {
  const kod = t?.replace(/\s/g, '');
  return kod && jePlatnyGtin(kod) ? kod : undefined;
}

function cisloFeedu(telo, tag, id) {
  const t = hodnotaTagu(telo, tag);
  const n = Number(t?.replace(',', '.'));
  if (t === undefined || !Number.isFinite(n) || n < 0) throw new ChybaImportu(`Feed: položka ${id} má neplatné ${tag} „${t}“.`);
  return n;
}

/** XML feedu na položky. Rozbitá položka celý import zastaví: raději nic než půlka. */
export function nactiFeedXml(xml) {
  const bloky = [...xml.matchAll(/<SHOPITEM>([\s\S]*?)<\/SHOPITEM>/g)].map((m) => m[1]);
  const otevrenych = xml.match(/<SHOPITEM>/g)?.length ?? 0;
  if (bloky.length !== otevrenych) throw new ChybaImportu(`Feed: ${otevrenych} značek <SHOPITEM>, ale ${bloky.length} celých položek. Stažení se nejspíš přerušilo.`);

  return bloky.map((telo) => {
    const id = hodnotaTagu(telo, 'ITEM_ID');
    const nazev = hodnotaTagu(telo, 'PRODUCTNAME');
    const kategorie = hodnotaTagu(telo, 'CATEGORYTEXT');
    if (!id || !nazev || !kategorie) throw new ChybaImportu(`Feed: neúplná položka ${id ?? nazev ?? telo.slice(0, 80)}.`);
    const skupinaFeedu = hodnotaTagu(telo, 'ITEMGROUP_ID');
    const mena = hodnotaTagu(telo, 'CURRENCY');
    if (mena !== 'CZK') throw new ChybaImportu(`Feed: položka ${id} je v měně ${mena}, import umí jen CZK.`);
    const lhuta = hodnotaTagu(telo, 'DELIVERY_DATE');
    return {
      id,
      nazev: nazev.replace(/\s+/g, ' '),
      popis: hodnotaTagu(telo, 'DESCRIPTION') ?? '',
      url: hodnotaTagu(telo, 'URL'),
      foto: hodnotaTagu(telo, 'IMGURL'),
      fotoDalsi: hodnotaTagu(telo, 'IMGURL_ALTERNATIVE'),
      cena: cisloFeedu(telo, 'PRICE', id),
      cenaDph: cisloFeedu(telo, 'PRICE_VAT', id),
      dph: Number((hodnotaTagu(telo, 'VAT') ?? '').replace('%', '')),
      sklad: Math.floor(cisloFeedu(telo, 'STOCK_QUANTITY', id)),
      dodaciLhuta: lhuta !== undefined && /^\d+$/.test(lhuta) ? Number(lhuta) : undefined,
      vyrobce: hodnotaTagu(telo, 'MANUFACTURER'),
      kategorie,
      skupina: skupinaFeedu ?? id,
      ...(skupinaFeedu ? {} : { bezSkupiny: true }),
      // Neplatný EAN se nečte: import by jinak každou noc přepsal ten správný, opsaný z etikety.
      ean: platnyEan(hodnotaTagu(telo, 'EAN')),
    };
  });
}

/* ── Popis dodavatele ──────────────────────────────────────────────────── */

const SILY_Z_FEEDU = { fingering: 'Fingering', dk: 'DK' };
const cisloCs = (t) => Number(t.replace(',', '.'));
/** „4 - 4.5 mm“ → „4-4,5 mm“. */
function jehliceNaWeb(t) {
  const cisla = t.replace(/mm/gi, '').split(/\s+[-–]\s+/).map((c) => c.trim().replace('.', ','));
  return `${cisla.join('-')} mm`;
}

/**
 * Rozebere DESCRIPTION. Vlna-Hep píše „Složení: …“, Vlnap „Složení – …“,
 * balení je „Balení po 5 klubkách“, „Balení obsahuje 5x2 ks“ (5 párů),
 * „Baleno po 10 ks“ i „Krabička obsahuje 5ks.“.
 */
export function rozeberPopis(popis) {
  const vysledek = {};
  const zbytek = [];
  const radky = popis.replace(/ /g, ' ').split(/\r?\n/).map((r) => r.replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (const radek of radky) {
    // Bez \b: v JavaScriptu ho „í“ na konci slova neukončí.
    const baleni = /^(?:bal[eé]n[ií]|baleno|krabička)\s\D*(\d+)/i.exec(radek);
    if (baleni) {
      vysledek.baleni = Number(baleni[1]);
      continue;
    }
    const m = /^(Složení|Návin|Klubko|Jehlice|Kategorie|Pletený vzorek)\s*[:–-]\s*(.*)$/.exec(radek);
    if (!m) {
      zbytek.push(radek);
      continue;
    }
    const hodnota = m[2].trim();
    switch (m[1]) {
      case 'Složení':
        vysledek.slozeni = hodnota.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
        break;
      case 'Návin':
      case 'Klubko': {
        const g = /(\d+(?:[,.]\d+)?)\s*g\b/.exec(hodnota);
        const metru = /(\d+(?:[,.]\d+)?)\s*m\b/.exec(hodnota);
        if (g) vysledek.hmotnostG = Math.max(1, Math.round(cisloCs(g[1])));
        if (metru) vysledek.navinM = Math.max(1, Math.round(cisloCs(metru[1])));
        break;
      }
      case 'Jehlice':
        if (hodnota) vysledek.jehlice = jehliceNaWeb(hodnota);
        break;
      case 'Kategorie':
        vysledek.sila = SILY_Z_FEEDU[hodnota.split(' ')[0].toLowerCase()];
        break;
      case 'Pletený vzorek':
        vysledek.vzorek = hodnota.replace(/^.*=\s*/, '').replace(/\s+x\s+/, ' × ');
        break;
    }
  }
  const t = odstavcePopisu(zbytek);
  if (t) vysledek.popis = t;
  return vysledek;
}

/** Řádky na odstavce. Krátké řádky bez tečky jsou pokračování výčtu a jdou k sobě. */
function odstavcePopisu(radky) {
  const odstavce = [];
  let vycet = false;
  for (const radek of radky) {
    const kratky = radek.length < 60 && !/[.!?]$/.test(radek);
    if (vycet && kratky && !radek.endsWith(':')) {
      const predchozi = odstavce[odstavce.length - 1];
      odstavce[odstavce.length - 1] = predchozi.endsWith(':') ? `${predchozi} ${radek}` : `${predchozi}, ${radek}`;
    } else {
      odstavce.push(radek);
    }
    vycet = kratky;
  }
  return odstavce.join('\n\n');
}

/* ── Materiály ─────────────────────────────────────────────────────────── */

/** Slug, název a čím se pozná ve Složení. Pořadí je pořadí ve filtru. */
const MATERIALY_FEEDU = [
  ['vlna', 'Vlna', /(?<!ba)vlna|vlny|merino|superwash/i],
  ['bavlna', 'Bavlna', /bavln/i],
  ['akryl', 'Akryl', /akryl/i],
  ['moher', 'Mohér', /moh[eé]r/i],
  ['kasmir', 'Kašmír', /kašmír/i],
  ['hedvabi', 'Hedvábí', /hedváb/i],
  ['bambus', 'Bambus', /bambus/i],
  ['viskoza', 'Viskóza', /visk[oó]z/i],
  ['polyester', 'Polyester', /polyester/i],
  ['polyamid', 'Polyamid', /polyamid|nylon/i],
];

export function materialyZeSlozeni(slozeni) {
  if (!slozeni) return [];
  return MATERIALY_FEEDU.filter(([, , vzor]) => vzor.test(slozeni)).map(([slug]) => slug);
}

/* ── Katalog z feedu ───────────────────────────────────────────────────── */

/** Podkategorie, které v bázi ještě nejsou (všechny pod Galanterií). */
const NOVE_KATEGORIE = [
  ['bambule', 'Bambule', 3],
  ['drevena-dna', 'Dřevěná dna', 4],
  ['pletene-ponozky', 'Pletené ponožky', 5],
];

/** Skupiny, kde je lepší název než společný začátek názvů položek. */
const NAZEV_SKUPINY = {
  '236 DREAM': 'Dream fine yarns',
  '236 TOSCANA': 'Toscana',
  '237 ROMA': 'Roma',
  '275 KAPESNIK': 'Dno kapesníkové',
  '480 JKRUH40': 'Jehlice kruhové 40 cm',
  '485 JKRUH60': 'Jehlice kruhové 60 cm',
  '490 JKRUH80': 'Jehlice kruhové 80 cm',
  '495 JKRUH100': 'Jehlice kruhové 100 cm',
  '505 JROVNA': 'Jehlice rovné 35 cm',
  '515 EASY': 'Háčky Easy grip',
  '520 PLRU': 'Háčky s plastovou rukojetí',
  '525 HACEKPL': 'Háčky plastové',
  JHLI20: 'Jehlice ponožkové',
  KATALOG: 'Katalog',
  PONOZKY: 'Pletené ponožky',
};

/** Nepál ombre nemá řádek „Složení:“, má ho rozepsaný po odstínech ve větě. */
const SLOZENI_SKUPINY = {
  '345 NEPAL OMBRE': '75% akryl, 25% vlna (odstíny 7401-7409); 78% akryl, 22% vlna (odstíny 7410-7418)',
};

/** Katalog má ve feedu omylem popis příze Acorus: nic z něj se nepoužije. */
const SKUPINY_BEZ_POPISU = new Set(['KATALOG']);

function typASlugKategorie(p) {
  const k = p.kategorie;
  if (/Háčky/.test(k)) return { typ: 'Háček', kategorie: 'hacky' };
  if (/Jehlice kruhové/.test(k)) return { typ: 'Jehlice', kategorie: 'kruhove-jehlice' };
  if (/Jehlice rovné/.test(k)) return { typ: 'Jehlice', kategorie: 'rovne-jehlice' };
  if (/Jehlice ponožkové/.test(k)) return { typ: 'Jehlice', kategorie: 'ponozkove-jehlice' };
  if (/Bambule/.test(k)) return { typ: 'Galanterie', kategorie: 'bambule' };
  if (/Dřevěná dna/.test(k)) return { typ: 'Galanterie', kategorie: 'drevena-dna' };
  if (/Pletené ponožky/.test(k)) return { typ: 'Galanterie', kategorie: 'pletene-ponozky' };
  if (/Katalog/.test(k)) return { typ: 'Galanterie', kategorie: 'pomucky' };
  return { typ: 'Příze', kategorie: 'prize' };
}

/** Společný začátek názvů po celých slovech; stačí mu 80 % položek (feed má překlepy). */
function spolecnyZacatek(nazvy) {
  const slova = nazvy.map((n) => n.split(' '));
  const zacatek = [];
  for (let n = 0; ; n++) {
    const pocty = new Map();
    for (const s of slova) {
      if (s[n] && zacatek.every((z, i) => s[i].toLowerCase() === z.toLowerCase())) {
        pocty.set(s[n].toLowerCase(), (pocty.get(s[n].toLowerCase()) ?? 0) + 1);
      }
    }
    const [nejcastejsi, kolik] = [...pocty].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
    if (kolik < slova.length * 0.8) return zacatek.join(' ');
    zacatek.push(slova.find((s) => s[n]?.toLowerCase() === nejcastejsi)[n]);
  }
}

/** „Gloria52124“ → „Gloria 52124“, ať číslo odstínu jde oddělit. */
const oddelCislo = (nazev) => nazev.replace(/(\p{L})(\d)/gu, '$1 $2');
const ocisti = (t) => t.replace(/^[\s–\-/]+|[\s–\-/]+$/g, '').replace(/\s+velikost$/i, '');

/** SKU z kódu dodavatele: jen povolené znaky, aspoň jedna číslice, neměnné. */
export function skuZKodu(kod) {
  const zaklad = `VH-${kod.replace(/İ/g, 'I').replace(/,/g, '.').replace(/\s+/g, '-')}`.toUpperCase();
  return /\d/.test(zaklad) ? zaklad : `${zaklad}-1`;
}

const mmNaWeb = (mm) => `${String(mm).replace('.', ',')} mm`;

function varianta(p, zbytek, typ, baleni) {
  const v = { sku: skuZKodu(p.id), polozka: p, nazev: zbytek, ...(baleni ? { baleni } : {}) };
  if (typ === 'Jehlice' || typ === 'Háček') {
    const velikost = /(\d+(?:[,.]\d+)?)\s*(\(.*\))?$/.exec(zbytek);
    if (velikost) {
      v.velikostMm = cisloCs(velikost[1]);
      v.nazev = [mmNaWeb(v.velikostMm), velikost[2]].filter(Boolean).join(' ');
    }
    const delka = /(\d+)\s*cm/.exec(p.nazev);
    if (typ === 'Jehlice' && delka) v.delkaCm = Number(delka[1]);
    return v;
  }
  // „9703“ i „142630 Wasabi“: číslo odstínu, případně se jménem. Ponožky „38-39 / 7074“.
  const cislo = /^(\d{2,})(?:\s+(.+))?$/.exec(zbytek) ?? /\/\s*(\d{2,})()$/.exec(zbytek);
  if (cislo) {
    v.cisloOdstinu = cislo[1];
    if (cislo[2]) v.nazev = cislo[2];
  }
  if (typ === 'Galanterie' && /^\d+-\d+\s*\//.test(zbytek)) v.nazev = `vel. ${zbytek}`;
  return v;
}

export function sestavKatalogZFeedu(polozky) {
  const skupiny = new Map();
  for (const p of polozky) skupiny.set(p.skupina, [...(skupiny.get(p.skupina) ?? []), p]);

  return [...skupiny].map(([skupina, seznam]) => {
    const prvni = seznam[0];
    const { typ, kategorie } = typASlugKategorie(prvni);
    const znacka = seznam.find((p) => p.vyrobce)?.vyrobce;
    // Samostatná položka bez skupiny („Merino 400“) se jmenuje sama, ne podle kategorie („Dream“).
    const zacatek = seznam.length > 1
      ? spolecnyZacatek(seznam.map((p) => oddelCislo(p.nazev)))
      : prvni.bezSkupiny ? prvni.nazev : (prvni.kategorie.split(' | ').pop() ?? prvni.nazev);
    const zbytekNazvu = (p) => {
      const nazev = oddelCislo(p.nazev);
      return nazev.toLowerCase().startsWith(zacatek.toLowerCase()) ? ocisti(nazev.slice(zacatek.length)) : ocisti(nazev);
    };
    const nazevZeZacatku = ocisti(zacatek).replace(new RegExp(`^${znacka ?? '\\0'}\\s+`, 'i'), '');
    const nazev = NAZEV_SKUPINY[skupina] ?? nazevZeZacatku.charAt(0).toUpperCase() + nazevZeZacatku.slice(1);

    const rozbor = SKUPINY_BEZ_POPISU.has(skupina) ? {} : rozeberPopis(prvni.popis);
    if (SLOZENI_SKUPINY[skupina]) rozbor.slozeni = SLOZENI_SKUPINY[skupina];
    const typPrize = typ === 'Příze';

    return {
      skupina,
      slug: slugify([znacka, nazev].filter(Boolean).join(' ')),
      nazev,
      typ,
      znacka,
      kategorie,
      rozbor: typPrize ? rozbor : { slozeni: rozbor.slozeni, baleni: rozbor.baleni, popis: rozbor.popis },
      popisDodavatele: prvni.popis,
      kategorieDodavatele: prvni.kategorie,
      fotka: (seznam.find((p) => p.foto && p.sklad > 0) ?? seznam.find((p) => p.foto))?.foto,
      dph: prvni.dph,
      nakupCenaOd: Math.min(...seznam.map((p) => p.cenaDph)),
      varianty: seznam.map((p) => {
        const v = varianta(p, zbytekNazvu(p), typ, rozbor.baleni);
        if (skupina === '275 KAPESNIK') v.nazev = '10×21 cm';
        return v;
      }),
    };
  });
}

/* ── Plán zápisu ───────────────────────────────────────────────────────── */

/** Změna nákupní ceny, která import zastaví: ceny jdou na web bez kontroly člověka. */
const PODEZRELA_ZMENA_CENY = 0.5;

/**
 * Pole, která vlastní feed: jediná, která import u existujícího záznamu
 * přepisuje (u variant k nim vypočtené ceny bez DPH). Prodejní cena mezi
 * nimi není: nastavuje ji člověk.
 */
export const POLE_FEEDU = {
  produkty: ['popisDodavatele', 'kategorieDodavatele', 'nakupCenaOd'],
  varianty: ['skladDodavatele', 'baleniDodavatele', 'nakupCenaDph', 'dodaciLhuta', 'odkazDodavatele', 'fotkaUrl', 'fotkaDalsi', 'ean'],
};
const VYPOCTENA_POLE_VARIANT = ['nakupCena', 'prodejCenaBezDph'];

/** Partnerská sleva produktu v %, nebo undefined, když ji člověk nevyplnil. */
function slevaProduktu(produkt) {
  const v = produkt?.pole.slevaDodavatele;
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 100 ? n : undefined;
}

/**
 * Nákupní cena s DPH: ceníková z feedu po partnerské slevě, na desetníky;
 * bez slevy ceník na haléře. Tak je vede Airtable Dílny (12. 12. 2026:
 * 1 454 z 1 460 zlevněných variant, všech 683 nezlevněných).
 */
export function nakupSeSlevou(cenaDph, sleva) {
  const presne = ciste(cenaDph * (1 - sleva / 100));
  return sleva > 0 ? Math.round(presne * 10) / 10 : Math.round(presne * 100) / 100;
}

/** Odchylka nákupní ceny od přesného ceníku po slevě, která ještě „sedí“ (zaokrouhlení na desetníky). Bez slevy haléř. */
export const TOLERANCE_SLEVY = 0.05;

/**
 * Je nákupní cena ceník po slevě zaokrouhlený jako v nakupSeSlevou? Hranici
 * x,x5 Kč vede Airtable oběma směry (Perlovka 19,95 → 20, Školní příze
 * 29,75 → 29,7), obojí sedí. Bez slevy musí sedět na haléř.
 */
export function sediNaSlevu(nakup, cenaDph, sleva) {
  const odchylka = Math.abs(nakup - cenaDph * (1 - sleva / 100));
  return sleva > 0 ? odchylka <= TOLERANCE_SLEVY + 1e-9 : odchylka < 0.005;
}
export const PORADI_IMPORTU = ['znacky', 'materialy', 'kategorie', 'produkty', 'varianty'];

const ZNAKY_ID = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** Nové ID záznamu ve tvaru Airtable (rec + 14 znaků), aby ho weby braly stejně. */
export function noveIdZaznamu() {
  return `rec${Array.from({ length: 14 }, () => ZNAKY_ID[crypto.randomInt(ZNAKY_ID.length)]).join('')}`;
}

/** Klíč do mapy ID: tabulka a přirozený klíč. */
const klicMapy = (tabulka, klic) => `${tabulka}:${klic}`;
const textPole = (v) => (typeof v === 'string' ? v.trim() : '');

/** Bez prázdných hodnot a nezaškrtnutých polí: tak záznam vrací Airtable. */
export function tvarAirtable(tabulka, pole) {
  return Object.fromEntries(Object.entries(pole).filter(([k, v]) => v !== undefined && v !== null && v !== ''
    && !(typPole(tabulka, k) === 'zaskrtavaci' && v === false) && !(Array.isArray(v) && v.length === 0)));
}

const bezPrazdnych = (pole) => Object.fromEntries(Object.entries(pole).filter(([, v]) => v !== undefined && v !== ''));

const poleProduktuZFeedu = (p) => bezPrazdnych({ popisDodavatele: p.popisDodavatele, kategorieDodavatele: p.kategorieDodavatele, nakupCenaOd: p.nakupCenaOd });

function poleVariantyZFeedu(v) {
  const p = v.polozka;
  return bezPrazdnych({
    skladDodavatele: p.sklad,
    baleniDodavatele: v.baleni,
    nakupCenaDph: p.cenaDph,
    dodaciLhuta: p.dodaciLhuta,
    odkazDodavatele: p.url,
    fotkaUrl: p.foto,
    fotkaDalsi: p.fotoDalsi,
    ean: p.ean,
  });
}

/**
 * Co zapsat do sortimentu Dílny. `tabulky` = { <klíč tabulky>: [{ id, pole }] }
 * (sortimentPodleTabulek). Chybějící číselníky, produkty a varianty se
 * založí (nové ID z `noveId`), u existujících se srovnají jen pole feedu.
 * Vrací { zalozit: [{ tabulka, klic, id, pole }], upravit: [{ tabulka, id,
 * klic, pole (jen měněná), zmeny }], vyrazene, blokujici, upozorneni };
 * vazby jsou v `pole` už jako ID. `vyraditJde` = povolení výrazného úbytku
 * položek, `cenyJdou` = povolení výrazné změny nákupních cen.
 * Prodejní cenu existující varianty plán nemění (nastavuje ji člověk).
 */
export function naplanujVlnaHep(katalog, tabulky, { vyraditJde = false, cenyJdou = false, noveId = noveIdZaznamu } = {}) {
  const plan = { zalozit: [], upravit: [], vyrazene: [], blokujici: [], upozorneni: [] };
  const idPodleKlice = new Map();
  /** Vazby nových a přesouvaných záznamů po přirozených klíčích; přeloží se na konci. */
  const vazby = new Map();

  const pouzitaId = new Set(Object.values(tabulky).flat().map((z) => z.id));
  const zalozit = (tabulka, klic, pole, vazbyZaznamu = {}) => {
    let id = noveId();
    for (let pokus = 0; pouzitaId.has(id) && pokus < 5; pokus++) id = noveId();
    pouzitaId.add(id);
    const z = { tabulka, klic, id, pole };
    plan.zalozit.push(z);
    idPodleKlice.set(klicMapy(tabulka, klic), z.id);
    vazby.set(z, vazbyZaznamu);
  };

  /** Index tabulky podle hodnoty pole; duplicita je chyba dat a import zastaví. */
  const index = (t, klic) => {
    const mapa = new Map();
    for (const z of tabulky[t] ?? []) {
      const h = textPole(z.pole[klic]);
      if (!h) continue;
      if (mapa.has(h)) plan.blokujici.push(`${tabulkaSchematu(SCHEMA_DILNA, t).nazev}: hodnota „${h}“ pole ${klic} je v sortimentu víckrát.`);
      else mapa.set(h, z);
    }
    return mapa;
  };

  const produktPodleSkupiny = index('produkty', 'skupinaDodavatele');
  const variantaPodleKodu = index('varianty', 'kodDodavatele');
  const produktPodleId = new Map((tabulky.produkty ?? []).map((z) => [z.id, z]));

  /*
   * Položka bez ITEMGROUP_ID, jejíž varianta už je u produktu v sortimentu
   * (ponožky 36-37 přidané ručně k Pleteným ponožkám 12. 12. 2026), k němu
   * patří: vlastní produkt by zůstal prázdný. Import u ní mění jen variantu,
   * produkt ani číselníky podle samotné položky nezakládá a nepřepisuje.
   * Samostatný produkt téže položky (Molise první den) najde podle skupiny.
   */
  const produktJinde = new Map();
  for (const p of katalog) {
    if (p.varianty.length !== 1 || !p.varianty[0].polozka.bezSkupiny || produktPodleSkupiny.has(p.skupina)) continue;
    const vazba = retezce(variantaPodleKodu.get(p.varianty[0].polozka.id)?.pole.produkt);
    const produkt = vazba.length === 1 ? produktPodleId.get(vazba[0]) : undefined;
    if (produkt) produktJinde.set(p.skupina, produkt);
  }
  const katalogProduktu = katalog.filter((p) => !produktJinde.has(p.skupina));

  /* Číselníky: chybějící se založí, existující se nemění. */
  const ciselnik = (t, radky) => {
    const podleSlugu = index(t, 'slug');
    for (const r of radky) {
      const z = podleSlugu.get(r.slug);
      if (z) idPodleKlice.set(klicMapy(t, r.slug), z.id);
      else zalozit(t, r.slug, { slug: r.slug, ...r.pole }, r.vazby ?? {});
    }
  };
  ciselnik('znacky', [...new Set(katalogProduktu.map((p) => p.znacka).filter(Boolean))].map((nazev) => ({ slug: slugify(nazev), pole: { nazev } })));
  const pouziteMaterialy = new Set(katalogProduktu.flatMap((p) => materialyZeSlozeni(p.rozbor.slozeni)));
  ciselnik('materialy', MATERIALY_FEEDU.filter(([slug]) => pouziteMaterialy.has(slug)).map(([slug, nazev], i) => ({ slug, pole: { nazev, poradi: i + 1 } })));
  // Nadřazené kategorie musí v sortimentu být: výchozí strom založil první import.
  const kategorieVBazi = index('kategorie', 'slug');
  for (const slug of new Set(katalogProduktu.map((p) => p.kategorie))) {
    if (kategorieVBazi.has(slug)) idPodleKlice.set(klicMapy('kategorie', slug), kategorieVBazi.get(slug).id);
    else if (!NOVE_KATEGORIE.some(([s]) => s === slug)) plan.blokujici.push(`Kategorie „${slug}“ v sortimentu chybí.`);
  }
  if (!kategorieVBazi.has('galanterie')) plan.blokujici.push('Hlavní kategorie „galanterie“ v sortimentu chybí.');
  else idPodleKlice.set(klicMapy('kategorie', 'galanterie'), kategorieVBazi.get('galanterie').id);
  ciselnik('kategorie', NOVE_KATEGORIE.filter(([slug]) => katalogProduktu.some((p) => p.kategorie === slug)).map(([slug, nazev, poradi]) => ({
    slug, pole: { nazev, poradi }, vazby: { nadrazena: { tabulka: 'kategorie', klice: ['galanterie'] } },
  })));

  /** Změny polí `klice` proti sortimentu; `jenPrazdna` = jen tam, kde nic není. */
  const zmenyPoli = (t, z, klice, hodnoty, jenPrazdna = false) => {
    const pole = {};
    const zmeny = [];
    for (const k of klice) {
      if (hodnoty[k] === undefined || hodnoty[k] === '') continue;
      const bylo = z.pole[k];
      if (jenPrazdna && bylo !== undefined && bylo !== null && bylo !== '') continue;
      if (stejnaHodnota(typPole(t, k), bylo, hodnoty[k])) continue;
      pole[k] = hodnoty[k];
      zmeny.push({ pole: k, bylo, bude: hodnoty[k] });
    }
    return { pole, zmeny };
  };

  /* Produkty */
  const produktPodleSlugu = index('produkty', 'slug');
  const slugyVPlanu = new Set();
  for (const p of katalogProduktu) {
    if (!p.slug) plan.blokujici.push(`Skupina ${p.skupina}: z názvu nejde udělat slug.`);
    const z = produktPodleSkupiny.get(p.skupina);
    if (z) {
      idPodleKlice.set(klicMapy('produkty', p.skupina), z.id);
      const u = zmenyPoli('produkty', z, POLE_FEEDU.produkty, poleProduktuZFeedu(p));
      if (u.zmeny.length) plan.upravit.push({ tabulka: 'produkty', id: z.id, klic: p.skupina, ...u });
      continue;
    }
    if (produktPodleSlugu.has(p.slug) || slugyVPlanu.has(p.slug)) {
      plan.blokujici.push(`Produkt ${p.skupina}: slug „${p.slug}“ už má jiný produkt.`);
      continue;
    }
    slugyVPlanu.add(p.slug);
    const r = p.rozbor;
    const materialy = materialyZeSlozeni(r.slozeni);
    zalozit('produkty', p.skupina, bezPrazdnych({
      nazev: p.nazev,
      slug: p.slug,
      typ: p.typ,
      slozeni: r.slozeni,
      hmotnostKlubkaG: r.hmotnostG,
      navinM: r.navinM,
      silaPrize: r.sila,
      doporuceneJehlice: r.jehlice,
      vzorek: r.vzorek,
      popis: r.popis,
      fotky: p.fotka,
      sazbaDph: p.dph,
      skupinaDodavatele: p.skupina,
      ...poleProduktuZFeedu(p),
      // Na web až po zaškrtnutí člověkem, a ten musí doplnit i prodejní cenu.
      zobrazeno: false,
    }), {
      ...(p.znacka ? { znacka: { tabulka: 'znacky', klice: [slugify(p.znacka)] } } : {}),
      kategorie: { tabulka: 'kategorie', klice: [p.kategorie] },
      ...(materialy.length ? { materialy: { tabulka: 'materialy', klice: materialy } } : {}),
    });
  }

  /* Varianty */
  const variantaPodleSku = index('varianty', 'sku');
  const pocetVariantProduktu = new Map();
  for (const z of tabulky.varianty ?? []) {
    for (const id of retezce(z.pole.produkt)) pocetVariantProduktu.set(id, (pocetVariantProduktu.get(id) ?? 0) + 1);
  }
  // Ceny jsou individuální: nová barva dostane cenu variant téhož produktu se stejnou
  // nákupní cenou s DPH (dnes je taková cena vždy jedna), cena 0 = neprodává se se nedědí.
  const cenySourozencu = new Map();
  for (const z of tabulky.varianty ?? []) {
    const cena = Number(z.pole.cena);
    const nakup = Number(z.pole.nakupCenaDph);
    if (!(cena > 0) || !(nakup > 0)) continue;
    for (const pid of retezce(z.pole.produkt)) {
      const k = `${pid}|${nakup}`;
      if (!cenySourozencu.has(k)) cenySourozencu.set(k, new Set());
      cenySourozencu.get(k).add(cena);
    }
  }
  const bezCeny = new Map();
  const bezSlevy = new Map();
  /** Nákupní cena s DPH varianty podle slevy produktu; bez slevy jen pro novou variantu (ceník). */
  const nakupniCena = (produkt, v, nova) => {
    const sleva = slevaProduktu(produkt);
    if (sleva === undefined) {
      const nazev = textPole(produkt?.pole.nazev) || v.produkt;
      bezSlevy.set(nazev, (bezSlevy.get(nazev) ?? 0) + 1);
      return nova ? v.polozka.cenaDph : undefined;
    }
    return nakupSeSlevou(v.polozka.cenaDph, sleva);
  };
  const jinaSkupina = new Map();
  const skuVPlanu = new Set();
  const kodyVeFeedu = new Set();
  for (const p of katalog) {
    for (const v of p.varianty) {
      const kod = v.polozka.id;
      if (kodyVeFeedu.has(kod)) plan.blokujici.push(`Kód dodavatele „${kod}“ je ve feedu víckrát.`);
      kodyVeFeedu.add(kod);
      const z = variantaPodleKodu.get(kod);
      if (z) {
        idPodleKlice.set(klicMapy('varianty', kod), z.id);
        const vazba = retezce(z.pole.produkt);
        const puvodni = vazba.length === 1 ? produktPodleId.get(vazba[0]) : undefined;
        const puvodniSkupina = puvodni ? textPole(puvodni.pole.skupinaDodavatele) : p.skupina;
        const nazevPuvodniho = puvodni ? textPole(puvodni.pole.nazev) || puvodni.id : '';
        // Dodavatel novou řadu nejdřív vydá bez ITEMGROUP_ID a skupinu doplní později
        // (Molise 13. a 14. 11. 2026): variantu ze samostatného produktu přesune do skupiny.
        const presun = puvodni !== undefined && puvodniSkupina !== p.skupina && puvodniSkupina === kod;
        if (puvodni && puvodniSkupina !== p.skupina && !presun && !produktJinde.has(p.skupina)) {
          const k = `${puvodni.id}→${p.skupina}`;
          const zaznam = jinaSkupina.get(k) ?? { nazev: nazevPuvodniho, skupina: p.skupina, kody: [] };
          zaznam.kody.push(kod);
          jinaSkupina.set(k, zaznam);
        }
        if (presun && pocetVariantProduktu.get(puvodni.id) === 1) {
          plan.upozorneni.push(`Produkt „${nazevPuvodniho}“ (${puvodni.id}) přijde o jedinou variantu ${kod}, ta jde do skupiny ${p.skupina}. Prázdný produkt smažte.`);
        }
        const hodnoty = poleVariantyZFeedu(v);
        const produkt = produktPodleSkupiny.get(p.skupina) ?? puvodni;
        const staraNakupni = Number(z.pole.nakupCenaDph);
        let nakup = nakupniCena(produkt, { ...v, produkt: p.nazev }, false);
        // Platné zaokrouhlení (i hranici x,x5 Kč opačným směrem) import nepřepisuje.
        if (nakup !== undefined && staraNakupni > 0 && sediNaSlevu(staraNakupni, v.polozka.cenaDph, slevaProduktu(produkt))) nakup = undefined;
        if (nakup === undefined) delete hodnoty.nakupCenaDph;
        else hodnoty.nakupCenaDph = nakup;
        Object.assign(hodnoty, vypocetVariantyDilny({ ...z.pole, ...hodnoty }));
        if (nakup !== undefined && staraNakupni > 0 && Math.abs(nakup - staraNakupni) / staraNakupni > PODEZRELA_ZMENA_CENY && !cenyJdou) {
          plan.blokujici.push(`Varianta ${kod}: nákupní cena s DPH ${staraNakupni} → ${nakup} Kč. Je-li to v pořádku, spusťte import s --ceny.`);
        }
        const u = zmenyPoli('varianty', z, [...POLE_FEEDU.varianty, ...VYPOCTENA_POLE_VARIANT], hodnoty);
        if (presun) {
          const doplnit = zmenyPoli('varianty', z, ['nazev', 'cisloOdstinu', 'velikostMm', 'delkaCm'], { ...v }, true);
          Object.assign(u.pole, doplnit.pole);
          u.zmeny.push({ pole: 'produkt', bylo: nazevPuvodniho, bude: p.skupina }, ...doplnit.zmeny);
        }
        if (u.zmeny.length) {
          const uprava = { tabulka: 'varianty', id: z.id, klic: kod, ...u };
          plan.upravit.push(uprava);
          if (presun) vazby.set(uprava, { produkt: { tabulka: 'produkty', klice: [p.skupina] } });
        }
        continue;
      }
      const sku = normalizujSku(v.sku) ?? '';
      if (!jePlatneSku(sku)) plan.blokujici.push(`Varianta ${kod}: SKU „${sku}“ není platné.`);
      if (variantaPodleSku.has(sku) || skuVPlanu.has(sku)) plan.blokujici.push(`Varianta ${kod}: SKU „${sku}“ už je použité.`);
      skuVPlanu.add(sku);
      // U nového produktu (skrytého) cenu doplní člověk jako základní cenu produktu.
      // U existujícího bez ceny sourozence zůstane varianta skrytá, ať se neprodá za základní.
      const produktVBazi = produktPodleSkupiny.get(p.skupina);
      const nakup = nakupniCena(produktVBazi, { ...v, produkt: p.nazev }, true);
      const ceny = produktVBazi ? cenySourozencu.get(`${produktVBazi.id}|${nakup}`) : undefined;
      const cena = ceny?.size === 1 ? [...ceny][0] : undefined;
      const skryta = produktVBazi !== undefined && cena === undefined;
      if (skryta) {
        const r = bezCeny.get(produktVBazi.id) ?? { nazev: textPole(produktVBazi.pole.nazev) || p.nazev, kody: [] };
        r.kody.push(kod);
        bezCeny.set(produktVBazi.id, r);
      }
      const pole = bezPrazdnych({
        sku,
        nazev: v.nazev,
        cisloOdstinu: v.cisloOdstinu,
        velikostMm: v.velikostMm,
        delkaCm: v.delkaCm,
        kodDodavatele: kod,
        ...poleVariantyZFeedu(v),
        nakupCenaDph: nakup,
        cena,
        // Náš sklad je prázdný, dokud něco nenaskladníte. Viditelnost řídí zaškrtnutí u produktu.
        skladem: 0,
        zobrazeno: !skryta,
      });
      zalozit('varianty', kod, { ...pole, ...vypocetVariantyDilny(pole) }, { produkt: { tabulka: 'produkty', klice: [p.skupina] } });
    }
  }

  const vypisKodu = (kody) => (kody.length > 5 ? `${kody.slice(0, 5).join(', ')} a dalších ${kody.length - 5}` : kody.join(', '));
  if (bezSlevy.size) {
    const nazvy = [...bezSlevy.keys()];
    plan.upozorneni.push(`Bez partnerské slevy ${nazvy.length} ${nazvy.length === 1 ? 'produkt' : nazvy.length < 5 ? 'produkty' : 'produktů'} (${vypisKodu(nazvy)}): nákupní ceny existujících variant import nezměnil, nové dostaly ceníkovou. Doplňte slevu u produktu.`);
  }
  for (const r of bezCeny.values()) {
    plan.upozorneni.push(`Produkt „${r.nazev}“: nové varianty ${vypisKodu(r.kody)} nemají cenu (žádná varianta se stejnou nákupní cenou), zůstanou skryté. Doplňte prodejní cenu a zaškrtněte Zobrazeno.`);
  }

  for (const r of jinaSkupina.values()) {
    const kody = vypisKodu(r.kody);
    plan.upozorneni.push(`Varianty ${kody} jsou v sortimentu u produktu „${r.nazev}“, ve feedu ve skupině ${r.skupina}. Import vazbu nemění, přesuňte je ručně, jde-li o chybu.`);
  }

  /* Co z feedu zmizelo: nemaže se (SKU může být v objednávce), jen už není u dodavatele. */
  for (const [kod, z] of variantaPodleKodu) {
    if (!textPole(z.pole.sku).startsWith('VH-') || kodyVeFeedu.has(kod)) continue;
    plan.vyrazene.push(kod);
    if (Number(z.pole.skladDodavatele ?? 0) > 0) {
      plan.upravit.push({ tabulka: 'varianty', id: z.id, klic: kod, pole: { skladDodavatele: 0 }, zmeny: [{ pole: 'skladDodavatele', bylo: z.pole.skladDodavatele, bude: 0 }] });
    }
  }
  if (plan.vyrazene.length > Math.max(10, kodyVeFeedu.size * 0.05) && !vyraditJde) {
    plan.blokujici.push(`Z feedu zmizelo ${plan.vyrazene.length} položek, to vypadá na rozbitý feed. Je-li to v pořádku, spusťte import s --vyradit.`);
  }

  /* Vazby po přirozených klíčích → ID (cíl mohl vzniknout v tomtéž plánu). */
  for (const [zaznam, vazbyZaznamu] of vazby) {
    for (const [k, vazba] of Object.entries(vazbyZaznamu)) {
      const cile = vazba.klice.map((klic) => idPodleKlice.get(klicMapy(vazba.tabulka, klic)));
      if (cile.some((id) => !id)) plan.blokujici.push(`${zaznam.tabulka} „${zaznam.klic}“: chybí cíl vazby ${k} (${vazba.klice.join(', ')}).`);
      zaznam.pole[k] = cile.filter(Boolean);
    }
  }
  for (const z of plan.zalozit) {
    z.pole = tvarAirtable(z.tabulka, z.pole);
    if (!VZOR_ID.test(z.id)) plan.blokujici.push(`Nové ID ${z.id} nemá tvar rec…`);
  }
  return plan;
}

/** Provede plán nad kopií tabulek (bez databáze): pro ověření a testy. */
export function provedPlan(tabulky, plan) {
  const po = Object.fromEntries(Object.entries(tabulky).map(([t, zaznamy]) => [t, zaznamy.map((z) => ({ ...z, pole: { ...z.pole } }))]));
  for (const z of plan.zalozit) (po[z.tabulka] ??= []).push({ id: z.id, pole: { ...z.pole } });
  for (const u of plan.upravit) {
    const z = po[u.tabulka].find((x) => x.id === u.id);
    Object.assign(z.pole, u.pole);
  }
  return po;
}

/** Ověření tabulek po zápisu proti plánu. Prázdný seznam = v pořádku. */
export function overVlnaHep(plan, po) {
  const problemy = [];
  const podleId = new Map(Object.values(po).flat().map((z) => [z.id, z]));
  const over = (kde, typTabulky, z, pole) => {
    for (const [k, v] of Object.entries(pole)) {
      const typ = typPole(typTabulky, k);
      const shoda = typ === 'odkaz' ? JSON.stringify(retezce(z.pole[k])) === JSON.stringify(v) : stejnaHodnota(typ, z.pole[k], v);
      if (!shoda) problemy.push(`${kde}: ${k} je „${String(z.pole[k] ?? '')}“, mělo být „${String(v)}“.`);
    }
  };
  for (const n of [...plan.zalozit, ...plan.upravit]) {
    const kde = `${tabulkaSchematu(SCHEMA_DILNA, n.tabulka).nazev} „${n.klic}“`;
    const z = podleId.get(n.id);
    if (!z) { problemy.push(`${kde}: v sortimentu chybí.`); continue; }
    over(kde, n.tabulka, z, n.pole);
  }
  return problemy;
}

/** Počet zápisů plánu (založení a úpravy). */
export const pocetZapisu = (plan) => plan.zalozit.length + plan.upravit.length;

/**
 * Zapíše import Vlna-Hep do sortimentu Dílny v transakci `tx`: zamkne řádek
 * sortiment_eshopu, načte záznamy a naplánuje až po zámku, zapíše, ověří
 * čtením a zvýší verzi. Do přepnutí (zdroj = 'airtable') odmítne: data
 * plní Airtable a zrcadlí je import z Airtable. Vrací plán.
 */
export async function zapisVlnaHep(tx, shopId, katalog, { vyraditJde = false, cenyJdou = false, strop = 300, kdo = null, noveId } = {}) {
  const [s] = await tx`SELECT schema_webu, zdroj FROM sortiment_eshopu WHERE shop_id = ${shopId} FOR UPDATE`;
  if (!s || s.schema_webu !== 'dilna') throw new ChybaImportu('E-shop nevede sortiment Dílny.');
  if (s.zdroj !== 'one-seil') throw new ChybaImportu('Do přepnutí plní sortiment Dílny Airtable (denní import webu Dílny); One SEIL feed jen porovnává.');

  const tabulky = await sortimentPodleTabulekDilny(tx, shopId);
  const plan = naplanujVlnaHep(katalog, tabulky, { vyraditJde, cenyJdou, ...(noveId ? { noveId } : {}) });
  if (plan.blokujici.length) throw new ChybaImportu(`Import nejde pustit: ${plan.blokujici.join(' ')}`);
  if (pocetZapisu(plan) > strop) throw new ChybaImportu(`Plán má ${pocetZapisu(plan)} zápisů a strop je ${strop}.`);

  const poradi = {};
  for (const [t, zaznamy] of Object.entries(tabulky)) poradi[t] = zaznamy.reduce((m, z) => Math.max(m, z.poradi ?? 0), 0);
  // Čas vzniku a poslední změny (v Airtable je vyplňoval sám): jen do zápisu, ověření je nečte.
  const ted = new Date().toISOString();
  const casy = (tabulka, typy) => Object.fromEntries((tabulkaSchematu(SCHEMA_DILNA, tabulka)?.pole ?? [])
    .filter((p) => typy.includes(p.typ)).map((p) => [p.klic, ted]));
  if (plan.zalozit.length) {
    const d = plan.zalozit;
    await tx`
      INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole, poradi)
      SELECT ${shopId}, x.id, x.tabulka, x.pole::jsonb, x.poradi
        FROM unnest(${d.map((z) => z.id)}::text[], ${d.map((z) => z.tabulka)}::text[],
                    ${d.map((z) => JSON.stringify({ ...z.pole, ...casy(z.tabulka, ['vytvoreno', 'zmeneno']) }))}::text[],
                    ${d.map((z) => ++poradi[z.tabulka])}::int[]) AS x(id, tabulka, pole, poradi)`;
  }
  if (plan.upravit.length) {
    const d = plan.upravit;
    await tx`
      UPDATE sortiment_zaznamy AS z SET pole = z.pole || x.pole::jsonb, zmeneno = NOW()
        FROM unnest(${d.map((u) => u.id)}::text[], ${d.map((u) => JSON.stringify({ ...u.pole, ...casy(u.tabulka, ['zmeneno']) }))}::text[]) AS x(id, pole)
       WHERE z.shop_id = ${shopId} AND z.id = x.id`;
  }

  const problemy = overVlnaHep(plan, await sortimentPodleTabulekDilny(tx, shopId));
  if (problemy.length) throw new ChybaImportu(`Ověření po zápisu našlo ${problemy.length} nesrovnalostí: ${problemy.slice(0, 5).join(' ')}`);

  const zmena = pocetZapisu(plan) > 0;
  if (zmena) await tx`UPDATE sortiment_eshopu SET verze = verze + 1, modified_at = NOW() WHERE shop_id = ${shopId}`;
  await tx`
    INSERT INTO sortiment_udalosti (shop_id, druh, text, detail, created_by)
    VALUES (${shopId}, 'import',
            ${`Import Vlna-Hep: založeno ${plan.zalozit.length}, upraveno ${plan.upravit.length}, vyřazeno ${plan.vyrazene.length}`},
            ${tx.json({ zdroj: 'vlnahep', zalozeno: plan.zalozit.length, upraveno: plan.upravit.length, vyrazeno: plan.vyrazene.length, upozorneni: plan.upozorneni.slice(0, 20) })},
            ${kdo})`;
  return plan;
}

/* ── Partnerské slevy z dnešních nákupních cen ─────────────────────────── */

/**
 * Partnerská sleva každého produktu odvozená z nákupních cen variant
 * v sortimentu a ceníku ve feedu: nejčastější sleva v celých % a které
 * varianty na ni nesedí. Jen produkty, kde aspoň jedna varianta má obě ceny.
 * Vrací [{ id, nazev, sleva, stavajici, variant, sedi, nesedi: [{ kod, nakup, cenik, poSleve }] }].
 */
export function odvodSlevy(katalog, tabulky) {
  const cenik = new Map(katalog.flatMap((p) => p.varianty.map((v) => [v.polozka.id, v.polozka.cenaDph])));
  const produkty = new Map((tabulky.produkty ?? []).map((z) => [z.id, z]));
  const podleProduktu = new Map();
  for (const z of tabulky.varianty ?? []) {
    const kod = textPole(z.pole.kodDodavatele);
    const [pid] = retezce(z.pole.produkt);
    const c = cenik.get(kod);
    const nakup = Number(z.pole.nakupCenaDph);
    if (!kod || !pid || !(c > 0) || !(nakup > 0)) continue;
    if (!podleProduktu.has(pid)) podleProduktu.set(pid, []);
    podleProduktu.get(pid).push({ kod, nakup, cenik: c });
  }
  const vysledek = [];
  for (const [pid, rady] of podleProduktu) {
    const pocty = new Map();
    for (const r of rady) {
      const s = Math.round(ciste((1 - r.nakup / r.cenik) * 100));
      pocty.set(s, (pocty.get(s) ?? 0) + 1);
    }
    const [sleva] = [...pocty].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
    const nesedi = rady
      .map((r) => ({ ...r, poSleve: nakupSeSlevou(r.cenik, sleva) }))
      .filter((r) => !sediNaSlevu(r.nakup, r.cenik, sleva));
    const produkt = produkty.get(pid);
    vysledek.push({
      id: pid, nazev: textPole(produkt?.pole.nazev) || pid, sleva, stavajici: slevaProduktu(produkt),
      variant: rady.length, sedi: rady.length - nesedi.length, nesedi,
    });
  }
  return vysledek.sort((a, b) => a.nazev.localeCompare(b.nazev, 'cs'));
}

/** Slevy k zápisu: jen kde sedí všechny varianty, sleva je v rozsahu a člověk ji ještě nevyplnil. */
export const slevyKZapisu = (slevy) => slevy.filter((s) => s.stavajici === undefined && s.nesedi.length === 0 && s.sleva >= 0 && s.sleva < 100);

/**
 * Vyplní partnerské slevy produktů (slevyKZapisu z odvodSlevy). Pole vede jen
 * One SEIL, takže zápis jde i do přepnutí; vyplněnou slevu nepřepíše.
 * Vrací počet vyplněných produktů.
 */
export async function zapisSlevy(tx, shopId, slevy, { kdo = null } = {}) {
  const [s] = await tx`SELECT schema_webu FROM sortiment_eshopu WHERE shop_id = ${shopId} FOR UPDATE`;
  if (!s || s.schema_webu !== 'dilna') throw new ChybaImportu('E-shop nevede sortiment Dílny.');
  const d = slevyKZapisu(slevy);
  if (!d.length) return 0;
  const zapsane = await tx`
    UPDATE sortiment_zaznamy AS z SET pole = z.pole || jsonb_build_object('slevaDodavatele', x.sleva), zmeneno = NOW()
      FROM unnest(${d.map((x) => x.id)}::text[], ${d.map((x) => x.sleva)}::float8[]) AS x(id, sleva)
     WHERE z.shop_id = ${shopId} AND z.id = x.id AND z.tabulka = 'produkty' AND NOT (z.pole ? 'slevaDodavatele')
    RETURNING z.id`;
  if (zapsane.length) {
    await tx`UPDATE sortiment_eshopu SET verze = verze + 1, modified_at = NOW() WHERE shop_id = ${shopId}`;
    const rozlozeni = {};
    for (const x of d) rozlozeni[x.sleva] = (rozlozeni[x.sleva] ?? 0) + 1;
    await tx`
      INSERT INTO sortiment_udalosti (shop_id, druh, text, detail, created_by)
      VALUES (${shopId}, 'uprava', ${`Partnerské slevy z ceníku Vlna-Hep: vyplněno ${zapsane.length} produktů`},
              ${tx.json({ zdroj: 'vlnahep-slevy', vyplneno: zapsane.length, rozlozeni })}, ${kdo})`;
  }
  return zapsane.length;
}

/** Záznamy sortimentu Dílny po tabulkách: { <klíč>: [{ id, pole, poradi }] }. */
export async function sortimentPodleTabulekDilny(db, shopId) {
  const tabulky = Object.fromEntries(SCHEMA_DILNA.tabulky.map((t) => [t.klic, []]));
  const radky = await db`SELECT id, tabulka, pole, poradi FROM sortiment_zaznamy WHERE shop_id = ${shopId} ORDER BY tabulka, poradi, id`;
  for (const r of radky) tabulky[r.tabulka]?.push({ id: r.id, pole: r.pole, poradi: r.poradi });
  return tabulky;
}
