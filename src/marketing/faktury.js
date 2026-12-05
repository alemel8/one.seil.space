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
 *   faktura patří jemu; jinak je nepřiřazená a počítá se jen do součtu všech
 *   e-shopů.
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
 * náklady, náklady z API), měsíce s nákladem z API a ruční náklady
 * zasahující do měsíců faktur. Jen aktivní e-shopy.
 */
export async function pokrytiFaktur(sql, od, do_) {
  const zacatek = prvniDen(od);
  const konec = posledniDenMesice(do_);
  const [pouziti, apiMesice, rucni] = await Promise.all([
    sql`SELECT DISTINCT x.shop_id, x.platform FROM (
          SELECT shop_id, platform FROM marketing_sources
          UNION SELECT shop_id, platform FROM marketing_manual_costs
          UNION SELECT DISTINCT shop_id, platform FROM marketing_daily_stats WHERE segment_kind = '' AND cost > 0
        ) x JOIN shops s ON s.id = x.shop_id AND s.active`,
    sql`SELECT shop_id, platform, to_char(date_trunc('month', date), 'YYYY-MM') AS mesic
          FROM marketing_daily_stats
         WHERE segment_kind = '' AND cost > 0 AND date BETWEEN ${zacatek} AND ${konec}
         GROUP BY 1, 2, 3`,
    sql`SELECT shop_id, platform, date_from::text AS date_from, date_to::text AS date_to, invoice_id
          FROM marketing_manual_costs
         WHERE date_from <= ${konec} AND date_to >= ${zacatek}`,
  ]);
  return { pouziti, apiMesice, rucni };
}

/**
 * Rozhodne o každé faktuře: komu patří a jestli se počítá. Čistá funkce
 * (testy bez databáze). Vrací faktury s `eshopId` (null = nepřiřazená),
 * `mesic` („YYYY-MM“) a `stav`:
 *   'zapocteno' – počítá se do nákladů,
 *   'api'       – platforma má za měsíc náklady z API, faktura jen ke kontrole,
 *   'rucne'     – měsíc kryje ruční náklad (nebo je na ruční náklad navázaná),
 *   'bez-kurzu' – cizí měna bez kurzu ČNB, nepočítá se.
 */
export function vyhodnotFaktury(faktury, { pouziti = [], apiMesice = [], rucni = [] }, aktivniEshopy = []) {
  const aktivni = new Set(aktivniEshopy.map(Number));
  const eshopyPlatformy = new Map();
  for (const r of pouziti) {
    if (!aktivni.has(Number(r.shop_id))) continue;
    const s = eshopyPlatformy.get(r.platform) ?? new Set();
    s.add(Number(r.shop_id));
    eshopyPlatformy.set(r.platform, s);
  }
  const navazane = new Map(rucni.filter(r => r.invoice_id).map(r => [r.invoice_id, Number(r.shop_id)]));

  return faktury.map(f => {
    const d = f.dodavatel;
    const mesic = f.duzp.slice(0, 7);
    const zacatek = `${mesic}-01`;
    const konec = posledniDenMesice(zacatek);

    // Navázaná na ruční náklad: patří jeho e-shopu a je započtená přes něj.
    if (navazane.has(f.id)) {
      return { ...f, platform: d.platform, eshopId: navazane.get(f.id), mesic, od: zacatek, do: konec, stav: 'rucne' };
    }

    const eshopy = new Set();
    for (const p of d.kontrola) for (const id of eshopyPlatformy.get(p) ?? []) eshopy.add(id);
    const eshopId = eshopy.size === 1 ? [...eshopy][0] : null;
    // Pokrytí se hledá u e-shopu faktury, u nepřiřazené u kteréhokoli.
    const tenEshop = (shopId) => eshopId == null || Number(shopId) === eshopId;

    let stav = 'zapocteno';
    if (apiMesice.some(r => tenEshop(r.shop_id) && d.kontrola.includes(r.platform) && r.mesic === mesic)) stav = 'api';
    else if (rucni.some(r => tenEshop(r.shop_id) && d.kontrola.includes(r.platform)
      && jenDatum(r.date_from) <= konec && jenDatum(r.date_to) >= zacatek)) stav = 'rucne';
    else if (f.zaklad == null) stav = 'bez-kurzu';

    return { ...f, platform: d.platform, eshopId, mesic, od: zacatek, do: konec, stav };
  });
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
