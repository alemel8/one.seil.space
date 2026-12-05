/**
 * Náklady na reklamu z přijatých faktur.
 *
 * Faktury reklamních platforem (Google, Seznam, Meta, Heureka) leží
 * v Účetnictví jako přijaté faktury. Marketing je pozná podle dodavatele
 * (IČO, DIČ, případně název) a započítá jejich základ bez DPH, aby přehled
 * znal náklady i u platformy, která nemá napojené API a nikdo je nezadal
 * ručně.
 *
 * ## Pravidla (rozhodnutí uživatele z 5. 12. 2026)
 *
 * - **Částka** = základ bez DPH v korunách (cizí měna kurzem ČNB ke dni
 *   DUZP, castka_czk z migrace 049). Faktura bez kurzu se nepřičte a přehled
 *   to řekne.
 * - **Kdy** = celý kalendářní měsíc DUZP (`taxable_date`, jinak den
 *   vystavení); částka se po dnech měsíce rozprostře rovnoměrně jako ruční
 *   náklad. Google fakturuje měsíc zpětně, Seznam dobití kreditu – den
 *   útraty faktura nezná, měsíc je poctivá přesnost.
 * - **Přednost má API a ruční zadání**: má-li platforma za tentýž měsíc
 *   náklad z API, nebo do měsíce zasahuje ruční náklad téže platformy, faktura
 *   se nepočítá a slouží jen ke kontrole (fakturováno proti naměřenému).
 *   Faktura navázaná na ruční náklad (`marketing_manual_costs.invoice_id`)
 *   je započtená přes něj. Nic se tak nesčítá dvakrát.
 * - **E-shop**: platformu „používá“ e-shop, který ji má v napojení, v ručních
 *   nákladech nebo v datech z API. Používá-li ji právě jeden aktivní e-shop,
 *   faktura patří jemu.
 * - **Víc e-shopů** (doplněno týž den): faktura se rozpočítá podle podílu
 *   jejich nákladů z API na platformě (u Seznamu Sklik i Zboží.cz) – v měsíci
 *   DUZP, a když ten měsíc data z API nemá (to je právě započtená faktura),
 *   za celou dobu, kterou API zná. Kdo z nich nemá žádný náklad z API, dostane
 *   nulu. Bez nákladů z API u kteréhokoli z nich zůstane faktura nepřiřazená
 *   a počítá se jen do součtu všech e-shopů.
 * - **Shoda částky** (doplněno týž den po kontrole produkce): Google a Meta
 *   fakturují každý reklamní účet zvlášť. Odpovídá-li základ faktury nákladu
 *   z API jediného z těch e-shopů za platformu v měsíci DUZP (±2 %, aspoň
 *   1 Kč), patří faktura celá jemu a podíly se nepočítají.
 * - **Vznik e-shopu**: e-shop přichází v úvahu, jen pokud v měsíci DUZP už
 *   fungoval: nejstarší z data založení, první objednávky, prvních dat
 *   z API a prvního ručního nákladu. Faktura z doby, kdy žádný z e-shopů
 *   platformy ještě nebyl, je jen v součtu všech e-shopů.
 *
 * Dodavatel se pozná podle klíče IČO/DIČ (ico_klic z migrace 045: bez
 * mezer, předpony CZ a úvodních nul) a teprve bez něj podle názvu. Seznam
 * fakturuje Sklik i Zboží.cz jednou fakturou, proto platforma `sklik` hlídá
 * přednost i proti datům `zbozi`.
 */

import { jenDatum } from '../prazsky-cas.js';
import { posledniDenMesice, rozdilDni, vyctiDny } from './obdobi.js';
import { zaokrouhli2 } from './normalizace.js';

/**
 * Reklamní dodavatelé. `klice` jsou hodnoty ico_klic() (IČO i DIČ),
 * `nazev` je záloha pro fakturu bez IČO. `kontrola` = platformy denních
 * statistik a ručních nákladů, které stejnou útratu nesou.
 */
export const DODAVATELE_REKLAMY = [
  { platform: 'google_ads', popis: 'Google Ireland', klice: ['IE6388047V'], nazev: /\bgoogle\s+ireland\b/i, kontrola: ['google_ads'] },
  { platform: 'sklik', popis: 'Seznam.cz', klice: ['26168685'], nazev: /^\s*seznam\.cz\b/i, kontrola: ['sklik', 'zbozi'] },
  { platform: 'meta', popis: 'Meta Platforms Ireland', klice: ['IE9692928F'], nazev: /\b(meta\s+platforms|facebook)\s+ireland\b/i, kontrola: ['meta'] },
  // Heureka Group a.s., IČO 07822774 (ARES, faktury v Účetnictví od 2022).
  { platform: 'heureka', popis: 'Heureka Group', klice: ['7822774'], nazev: /\bheureka\s+group\b/i, kontrola: ['heureka'] },
];

/**
 * Názvy dodavatelů pro předvýběr v SQL. Regulární výrazy Postgresu nemají
 * \b (tam je to backspace), proto vlastní vzor; přesně třídí až
 * dodavatelReklamy().
 */
const NAZVY_SQL = '(google\\s+ireland|seznam\\.cz|(meta\\s+platforms|facebook)\\s+ireland|heureka\\s+group)';

/** Totéž co SQL ico_klic(): bez nealfanumerických znaků, velkými, bez CZ a úvodních nul. */
export function icoKlic(hodnota) {
  const s = String(hodnota ?? '').replace(/[^0-9A-Za-z]/g, '').toUpperCase().replace(/^CZ/, '').replace(/^0+/, '');
  return s || null;
}

/** Dodavatel faktury → položka DODAVATELE_REKLAMY, nebo null. */
export function dodavatelReklamy({ supplier, supplier_ico, supplier_dic } = {}) {
  const klice = [icoKlic(supplier_ico), icoKlic(supplier_dic)].filter(Boolean);
  if (klice.length) {
    const podleKlice = DODAVATELE_REKLAMY.find(d => d.klice.some(k => klice.includes(k)));
    if (podleKlice) return podleKlice;
    // Faktura s IČO jiné firmy není reklama, i kdyby se název podobal.
    return null;
  }
  return DODAVATELE_REKLAMY.find(d => d.nazev.test(String(supplier ?? ''))) ?? null;
}

const prvniDen = (d) => `${d.slice(0, 7)}-01`;

/**
 * Přijaté faktury reklamních dodavatelů s DUZP v měsících, které zasahují
 * do `[od, do]`. Dotaz bere kandidáty široce (klíč nebo název), přesně třídí
 * dodavatelReklamy(). `zaklad` je v korunách, null bez kurzu.
 */
export async function fakturyReklamy(sql, od, do_) {
  const klice = DODAVATELE_REKLAMY.flatMap(d => d.klice);
  const rows = await sql`
    SELECT f.id, f.number, f.internal_number, f.supplier, f.supplier_ico, f.supplier_dic, f.status, f.currency,
           COALESCE(f.taxable_date, f.issue_date)::text AS duzp,
           (CASE WHEN f.amount > 0 THEN f.amount ELSE f.total_amount - COALESCE(f.vat_amount, 0) END)::float8 AS zaklad_mena,
           castka_czk(CASE WHEN f.amount > 0 THEN f.amount ELSE f.total_amount - COALESCE(f.vat_amount, 0) END,
                      f.currency, COALESCE(f.taxable_date, f.issue_date))::float8 AS zaklad
      FROM accounting_invoices f
     WHERE f.type = 'received'
       AND f.status IS DISTINCT FROM 'Storno'
       AND COALESCE(f.taxable_date, f.issue_date) BETWEEN date_trunc('month', ${od}::date)::date
                                                      AND (date_trunc('month', ${do_}::date) + interval '1 month - 1 day')::date
       AND (ico_klic(f.supplier_ico) = ANY(${klice}) OR ico_klic(f.supplier_dic) = ANY(${klice})
            OR f.supplier ~* ${NAZVY_SQL})
     ORDER BY COALESCE(f.taxable_date, f.issue_date), f.id`;
  return rows
    .map(r => ({ ...r, dodavatel: dodavatelReklamy(r) }))
    .filter(r => r.dodavatel && r.duzp);
}

/**
 * Kdo co používá a co je pokryté: e-shopy podle platformy (napojení, ruční
 * náklady, náklady z API), náklady z API po měsících faktur a za celou dobu,
 * ruční náklady zasahující do měsíců faktur a od kdy který e-shop funguje.
 * Používání a vznik jen u aktivních e-shopů.
 */
export async function pokrytiFaktur(sql, od, do_) {
  const zacatek = prvniDen(od);
  const konec = posledniDenMesice(do_);
  const [pouziti, apiMesice, rucni, apiCelkem, vznik] = await Promise.all([
    sql`SELECT DISTINCT x.shop_id, x.platform FROM (
          SELECT shop_id, platform FROM marketing_sources
          UNION SELECT shop_id, platform FROM marketing_manual_costs
          UNION SELECT DISTINCT shop_id, platform FROM marketing_daily_stats WHERE segment_kind = '' AND cost > 0
        ) x JOIN shops s ON s.id = x.shop_id AND s.active`,
    sql`SELECT shop_id, platform, to_char(date_trunc('month', date), 'YYYY-MM') AS mesic, SUM(cost)::float8 AS cost
          FROM marketing_daily_stats
         WHERE segment_kind = '' AND cost > 0 AND date BETWEEN ${zacatek} AND ${konec}
         GROUP BY 1, 2, 3`,
    sql`SELECT shop_id, platform, date_from::text AS date_from, date_to::text AS date_to, invoice_id
          FROM marketing_manual_costs
         WHERE date_from <= ${konec} AND date_to >= ${zacatek}`,
    // Podíly pro rozpočítání faktury, jejíž měsíc data z API nemá.
    sql`SELECT shop_id, platform, SUM(cost)::float8 AS cost
          FROM marketing_daily_stats
         WHERE segment_kind = '' AND cost > 0
         GROUP BY 1, 2`,
    // Od kdy e-shop funguje: založení v One SEIL nestačí, objednávky
    // a statistiky mohou být převzaté zpětně. LEAST přeskočí NULL.
    sql`SELECT s.id AS shop_id, LEAST(
               (s.created_at AT TIME ZONE 'Europe/Prague')::date,
               (SELECT (min(o.created_at) AT TIME ZONE 'Europe/Prague')::date FROM shop_orders o WHERE o.shop_id = s.id),
               (SELECT min(d.date) FROM marketing_daily_stats d WHERE d.shop_id = s.id),
               (SELECT min(m.date_from) FROM marketing_manual_costs m WHERE m.shop_id = s.id)
             )::text AS od
          FROM shops s WHERE s.active`,
  ]);
  return { pouziti, apiMesice, rucni, apiCelkem, vznik };
}

/**
 * Rozhodne o každé faktuře: komu patří a jestli se počítá. Čistá funkce
 * (testy bez databáze). Vrací faktury s `eshopId` (jediný e-shop, jinak
 * null), `podily` (`[{ eshopId, podil }]`, součet 1; prázdné = jen v součtu
 * všech e-shopů), `rozpocet` (jak se rozhodlo mezi víc e-shopy: 'castka' =
 * shoda částky, 'mesic' | 'historie' = podle nákladů z API; jinak null),
 * `bezEshopu` (proč jsou podíly prázdné: 'nikdo' = platformu nepoužívá
 * žádný aktivní e-shop, 'pred-vznikem' = žádný z nich v měsíci DUZP ještě
 * nefungoval, 'bez-api' = víc e-shopů a žádná data z API; jinak null),
 * `mesic` („YYYY-MM“) a `stav`:
 *   'zapocteno' – počítá se do nákladů,
 *   'api'       – platforma má za měsíc náklady z API, faktura jen ke kontrole,
 *   'rucne'     – měsíc kryje ruční náklad (nebo je na ruční náklad navázaná),
 *   'bez-kurzu' – cizí měna bez kurzu ČNB, nepočítá se.
 */
export function vyhodnotFaktury(faktury, { pouziti = [], apiMesice = [], rucni = [], apiCelkem = [], vznik = [] }, aktivniEshopy = []) {
  const aktivni = new Set(aktivniEshopy.map(Number));
  const eshopyPlatformy = new Map();
  for (const r of pouziti) {
    if (!aktivni.has(Number(r.shop_id))) continue;
    const s = eshopyPlatformy.get(r.platform) ?? new Set();
    s.add(Number(r.shop_id));
    eshopyPlatformy.set(r.platform, s);
  }
  const navazane = new Map(rucni.filter(r => r.invoice_id).map(r => [r.invoice_id, Number(r.shop_id)]));
  // E-shop bez známého vzniku bereme jako fungující.
  const vznikEshopu = new Map(vznik.filter(r => r.od).map(r => [Number(r.shop_id), jenDatum(r.od)]));

  return faktury.map(f => {
    const d = f.dodavatel;
    const mesic = f.duzp.slice(0, 7);
    const zacatek = `${mesic}-01`;
    const konec = posledniDenMesice(zacatek);

    // Navázaná na ruční náklad: patří jeho e-shopu a je započtená přes něj.
    if (navazane.has(f.id)) {
      const id = navazane.get(f.id);
      return { ...f, platform: d.platform, eshopId: id, podily: [{ eshopId: id, podil: 1 }], rozpocet: null, bezEshopu: null, mesic, od: zacatek, do: konec, stav: 'rucne' };
    }

    // E-shopy platformy, které v měsíci DUZP už fungovaly.
    const pouzivaji = new Set();
    for (const p of d.kontrola) for (const id of eshopyPlatformy.get(p) ?? []) pouzivaji.add(id);
    const eshopy = new Set([...pouzivaji].filter(id => !(vznikEshopu.get(id) > konec)));
    const apiVMesici = apiMesice.filter(r => r.mesic === mesic);
    let eshopId = eshopy.size === 1 ? [...eshopy][0] : null;
    let podily = eshopId == null ? [] : [{ eshopId, podil: 1 }];
    let rozpocet = null;
    if (eshopy.size > 1) {
      eshopId = shodaCastky(apiVMesici, d.kontrola, eshopy, f.zaklad);
      if (eshopId != null) {
        podily = [{ eshopId, podil: 1 }];
        rozpocet = 'castka';
      } else {
        podily = podilyPodleNakladu(apiVMesici, d.kontrola, eshopy);
        rozpocet = podily.length ? 'mesic' : null;
        if (!podily.length) {
          podily = podilyPodleNakladu(apiCelkem, d.kontrola, eshopy);
          rozpocet = podily.length ? 'historie' : null;
        }
      }
    }
    const bezEshopu = podily.length ? null : !pouzivaji.size ? 'nikdo' : !eshopy.size ? 'pred-vznikem' : 'bez-api';
    // Pokrytí se hledá u e-shopu faktury, u nepřiřazené u kteréhokoli.
    const tenEshop = (shopId) => eshopId == null || Number(shopId) === eshopId;

    let stav = 'zapocteno';
    if (apiMesice.some(r => tenEshop(r.shop_id) && d.kontrola.includes(r.platform) && r.mesic === mesic)) stav = 'api';
    else if (rucni.some(r => tenEshop(r.shop_id) && d.kontrola.includes(r.platform)
      && jenDatum(r.date_from) <= konec && jenDatum(r.date_to) >= zacatek)) stav = 'rucne';
    else if (f.zaklad == null) stav = 'bez-kurzu';

    return { ...f, platform: d.platform, eshopId, podily, rozpocet, bezEshopu, mesic, od: zacatek, do: konec, stav };
  });
}

/** Náklady z API po e-shopech z `eshopy` za platformy `platformy`. */
function nakladyEshopu(radky, platformy, eshopy) {
  const naklady = new Map();
  for (const r of radky) {
    const id = Number(r.shop_id);
    if (!eshopy.has(id) || !platformy.includes(r.platform)) continue;
    naklady.set(id, (naklady.get(id) ?? 0) + (Number(r.cost) || 0));
  }
  return naklady;
}

/**
 * E-shop, jehož náklad z API za platformy odpovídá základu faktury (±2 %,
 * aspoň 1 Kč). Jen když odpovídá právě jeden; jinak null.
 */
function shodaCastky(radky, platformy, eshopy, zaklad) {
  if (!(zaklad > 0)) return null;
  const tolerance = Math.max(1, zaklad * 0.02);
  const shodne = [...nakladyEshopu(radky, platformy, eshopy)].filter(([, v]) => v > 0 && Math.abs(v - zaklad) <= tolerance);
  return shodne.length === 1 ? shodne[0][0] : null;
}

/**
 * Podíly e-shopů na nákladech z API za platformy `platformy`: jen e-shopy
 * z `eshopy` s nenulovým nákladem, součet 1. Bez nákladů prázdné pole.
 */
function podilyPodleNakladu(radky, platformy, eshopy) {
  const naklady = nakladyEshopu(radky, platformy, eshopy);
  const celkem = [...naklady.values()].reduce((s, v) => s + v, 0);
  if (!(celkem > 0)) return [];
  return [...naklady].filter(([, v]) => v > 0).sort((a, b) => a[0] - b[0]).map(([id, v]) => ({ eshopId: id, podil: v / celkem }));
}

/**
 * Faktura, jak ji vidí výběr e-shopů: celá ve výběru všech e-shopů, jinak
 * podíl vybraných (`zaklad` a `zaklad_mena` zmenšené, `zakladCely` celý).
 * Faktura bez podílu ve výběru → null.
 */
export function fakturaProVyber(f, ids, vsechnyEshopy) {
  if (vsechnyEshopy) return { ...f, podil: 1, zakladCely: f.zaklad };
  const podil = (f.podily ?? []).filter(p => ids.includes(p.eshopId)).reduce((s, p) => s + p.podil, 0);
  if (!(podil > 0)) return null;
  const cast = (v) => (v == null ? v : v * podil);
  return { ...f, podil, zakladCely: f.zaklad, zaklad: cast(f.zaklad), zaklad_mena: cast(f.zaklad_mena) };
}

/**
 * Započtené faktury rozpočítané na dny `[od, do]`: `{ 'YYYY-MM-DD': Kč }`
 * a součet. Faktura přispívá dny svého měsíce, které leží v období.
 */
export function nakladFakturyPoDnech(f, od, do_) {
  if (f.stav !== 'zapocteno' || !(f.zaklad > 0)) return {};
  const zacatek = f.od > od ? f.od : od;
  const konec = f.do < do_ ? f.do : do_;
  if (zacatek > konec) return {};
  const naDen = f.zaklad / (rozdilDni(f.od, f.do) + 1);
  return Object.fromEntries(vyctiDny(zacatek, konec).map(den => [den, naDen]));
}

/** Část faktury připadající na období, zaokrouhlená na haléře. */
export function nakladFakturyVObdobi(f, od, do_) {
  return zaokrouhli2(Object.values(nakladFakturyPoDnech(f, od, do_)).reduce((s, v) => s + v, 0));
}
