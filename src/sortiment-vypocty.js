/**
 * Pole sortimentu, která v Airtable počítají vzorce, vyhledávání a souhrny
 * (P2 převodu katalogů, rozhodnutí majitele 10. 12. 2026: cenotvorba bude
 * v One SEIL). Do přepnutí je počítá Airtable a import je jen zrcadlí; tady
 * je stejný výpočet, aby se dal ověřit proti hodnotám z Airtable
 * (scripts/kontrola-vypoctu-sortimentu.js) a po přepnutí je počítal One SEIL.
 *
 * Toneráček (vzorce přečtené ze schématu Airtable 10. 12. 2026):
 *   produkty.price        = costPrice × 1,8 (surové číslo, web zaokrouhlí na Kč;
 *                           bez nákupní ceny 0 = neprodává se)
 *   produkty.pricePerPage = jen kategorie „Tonery“: ROUND(price / capacity, 2) & " Kč / 1 x A4"
 *   produkty.multipackSku = SKU napojených multipacků
 *   produkty.upsell       = SKU náplní ze stejných multipacků a SKU těch
 *                           multipacků, čárkou, bez vlastního SKU
 *   multipacky.price      = 0,9 × součet cen náplní
 *   multipacky.stock      = nejmenší sklad náplní
 *   multipacky.weight     = součet hmotností náplní
 *   multipacky.colors     = barvy náplní, multipacky.printerLinks = jejich tiskárny
 *   tiskarny.name         = značka & " " & model
 * Vstupy costPrice a stock (cena a sklad TOP) dodá import TOP (src/sortiment-top.js).
 *
 * Dílna (vzorce v Airtable od 11. 12. 2026):
 *   varianty.nakupCena        = nakupCenaDph / 1,21
 *   varianty.prodejCenaBezDph = cena / 1,21
 * Prázdný vstup dává 0 jako v Airtable. Prodejní cenu s DPH (cena) nastavuje
 * člověk, ceny Dílny jsou individuální (rozhodnutí majitele 12. 12. 2026);
 * pravidlo „nákup + 10 % + DPH“ skončilo. Nákupní cenu s DPH zapisuje
 * import feedu Vlna-Hep.
 */

export const PRIRAZKA_TONERACEK = 1.8;
export const KOEFICIENT_MULTIPACKU = 0.9;
/** Dílna: ceny bez DPH ze vzorce v Airtable (dělí 1,21 bez ohledu na sazbu varianty). */
export const DELITEL_DPH_DILNA = 1.21;

/** Číslo bez šumu plovoucí čárky (0,15 × 4 = 0,6, ne 0,6000000000000001). */
export const ciste = (n) => (Number.isFinite(n) ? Number(n.toPrecision(12)) : n);

/** Hodnota vyhledávání (pole čísel) v aritmetice vzorce: jedna hodnota, nic = 0, víc = nelze. */
function cisloVyhledani(v) {
  if (v === undefined || v === null) return 0;
  const pole = Array.isArray(v) ? v : [v];
  if (pole.length === 0) return 0;
  if (pole.length > 1) return NaN;
  const n = Number(pole[0]);
  return Number.isFinite(n) ? n : NaN;
}

/** Text pole pro řetězení ve vzorci: pole hodnot čárkou, nic = ''. */
const textVzorce = (v) => (v === undefined || v === null ? '' : Array.isArray(v) ? v.join(',') : String(v));

/** ROUND(x, 2) jako Airtable (polovina od nuly) a číslo jako text bez zbytečných nul. */
function zaokrouhli2(x) {
  const n = Math.sign(x) * Math.round(Math.abs(ciste(x)) * 100) / 100;
  return String(Object.is(n, -0) ? 0 : n);
}

/** Číselné pole v aritmetice vzorce: prázdné = 0 (Airtable), nečíselné = NaN. */
function cisloVzorce(v) {
  if (v === undefined || v === null || v === '') return 0;
  return Number(v);
}

const odkazy = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/**
 * Vypočtená pole Toneráčku pro všechny záznamy. Vstup `{ produkty, multipacky,
 * tiskarny }` se záznamy `{ id, pole }`; výstup Map id → { klíč: hodnota },
 * hodnota undefined = pole má být prázdné (Airtable ho neposílá).
 */
export function vypoctiToneracek(tabulky) {
  const produkty = new Map((tabulky.produkty ?? []).map((z) => [z.id, z]));
  const multipacky = new Map((tabulky.multipacky ?? []).map((z) => [z.id, z]));
  const vysledek = new Map();

  const cenaProduktu = new Map();
  for (const z of produkty.values()) {
    const p = z.pole;
    const price = ciste(cisloVyhledani(p.costPrice) * PRIRAZKA_TONERACEK);
    cenaProduktu.set(z.id, price);
    const capacity = Number(p.capacity);
    const mp = odkazy(p.multipackLinks).map((id) => multipacky.get(id)).filter(Boolean);
    const multipackSku = mp.map((m) => m.pole.sku).filter((s) => typeof s === 'string' && s !== '');
    // Upsell: SKU náplní všech napojených multipacků bez opakování (souhrn v Airtable), čárka,
    // SKU multipacků; pak se vymaže „vlastní SKU,“ a ořízne (TRIM(SUBSTITUTE(…))). Airtable
    // SKU dvou multipacků slepí bez čárky („MC0109MC0110“), One SEIL je oddělí čárkou.
    const skuNapln = [...new Set(mp.flatMap((m) => odkazy(m.pole.productLinks).map((id) => produkty.get(id)?.pole.sku).filter(Boolean)))];
    const upsell = `${skuNapln.join(',')},${multipackSku.join(',')}`.replaceAll(`${textVzorce(p.sku)},`, '').trim();
    vysledek.set(z.id, {
      price: Number.isFinite(price) ? price : undefined,
      pricePerPage: p.category === 'Tonery' && Number.isFinite(price) && capacity > 0
        ? `${zaokrouhli2(price / capacity)} Kč / 1 x A4` : undefined,
      multipackSku: multipackSku.length ? multipackSku : undefined,
      upsell: upsell || undefined,
    });
  }

  for (const z of multipacky.values()) {
    const napln = odkazy(z.pole.productLinks).map((id) => produkty.get(id)).filter(Boolean);
    const ceny = napln.map((n) => cenaProduktu.get(n.id));
    // Náplň bez skladu TOP (prázdné vyhledání) souhrn MIN v Airtable vynechá.
    const sklady = napln.filter((n) => [].concat(n.pole.stock ?? []).length > 0).map((n) => cisloVyhledani(n.pole.stock));
    const vahy = napln.map((n) => Number(n.pole.weight)).filter(Number.isFinite);
    const barvy = napln.map((n) => n.pole.color).filter((b) => typeof b === 'string' && b !== '');
    const tiskarny = napln.flatMap((n) => odkazy(n.pole.printerLinks));
    vysledek.set(z.id, {
      price: napln.length ? ciste(ceny.reduce((s, c) => s + c, 0) * KOEFICIENT_MULTIPACKU) : undefined,
      stock: sklady.length ? Math.min(...sklady) : napln.length ? 0 : undefined,
      weight: vahy.length ? ciste(vahy.reduce((s, v) => s + v, 0)) : undefined,
      colors: barvy.length ? barvy : undefined,
      printerLinks: tiskarny.length ? tiskarny : undefined,
    });
  }

  for (const z of tabulky.tiskarny ?? []) {
    vysledek.set(z.id, { name: `${textVzorce(z.pole.brand)} ${textVzorce(z.pole.model)}` });
  }
  return vysledek;
}

/** Vypočtená pole jedné varianty Dílny z jejích vstupů (`pole` záznamu). */
export function vypocetVariantyDilny(pole) {
  const nakupCena = cisloVzorce(pole.nakupCenaDph) / DELITEL_DPH_DILNA;
  const prodejCenaBezDph = cisloVzorce(pole.cena) / DELITEL_DPH_DILNA;
  return {
    nakupCena: Number.isFinite(nakupCena) ? nakupCena : undefined,
    prodejCenaBezDph: Number.isFinite(prodejCenaBezDph) ? prodejCenaBezDph : undefined,
  };
}

/** Vypočtená pole Dílny (jen varianty), tvar jako u vypoctiToneracek. */
export function vypoctiDilnu(tabulky) {
  return new Map((tabulky.varianty ?? []).map((z) => [z.id, vypocetVariantyDilny(z.pole)]));
}

/** Ceny, které může člověk přepsat; ostatní vypočtená pole se přepočítají vždy. */
const CENY_TONERACKU = { produkty: ['price'], multipacky: ['price'] };

/**
 * Přepočet po změně vstupů: `pred` = tabulky před změnou, `po` = po ní
 * (stejný tvar jako u vypocti…). Vrací [{ id, tabulka, pole, zmeny }] se
 * záznamy, jejichž vypočtená pole se mění; `pole` je celé nové pole záznamu.
 * `ceny` = vypočtené ceny, které smí přepsat člověk (viz prepocetToneracku).
 */
function prepocet(vypocti, ceny, pred, po) {
  const vypocetPred = vypocti(pred);
  const vypocetPo = vypocti(po);
  const puvodni = new Map(Object.values(pred).flat().map((z) => [z.id, z]));
  const zmeny = [];
  for (const [tabulka, zaznamy] of Object.entries(po)) {
    for (const z of zaznamy) {
      const novy = vypocetPo.get(z.id);
      if (!novy) continue;
      const stary = puvodni.get(z.id);
      const pole = { ...z.pole };
      const zmenene = [];
      for (const [klic, hodnota] of Object.entries(novy)) {
        const rucni = (ceny[tabulka] ?? []).includes(klic) && stary
          && !stejneVypocty(stary.pole[klic], vypocetPred.get(z.id)?.[klic]);
        if (rucni || stejneVypocty(pole[klic], hodnota)) continue;
        if (hodnota === undefined) delete pole[klic];
        else pole[klic] = hodnota;
        zmenene.push({ pole: klic, bylo: z.pole[klic], bude: hodnota });
      }
      if (zmenene.length) zmeny.push({ id: z.id, tabulka, pole, zmeny: zmenene });
    }
  }
  return zmeny;
}

/**
 * Přepočet Toneráčku po změně vstupů (cena a sklad TOP, vazby, hmotnosti).
 * Ruční cena má přednost (rozhodnutí majitele 10. 12. 2026): pozná ji to,
 * že už před změnou neseděla na vzorec, a taková cena zůstane. Nový záznam
 * a cena, která na vzorec seděla, se přepočítají.
 */
export const prepocetToneracku = (pred, po) => prepocet(vypoctiToneracek, CENY_TONERACKU, pred, po);

/** Přepočet Dílny: ceny bez DPH jdou vždy za vstupy, prodejní cenu (vstup) nastavuje člověk. */
export const prepocetDilny = (pred, po) => prepocet(vypoctiDilnu, {}, pred, po);

/** Výpočty podle slugu e-shopu (kontrola proti Airtable, přepočet po importu). */
export const VYPOCTY = { toneracek: vypoctiToneracek, dilnavlnenka: vypoctiDilnu };

/** Shoda hodnot: čísla s tolerancí plovoucí čárky, pole a texty přesně. */
export function stejneVypocty(a, b) {
  if (a === undefined || a === null || b === undefined || b === null) return (a ?? null) === (b ?? null);
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Záměrné odchylky od Airtable (chyby jeho vzorců, které One SEIL nepřebírá):
 * důvod, nebo null. `je` = hodnota z Airtable, `ma` = výpočet One SEIL.
 */
export function zamernaOdchylka(pole, je, ma) {
  if (pole === 'produkty.pricePerPage' && /^-?Infinity\b|^NaN\b/.test(String(je)) && ma === undefined) {
    return 'Airtable dělí prázdnou kapacitou („Infinity Kč“); One SEIL cenu za stránku vynechá. Doplnit kapacitu.';
  }
  if (pole === 'produkty.upsell' && typeof je === 'string' && typeof ma === 'string'
    && je.replaceAll(',', '') === ma.replaceAll(',', '') && ma.split(',').length > je.split(',').length) {
    return 'Airtable slepí SKU dvou multipacků bez čárky; One SEIL je oddělí.';
  }
  return null;
}

/**
 * Srovnání výpočtu s uloženými hodnotami po `tabulka.pole`:
 * { shod, rozdilu, zamernych, priklady[] }, příkladů nejvýš `priklady` na pole.
 * Záměrná odchylka (zamernaOdchylka) se nepočítá jako rozdíl, příklad nese důvod.
 */
export function porovnejVypocty(tabulky, vypocet, { priklady = 5 } = {}) {
  const souhrn = {};
  for (const [tabulka, zaznamy] of Object.entries(tabulky)) {
    for (const z of zaznamy) {
      const v = vypocet.get(z.id);
      if (!v) continue;
      for (const [klic, ma] of Object.entries(v)) {
        const k = `${tabulka}.${klic}`;
        souhrn[k] ??= { shod: 0, rozdilu: 0, zamernych: 0, priklady: [] };
        const je = z.pole[klic];
        if (stejneVypocty(je, ma)) { souhrn[k].shod++; continue; }
        const duvod = zamernaOdchylka(k, je, ma);
        if (duvod) souhrn[k].zamernych++;
        else souhrn[k].rozdilu++;
        if (souhrn[k].priklady.length < priklady) {
          souhrn[k].priklady.push({ id: z.id, sku: z.pole.sku ?? z.pole.name, je, vypocet: ma, ...(duvod ? { duvod } : {}) });
        }
      }
    }
  }
  return souhrn;
}
