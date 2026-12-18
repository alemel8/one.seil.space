/**
 * Správa sortimentu e-shopů v One SEIL (etapa P3 vypnutí Airtable):
 * Obchod → Katalog pro Dílnu a Toneráček (src/routes/obchod-sortiment.js).
 *
 *  - Co jde u pole upravit, říká procNeupravit(): systémová a vypočtená pole
 *    ne (kromě ruční ceny Toneráčku), SKU a pole „neměnit“ ne (při založení
 *    záznamu ta povinná ano). Do přepnutí (zdroj 'airtable') jen pole, která
 *    vede jen One SEIL: ostatní by další import z Airtable přepsal.
 *  - Vazba s protějškem v druhé tabulce (Toneráček: produkt ↔ multipack,
 *    produkt ↔ tiskárna) se po přepnutí mění na obou stranách naráz, jako
 *    v Airtable: přidaný záznam se připíše na konec protějšku, odebraný z něj
 *    zmizí (upravyProtejsku).
 *  - Zakládat záznamy jde až po přepnutí (zalozZaznam): do té doby by je
 *    import z Airtable smazal. Nové ID má tvar rec… jako z Airtable.
 *  - Napojení webu (nastavSortiment, jen správce): API pro web zapnout
 *    a vypnout, zdroj pravdy přepnout na One SEIL a vrátit na Airtable.
 *  - Hodnoty se ukládají v podobě REST API Airtable, jak je čtou weby:
 *    prázdné pole chybí, zaškrtnuté je true, vazby jsou pole ID, volby text.
 *  - Každý zápis je jedna transakce: zámek řádku sortiment_eshopu (stejně
 *    jako importy), kontrola souběhu u úpravy záznamu, přepočet vypočtených
 *    polí celého sortimentu (src/sortiment-vypocty.js), verze + 1 (ETag
 *    webu) a událost do historie každého změněného záznamu.
 */

import crypto from 'node:crypto';
import { limityTransakce } from './katalog.js';
import { VZOR_ID, VZOR_SKU, schemaWebu, tabulkaSchematu } from './sortiment.js';
import { poleSkladu, procNeniSklad } from './sortiment-sklad.js';
import { prepocetDilny, prepocetToneracku, vypoctiDilnu, vypoctiToneracek } from './sortiment-vypocty.js';
import { jeVerejneId } from './verejne-id.js';

/** Přepočet vypočtených polí po změně vstupů, podle schématu webu. */
const PREPOCTY = Object.freeze({ dilna: prepocetDilny, toneracek: prepocetToneracku });
/** Výpočet vzorců bez ohledu na ruční hodnoty (zrušená ruční cena se vrací ke vzorci). */
const VYPOCTI = Object.freeze({ dilna: vypoctiDilnu, toneracek: vypoctiToneracek });

/** Vypočtená pole, která smí přepsat člověk: ruční cena má přednost (rozhodnutí majitele 10. 12. 2026). */
const RUCNI_VYPOCTY = Object.freeze({ toneracek: { produkty: ['price'], multipacky: ['price'] } });

/** Vazbu jde vybrat ze seznamu, jen když cílová tabulka nemá víc záznamů (varianty Dílny ~2 500 ano). */
export const MAX_VOLEB_VAZBY = 3000;
/** Vazba na víc záznamů se zaškrtává; víc možností by stránku zahltilo. */
export const MAX_ZASKRTNUTI_VAZBY = 40;
/** Nejvýš tolik záznamů v jedné hromadné akci (stránka seznamu má nejvýš 100). */
export const MAX_HROMADNE = 500;
export const MAX_TEXTU = 1000;
export const MAX_DLOUHEHO_TEXTU = 20000;
const MAX_URL = 2000;
/** Hodnoty v historii se zkracují, dlouhý popis by událost nafoukl. */
const MAX_HODNOTY_V_HISTORII = 300;

const SYSTEMOVE = new Set(['vytvoreno', 'zmeneno']);

/** Důvod, který platí pro všechna pole z Airtable; stránka ho říká jednou nahoře. */
export const PROC_AIRTABLE = 'Do přepnutí na One SEIL se upravuje v Airtable.';
export const PROC_SKLAD = 'Počítá sklad One SEIL: inventura, příjem z faktur dodavatele, výdejky a nevyfakturované objednávky (Obchod → Sklad).';

/** Pole interního skladu, které po přepnutí počítá sklad One SEIL (src/sortiment-sklad.js). */
export const jePoleSkladu = (schema, tabulka, pole) =>
  poleSkladu(schema)?.tabulka === tabulka.klic && poleSkladu(schema)?.pole === pole.klic;

/**
 * Protějšek vazby v cílové tabulce: { tabulka, pole } (definice schématu),
 * { nejasny: true }, když cílová tabulka odkazuje zpátky víc poli, jinak
 * null (vazba bez protějšku, třeba nadřazená kategorie na tutéž tabulku).
 * Vypočtená vazba (multipacky.printerLinks) protějšek není, počítá se sama.
 */
export function protejsekVazby(schema, tabulka, pole) {
  if (pole.typ !== 'odkaz') return null;
  const cil = tabulkaSchematu(schema, pole.tabulka);
  if (!cil) return null;
  const zpet = cil.pole.filter((p) => p.typ === 'odkaz' && p.tabulka === tabulka.klic && !(cil.klic === tabulka.klic && p.klic === pole.klic));
  if (zpet.length > 1) return { nejasny: true };
  return zpet.length ? { tabulka: cil, pole: zpet[0] } : null;
}

/** Pole „neměnit“: odkazuje se na ně web, objednávky nebo import. */
const jeNemenne = (pole) => pole.klic === 'sku' || /neměnit/i.test(pole.popis ?? '');

/**
 * Proč pole nejde v One SEIL upravit, nebo null. `tabulka` a `pole` jsou
 * definice ze schématu, `zdroj` sortimentu e-shopu ('airtable' | 'one-seil').
 * `novy`: zakládá se záznam, neměnné pole, které je povinné (SKU, adresa),
 * se vyplní teď poprvé.
 */
export function procNeupravit(schema, tabulka, pole, zdroj, { novy = false } = {}) {
  if (SYSTEMOVE.has(pole.typ)) return 'Vyplňuje systém.';
  if (pole.typ === 'vypocet' && !RUCNI_VYPOCTY[schema.nazev]?.[tabulka.klic]?.includes(pole.klic)) return 'Počítá se samo.';
  if (zdroj === 'one-seil' && jePoleSkladu(schema, tabulka, pole)) return PROC_SKLAD;
  if (jeNemenne(pole) && !(novy && pole.povinne)) return 'Neměnit: odkazuje se na ně web, objednávky a vyhledávače.';
  if (pole.typ === 'odkaz') {
    if (!tabulkaSchematu(schema, pole.tabulka)) return 'Neznámá tabulka vazby.';
    if (protejsekVazby(schema, tabulka, pole)?.nejasny) return 'Vazba má v cílové tabulce víc protějšků, One SEIL ji neumí upravit.';
  }
  if (zdroj !== 'one-seil' && pole.airtable) return PROC_AIRTABLE;
  return null;
}

/** Pole tabulky, která jdou upravit (s `novy` při založení záznamu). */
export const upravitelnaPole = (schema, tabulka, zdroj, moznosti) =>
  tabulka.pole.filter((p) => procNeupravit(schema, tabulka, p, zdroj, moznosti) === null);

/** Klíč pole, které záznam pojmenovává (název, jinak první pole). */
export function klicTitulku(tabulka) {
  return ['nazev', 'name', 'oznaceni'].find((k) => tabulka.pole.some((p) => p.klic === k)) ?? tabulka.pole[0]?.klic;
}

const jakoText = (v) => (v === undefined || v === null ? '' : Array.isArray(v) ? v.join(', ') : String(v));

/** Název záznamu pro seznamy a odkazy: titulek, jinak SKU, jinak ID. */
export function titulekZaznamu(tabulka, zaznam) {
  const t = jakoText(zaznam.pole?.[klicTitulku(tabulka)]).trim();
  return t || jakoText(zaznam.pole?.sku).trim() || zaznam.id;
}

/** Sloupce seznamu podle tabulky (titulek a zobrazení mají vlastní sloupec). */
const SLOUPCE = Object.freeze({
  dilna: {
    znacky: ['slug', 'zeme'],
    materialy: ['slug', 'poradi'],
    kategorie: ['slug', 'nadrazena', 'poradi'],
    produkty: ['znacka', 'typ', 'zakladniCena', 'slevaDodavatele'],
    varianty: ['sku', 'produkt', 'cena', 'skladem', 'skladDodavatele'],
    balicky: ['sku', 'uroven', 'cena'],
    polozkyBalicku: ['balicek', 'varianta', 'mnozstvi'],
  },
  toneracek: {
    produkty: ['sku', 'manufacturer', 'price', 'stock'],
    multipacky: ['sku', 'manufacturer', 'price', 'stock'],
    tiskarny: ['brand', 'model'],
  },
});

export function sloupceTabulky(schema, tabulka) {
  const titulek = klicTitulku(tabulka);
  const klice = SLOUPCE[schema.nazev]?.[tabulka.klic]
    ?? tabulka.pole.filter((p) => p.klic !== titulek && p.klic !== 'zobrazeno' && !SYSTEMOVE.has(p.typ)).slice(0, 3).map((p) => p.klic);
  return klice.map((k) => tabulka.pole.find((p) => p.klic === k)).filter(Boolean);
}

/** Pole, ve kterých hledá seznam: titulek a krátké texty (SKU, adresa, kódy). */
export const poleHledani = (tabulka) => [...new Set([klicTitulku(tabulka), ...tabulka.pole.filter((p) => p.typ === 'text').map((p) => p.klic)])];

/** Tabulka má zaškrtávací „Zobrazeno na webu“ (hromadné zobrazení a skrytí, filtr). */
export const maZobrazeni = (tabulka) => tabulka.pole.some((p) => p.klic === 'zobrazeno' && p.typ === 'zaskrtavaci');

/* ── Hodnoty z formuláře ─────────────────────────────────────────────── */

const ZASKRTNUTO = new Set(['1', 'on', 'true']);
const seznam = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]).map((x) => String(x));
const jedna = (v) => (Array.isArray(v) ? String(v[v.length - 1] ?? '') : v === undefined || v === null ? '' : String(v));

/** Číslo z formuláře: mezery a nezlomitelné mezery pryč, desetinná čárka i tečka. */
export function cisloZFormulare(text) {
  const s = text.replace(/[\s  ]/g, '').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return NaN;
  return Number(s);
}

function platneDatum(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Hodnota pole z formuláře v podobě Airtable. `vstup` je hodnota z těla
 * (u více voleb a vazeb může být pole), `puvodni` dnešní hodnota záznamu
 * (volba mimo nabídku, kterou záznam už má, zůstane platná), `existuje`
 * (tabulka, id) → boolean pro vazby. Vrací { hodnota } (undefined = pole
 * smazat), nebo { chyba: kód }.
 */
export function hodnotaZFormulare(pole, vstup, { puvodni, existuje = () => false } = {}) {
  const prazdne = (h) => (h === undefined && pole.povinne && pole.typ !== 'zaskrtavaci' ? { chyba: 'povinne' } : { hodnota: h });
  switch (pole.typ) {
    case 'text': {
      const s = jedna(vstup).replace(/[\r\n]+/g, ' ').trim();
      if (s.length > MAX_TEXTU) return { chyba: 'dlouhe' };
      return prazdne(s || undefined);
    }
    case 'dlouhyText': {
      const s = jedna(vstup).replace(/\r\n?/g, '\n').trim();
      if (s.length > MAX_DLOUHEHO_TEXTU) return { chyba: 'dlouhe' };
      return prazdne(s || undefined);
    }
    case 'cislo':
    case 'cena':
    case 'vypocet': {
      const s = jedna(vstup).trim();
      if (!s) return prazdne(undefined);
      const n = cisloZFormulare(s);
      if (!Number.isFinite(n) || Math.abs(n) > 1e9) return { chyba: 'cislo' };
      if (pole.typ !== 'cislo' && n < 0) return { chyba: 'cislo' };
      const mista = pole.desetinnych ?? 2;
      return { hodnota: Math.round(n * 10 ** mista) / 10 ** mista };
    }
    case 'url': {
      const s = jedna(vstup).trim();
      if (!s) return prazdne(undefined);
      if (s.length > MAX_URL || !/^https?:\/\/\S+$/i.test(s)) return { chyba: 'url' };
      try { new URL(s); } catch { return { chyba: 'url' }; }
      return { hodnota: s };
    }
    case 'zaskrtavaci':
      return { hodnota: ZASKRTNUTO.has(jedna(vstup)) ? true : undefined };
    case 'volba': {
      const s = jedna(vstup).trim();
      if (!s) return prazdne(undefined);
      if (!(pole.volby ?? []).includes(s) && s !== puvodni) return { chyba: 'volba' };
      return { hodnota: s };
    }
    case 'viceVoleb': {
      const povolene = new Set([...(pole.volby ?? []), ...seznam(puvodni)]);
      const vybrane = new Set(seznam(vstup).map((s) => s.trim()).filter(Boolean));
      if ([...vybrane].some((s) => !povolene.has(s))) return { chyba: 'volba' };
      // Pořadí podle nabídky, volby mimo ni (už uložené) na konec.
      const poradi = [...(pole.volby ?? []), ...seznam(puvodni)];
      const h = [...new Set(poradi.filter((s) => vybrane.has(s)))];
      return prazdne(h.length ? h : undefined);
    }
    case 'datum': {
      const s = jedna(vstup).trim();
      if (!s) return prazdne(undefined);
      if (!platneDatum(s)) return { chyba: 'datum' };
      return { hodnota: s };
    }
    case 'odkaz': {
      const ids = [...new Set(seznam(vstup).map((s) => s.trim()).filter(Boolean))];
      if (pole.jeden && ids.length > 1) return { chyba: 'vazba' };
      if (ids.some((id) => !VZOR_ID.test(id) || !existuje(pole.tabulka, id))) return { chyba: 'vazba' };
      return prazdne(ids.length ? ids : undefined);
    }
    default:
      return { chyba: 'typ' };
  }
}

/**
 * Číslo z formuláře proti uloženému na tolik desetinných míst, kolik
 * formulář ukládá: cena 134,982 nebo 4872,960000000001 ze vzorce se
 * uložením jiného pole nezmění na 134,98 a nestane se tak ruční.
 */
export function stejneNaMista(pole, ulozene, zFormulare) {
  if (!['cislo', 'cena', 'vypocet'].includes(pole.typ) || typeof ulozene !== 'number' || typeof zFormulare !== 'number') return false;
  const m = 10 ** (pole.desetinnych ?? 2);
  return Math.abs(Math.round(ulozene * m) / m - zFormulare) < 1e-9;
}

/** Shoda dvou hodnot v podobě Airtable (čísla s tolerancí plovoucí čárky). */
export function stejnaHodnota(a, b) {
  const prazdna = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) || v === false;
  if (prazdna(a) || prazdna(b)) return prazdna(a) && prazdna(b);
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-9;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => String(x) === String(b[i]));
  return String(a) === String(b);
}

/* ── Zápis ───────────────────────────────────────────────────────────── */

/** Nejvýš tak velké pole záznamu (stejná mez hlídá tabulka v databázi). */
const MAX_POLE_JSON = 100000;

async function nactiTabulky(tx, shopId, schema) {
  const tabulky = Object.fromEntries(schema.tabulky.map((t) => [t.klic, []]));
  const radky = await tx`SELECT id, tabulka, pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} ORDER BY tabulka, poradi, id`;
  for (const r of radky) tabulky[r.tabulka]?.push({ id: r.id, pole: r.pole });
  return tabulky;
}

/**
 * Úpravy a nové záznamy s přepočtem vypočtených polí celého sortimentu.
 * `upravy`: Map id → { tabulka, pole (nové celé pole), zmeny, rucne (klíče,
 * které člověk upravil a přepočet je nepřepíše), vypocitat (vypočtená pole,
 * u kterých člověk ruční hodnotu smazal: znovu podle vzorce), text (vlastní
 * text události) }; vše kromě tabulka, pole a zmeny nepovinné. `nove`: [{ id, tabulka, pole, zmeny, rucne,
 * poradi }] se záznamy, které v `tabulky` ještě nejsou. Vrací záznamy
 * k zápisu [{ id, tabulka, pole, zmeny, primo, novy, poradi, text }],
 * primo = upravil je člověk (i přes protějšek vazby), novy = založit.
 */
export function sPrepoctem(schema, tabulky, upravy, nove = []) {
  const po = Object.fromEntries(Object.entries(tabulky).map(([t, zaznamy]) => [
    t, zaznamy.map((z) => (upravy.has(z.id) ? { id: z.id, pole: upravy.get(z.id).pole } : z)),
  ]));
  for (const n of nove) (po[n.tabulka] ??= []).push({ id: n.id, pole: n.pole });
  const prepocet = PREPOCTY[schema.nazev];
  const prepoctene = new Map((prepocet ? prepocet(tabulky, po) : []).map((x) => [x.id, x]));
  const prime = new Map([...upravy, ...nove.map((n) => [n.id, { ...n, novy: true }])]);
  let vzorce = null;
  const vysledek = [];
  for (const [id, u] of prime) {
    const pole = { ...u.pole };
    const zmeny = [...u.zmeny];
    for (const z of prepoctene.get(id)?.zmeny ?? []) {
      if (u.rucne?.includes(z.pole)) continue;
      if (z.bude === undefined) delete pole[z.pole];
      else pole[z.pole] = z.bude;
      zmeny.push({ ...z, vypocet: true });
    }
    // Zrušená ruční hodnota (prázdné pole ceny): zpátky podle vzorce.
    for (const k of u.vypocitat ?? []) {
      vzorce ??= VYPOCTI[schema.nazev]?.(po) ?? new Map();
      const v = vzorce.get(id)?.[k];
      if (v === undefined) delete pole[k];
      else pole[k] = v;
      const i = zmeny.findIndex((x) => x.pole === k);
      if (i >= 0) zmeny[i] = { ...zmeny[i], bude: v };
    }
    const zaznam = { id, tabulka: u.tabulka, pole, zmeny, primo: true };
    if (u.novy) Object.assign(zaznam, { novy: true, poradi: u.poradi ?? 0 });
    if (u.text) zaznam.text = u.text;
    vysledek.push(zaznam);
  }
  for (const p of prepoctene.values()) {
    if (prime.has(p.id)) continue;
    vysledek.push({ id: p.id, tabulka: p.tabulka, pole: p.pole, zmeny: p.zmeny.map((z) => ({ ...z, vypocet: true })), primo: false });
  }
  return vysledek;
}

const doHistorie = (v) => (typeof v === 'string' && v.length > MAX_HODNOTY_V_HISTORII ? `${v.slice(0, MAX_HODNOTY_V_HISTORII)}…` : v ?? null);

/**
 * Zapíše záznamy (nové vloží, ostatní přepíše), zvýší verzi sortimentu
 * a každému záznamu přidá událost: založení, úpravu, nebo přepočet.
 */
async function zapis(tx, shopId, schema, zaznamy, { kdo, text }) {
  if (!zaznamy.length) return;
  const nove = zaznamy.filter((z) => z.novy);
  const zmenene = zaznamy.filter((z) => !z.novy);
  if (nove.length) {
    await tx`
      INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole, poradi)
      SELECT ${shopId}, x.id, x.tabulka, x.pole, x.poradi
        FROM jsonb_to_recordset(${tx.json(nove.map((z) => ({ id: z.id, tabulka: z.tabulka, pole: z.pole, poradi: z.poradi })))})
             AS x(id text, tabulka text, pole jsonb, poradi int)`;
  }
  if (zmenene.length) {
    await tx`
      UPDATE sortiment_zaznamy AS z SET pole = x.pole, zmeneno = NOW()
        FROM jsonb_to_recordset(${tx.json(zmenene.map((z) => ({ id: z.id, pole: z.pole })))}) AS x(id text, pole jsonb)
       WHERE z.shop_id = ${shopId} AND z.id = x.id`;
  }
  await tx`UPDATE sortiment_eshopu SET verze = verze + 1, modified_at = NOW() WHERE shop_id = ${shopId}`;
  const udalosti = zaznamy.map((z) => {
    if (z.novy) {
      return {
        zaznam_id: z.id, druh: 'zalozeni', text: 'Založeno v One SEIL',
        detail: { zdroj: 'sprava', pole: Object.fromEntries(Object.entries(z.pole).map(([k, v]) => [k, doHistorie(v)])) },
      };
    }
    const tabulka = tabulkaSchematu(schema, z.tabulka);
    const nazvy = [...new Set(z.zmeny.map((x) => tabulka?.pole.find((p) => p.klic === x.pole)?.nazev ?? x.pole))].join(', ');
    return {
      zaznam_id: z.id, druh: 'uprava',
      text: `${z.text ?? (z.primo ? text : 'Přepočet')}: ${nazvy}`.slice(0, 500),
      detail: { zdroj: 'sprava', zmeny: z.zmeny.map((x) => ({ pole: x.pole, bylo: doHistorie(x.bylo), bude: doHistorie(x.bude), ...(x.vypocet ? { vypocet: true } : {}) })) },
    };
  });
  await tx`
    INSERT INTO sortiment_udalosti (shop_id, zaznam_id, druh, text, detail, created_by)
    SELECT ${shopId}, x.zaznam_id, x.druh, x.text, x.detail, ${kdo}
      FROM jsonb_to_recordset(${tx.json(udalosti)}) AS x(zaznam_id text, druh text, text text, detail jsonb)`;
}

/** „Poslední změna“ záznamu, kterou do přepnutí vyplňoval Airtable sám. */
function oznacZmenu(tabulka, pole, ted) {
  for (const p of tabulka.pole) if (p.typ === 'zmeneno') pole[p.klic] = ted;
}

const idsVazby = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/**
 * Protějšky po změně vazeb záznamu `zaznamId` (Airtable mění obě strany
 * naráz): cílový záznam nově přidaný do vazby dostane zaznamId na konec
 * svého protějšku, odebraný ho ztratí. `pred` je pole záznamu před změnou
 * ({} u nového), `po` po ní, `tabulky` dnešní stav sortimentu. Vrací Map
 * id → { tabulka, pole, zmeny, rucne: [] } jen s cílovými záznamy, které
 * se opravdu mění.
 */
export function upravyProtejsku(schema, tabulka, zaznamId, pred, po, tabulky, ted = new Date().toISOString()) {
  const upravy = new Map();
  for (const p of tabulka.pole) {
    const prot = protejsekVazby(schema, tabulka, p);
    if (!prot || prot.nejasny) continue;
    const bylo = new Set(idsVazby(pred[p.klic]));
    const bude = new Set(idsVazby(po[p.klic]));
    const zmenene = [
      ...[...bude].filter((id) => !bylo.has(id)).map((id) => [id, true]),
      ...[...bylo].filter((id) => !bude.has(id)).map((id) => [id, false]),
    ];
    if (!zmenene.length) continue;
    const podleId = new Map((tabulky[prot.tabulka.klic] ?? []).map((z) => [z.id, z]));
    for (const [id, pridat] of zmenene) {
      const cil = upravy.get(id) ?? (podleId.has(id) ? { tabulka: prot.tabulka.klic, pole: { ...podleId.get(id).pole }, zmeny: [], rucne: [] } : null);
      if (!cil) continue;
      const dosud = idsVazby(cil.pole[prot.pole.klic]);
      const nove = pridat ? (dosud.includes(zaznamId) ? dosud : [...dosud, zaznamId]) : dosud.filter((x) => x !== zaznamId);
      if (nove.length === dosud.length && nove.every((x, i) => x === dosud[i])) continue;
      if (nove.length) cil.pole[prot.pole.klic] = nove;
      else delete cil.pole[prot.pole.klic];
      cil.zmeny.push({ pole: prot.pole.klic, bylo: dosud.length ? dosud : undefined, bude: nove.length ? nove : undefined });
      oznacZmenu(prot.tabulka, cil.pole, ted);
      upravy.set(id, cil);
    }
  }
  return upravy;
}

/** Text události u protějšku: odkud se vazba změnila. */
const textProtejsku = (tabulka, id, pole) => `Změna vazby u „${titulekZaznamu(tabulka, { id, pole }).slice(0, 120)}“ (${tabulka.nazev})`;

/**
 * Záznam cílové tabulky podle textu z pole „Přidat“ u vazby: ID rec…, SKU
 * (velikost písmen nerozhoduje), nebo přesný název. Vrací { id }, nebo
 * { chyba: 'vazba-nenalezena' | 'vazba-nejednoznacna' }.
 */
export async function najdiZaznam(sql, shopId, schema, tabulkaKlic, text) {
  const tabulka = tabulkaSchematu(schema, tabulkaKlic);
  const hledany = String(text ?? '').trim().slice(0, 300);
  if (!tabulka || !hledany) return { chyba: 'vazba-nenalezena' };
  const kroky = [];
  if (VZOR_ID.test(hledany)) kroky.push(sql`id = ${hledany}`);
  if (tabulka.pole.some((p) => p.klic === 'sku')) kroky.push(sql`pole ? 'sku' AND upper(btrim(pole->>'sku')) = upper(${hledany})`);
  kroky.push(sql`lower(btrim(pole->>${klicTitulku(tabulka)})) = lower(${hledany})`);
  for (const podminka of kroky) {
    const radky = await sql`
      SELECT id FROM sortiment_zaznamy
       WHERE shop_id = ${shopId} AND tabulka = ${tabulka.klic} AND ${podminka}
       ORDER BY poradi, id LIMIT 2`;
    if (radky.length === 1) return { id: radky[0].id };
    if (radky.length > 1) return { chyba: 'vazba-nejednoznacna' };
  }
  return { chyba: 'vazba-nenalezena' };
}

/**
 * Hodnoty polí `upravit` z těla formuláře proti `puvodni` (pole záznamu,
 * u nového {}). Vazba může mít navíc `pridat_<klíč>`: ID, SKU nebo přesný
 * název záznamu cílové tabulky (najdiZaznam), který se připíše na konec;
 * jednoduchou vazbu nahradí. Vrací { pole, zmeny } nebo { chyba, pole: klíč }.
 */
async function poleZFormulare(tx, shopId, schema, tabulka, upravit, telo, puvodni) {
  const vstupy = Object.fromEntries(upravit.map((p) => [p.klic, telo[`p_${p.klic}`]]));
  for (const p of upravit) {
    if (p.typ !== 'odkaz') continue;
    const text = jedna(telo[`pridat_${p.klic}`]).trim();
    if (!text) continue;
    const nalez = await najdiZaznam(tx, shopId, schema, p.tabulka, text);
    if (nalez.chyba) return { chyba: nalez.chyba, pole: p.klic };
    vstupy[p.klic] = p.jeden ? [nalez.id] : [...seznam(vstupy[p.klic]), nalez.id];
  }

  // Vazby: existence cílových záznamů jedním dotazem.
  const hledane = [...new Set(upravit.filter((p) => p.typ === 'odkaz').flatMap((p) => seznam(vstupy[p.klic]).filter((id) => VZOR_ID.test(id))))];
  const nalezene = hledane.length
    ? new Set((await tx`SELECT tabulka, id FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ANY(${hledane})`).map((r) => `${r.tabulka}:${r.id}`))
    : new Set();
  const existuje = (t, id) => nalezene.has(`${t}:${id}`);

  const pole = { ...puvodni };
  const zmeny = [];
  for (const p of upravit) {
    const v = hodnotaZFormulare(p, vstupy[p.klic], { puvodni: puvodni[p.klic], existuje });
    if (v.chyba) return { chyba: v.chyba, pole: p.klic };
    if (stejnaHodnota(puvodni[p.klic], v.hodnota) || stejneNaMista(p, puvodni[p.klic], v.hodnota)) continue;
    if (v.hodnota === undefined) delete pole[p.klic];
    else pole[p.klic] = v.hodnota;
    zmeny.push({ pole: p.klic, bylo: puvodni[p.klic], bude: v.hodnota });
  }
  // Skupiny „aspoň jedno z“ (položka balíčku: varianta, nebo produkt), jen když se některé z nich upravuje.
  for (const skupina of tabulka.jednoZ ?? []) {
    const upravovane = skupina.filter((k) => upravit.some((p) => p.klic === k));
    if (upravovane.length && skupina.every((k) => !seznam(pole[k]).length)) return { chyba: 'jedno-z', pole: upravovane[0] };
  }
  return { pole, zmeny };
}

/**
 * Co z úprav člověka přepočet nepřepíše (rucne) a co se má spočítat znovu
 * (vypocitat): smazaná ruční cena se vrací ke vzorci, ne k prázdnému poli.
 */
function rucneAVypocitat(schema, tabulka, zmeny) {
  const rucniVypocty = RUCNI_VYPOCTY[schema.nazev]?.[tabulka.klic] ?? [];
  const vypocitat = zmeny.filter((x) => x.bude === undefined && rucniVypocty.includes(x.pole)).map((x) => x.pole);
  return { rucne: zmeny.map((x) => x.pole).filter((k) => !vypocitat.includes(k)), vypocitat };
}

/**
 * Uloží úpravu záznamu z formuláře detailu. `telo`: { pole: klíče polí
 * formuláře, p_<klíč>: hodnota, pridat_<klíč>: záznam k přidání do vazby,
 * verze: zmeneno záznamu, se kterým formulář přišel }. Klíče, které nejde
 * upravit, se ignorují. Vrací { ok, zmeny, prepocteno, protejsku } nebo
 * { chyba, pole } (kód a klíč pole s chybou).
 */
export async function ulozZaznam(tx, shopId, zaznamId, telo, { kdo = null } = {}) {
  await limityTransakce(tx);
  const [s] = await tx`SELECT schema_webu, zdroj FROM sortiment_eshopu WHERE shop_id = ${shopId} FOR UPDATE`;
  if (!s) return { chyba: 'eshop' };
  const [z] = await tx`
    SELECT id, tabulka, pole, zmeneno::text AS verze FROM sortiment_zaznamy
     WHERE shop_id = ${shopId} AND id = ${zaznamId} FOR UPDATE`;
  if (!z) return { chyba: 'nenalezeno' };
  if (jedna(telo.verze) !== z.verze) return { chyba: 'soubeh' };
  const schema = schemaWebu(s.schema_webu);
  const tabulka = tabulkaSchematu(schema, z.tabulka);
  if (!tabulka) return { chyba: 'nenalezeno' };

  const klice = new Set(seznam(telo.pole));
  const upravit = upravitelnaPole(schema, tabulka, s.zdroj).filter((p) => klice.has(p.klic));
  const vstup = await poleZFormulare(tx, shopId, schema, tabulka, upravit, telo, z.pole);
  if (vstup.chyba) return vstup;
  const { pole, zmeny } = vstup;
  if (!zmeny.length) return { ok: true, zmeny: [], prepocteno: 0, protejsku: 0 };
  const ted = new Date().toISOString();
  if (s.zdroj === 'one-seil') oznacZmenu(tabulka, pole, ted);
  if (JSON.stringify(pole).length > MAX_POLE_JSON) return { chyba: 'dlouhe' };

  const tabulky = await nactiTabulky(tx, shopId, schema);
  const upravy = new Map([[z.id, { tabulka: z.tabulka, pole, zmeny, ...rucneAVypocitat(schema, tabulka, zmeny) }]]);
  const protejsky = upravyProtejsku(schema, tabulka, z.id, z.pole, pole, tabulky, ted);
  for (const [id, u] of protejsky) upravy.set(id, { ...u, text: textProtejsku(tabulka, z.id, pole) });
  const zaznamy = sPrepoctem(schema, tabulky, upravy);
  await zapis(tx, shopId, schema, zaznamy, { kdo, text: 'Úprava' });
  return {
    ok: true,
    zmeny: zaznamy.find((x) => x.id === z.id)?.zmeny ?? zmeny,
    prepocteno: zaznamy.length - 1 - protejsky.size,
    protejsku: protejsky.size,
  };
}

/** Adresa (slug) nového záznamu: malá písmena bez diakritiky, číslice a pomlčky. */
export const VZOR_SLUGU = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ZNAKY_ID = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Nové ID záznamu ve tvaru z Airtable: rec + 14 znaků (bajty nad 247 se zahodí, ať jsou znaky rovnoměrné). */
export function noveIdZaznamu() {
  let id = 'rec';
  while (id.length < 17) {
    for (const b of crypto.randomBytes(16)) if (b < 248 && id.length < 17) id += ZNAKY_ID[b % 62];
  }
  return id;
}

/**
 * Založí záznam tabulky z formuláře (jen po přepnutí na One SEIL: do té
 * doby by ho další import z Airtable smazal). Bere všechna pole, která jdou
 * při založení vyplnit; chybějící v těle = prázdné. SKU se uloží velkými
 * písmeny a musí být volné v celém sortimentu (web hledá podle SKU napříč
 * tabulkami), adresa (slug) volná v tabulce. Vazby s protějškem se zapíšou
 * i na druhou stranu, vypočtená pole se dopočtou. Vrací { ok, id, protejsku,
 * prepocteno } nebo { chyba, pole }.
 */
export async function zalozZaznam(tx, shopId, tabulkaKlic, telo, { kdo = null } = {}) {
  await limityTransakce(tx);
  const [s] = await tx`SELECT schema_webu, zdroj FROM sortiment_eshopu WHERE shop_id = ${shopId} FOR UPDATE`;
  if (!s) return { chyba: 'eshop' };
  if (s.zdroj !== 'one-seil') return { chyba: 'airtable-zalozeni' };
  const schema = schemaWebu(s.schema_webu);
  const tabulka = tabulkaSchematu(schema, tabulkaKlic);
  if (!tabulka) return { chyba: 'tabulka' };

  const upravit = upravitelnaPole(schema, tabulka, s.zdroj, { novy: true });
  const vstup = await poleZFormulare(tx, shopId, schema, tabulka, upravit, { ...telo, p_sku: jedna(telo.p_sku).trim().toUpperCase() }, {});
  if (vstup.chyba) return vstup;
  const { pole, zmeny } = vstup;

  if (upravit.some((p) => p.klic === 'sku') && typeof pole.sku === 'string') {
    if (!VZOR_SKU.test(pole.sku)) return { chyba: 'sku-tvar', pole: 'sku' };
    const obsazeno = await tx`SELECT 1 FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND pole ? 'sku' AND upper(btrim(pole->>'sku')) = ${pole.sku} LIMIT 1`;
    if (obsazeno.length) return { chyba: 'sku-obsazene', pole: 'sku' };
  }
  if (upravit.some((p) => p.klic === 'slug') && typeof pole.slug === 'string') {
    if (!VZOR_SLUGU.test(pole.slug)) return { chyba: 'slug-tvar', pole: 'slug' };
    const obsazeno = await tx`SELECT 1 FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND tabulka = ${tabulka.klic} AND lower(btrim(pole->>'slug')) = ${pole.slug} LIMIT 1`;
    if (obsazeno.length) return { chyba: 'slug-obsazene', pole: 'slug' };
  }
  const ted = new Date().toISOString();
  for (const p of tabulka.pole) if (SYSTEMOVE.has(p.typ)) pole[p.klic] = ted;

  let id = noveIdZaznamu();
  for (let i = 0; i < 5 && (await tx`SELECT 1 FROM sortiment_zaznamy WHERE id = ${id}`).length; i++) id = noveIdZaznamu();
  const [{ poradi }] = await tx`SELECT COALESCE(max(poradi), 0) + 1 AS poradi FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND tabulka = ${tabulka.klic}`;

  const tabulky = await nactiTabulky(tx, shopId, schema);
  const protejsky = upravyProtejsku(schema, tabulka, id, {}, pole, tabulky, ted);
  const upravy = new Map([...protejsky].map(([pid, u]) => [pid, { ...u, text: textProtejsku(tabulka, id, pole) }]));
  const zaznamy = sPrepoctem(schema, tabulky, upravy, [{ id, tabulka: tabulka.klic, pole, zmeny, rucne: zmeny.map((x) => x.pole), poradi }]);
  const novy = zaznamy.find((x) => x.id === id);
  // Záznam bez názvu by na webu i v seznamech byl jen ID (u tiskárny ho skládá značka a model).
  if (!jakoText(novy.pole[klicTitulku(tabulka)]).trim()) return { chyba: 'bez-nazvu' };
  if (JSON.stringify(novy.pole).length > MAX_POLE_JSON) return { chyba: 'dlouhe' };
  await zapis(tx, shopId, schema, zaznamy, { kdo, text: 'Úprava' });
  const [{ public_id: publicId }] = await tx`SELECT public_id FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ${id}`;
  return { ok: true, id, publicId, protejsku: protejsky.size, prepocteno: zaznamy.length - 1 - protejsky.size };
}

/**
 * Hromadně zobrazí nebo skryje záznamy tabulky na webu (pole Zobrazeno).
 * Jen po přepnutí na One SEIL: do té doby by to import z Airtable vrátil.
 * Vrací { zmeneno, prepocteno } nebo { chyba }.
 */
export async function hromadneZobrazeni(tx, shopId, tabulkaKlic, ids, zobrazit, { kdo = null } = {}) {
  const vybrane = [...new Set(seznam(ids))];
  if (!vybrane.length) return { chyba: 'vyber' };
  if (vybrane.length > MAX_HROMADNE || vybrane.some((id) => !VZOR_ID.test(id))) return { chyba: 'vyber' };
  await limityTransakce(tx);
  const [s] = await tx`SELECT schema_webu, zdroj FROM sortiment_eshopu WHERE shop_id = ${shopId} FOR UPDATE`;
  if (!s) return { chyba: 'eshop' };
  if (s.zdroj !== 'one-seil') return { chyba: 'airtable' };
  const schema = schemaWebu(s.schema_webu);
  const tabulka = tabulkaSchematu(schema, tabulkaKlic);
  if (!tabulka || !maZobrazeni(tabulka)) return { chyba: 'tabulka' };

  const tabulky = await nactiTabulky(tx, shopId, schema);
  const ted = new Date().toISOString();
  const podleId = new Map(tabulky[tabulka.klic].map((z) => [z.id, z]));
  const upravy = new Map();
  for (const id of vybrane) {
    const z = podleId.get(id);
    if (!z || stejnaHodnota(z.pole.zobrazeno, zobrazit || undefined)) continue;
    const pole = { ...z.pole };
    if (zobrazit) pole.zobrazeno = true;
    else delete pole.zobrazeno;
    oznacZmenu(tabulka, pole, ted);
    upravy.set(id, { tabulka: tabulka.klic, pole, zmeny: [{ pole: 'zobrazeno', bylo: z.pole.zobrazeno, bude: zobrazit || undefined }], rucne: [] });
  }
  const zaznamy = sPrepoctem(schema, tabulky, upravy);
  await zapis(tx, shopId, schema, zaznamy, { kdo, text: zobrazit ? 'Zobrazeno na webu' : 'Skryto na webu' });
  return { zmeneno: upravy.size, prepocteno: zaznamy.length - upravy.size };
}

/* ── Napojení webu ───────────────────────────────────────────────────── */

/**
 * Akce napojení webu (jen správce, routa to hlídá):
 *   api-zapnout  GET /api/eshop/sortiment začne vydávat data (web s klíčem
 *                e-shopu je může číst a srovnat s Airtable);
 *   api-vypnout  zase 404; po přepnutí na One SEIL ne, web by přišel o katalog;
 *   prepnout     zdrojem pravdy je One SEIL: import z Airtable odmítne zapisovat,
 *                úpravy, zakládání a hromadné akce jdou tady; chce zapnuté API
 *                a aspoň jeden import. Vypočtená pole se hned přepočtou podle
 *                vzorců One SEIL (záměrné odchylky od Airtable, viz
 *                zamernaOdchylka v src/sortiment-vypocty.js), ať se to nestane
 *                až při první nesouvisející úpravě; ruční ceny zůstanou.
 *                E-shop, jehož interní sklad pak počítá sklad One SEIL
 *                (Dílna), chce i sklad v režimu Evidence a výš s datem
 *                „faktury od“ (po inventuře);
 *   vratit       zpátky na Airtable: další import přepíše, co se mezitím
 *                změnilo v One SEIL (stránka to před potvrzením spočítá).
 */
export const AKCE_NASTAVENI = Object.freeze(['api-zapnout', 'api-vypnout', 'prepnout', 'vratit']);

/** Události změn sortimentu od přepnutí (úpravy, založení, přepočty): kolik by přepsal návrat na Airtable. */
export async function zmenyOdPrepnuti(sql, shopId, prepnutoAt) {
  if (!prepnutoAt) return 0;
  const [{ n }] = await sql`
    SELECT count(DISTINCT zaznam_id)::int AS n FROM sortiment_udalosti
     WHERE shop_id = ${shopId} AND druh IN ('uprava', 'zalozeni', 'smazani') AND created_at >= ${prepnutoAt}`;
  return n;
}

/**
 * Provede akci napojení webu v transakci `tx` pod zámkem řádku
 * sortiment_eshopu (stejným jako importy a úpravy) a zapíše událost
 * 'nastaveni'. Vrací { ok, beze, prepocteno } (beze = stav už byl takový,
 * prepocteno = záznamy přepočtené při přepnutí) nebo { chyba }.
 */
export async function nastavSortiment(tx, shopId, akce, { kdo = null } = {}) {
  if (!AKCE_NASTAVENI.includes(akce)) return { chyba: 'akce' };
  await limityTransakce(tx);
  const [s] = await tx`SELECT schema_webu, zdroj, api, import_at, prepnuto_at FROM sortiment_eshopu WHERE shop_id = ${shopId} FOR UPDATE`;
  if (!s) return { chyba: 'eshop' };

  let text;
  let detail = {};
  let prepocteno = 0;
  if (akce === 'api-zapnout') {
    if (s.api) return { ok: true, beze: true };
    await tx`UPDATE sortiment_eshopu SET api = TRUE, modified_by = ${kdo}, modified_at = NOW() WHERE shop_id = ${shopId}`;
    text = 'API sortimentu pro web zapnuto';
  } else if (akce === 'api-vypnout') {
    if (!s.api) return { ok: true, beze: true };
    if (s.zdroj === 'one-seil') return { chyba: 'api-po-prepnuti' };
    await tx`UPDATE sortiment_eshopu SET api = FALSE, modified_by = ${kdo}, modified_at = NOW() WHERE shop_id = ${shopId}`;
    text = 'API sortimentu pro web vypnuto';
  } else if (akce === 'prepnout') {
    if (s.zdroj === 'one-seil') return { ok: true, beze: true };
    if (!s.api) return { chyba: 'prepnuti-bez-api' };
    if (!s.import_at) return { chyba: 'prepnuti-bez-importu' };
    // Interní sklad po přepnutí počítá sklad One SEIL: bez inventury by web ukázal nuly.
    if (poleSkladu(schemaWebu(s.schema_webu))) {
      const [k] = await tx`SELECT rezim, faktury_od FROM shop_sklad WHERE shop_id = ${shopId}`;
      if (procNeniSklad(k)) return { chyba: 'prepnuti-bez-skladu' };
    }
    // Verze + 1: data API nesou zdroj, web s ETagem by jinak držel starou hlavičku.
    await tx`
      UPDATE sortiment_eshopu SET zdroj = 'one-seil', prepnuto_at = NOW(), verze = verze + 1, modified_by = ${kdo}, modified_at = NOW()
       WHERE shop_id = ${shopId}`;
    const schema = schemaWebu(s.schema_webu);
    const opravy = sPrepoctem(schema, await nactiTabulky(tx, shopId, schema), new Map())
      .map((z) => ({ ...z, text: 'Přepočet při přepnutí na One SEIL' }));
    await zapis(tx, shopId, schema, opravy, { kdo, text: 'Přepočet' });
    prepocteno = opravy.length;
    text = 'Zdroj pravdy přepnut na One SEIL';
    detail = { import_at: s.import_at, prepocteno };
  } else {
    if (s.zdroj !== 'one-seil') return { ok: true, beze: true };
    const zmen = await zmenyOdPrepnuti(tx, shopId, s.prepnuto_at);
    await tx`
      UPDATE sortiment_eshopu SET zdroj = 'airtable', prepnuto_at = NULL, verze = verze + 1, modified_by = ${kdo}, modified_at = NOW()
       WHERE shop_id = ${shopId}`;
    text = 'Zdroj pravdy vrácen na Airtable';
    detail = { prepnuto_at: s.prepnuto_at, zmenenychZaznamu: zmen };
  }
  await tx`
    INSERT INTO sortiment_udalosti (shop_id, druh, text, detail, created_by)
    VALUES (${shopId}, 'nastaveni', ${text}, ${tx.json({ akce, ...detail })}, ${kdo})`;
  return { ok: true, beze: false, prepocteno };
}

/** Zdroj událostí importu dodavatele podle schématu webu. */
const IMPORT_DODAVATELE = Object.freeze({ dilna: 'vlnahep', toneracek: 'top' });

/**
 * Stav napojení webu pro správce: klíče e-shopu (aktivní a poslední
 * použití, platí pro celé API e-shopu), posledních pět akcí napojení, počet
 * záznamů změněných od přepnutí, u e-shopu, jehož interní sklad počítá
 * sklad One SEIL, stav skladu (`sklad`: { rezim, fakturyOd, proc } nebo null)
 * a posledních pět importů dodavatele (`importy`: u Dílny Vlna-Hep,
 * u Toneráčku TOP).
 */
export async function napojeniWebu(sql, shop) {
  const vedeSklad = Boolean(poleSkladu(schemaWebu(shop.schema_webu)));
  const [[klice], udalosti, zmen, [sklad], importy] = await Promise.all([
    sql`
      SELECT count(*) FILTER (WHERE active)::int AS aktivni, max(last_used_at) FILTER (WHERE active) AS pouzito
        FROM eshop_api_keys WHERE shop_id = ${shop.id}`,
    sql`
      SELECT u.text, u.created_at, us.first_name, us.last_name
        FROM sortiment_udalosti u LEFT JOIN users us ON us.id = u.created_by
       WHERE u.shop_id = ${shop.id} AND u.druh = 'nastaveni'
       ORDER BY u.created_at DESC, u.id DESC LIMIT 5`,
    shop.zdroj === 'one-seil' ? zmenyOdPrepnuti(sql, shop.id, shop.prepnuto_at) : 0,
    vedeSklad
      ? sql`SELECT rezim, faktury_od, to_char(faktury_od, 'FMDD. FMMM. YYYY') AS faktury_od_text FROM shop_sklad WHERE shop_id = ${shop.id}`
      : [null],
    IMPORT_DODAVATELE[shop.schema_webu]
      ? sql`
          SELECT u.text, u.created_at, COALESCE(u.detail->>'ok', 'true') = 'true' AS ok, us.first_name, us.last_name
            FROM sortiment_udalosti u LEFT JOIN users us ON us.id = u.created_by
           WHERE u.shop_id = ${shop.id} AND u.druh = 'import' AND u.detail->>'zdroj' = ${IMPORT_DODAVATELE[shop.schema_webu]}
           ORDER BY u.created_at DESC, u.id DESC LIMIT 5`
      : [],
  ]);
  return {
    klice, udalosti, zmen, importy,
    sklad: vedeSklad ? { rezim: sklad?.rezim ?? 'vypnuto', fakturyOd: sklad?.faktury_od_text ?? null, proc: procNeniSklad(sklad) } : null,
  };
}

/** Návrhy záznamů pro pole „Přidat“ u vazby: [{ id, titulek, sku }] podle psaní. */
export async function navrhyZaznamu(sql, shopId, tabulka, q, limit = 20) {
  const radky = await seznamZaznamu(sql, shopId, tabulka, { q }).zaznamy(0, limit);
  return radky.map((r) => ({ id: r.id, titulek: titulekZaznamu(tabulka, r), sku: typeof r.pole.sku === 'string' ? r.pole.sku : null }));
}

/* ── Čtení pro stránky ───────────────────────────────────────────────── */

/** E-shopy se sortimentem v One SEIL (pro přepínač), seřazené podle názvu. */
export const eshopySortimentu = (sql) => sql`
  SELECT s.id, s.slug, s.name, s.url, s.active, s.logo_mark_url, s.color_primary,
         se.schema_webu, se.zdroj, se.api, se.verze, se.import_at, se.prepnuto_at
    FROM sortiment_eshopu se JOIN shops s ON s.id = se.shop_id
   ORDER BY s.name, s.id`;

const vzorHledani = (q) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * Záznamy jedné tabulky pro seznam: hledání (`q` v titulku a krátkých
 * textech, nebo přesné ID rec… či veřejné ID), filtr zobrazení ('ano' | 'ne') a vazby
 * (`vazba`: { pole, id } = záznamy, jejichž vazba obsahuje id). Vrací
 * { pocet(), zaznamy(offset, limit) → [{ id, public_id, pole }] }: stránkování
 * potřebuje počet dřív, než ví, kterou stránku načíst.
 */
export function seznamZaznamu(sql, shopId, tabulka, { q = '', zobrazeno = '', vazba = null } = {}) {
  const podminky = () => {
    const casti = [sql`shop_id = ${shopId}`, sql`tabulka = ${tabulka.klic}`];
    if (q && VZOR_ID.test(q)) casti.push(sql`id = ${q}`);
    else if (q && jeVerejneId(q)) casti.push(sql`public_id = ${q}`);
    else if (q) {
      const vzor = vzorHledani(q);
      const nebo = poleHledani(tabulka).map((k) => sql`(pole ->> ${k}) ILIKE ${vzor}`);
      casti.push(sql`(${nebo.reduce((a, b) => sql`${a} OR ${b}`)})`);
    }
    if (zobrazeno === 'ano') casti.push(sql`(pole ->> 'zobrazeno') = 'true'`);
    if (zobrazeno === 'ne') casti.push(sql`(pole ->> 'zobrazeno') IS DISTINCT FROM 'true'`);
    if (vazba) casti.push(sql`(pole -> ${vazba.pole}) ? ${vazba.id}`);
    return casti.reduce((a, b) => sql`${a} AND ${b}`);
  };
  return {
    pocet: async () => (await sql`SELECT count(*)::int AS celkem FROM sortiment_zaznamy WHERE ${podminky()}`)[0].celkem,
    zaznamy: (offset, limit) => sql`SELECT id, public_id, pole FROM sortiment_zaznamy WHERE ${podminky()} ORDER BY poradi, id LIMIT ${limit} OFFSET ${offset}`,
  };
}

/** Počty záznamů po tabulkách e-shopu. */
export async function poctyTabulek(sql, shopId) {
  const radky = await sql`SELECT tabulka, count(*)::int AS n FROM sortiment_zaznamy WHERE shop_id = ${shopId} GROUP BY tabulka`;
  return Object.fromEntries(radky.map((r) => [r.tabulka, r.n]));
}

/** Názvy záznamů podle ID (pro vazby v seznamu a na detailu): Map id → { tabulka, titulek, publicId }. */
export async function titulkyZaznamu(sql, shopId, schema, ids) {
  const hledane = [...new Set(ids)].filter((id) => VZOR_ID.test(id));
  if (!hledane.length) return new Map();
  const radky = await sql`SELECT id, public_id, tabulka, pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ANY(${hledane})`;
  return new Map(radky.map((r) => {
    const t = tabulkaSchematu(schema, r.tabulka);
    return [r.id, { tabulka: r.tabulka, titulek: t ? titulekZaznamu(t, r) : r.id, publicId: r.public_id }];
  }));
}

/** Možnosti vazby: záznamy cílové tabulky [id, titulek] podle titulku, nebo null nad MAX_VOLEB_VAZBY. */
export async function moznostiVazby(sql, shopId, schema, klicTabulky, max = MAX_VOLEB_VAZBY) {
  const cil = tabulkaSchematu(schema, klicTabulky);
  if (!cil) return null;
  const radky = await sql`SELECT id, pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND tabulka = ${klicTabulky} ORDER BY poradi, id LIMIT ${max + 1}`;
  if (radky.length > max) return null;
  return radky.map((r) => [r.id, titulekZaznamu(cil, r)]).sort((a, b) => a[1].localeCompare(b[1], 'cs'));
}

/**
 * Záznamy jiných tabulek, které na záznam odkazují (varianty produktu,
 * položky balíčku): [{ tabulka, pole, celkem, zaznamy: [{ id, publicId, titulek }] }].
 */
export async function zpetneVazby(sql, shopId, schema, zaznam, { limit = 20 } = {}) {
  const vysledek = [];
  for (const t of schema.tabulky) {
    for (const p of t.pole) {
      if (p.typ !== 'odkaz' || p.tabulka !== zaznam.tabulka) continue;
      const [[{ celkem }], radky] = await Promise.all([
        sql`SELECT count(*)::int AS celkem FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND tabulka = ${t.klic} AND (pole -> ${p.klic}) ? ${zaznam.id}`,
        sql`SELECT id, public_id, pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND tabulka = ${t.klic} AND (pole -> ${p.klic}) ? ${zaznam.id} ORDER BY poradi, id LIMIT ${limit}`,
      ]);
      if (celkem) vysledek.push({ tabulka: t, pole: p, celkem, zaznamy: radky.map((r) => ({ id: r.id, publicId: r.public_id, titulek: titulekZaznamu(t, r) })) });
    }
  }
  return vysledek;
}

/**
 * Pole s obrázky v pořadí, v jakém je bere web (první adresa je hlavní):
 * Dílna fotky (adresa na řádek), fotka a další fotka odstínu, obrázek
 * kategorie, logo značky; Toneráček obrázek produktu a multipacku.
 */
const POLE_OBRAZKU = Object.freeze(['fotky', 'fotkaUrl', 'fotkaDalsi', 'obrazekUrl', 'image', 'logoUrl']);

/** Má tabulka pole s obrázkem (sloupec náhledu v seznamu)? */
export const maObrazky = (tabulka) => tabulka.pole.some((p) => POLE_OBRAZKU.includes(p.klic));

/**
 * Adresy obrázků záznamu pro náhled v administraci: jen http(s), adresa
 * relativní k webu e-shopu (/images/…, balíčky Dílny) se doplní o jeho
 * adresu, bez ní se vynechá. Bez duplicit, v pořadí POLE_OBRAZKU.
 */
export function obrazkyZaznamu(tabulka, pole, webEshopu = '') {
  const adresy = [];
  for (const klic of POLE_OBRAZKU) {
    if (!tabulka.pole.some((p) => p.klic === klic) || typeof pole?.[klic] !== 'string') continue;
    for (const radek of pole[klic].split(/\r?\n/)) {
      const s = radek.trim();
      if (!s) continue;
      let u;
      try {
        u = s.startsWith('/') && !s.startsWith('//') ? new URL(s, webEshopu || undefined) : new URL(s);
      } catch {
        continue;
      }
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !adresy.includes(u.href)) adresy.push(u.href);
    }
  }
  return adresy;
}

/** Text hodnoty pro zobrazení (bez vazeb, ty skládá stránka s odkazy). */
export function textHodnoty(pole, hodnota) {
  if (hodnota === undefined || hodnota === null || hodnota === '' || (Array.isArray(hodnota) && !hodnota.length)) return '';
  switch (pole.typ) {
    case 'zaskrtavaci': return hodnota ? 'Ano' : 'Ne';
    case 'cislo': return Number(hodnota).toLocaleString('cs-CZ', { maximumFractionDigits: pole.desetinnych ?? 2 });
    case 'cena': return `${Number(hodnota).toLocaleString('cs-CZ', { maximumFractionDigits: 2 })} Kč`;
    case 'datum': {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(hodnota));
      return m ? `${Number(m[3])}. ${Number(m[2])}. ${m[1]}` : String(hodnota);
    }
    case 'vytvoreno':
    case 'zmeneno': {
      const d = new Date(hodnota);
      return Number.isNaN(d.getTime()) ? String(hodnota)
        : d.toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    }
    case 'vypocet':
      return typeof hodnota === 'number' ? hodnota.toLocaleString('cs-CZ', { maximumFractionDigits: 2 }) : jakoText(hodnota);
    default: return jakoText(hodnota);
  }
}
