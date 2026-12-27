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
 */

import { cenyKonkurence } from './konkurence.js';
import { DELITEL_DPH_DILNA as DPH } from './sortiment-vypocty.js';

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

function souhrn(kusy, obchody) {
  const marze = kusy.map((k) => marzeKusu(k.nakup, k.prodej)).filter(Boolean);
  const podle = new Map();
  for (const c of obchody) {
    const o = podle.get(c.domena);
    if (!o) podle.set(c.domena, { ...c, do: c.cena });
    else {
      o.do = Math.max(o.do, c.cena);
      if (c.cena < o.cena) Object.assign(o, c, { do: o.do });
    }
  }
  const trh = [...podle.values()].sort((a, b) => a.cena - b.cena || a.domena.localeCompare(b.domena));
  return {
    nakup: rozsah(kusy.map((k) => k.nakup)),
    prodej: rozsah(kusy.map((k) => k.prodej)),
    marze: rozsah(marze.map((m) => m.pct)),
    marzeKc: rozsah(marze.map((m) => m.kc)),
    trh: trh.length ? { od: trh[0].cena, do: Math.max(...trh.map((o) => o.do)), obchody: trh } : null,
  };
}

const kusDilny = (pole) => ({ nakup: kladne(pole.nakupCenaDph) === null ? null : kladne(pole.nakupCenaDph) / DPH, prodej: kladne(pole.cena) });
const kusToneracku = (pole) => ({ nakup: kladne(pole.costPrice), prodej: kladne(pole.price) === null ? null : Math.round(kladne(pole.price)) });

/** Ceny záznamů stránky: Map id → { nakup, prodej, marze, marzeKc, trh }, každé { od, do } nebo null. */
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
      const kusy = nase.length ? nase.map((v) => kusDilny(v.pole)) : [{ nakup: null, prodej: kladne(z.pole.zakladniCena) }];
      return [z.id, souhrn(kusy, nase.flatMap((v) => ceny.get(v.id) ?? []))];
    }));
  }

  if (tabulka.klic === 'multipacky') {
    const napln = new Map((await sql`
      SELECT id, pole -> 'costPrice' AS nakup FROM sortiment_zaznamy
       WHERE shop_id = ${shopId} AND id = ANY(${zaznamy.flatMap((z) => z.pole.productLinks ?? [])})`).map((n) => [n.id, kladne(n.nakup)]));
    return new Map(zaznamy.map((z) => {
      const nakupy = (z.pole.productLinks ?? []).map((id) => napln.get(id) ?? null);
      const nakup = nakupy.length && !nakupy.includes(null) ? nakupy.reduce((a, b) => a + b, 0) : null;
      return [z.id, souhrn([{ ...kusToneracku(z.pole), nakup }], [])];
    }));
  }

  const ceny = await cenyKonkurence(sql, shopId, ids);
  const kus = schema.nazev === 'dilna' ? kusDilny : kusToneracku;
  return new Map(zaznamy.map((z) => [z.id, souhrn([kus(z.pole)], ceny.get(z.id) ?? [])]));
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
