/**
 * Správa sortimentu e-shopů v One SEIL (etapa P3 vypnutí Airtable):
 * Obchod → Katalog pro Dílnu a Toneráček (src/routes/obchod-sortiment.js).
 *
 *  - Co jde u pole upravit, říká procNeupravit(): systémová a vypočtená pole
 *    ne (kromě ruční ceny Toneráčku), SKU a pole „neměnit“ ne, vazby
 *    s protějškem v druhé tabulce ne (musely by se měnit obě strany naráz,
 *    jako to dělá Airtable). Do přepnutí (zdroj 'airtable') jen pole, která
 *    vede jen One SEIL: ostatní by další import z Airtable přepsal.
 *  - Hodnoty se ukládají v podobě REST API Airtable, jak je čtou weby:
 *    prázdné pole chybí, zaškrtnuté je true, vazby jsou pole ID, volby text.
 *  - Každý zápis je jedna transakce: zámek řádku sortiment_eshopu (stejně
 *    jako importy), kontrola souběhu u úpravy záznamu, přepočet vypočtených
 *    polí celého sortimentu (src/sortiment-vypocty.js), verze + 1 (ETag
 *    webu) a událost do historie každého změněného záznamu.
 */

import { limityTransakce } from './katalog.js';
import { VZOR_ID, schemaWebu, tabulkaSchematu } from './sortiment.js';
import { prepocetDilny, prepocetToneracku } from './sortiment-vypocty.js';

/** Přepočet vypočtených polí po změně vstupů, podle schématu webu. */
const PREPOCTY = Object.freeze({ dilna: prepocetDilny, toneracek: prepocetToneracku });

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

/**
 * Proč pole nejde v One SEIL upravit, nebo null. `tabulka` a `pole` jsou
 * definice ze schématu, `zdroj` sortimentu e-shopu ('airtable' | 'one-seil').
 */
export function procNeupravit(schema, tabulka, pole, zdroj) {
  if (SYSTEMOVE.has(pole.typ)) return 'Vyplňuje systém.';
  if (pole.typ === 'vypocet' && !RUCNI_VYPOCTY[schema.nazev]?.[tabulka.klic]?.includes(pole.klic)) return 'Počítá se samo.';
  if (pole.klic === 'sku' || /neměnit/i.test(pole.popis ?? '')) return 'Neměnit: odkazuje se na ně web, objednávky a vyhledávače.';
  if (pole.typ === 'odkaz') {
    const cil = tabulkaSchematu(schema, pole.tabulka);
    if (!cil) return 'Neznámá tabulka vazby.';
    // Vazba na tutéž tabulku (nadřazená kategorie) v Airtable protějšek nemá.
    if (cil.pole.some((p) => p.typ === 'odkaz' && p.tabulka === tabulka.klic && !(cil.klic === tabulka.klic && p.klic === pole.klic))) {
      return `Vazba má protějšek v tabulce ${cil.nazev}, mění se zatím jen v Airtable.`;
    }
  }
  if (zdroj !== 'one-seil' && pole.airtable) return PROC_AIRTABLE;
  return null;
}

/** Pole tabulky, která jdou upravit. */
export const upravitelnaPole = (schema, tabulka, zdroj) =>
  tabulka.pole.filter((p) => procNeupravit(schema, tabulka, p, zdroj) === null);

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

/** Shoda dvou hodnot v podobě Airtable (čísla s tolerancí plovoucí čárky). */
export function stejnaHodnota(a, b) {
  const prazdna = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) || v === false;
  if (prazdna(a) || prazdna(b)) return prazdna(a) && prazdna(b);
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-9;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => String(x) === String(b[i]));
  return String(a) === String(b);
}

/* ── Zápis ───────────────────────────────────────────────────────────── */

async function nactiTabulky(tx, shopId, schema) {
  const tabulky = Object.fromEntries(schema.tabulky.map((t) => [t.klic, []]));
  const radky = await tx`SELECT id, tabulka, pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} ORDER BY tabulka, poradi, id`;
  for (const r of radky) tabulky[r.tabulka]?.push({ id: r.id, pole: r.pole });
  return tabulky;
}

/**
 * Úpravy záznamů s přepočtem vypočtených polí celého sortimentu.
 * `upravy`: Map id → { tabulka, pole (nové celé pole), zmeny, rucne (klíče,
 * které člověk upravil a přepočet je nepřepíše) }. Vrací záznamy k zápisu
 * [{ id, tabulka, pole, zmeny, primo }], primo = upravil je člověk.
 */
export function sPrepoctem(schema, tabulky, upravy) {
  const po = Object.fromEntries(Object.entries(tabulky).map(([t, zaznamy]) => [
    t, zaznamy.map((z) => (upravy.has(z.id) ? { id: z.id, pole: upravy.get(z.id).pole } : z)),
  ]));
  const prepocet = PREPOCTY[schema.nazev];
  const prepoctene = new Map((prepocet ? prepocet(tabulky, po) : []).map((x) => [x.id, x]));
  const vysledek = [];
  for (const [id, u] of upravy) {
    const pole = { ...u.pole };
    const zmeny = [...u.zmeny];
    for (const z of prepoctene.get(id)?.zmeny ?? []) {
      if (u.rucne?.includes(z.pole)) continue;
      if (z.bude === undefined) delete pole[z.pole];
      else pole[z.pole] = z.bude;
      zmeny.push({ ...z, vypocet: true });
    }
    vysledek.push({ id, tabulka: u.tabulka, pole, zmeny, primo: true });
  }
  for (const p of prepoctene.values()) {
    if (upravy.has(p.id)) continue;
    vysledek.push({ id: p.id, tabulka: p.tabulka, pole: p.pole, zmeny: p.zmeny.map((z) => ({ ...z, vypocet: true })), primo: false });
  }
  return vysledek;
}

const doHistorie = (v) => (typeof v === 'string' && v.length > MAX_HODNOTY_V_HISTORII ? `${v.slice(0, MAX_HODNOTY_V_HISTORII)}…` : v ?? null);

/** Zapíše záznamy, zvýší verzi sortimentu a každému záznamu přidá událost. */
async function zapis(tx, shopId, schema, zaznamy, { kdo, text }) {
  if (!zaznamy.length) return;
  await tx`
    UPDATE sortiment_zaznamy AS z SET pole = x.pole, zmeneno = NOW()
      FROM jsonb_to_recordset(${tx.json(zaznamy.map((z) => ({ id: z.id, pole: z.pole })))}) AS x(id text, pole jsonb)
     WHERE z.shop_id = ${shopId} AND z.id = x.id`;
  await tx`UPDATE sortiment_eshopu SET verze = verze + 1, modified_at = NOW() WHERE shop_id = ${shopId}`;
  const udalosti = zaznamy.map((z) => {
    const tabulka = tabulkaSchematu(schema, z.tabulka);
    const nazvy = [...new Set(z.zmeny.map((x) => tabulka?.pole.find((p) => p.klic === x.pole)?.nazev ?? x.pole))].join(', ');
    return {
      zaznam_id: z.id,
      text: `${z.primo ? text : 'Přepočet'}: ${nazvy}`.slice(0, 500),
      detail: { zdroj: 'sprava', zmeny: z.zmeny.map((x) => ({ pole: x.pole, bylo: doHistorie(x.bylo), bude: doHistorie(x.bude), ...(x.vypocet ? { vypocet: true } : {}) })) },
    };
  });
  await tx`
    INSERT INTO sortiment_udalosti (shop_id, zaznam_id, druh, text, detail, created_by)
    SELECT ${shopId}, x.zaznam_id, 'uprava', x.text, x.detail, ${kdo}
      FROM jsonb_to_recordset(${tx.json(udalosti)}) AS x(zaznam_id text, text text, detail jsonb)`;
}

/** „Poslední změna“ záznamu, kterou do přepnutí vyplňoval Airtable sám. */
function oznacZmenu(tabulka, pole, ted) {
  for (const p of tabulka.pole) if (p.typ === 'zmeneno') pole[p.klic] = ted;
}

/**
 * Uloží úpravu záznamu z formuláře detailu. `telo`: { pole: klíče polí
 * formuláře, p_<klíč>: hodnota, verze: zmeneno záznamu, se kterým formulář
 * přišel }. Klíče, které nejde upravit, se ignorují. Vrací { ok, zmeny,
 * prepocteno } nebo { chyba, pole } (kód a klíč pole s chybou).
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

  // Vazby: existence cílových záznamů jedním dotazem.
  const hledane = [...new Set(upravit.filter((p) => p.typ === 'odkaz').flatMap((p) => seznam(telo[`p_${p.klic}`]).filter((id) => VZOR_ID.test(id))))];
  const nalezene = hledane.length
    ? new Set((await tx`SELECT tabulka, id FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ANY(${hledane})`).map((r) => `${r.tabulka}:${r.id}`))
    : new Set();
  const existuje = (t, id) => nalezene.has(`${t}:${id}`);

  const pole = { ...z.pole };
  const zmeny = [];
  for (const p of upravit) {
    const v = hodnotaZFormulare(p, telo[`p_${p.klic}`], { puvodni: z.pole[p.klic], existuje });
    if (v.chyba) return { chyba: v.chyba, pole: p.klic };
    if (stejnaHodnota(z.pole[p.klic], v.hodnota)) continue;
    if (v.hodnota === undefined) delete pole[p.klic];
    else pole[p.klic] = v.hodnota;
    zmeny.push({ pole: p.klic, bylo: z.pole[p.klic], bude: v.hodnota });
  }
  if (!zmeny.length) return { ok: true, zmeny: [], prepocteno: 0 };
  if (s.zdroj === 'one-seil') oznacZmenu(tabulka, pole, new Date().toISOString());
  if (JSON.stringify(pole).length > 100000) return { chyba: 'dlouhe' };

  const tabulky = await nactiTabulky(tx, shopId, schema);
  const zaznamy = sPrepoctem(schema, tabulky, new Map([[z.id, { tabulka: z.tabulka, pole, zmeny, rucne: zmeny.map((x) => x.pole) }]]));
  await zapis(tx, shopId, schema, zaznamy, { kdo, text: 'Úprava' });
  return { ok: true, zmeny: zaznamy.find((x) => x.primo)?.zmeny ?? zmeny, prepocteno: zaznamy.length - 1 };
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
 * textech, nebo přesné ID rec…), filtr zobrazení ('ano' | 'ne') a vazby
 * (`vazba`: { pole, id } = záznamy, jejichž vazba obsahuje id). Vrací
 * { pocet(), zaznamy(offset, limit) → [{ id, pole }] }: stránkování
 * potřebuje počet dřív, než ví, kterou stránku načíst.
 */
export function seznamZaznamu(sql, shopId, tabulka, { q = '', zobrazeno = '', vazba = null } = {}) {
  const podminky = () => {
    const casti = [sql`shop_id = ${shopId}`, sql`tabulka = ${tabulka.klic}`];
    if (q && VZOR_ID.test(q)) casti.push(sql`id = ${q}`);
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
    zaznamy: (offset, limit) => sql`SELECT id, pole FROM sortiment_zaznamy WHERE ${podminky()} ORDER BY poradi, id LIMIT ${limit} OFFSET ${offset}`,
  };
}

/** Počty záznamů po tabulkách e-shopu. */
export async function poctyTabulek(sql, shopId) {
  const radky = await sql`SELECT tabulka, count(*)::int AS n FROM sortiment_zaznamy WHERE shop_id = ${shopId} GROUP BY tabulka`;
  return Object.fromEntries(radky.map((r) => [r.tabulka, r.n]));
}

/** Názvy záznamů podle ID (pro vazby v seznamu a na detailu): Map id → { tabulka, titulek }. */
export async function titulkyZaznamu(sql, shopId, schema, ids) {
  const hledane = [...new Set(ids)].filter((id) => VZOR_ID.test(id));
  if (!hledane.length) return new Map();
  const radky = await sql`SELECT id, tabulka, pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ANY(${hledane})`;
  return new Map(radky.map((r) => {
    const t = tabulkaSchematu(schema, r.tabulka);
    return [r.id, { tabulka: r.tabulka, titulek: t ? titulekZaznamu(t, r) : r.id }];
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
 * položky balíčku): [{ tabulka, pole, celkem, zaznamy: [{ id, titulek }] }].
 */
export async function zpetneVazby(sql, shopId, schema, zaznam, { limit = 20 } = {}) {
  const vysledek = [];
  for (const t of schema.tabulky) {
    for (const p of t.pole) {
      if (p.typ !== 'odkaz' || p.tabulka !== zaznam.tabulka) continue;
      const [[{ celkem }], radky] = await Promise.all([
        sql`SELECT count(*)::int AS celkem FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND tabulka = ${t.klic} AND (pole -> ${p.klic}) ? ${zaznam.id}`,
        sql`SELECT id, pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND tabulka = ${t.klic} AND (pole -> ${p.klic}) ? ${zaznam.id} ORDER BY poradi, id LIMIT ${limit}`,
      ]);
      if (celkem) vysledek.push({ tabulka: t, pole: p, celkem, zaznamy: radky.map((r) => ({ id: r.id, titulek: titulekZaznamu(t, r) })) });
    }
  }
  return vysledek;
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
