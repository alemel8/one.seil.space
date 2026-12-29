// Náklady firmy – jediné místo, kde se sčítají.
//
// Dokud šlo jen o „součet přijatých faktur", vešel se vzorec do šablony
// (prehled.ejs) a na domovskou stránku zvlášť. Se třemi zdroji by se ty
// kopie dřív nebo později rozešly a nikdo by nepoznal proč.
//
// Co do nákladů patří a co ne:
//   přijaté faktury   ano
//   účtenky           ano – dosud se nepočítaly vůbec, takže zisk byl nadhodnocený
//   mzdy              ano, ale „náklady firmy" (hrubá + odvody zaměstnavatele),
//                     ne to, co odešlo z účtu
//   zálohy zaměstnanci NE – je to pohledávka za zaměstnancem (335), ne náklad
//   zrušená odměna    NE – stornovaný doklad pletařky (zrusenaOdmenaSql()),
//                     ostatní stornované doklady ano
//
// A do cashflow se nepřidává nic: mzdy i zálohy z účtu už odešly a banka
// je vidí, takže by se započítaly dvakrát.
//
// Cizí měny: doklad v EUR nebo USD se přepočítá na koruny denním kurzem ČNB
// ke dni dokladu (castka_czk v migrations/049_kurzy_cnb.sql, kurzy stahuje
// src/kurzy-cnb.js). Doklad, ke kterému kurz ještě není, se do součtu
// nepřičte – eura sečtená jako koruny jsou horší než chybějící částka –
// a ohlásí se v poli `meny`, ať přehled neříká, že je úplný.

import { zrusenaOdmenaSql } from './doklad-odmeny.js';

// Částka řádku v korunách (`k.czk`) a kód jeho měny (`k.mena`). Každá tabulka
// má měnu a den dokladu jinde; mzdové listy měnu nemají, jsou v korunách.
const vKorunach = {
  faktura: sql => sql`CROSS JOIN LATERAL (SELECT
    castka_czk(f.total_amount, f.currency, COALESCE(f.taxable_date, f.issue_date)) AS czk,
    mena_kod(f.currency) AS mena) k`,
  uctenka: sql => sql`CROSS JOIN LATERAL (SELECT
    castka_czk(r.total_amount, r.currency, r.receipt_date) AS czk, mena_kod(r.currency) AS mena) k`,
  platba: sql => sql`CROSS JOIN LATERAL (SELECT
    castka_czk(p.amount, p.currency, p.paid_on) AS czk, mena_kod(p.currency) AS mena) k`,
};
// Tržby: vydané faktury snížené o dobropisy (záporné částky, migrace 100).
// Stornovaný dobropis je vystavený omylem a fakturu nesnižuje.
const vydaneSDobropisy = sql => sql`(f.type = 'issued' OR (f.type = 'dobropis' AND f.status <> 'Storno'))`;
const souhrn = sql => sql`COALESCE(SUM(k.czk),0)::float8 AS v, COUNT(*)::int AS n,
  COUNT(*) FILTER (WHERE k.mena <> 'CZK')::int AS cizi,
  COUNT(*) FILTER (WHERE k.czk IS NULL)::int AS bez_kurzu`;

const meny = (...souhrny) => ({
  cizi: souhrny.reduce((s, r) => s + (r.cizi || 0), 0),
  bezKurzu: souhrny.reduce((s, r) => s + (r.bez_kurzu || 0), 0),
});

/**
 * Náklady za období rozpadlé podle zdroje.
 * Mzda se řadí do měsíce, ZA který je, ne podle data výplaty – mzda za
 * červen je nákladem června, i když se posílá v polovině července.
 */
export async function naklady(sql, from, to) {
  const [[faktury], [uctenky], [mzdy], [platby]] = await Promise.all([
    sql`SELECT ${souhrn(sql)}
          FROM accounting_invoices f ${vKorunach.faktura(sql)}
         WHERE f.type = 'received' AND f.issue_date BETWEEN ${from} AND ${to} AND NOT ${zrusenaOdmenaSql.faktura(sql)}`,
    sql`SELECT ${souhrn(sql)}
          FROM receipts r ${vKorunach.uctenka(sql)}
         WHERE r.receipt_date BETWEEN ${from} AND ${to} AND NOT ${zrusenaOdmenaSql.uctenka(sql)}`,
    sql`SELECT COALESCE(SUM(company_cost),0)::float8 AS v, COUNT(*)::int AS n
          FROM hr_payroll_runs WHERE period BETWEEN ${from} AND ${to}`,
    sql`SELECT ${souhrn(sql)}
          FROM hr_payroll_items p ${vKorunach.platba(sql)}
         WHERE p.kind <> 'zaloha' AND p.paid_on BETWEEN ${from} AND ${to}`,
  ]);
  const zdroje = {
    faktury: faktury.v, uctenky: uctenky.v, mzdy: mzdy.v, platby: platby.v,
  };
  return {
    ...zdroje,
    celkem: zdroje.faktury + zdroje.uctenky + zdroje.mzdy + zdroje.platby,
    pocty: { faktury: faktury.n, uctenky: uctenky.n, mzdy: mzdy.n, platby: platby.n },
    meny: meny(faktury, uctenky, platby),
  };
}

/** Tržby za období. Zatím jediný zdroj, ale drží se u nákladů, ať je to na jednom místě. */
export async function trzby(sql, from, to) {
  const [issued] = await sql`
    SELECT ${souhrn(sql)}
      FROM accounting_invoices f ${vKorunach.faktura(sql)}
     WHERE ${vydaneSDobropisy(sql)} AND f.issue_date BETWEEN ${from} AND ${to}`;
  return { celkem: issued.v, pocet: issued.n, meny: meny(issued) };
}

// ── Rozpad po zdrojích a krocích grafu (domovská stránka) ──────
//
// Přehled filtruje podle zdrojů v prohlížeči, bez dalšího dotazu: proto
// sem jde všechno najednou, každý zdroj se svou řadou po krocích. Podmínky
// jsou tytéž jako v trzby() a naklady() výše a součet všech zdrojů se
// s nimi musí rovnat (hlídá test/prehled-domu.test.js).
//
// Zdroje příjmů: vydané faktury mimo e-shopy („fakturace“) a každý e-shop
// zvlášť podle objednávky, ke které faktura patří. Zdroje nákladů: přijaté
// faktury, účtenky a mzdy (mzdové listy + vyplacené odměny a proplacené
// nákupy, bez záloh – viz hlavička souboru).

export const KROKY_GRAFU = ['day', 'week', 'month'];

/** DPH faktury v korunách, týž den kurzu jako částka (alias `f`). */
const dphFaktur = sql => sql`COALESCE(SUM(castka_czk(f.vat_amount, f.currency, COALESCE(f.taxable_date, f.issue_date))),0)::float8 AS dph`;

/** SQL kroku grafu jako „YYYY-MM-DD“ jeho začátku; `sloupec` je pevný název sloupce DATE. */
const krokSql = (sql, krok, sloupec) =>
  sql`to_char(date_trunc(${krok}, ${sql.unsafe(sloupec)}::timestamp), 'YYYY-MM-DD')`;

/**
 * Tržby a náklady za období po zdrojích, každý s řadou po krocích grafu
 * (`krok` = day, week, nebo month; týden začíná pondělím).
 *
 * Vrací pole `{ id, druh: 'prijem'|'naklad', eshop?, celkem, pocet, cizi,
 * bezKurzu, dph, rada: { 'YYYY-MM-DD': Kč }, radaDph }`: fakturace a tři
 * zdroje nákladů vždy, e-shop jen s fakturou v období (slugem, název
 * a vzhled doplní volající). DPH mají jen faktury (vydané = výstup, přijaté
 * = vstup), ve stejném přepočtu kurzem jako dosud Finanční přehled.
 */
export async function financePoZdrojich(sql, from, to, krok = 'month', rozsah = null) {
  if (!KROKY_GRAFU.includes(krok)) throw new Error(`financePoZdrojich: neznámý krok ${krok}`);
  // Rozsah e-shopů (pole id, src/rozsah-eshopu.js): jen doklady těch e-shopů.
  // Vydaná faktura patří e-shopu objednávky, bez objednávky e-shopu své řady
  // (f.shop_id); přijatá jen s vyplněným e-shopem. Účtenky a mzdy e-shop
  // nemají, omezený je nevidí. Bez rozsahu (null) beze změny.
  const omezeny = Array.isArray(rozsah);
  const eshopPrijmu = omezeny ? sql`COALESCE(o.shop_id, f.shop_id)` : sql`o.shop_id`;
  const zadne = Promise.resolve([]);
  const [prijmy, faktury, uctenky, mzdy, platby] = await Promise.all([
    sql`SELECT ${krokSql(sql, krok, 'f.issue_date')} AS b, COALESCE(s.slug, '') AS eshop, ${souhrn(sql)}, ${dphFaktur(sql)}
          FROM accounting_invoices f
          LEFT JOIN shop_orders o ON o.id = f.order_id
          LEFT JOIN shops s ON s.id = ${eshopPrijmu}
          ${vKorunach.faktura(sql)}
         WHERE ${vydaneSDobropisy(sql)} AND f.issue_date BETWEEN ${from} AND ${to}
           ${omezeny ? sql`AND ${eshopPrijmu} = ANY(${rozsah}::int[])` : sql``}
         GROUP BY 1, 2`,
    sql`SELECT ${krokSql(sql, krok, 'f.issue_date')} AS b, ${souhrn(sql)}, ${dphFaktur(sql)}
          FROM accounting_invoices f ${vKorunach.faktura(sql)}
         WHERE f.type = 'received' AND f.issue_date BETWEEN ${from} AND ${to} AND NOT ${zrusenaOdmenaSql.faktura(sql)}
           ${omezeny ? sql`AND f.shop_id = ANY(${rozsah}::int[])` : sql``}
         GROUP BY 1`,
    omezeny ? zadne : sql`SELECT ${krokSql(sql, krok, 'r.receipt_date')} AS b, ${souhrn(sql)}
          FROM receipts r ${vKorunach.uctenka(sql)}
         WHERE r.receipt_date BETWEEN ${from} AND ${to} AND NOT ${zrusenaOdmenaSql.uctenka(sql)}
         GROUP BY 1`,
    omezeny ? zadne : sql`SELECT ${krokSql(sql, krok, 'period')} AS b, COALESCE(SUM(company_cost),0)::float8 AS v, COUNT(*)::int AS n
          FROM hr_payroll_runs WHERE period BETWEEN ${from} AND ${to}
         GROUP BY 1`,
    omezeny ? zadne : sql`SELECT ${krokSql(sql, krok, 'p.paid_on')} AS b, ${souhrn(sql)}
          FROM hr_payroll_items p ${vKorunach.platba(sql)}
         WHERE p.kind <> 'zaloha' AND p.paid_on BETWEEN ${from} AND ${to}
         GROUP BY 1`,
  ]);

  const zdroje = new Map();
  const zdroj = (id, druh, eshop) => {
    if (!zdroje.has(id)) {
      zdroje.set(id, { id, druh, ...(eshop ? { eshop } : {}), celkem: 0, pocet: 0, cizi: 0, bezKurzu: 0, dph: 0, rada: {}, radaDph: {} });
    }
    return zdroje.get(id);
  };
  const pricti = (z, r) => {
    z.celkem += r.v;
    z.pocet += r.n;
    z.cizi += r.cizi || 0;
    z.bezKurzu += r.bez_kurzu || 0;
    z.rada[r.b] = (z.rada[r.b] || 0) + r.v;
    if (r.dph) {
      z.dph += r.dph;
      z.radaDph[r.b] = (z.radaDph[r.b] || 0) + r.dph;
    }
  };

  // Omezený má z pevných zdrojů jen přijaté faktury svých e-shopů.
  const pevne = omezeny ? [['faktury', 'naklad']]
    : [['fakturace', 'prijem'], ['faktury', 'naklad'], ['uctenky', 'naklad'], ['mzdy', 'naklad']];
  for (const [id, druh] of pevne) zdroj(id, druh);
  for (const r of prijmy) pricti(r.eshop ? zdroj(`eshop:${r.eshop}`, 'prijem', r.eshop) : zdroj('fakturace', 'prijem'), r);
  for (const r of faktury) pricti(zdroje.get('faktury'), r);
  for (const r of uctenky) pricti(zdroje.get('uctenky'), r);
  for (const r of [...mzdy, ...platby]) pricti(zdroje.get('mzdy'), r);

  return [...zdroje.values()];
}

/** Popisek pod číslo nákladů, aby bylo poznat, z čeho se skládá. */
export function popisNakladu(n) {
  const casti = [];
  if (n.pocty.faktury) casti.push(`${n.pocty.faktury} faktur`);
  if (n.pocty.uctenky) casti.push(`${n.pocty.uctenky} účtenek`);
  if (n.pocty.mzdy)    casti.push(`${n.pocty.mzdy} mezd`);
  if (n.pocty.platby)  casti.push(`${n.pocty.platby} plateb`);
  return casti.length ? casti.join(' · ') : 'Přijaté faktury, účtenky a mzdy';
}

const tvar = (n, jeden, dva, pet) => (n === 1 ? jeden : n >= 2 && n <= 4 ? dva : pet);

/**
 * Druhý řádek pod částku, když v ní jsou doklady v cizí měně. Prázdný,
 * když je všechno v korunách. Chybějící kurz má přednost: součet je pak
 * nižší, než by měl být, a to musí být vidět.
 */
export function popisPrepoctu(m) {
  if (!m) return '';
  if (m.bezKurzu) {
    return `Bez kurzu ČNB, v součtu chybí: ${m.bezKurzu} ${tvar(m.bezKurzu, 'doklad', 'doklady', 'dokladů')}`;
  }
  if (m.cizi) return `Cizí měna v Kč kurzem ČNB: ${m.cizi} ${tvar(m.cizi, 'doklad', 'doklady', 'dokladů')}`;
  return '';
}
