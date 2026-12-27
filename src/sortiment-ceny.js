/**
 * Cenové sloupce seznamu sortimentu (Obchod → Katalog, Dílna a Toneráček):
 * nákup bez DPH, prodej s DPH, marže a cena na trhu.
 *
 *  - Dílna: nákup je cena z feedu Vlna-Hep po partnerské slevě; produkt
 *    ukazuje rozsah svých variant (zobrazených, jinak všech).
 *  - Toneráček: nákup je cena TOP Distribution, prodej v celých Kč jako na
 *    webu. Multipack sčítá nákup náplní; když u některé chybí, nákup nemá.
 *  - Marže = (prodej bez DPH − nákup) / prodej bez DPH, jako Ekonomika
 *    objednávky.
 *  - Cena na trhu: z každého konkurenta nejnižší cena (src/konkurence.js).
 *    Cena pod PODIL_MIMO naší prodejní ceny téhož kusu (doprodej) se do
 *    rozsahu nepočítá, okénko ji ukáže s poznámkou „mimo rozsah“
 *    (rozhodnutí majitele 27. 12. 2026).
 */

import { cenyKonkurence } from './konkurence.js';
import { DELITEL_DPH_DILNA as DPH } from './sortiment-vypocty.js';

/** Podíl naší prodejní ceny, pod kterým se cena konkurenta do rozsahu nepočítá. */
export const PODIL_MIMO = 0.2;

/** Tabulky s cenovými sloupci a pole ceny, které nahrazují; `trh` = umíme cenu na trhu. */
const TABULKY = Object.freeze({
  dilna: { produkty: { pole: 'zakladniCena', trh: true }, varianty: { pole: 'cena', trh: true } },
  toneracek: { produkty: { pole: 'price', trh: true }, multipacky: { pole: 'price', trh: false } },
});

export const cenoveSloupce = (schema, tabulka) => TABULKY[schema.nazev]?.[tabulka.klic] ?? null;

const kladne = (v) => { const n = Number([].concat(v ?? [])[0]); return Number.isFinite(n) && n > 0 ? n : null; };

/** Rozsah { od, do } z čísel, null bez hodnoty. */
export function rozsah(cisla) {
  const c = cisla.filter((x) => x !== null && x !== undefined);
  return c.length ? { od: Math.min(...c), do: Math.max(...c) } : null;
}

/** Marže jednoho kusu z nákupu bez DPH a prodeje s DPH: { kc, pct } nebo null. */
export function marzeKusu(nakup, prodej) {
  if (nakup === null || prodej === null) return null;
  const bezDph = prodej / DPH;
  return { kc: bezDph - nakup, pct: ((bezDph - nakup) / bezDph) * 100 };
}

/**
 * Ceny konkurence jednoho našeho kusu: z každého obchodu nejnižší cena
 * v rozsahu a zvlášť nejnižší cena mimo rozsah (`mimo`: true).
 */
export function cenyKusu(stranky, prodej) {
  const vybrane = new Map();
  for (const s of stranky) {
    const mimo = prodej !== null && s.cena < prodej * PODIL_MIMO;
    const klic = `${s.domena}|${mimo}`;
    if (!vybrane.has(klic) || s.cena < vybrane.get(klic).cena) vybrane.set(klic, { ...s, mimo });
  }
  return [...vybrane.values()];
}

/** Souhrn záznamu z jeho kusů [{ nakup, prodej, stranky }]. */
export function souhrn(kusy) {
  const obchody = kusy.flatMap((k) => cenyKusu(k.stranky ?? [], k.prodej));
  const marze = kusy.map((k) => marzeKusu(k.nakup, k.prodej)).filter(Boolean);
  const podle = new Map();
  for (const c of obchody) {
    const klic = `${c.domena}|${c.mimo}`;
    const o = podle.get(klic);
    if (!o) podle.set(klic, { ...c, do: c.cena });
    else {
      o.do = Math.max(o.do, c.cena);
      if (c.cena < o.cena) Object.assign(o, c, { do: o.do });
    }
  }
  const trh = [...podle.values()].sort((a, b) => a.mimo - b.mimo || a.cena - b.cena || a.domena.localeCompare(b.domena));
  const platne = trh.filter((o) => !o.mimo);
  return {
    nakup: rozsah(kusy.map((k) => k.nakup)),
    prodej: rozsah(kusy.map((k) => k.prodej)),
    marze: rozsah(marze.map((m) => m.pct)),
    marzeKc: rozsah(marze.map((m) => m.kc)),
    // Bez jediné platné ceny je rozsah null, ale obchody mimo rozsah zůstanou vidět.
    trh: trh.length ? { rozsah: rozsah(platne.flatMap((o) => [o.cena, o.do])), obchody: trh } : null,
  };
}

const kusDilny = (pole) => ({ nakup: kladne(pole.nakupCenaDph) === null ? null : kladne(pole.nakupCenaDph) / DPH, prodej: kladne(pole.cena) });
const kusToneracku = (pole) => ({ nakup: kladne(pole.costPrice), prodej: kladne(pole.price) === null ? null : Math.round(kladne(pole.price)) });

/** Ceny záznamů stránky: Map id → { nakup, prodej, marze, marzeKc, trh }, každé { od, do } nebo null; trh = { rozsah, obchody }. */
export async function cenySeznamu(sql, shopId, schema, tabulka, zaznamy) {
  const nastaveni = cenoveSloupce(schema, tabulka);
  if (!nastaveni) return null;
  const ids = zaznamy.map((z) => z.id);

  if (schema.nazev === 'dilna' && tabulka.klic === 'produkty') {
    const varianty = await sql`
      SELECT id, pole FROM sortiment_zaznamy
       WHERE shop_id = ${shopId} AND tabulka = 'varianty' AND pole -> 'produkt' ->> 0 = ANY(${ids})`;
    const ceny = await cenyKonkurence(sql, shopId, varianty.map((v) => v.id));
    return new Map(zaznamy.map((z) => {
      const vsechny = varianty.filter((v) => v.pole.produkt[0] === z.id);
      const zobrazene = vsechny.filter((v) => v.pole.zobrazeno === true);
      const nase = zobrazene.length ? zobrazene : vsechny;
      const kusy = nase.length ? nase.map((v) => ({ ...kusDilny(v.pole), stranky: ceny.get(v.id) })) : [{ nakup: null, prodej: kladne(z.pole.zakladniCena) }];
      return [z.id, souhrn(kusy)];
    }));
  }

  if (tabulka.klic === 'multipacky') {
    const napln = new Map((await sql`
      SELECT id, pole -> 'costPrice' AS nakup FROM sortiment_zaznamy
       WHERE shop_id = ${shopId} AND id = ANY(${zaznamy.flatMap((z) => z.pole.productLinks ?? [])})`).map((n) => [n.id, kladne(n.nakup)]));
    return new Map(zaznamy.map((z) => {
      const nakupy = (z.pole.productLinks ?? []).map((id) => napln.get(id) ?? null);
      const nakup = nakupy.length && !nakupy.includes(null) ? nakupy.reduce((a, b) => a + b, 0) : null;
      return [z.id, souhrn([{ ...kusToneracku(z.pole), nakup }])];
    }));
  }

  const ceny = await cenyKonkurence(sql, shopId, ids);
  const kus = schema.nazev === 'dilna' ? kusDilny : kusToneracku;
  return new Map(zaznamy.map((z) => [z.id, souhrn([{ ...kus(z.pole), stranky: ceny.get(z.id) }])]));
}

/* ── Filtr a řazení podle cen ───────────────────────────────── */

const MARZE_NIZKA = 20;

/** Volby filtru Ceny: [kód, popisek, jen s cenou na trhu, podmínka souhrnu]. */
const FILTRY_CEN = Object.freeze([
  ['drazsi', 'Dražší než trh', true, (c) => Boolean(c.prodej && c.trh?.rozsah && c.prodej.od > c.trh.rozsah.do)],
  ['levnejsi', 'Levnější než trh', true, (c) => Boolean(c.prodej && c.trh?.rozsah && c.prodej.do < c.trh.rozsah.od)],
  ['bez-trhu', 'Bez ceny na trhu', true, (c) => !c.trh?.rozsah],
  ['nizka-marze', `Marže pod ${MARZE_NIZKA} %`, false, (c) => Boolean(c.marze && c.marze.od < MARZE_NIZKA)],
  ['bez-nakupu', 'Chybí nákupní cena', false, (c) => !c.nakup],
]);

/** Volby filtru Ceny pro tabulku: [[kód, popisek]], prázdné bez cenových sloupců. */
export const filtryCen = (cenove) => (cenove ? FILTRY_CEN.filter(([, , trh]) => !trh || cenove.trh).map(([k, n]) => [k, n]) : []);

export const splnujeFiltrCen = (kod, ceny) => FILTRY_CEN.find(([k]) => k === kod)[3](ceny);

/** Hodnota souhrnu, podle které se řadí sloupec; null jde vždy na konec. */
const HODNOTY_RAZENI = Object.freeze({
  nakup: (c) => c.nakup?.od ?? null,
  prodej: (c) => c.prodej?.od ?? null,
  marze: (c) => c.marze?.od ?? null,
  trh: (c) => c.trh?.rozsah?.od ?? null,
});

/** Řazení z adresy („marze“ vzestupně, „-marze“ sestupně): { klic, dolu } nebo null. */
export function razeniCen(cenove, text) {
  const klic = text.replace(/^-/, '');
  if (!cenove || !(klic === 'nazev' || Object.hasOwn(HODNOTY_RAZENI, klic)) || (klic === 'trh' && !cenove.trh)) return null;
  return { klic, dolu: text.startsWith('-') };
}

const nazvy = new Intl.Collator('cs', { numeric: true, sensitivity: 'base' });

/** Seřadí [{ titulek, ceny }] (nová kopie); při shodě zůstává původní pořadí. */
export function seradCeny(radky, { klic, dolu }) {
  const smer = dolu ? -1 : 1;
  if (klic === 'nazev') return [...radky].sort((a, b) => smer * nazvy.compare(a.titulek, b.titulek));
  const h = HODNOTY_RAZENI[klic];
  return [...radky].sort((a, b) => {
    const [x, y] = [h(a.ceny), h(b.ceny)];
    if (x === null || y === null) return (x === null) - (y === null);
    return smer * (x - y);
  });
}

const cislo = (n, mist) => n.toLocaleString('cs-CZ', { minimumFractionDigits: mist, maximumFractionDigits: mist });

/** „39 Kč“, „24,80–27,30 Kč“, „33 %“; pomlčka bez hodnoty. */
export function textRozsahu(r, jednotka = 'Kč') {
  if (!r) return '–';
  const mist = jednotka === 'Kč' && [r.od, r.do].some((n) => Math.abs(n - Math.round(n)) >= 0.005) ? 2 : 0;
  const [od, doo] = [cislo(r.od, mist), cislo(r.do, mist)];
  const oddelovac = r.od < 0 || r.do < 0 ? ' až ' : '–';
  return `${od === doo ? od : od + oddelovac + doo}\u00a0${jednotka}`;
}
