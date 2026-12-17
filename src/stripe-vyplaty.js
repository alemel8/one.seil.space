/**
 * Výplaty Stripe interním dokladem (src/interni-doklady.js, migrace 098).
 *
 * Výplata Stripe přichází z 2533960302/2600 „STRIPE TECHNOLOGY EU“ s VS 0
 * a zprávou „STRIPE“, takže z pohybu se nic nevyčte. Rozpis dá API Stripe:
 * každý e-shop má vlastní Stripe účet (Toneráček, Dílna; Osami zatím platby
 * kartou nemá) a One SEIL ho čte omezeným klíčem jen pro čtení
 * STRIPE_READ_KEY_<E-SHOP> (rk_live_…, oprávnění Balance, Payouts, Charges,
 * PaymentIntents a Account na čtení). Rozhodnutí majitele 17. 12. 2026.
 *
 * Ověřeno na výplatách Dílny 4., 10. a 15. 12. 2026 (16. 12. jen čtením):
 *   - výplata = součet netto jejích transakcí zůstatku (balance_transactions
 *     s filtrem payout), na haléř;
 *   - platba (charge, u některých metod payment) nese v metadatech platby
 *     číslo objednávky (Toneráček orderNumber, Dílna dv_orderNumber, Osami
 *     osami_orderNumber) a její brutto se rovná vydané faktuře objednávky;
 *   - poplatek za platbu (fee) patří do měsíce platby, Radar (stripe_fee)
 *     do měsíce dne v popisu „Radar (2026-11-30): Standard“, i když ho
 *     Stripe strhne až další den; tak sedí měsíční faktury Stripe za
 *     poplatky JLYTYMPZ-2026-11 (Dílna, 36,42) i 0UQB6VVQ-2026-11
 *     (Toneráček, 31,22). Číslo faktury začíná posledními 8 znaky účtu;
 *   - příspěvek Stripe Climate (contribution) na faktuře za poplatky není,
 *     v dokladu je řádkem „jiné“.
 *
 * Doklad výplaty: + vydané faktury plateb, − poplatky po měsících (řádek
 * poplatku s `obdobi`), − Climate = výplata. Automat ho uloží jen, když
 * výplata v obou účtech sedí právě jedna (částka a den připsání), každá
 * platba má svou fakturu ve stejné částce a ve výplatě není nic jiného
 * (vratka, spor, úprava). Jinak výplata čeká a ruční formulář nabídne
 * rozpis s tím, co se najít nepodařilo. Výplaty na sobě nezávisí, takže
 * jedna čekající nezastaví ostatní (na rozdíl od dobírek Zásilkovny).
 *
 * Měsíční fakturu Stripe za poplatky (přijatá, číslo <účet8>-RRRR-MM)
 * automat uhradí, když platné řádky poplatků toho účtu a měsíce dají
 * přesně její částku: poplatky jednoho měsíce bývají ve víc výplatách,
 * faktura je tedy zaplacená, až je vyplacený celý měsíc. Pohyb v bance
 * nedostane, řádky na ni odkazují (faktura_poplatku_id).
 */

import { ChybaDokladu, VYPLATY_OD, druhPohybu, zalozInterniDoklad } from './interni-doklady.js';

/** Účet, ze kterého Stripe posílá výplaty (oba e-shopy). */
export const UCET_VYPLAT_STRIPE = '2533960302/2600';

const API = 'https://api.stripe.com/v1/';
const KLIC_ENV = /^STRIPE_READ_KEY_([A-Z0-9_]+)$/;
/** Jen omezený ostrý klíč: plný klíč (sk_) by uměl i zapisovat, testovací nevidí ostrá data. */
const OMEZENY_KLIC = /^rk_live_[A-Za-z0-9]+$/;
/** Výplata se v bance objeví v den připsání nebo pár dní po něm. */
const OKNO_DNI_PRED = 5;
const OKNO_DNI_PO = 2;
const MAX_STRAN = 20;

/** Proč výplata Stripe nemá hotový doklad, řečí obsluhy. */
export const DUVODY_STRIPE = Object.freeze({
  'neni-stripe': 'Pohyb není příjem od Stripe.',
  'bez-klice': 'One SEIL nemá klíč ke Stripe (STRIPE_READ_KEY_<E-SHOP>), rozpis výplaty nezjistí.',
  api: 'Stripe se nepodařilo zeptat. Automat to zkusí znovu při dalším stažení z banky.',
  'chybi-vyplata': 'Ve Stripe není výplata s touto částkou a dnem připsání.',
  'vic-vyplat': 'Částka a den sedí na víc výplat Stripe, nejde poznat, která to je.',
  'vyplata-v-dokladu': 'Tahle výplata Stripe už je v jiném platném interním dokladu.',
  'rucni-vyplata': 'Výplata byla zadaná ve Stripe ručně, rozpis po platbách Stripe nedává.',
  'jine-transakce': 'Výplata obsahuje i něco jiného než platby a poplatky (vratka, spor, úprava). Doplňte to ručně.',
  'nesedi-stripe': 'Transakce výplaty ve Stripe nedávají její částku.',
  faktury: 'Některé platbě chybí faktura nebo nesedí její částka. Doplňte ji ručně, nebo počkejte, až faktura vznikne.',
  nesedi: 'Faktury, poplatky a příspěvky nedávají částku pohybu.',
  zruseny: 'Interní doklad tohoto pohybu už jednou někdo zrušil, automat ho proto sám nezakládá.',
});

/** Problémy jednotlivých plateb (rozpis ve formuláři). */
export const PROBLEMY_PLATEB = Object.freeze({
  'bez-cisla': 'platba nemá číslo objednávky',
  'bez-objednavky': 'objednávka v One SEIL není',
  'bez-faktury': 'objednávka zatím nemá fakturu',
  'vic-faktur': 'objednávka má víc vydaných faktur',
  castka: 'částka faktury se liší od platby',
  mena: 'faktura je v jiné měně',
  zlikvidovana: 'faktura už má pohyb nebo je v jiném dokladu',
});

const halere = (x) => Math.round(Number(x) * 100);
const zHaleru = (h) => (h / 100).toFixed(2);
const MESIC_PRAHA = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit' });
const DEN_PRAHA = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Měsíc RRRR-MM v Praze z času Stripe (sekundy). */
export const mesicStripe = (epoch) => MESIC_PRAHA.format(new Date(epoch * 1000));
/** Den RRRR-MM-DD v Praze z času Stripe (sekundy). */
export const denStripe = (epoch) => DEN_PRAHA.format(new Date(epoch * 1000));

/** Měsíc z popisu Radaru „Radar (2026-11-30): Standard“, jinak null. */
export function mesicRadaru(popis) {
  const m = /\((\d{4})-(\d{2})-\d{2}\)/.exec(String(popis ?? ''));
  return m ? `${m[1]}-${m[2]}` : null;
}

/** Číslo objednávky z metadat platby: orderNumber, dv_orderNumber, osami_orderNumber… */
export function cisloObjednavky(metadata) {
  for (const [k, v] of Object.entries(metadata ?? {})) {
    if (/(^|_)orderNumber$/.test(k) && String(v ?? '').trim()) return String(v).trim();
  }
  return null;
}

/** Popis řádku poplatku: „Poplatky Stripe 11/2026“. */
export const popisPoplatku = (obdobi) => `Poplatky Stripe ${obdobi.slice(5)}/${obdobi.slice(0, 4)}`;
export const POPIS_CLIMATE = 'Příspěvek Stripe Climate';

/**
 * Klíče ze Stripe podle env: STRIPE_READ_KEY_<E-SHOP> → [{ eshop, klic }],
 * e-shop malými písmeny (toneracek, dilnavlnenka). Jiný než omezený ostrý
 * klíč se nepoužije.
 */
export function uctyStripe(env = process.env) {
  return Object.entries(env)
    .map(([k, v]) => [KLIC_ENV.exec(k), String(v ?? '').trim()])
    .filter(([m, v]) => m && OMEZENY_KLIC.test(v))
    .sort(([a], [b]) => a[1].localeCompare(b[1]))
    .map(([m, klic]) => ({ eshop: m[1].toLowerCase(), klic }));
}

/**
 * Volání API Stripe: (klic, cesta) → JSON. Chyba nese jen adresu a stav,
 * nikdy klíč. STRIPE_API_URL přesměruje volání na falešný server testů.
 */
export function stripeApi({ fetchFn = fetch, timeoutMs = 20_000, zaklad = process.env.STRIPE_API_URL || API } = {}) {
  return async (klic, cesta) => {
    const res = await fetchFn(zaklad + cesta, {
      headers: { authorization: `Bearer ${klic}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const telo = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Stripe ${cesta.split('?')[0]}: ${res.status} ${telo?.error?.type ?? ''}`.trim());
    return telo;
  };
}

async function vse(api, klic, cesta) {
  const out = [];
  let po = null;
  for (let i = 0; i < MAX_STRAN; i++) {
    const j = await api(klic, `${cesta}${cesta.includes('?') ? '&' : '?'}limit=100${po ? `&starting_after=${po}` : ''}`);
    out.push(...(j.data ?? []));
    if (!j.has_more || !j.data?.length) return out;
    po = j.data.at(-1).id;
  }
  throw new Error(`Stripe ${cesta.split('?')[0]}: víc než ${MAX_STRAN * 100} záznamů`);
}

const idUctu = new Map();
/** acct_… účtu klíče (nemění se, drží se v paměti procesu). */
async function ucetKlice(api, klic) {
  if (!idUctu.has(klic)) idUctu.set(klic, (await api(klic, 'account')).id);
  return idUctu.get(klic);
}

/** Předpona měsíční faktury za poplatky: posledních 8 znaků účtu velkými písmeny. */
export const predponaFaktury = (ucet) => String(ucet ?? '').slice(-8).toUpperCase();

/**
 * Rozpis transakcí jedné výplaty (bez API a databáze): platby, poplatky po
 * měsících, Climate a to, co automat nezná. Částky v haléřích, poplatky
 * a Climate kladně. `soucetH` je součet netto (má dát výplatu).
 */
export function rozpisVyplaty(transakce) {
  const platby = [];
  const poplatky = new Map();
  const nezname = [];
  let climateH = 0;
  let soucetH = 0;
  const pridejPoplatek = (obdobi, h) => { if (h) poplatky.set(obdobi, (poplatky.get(obdobi) ?? 0) + h); };
  for (const t of transakce) {
    if (t.type === 'payout') continue;
    soucetH += t.net;
    if (String(t.currency ?? '').toLowerCase() !== 'czk') { nezname.push({ typ: t.type, castkaH: t.net, popis: `měna ${t.currency}` }); continue; }
    if (t.type === 'charge' || t.type === 'payment') {
      const zdroj = t.source && typeof t.source === 'object' ? t.source : {};
      const pi = zdroj.payment_intent && typeof zdroj.payment_intent === 'object' ? zdroj.payment_intent : {};
      const md = { ...(pi.metadata ?? {}), ...(zdroj.metadata ?? {}) };
      platby.push({
        id: t.id, castkaH: t.amount, poplatekH: t.fee, objednavka: cisloObjednavky(md),
        obchod: md.obchod || null, den: denStripe(t.created),
      });
      pridejPoplatek(mesicStripe(t.created), t.fee);
    } else if (t.type === 'stripe_fee') {
      pridejPoplatek(mesicRadaru(t.description) ?? mesicStripe(t.created), -t.net);
    } else if (t.type === 'contribution') {
      climateH += -t.net;
    } else {
      nezname.push({ typ: t.type, castkaH: t.net, popis: t.description ?? '' });
    }
  }
  return {
    platby, climateH, nezname, soucetH,
    poplatky: [...poplatky].sort(([a], [b]) => a.localeCompare(b)).map(([obdobi, castkaH]) => ({ obdobi, castkaH })),
  };
}

/** Řádky dokladu za poplatky a Climate (záporně). */
function radkyPoplatku(rozpis) {
  return [
    ...rozpis.poplatky.filter((p) => p.castkaH).map((p) => ({
      druh: 'poplatek', obdobi: p.obdobi, popis: popisPoplatku(p.obdobi), castka: zHaleru(-p.castkaH),
    })),
    ...(rozpis.climateH ? [{ druh: 'jine', popis: POPIS_CLIMATE, castka: zHaleru(-rozpis.climateH) }] : []),
  ];
}

/** Ke každé platbě vydanou fakturu objednávky, nebo problém (PROBLEMY_PLATEB). */
async function fakturyPlateb(sql, platby, { eshop, mena }) {
  const cisla = [...new Set(platby.map((p) => p.objednavka).filter(Boolean))];
  const nalezy = cisla.length ? await sql`
    SELECT o.order_number, s.slug, i.id AS invoice_id, i.number, i.total_amount, i.status, i.currency,
           i.bank_transaction_id,
           EXISTS (SELECT 1 FROM interni_doklady_radky r WHERE r.invoice_id = i.id AND r.platny) AS v_dokladu
      FROM shop_orders o
      JOIN shops s ON s.id = o.shop_id
      LEFT JOIN accounting_invoices i ON i.order_id = o.id AND i.type = 'issued' AND i.status <> 'Storno'
     WHERE o.order_number = ANY(${cisla})` : [];
  return platby.map((p) => {
    if (!p.objednavka) return { ...p, problem: 'bez-cisla' };
    const obj = nalezy.filter((n) => n.order_number === p.objednavka && n.slug === (p.obchod || eshop));
    if (!obj.length) return { ...p, problem: 'bez-objednavky' };
    const faktury = obj.filter((n) => n.invoice_id);
    if (!faktury.length) return { ...p, problem: 'bez-faktury' };
    if (faktury.length > 1) return { ...p, problem: 'vic-faktur' };
    const [f] = faktury;
    const faktura = { id: f.invoice_id, number: f.number, status: f.status, total_amount: f.total_amount };
    if ((f.currency || 'CZK') !== mena) return { ...p, faktura, problem: 'mena' };
    if (halere(f.total_amount) !== p.castkaH) return { ...p, faktura, problem: 'castka' };
    if (f.bank_transaction_id != null || f.v_dokladu) return { ...p, faktura, problem: 'zlikvidovana' };
    return { ...p, faktura, problem: null };
  });
}

/**
 * Návrh dokladu k výplatě Stripe `t` (řádek pohybu s `datum`). Vrací
 * { eshop, ucet, payout, rozpis, platby, radky } nebo bez `radky` s `duvod`
 * (DUVODY_STRIPE); `castecne` jsou pak řádky, které se najít podařilo
 * (pro ruční formulář). API Stripe jen čte.
 */
export async function navrhVyplatyStripe(sql, t, { ucty = uctyStripe(), api = stripeApi() } = {}) {
  if (t.type !== 'credit' || druhPohybu(t) !== 'stripe') return { duvod: 'neni-stripe' };
  if (!ucty.length) return { duvod: 'bez-klice' };
  const mena = (t.currency || 'CZK').toUpperCase();
  const cil = halere(t.amount);
  const den = Math.floor(Date.parse(`${t.datum}T12:00:00Z`) / 1000);
  const od = den - OKNO_DNI_PRED * 86_400;
  const doDne = den + OKNO_DNI_PO * 86_400;

  const nalezene = [];
  for (const u of ucty) {
    const vyplaty = await vse(api, u.klic, `payouts?arrival_date[gte]=${od}&arrival_date[lte]=${doDne}`);
    for (const p of vyplaty) {
      if (p.amount === cil && String(p.currency).toUpperCase() === mena && ['paid', 'in_transit'].includes(p.status)) {
        nalezene.push({ ucetKlice: u, payout: p });
      }
    }
  }
  if (!nalezene.length) return { duvod: 'chybi-vyplata' };
  if (nalezene.length > 1) return { duvod: 'vic-vyplat', vyplaty: nalezene.map((n) => ({ eshop: n.ucetKlice.eshop, id: n.payout.id })) };

  const [{ ucetKlice: u, payout }] = nalezene;
  const zaklad = {
    eshop: u.eshop, ucet: await ucetKlice(api, u.klic),
    payout: { id: payout.id, amount: payout.amount, pripsani: denStripe(payout.arrival_date), automatic: payout.automatic },
  };
  const [jinde] = await sql`SELECT cislo FROM interni_doklady WHERE stripe_payout_id = ${payout.id} AND zrusen_at IS NULL`;
  if (jinde) return { ...zaklad, duvod: 'vyplata-v-dokladu', doklad: jinde.cislo };
  if (!payout.automatic) return { ...zaklad, duvod: 'rucni-vyplata' };

  const transakce = await vse(api, u.klic,
    `balance_transactions?payout=${encodeURIComponent(payout.id)}&expand[]=data.source&expand[]=data.source.payment_intent`);
  const rozpis = rozpisVyplaty(transakce);
  const platby = await fakturyPlateb(sql, rozpis.platby, { eshop: u.eshop, mena });
  const castecne = [
    ...platby.filter((p) => p.faktura && !p.problem).map((p) => ({ invoiceId: p.faktura.id })),
    ...radkyPoplatku(rozpis),
  ];
  const vysledek = { ...zaklad, rozpis, platby, castecne };
  if (rozpis.nezname.length) return { ...vysledek, duvod: 'jine-transakce' };
  if (rozpis.soucetH !== payout.amount) return { ...vysledek, duvod: 'nesedi-stripe' };
  if (platby.some((p) => p.problem)) return { ...vysledek, duvod: 'faktury' };

  const soucet = platby.reduce((a, p) => a + p.castkaH, 0)
    - rozpis.poplatky.reduce((a, p) => a + p.castkaH, 0) - rozpis.climateH;
  if (soucet !== cil) return { ...vysledek, duvod: 'nesedi' };
  return { ...vysledek, radky: castecne };
}

/**
 * Měsíční faktury Stripe za poplatky, které už řádky poplatků přesně
 * pokrývají: zaplatí je (ke dni posledního dokladu) a řádkům dá odkaz.
 * Vrací čísla uhrazených faktur.
 */
export async function uhradFakturyPoplatku(sql, { log } = {}) {
  const faktury = await sql`
    SELECT i.id, i.number, i.supplier_number, i.total_amount
      FROM accounting_invoices i
     WHERE i.type = 'received' AND i.status IN ('Nezaplacena', 'Po splatnosti')
       AND i.bank_transaction_id IS NULL AND i.supplier ~* 'stripe'
       AND NOT EXISTS (SELECT 1 FROM interni_doklady_radky r WHERE r.invoice_id = i.id AND r.platny)
     ORDER BY i.issue_date, i.id`;
  const uhrazeno = [];
  for (const f of faktury) {
    const m = /^([A-Z0-9]{8})-(\d{4})-(\d{2})$/i.exec(String(f.supplier_number || f.number || '').trim());
    if (!m) continue;
    const predpona = m[1].toUpperCase();
    const obdobi = `${m[2]}-${m[3]}`;
    const hotovo = await sql.begin(async (tx) => {
      const [z] = await tx`
        SELECT id FROM accounting_invoices
         WHERE id = ${f.id} AND status IN ('Nezaplacena', 'Po splatnosti') AND bank_transaction_id IS NULL
         FOR UPDATE`;
      if (!z) return false;
      const radky = await tx`
        SELECT r.id, r.castka, d.datum::text AS datum
          FROM interni_doklady_radky r JOIN interni_doklady d ON d.id = r.doklad_id
         WHERE r.druh = 'poplatek' AND r.platny AND d.zrusen_at IS NULL AND r.obdobi = ${obdobi}
           AND r.faktura_poplatku_id IS NULL AND upper(right(d.stripe_ucet, 8)) = ${predpona}
         FOR UPDATE OF r`;
      const soucet = -radky.reduce((a, r) => a + halere(r.castka), 0);
      if (!radky.length || soucet !== halere(f.total_amount)) return false;
      await tx`UPDATE interni_doklady_radky SET faktura_poplatku_id = ${f.id} WHERE id = ANY(${radky.map((r) => r.id)})`;
      const posledni = radky.map((r) => r.datum).sort().at(-1);
      await tx`
        UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${posledni}::date, modified_at = NOW()
         WHERE id = ${f.id}`;
      return true;
    });
    if (hotovo) {
      uhrazeno.push(f.supplier_number || f.number);
      log?.info?.({ faktura: f.supplier_number || f.number, castka: f.total_amount }, 'Faktura Stripe za poplatky uhrazena srážkami z výplat');
    }
  }
  return uhrazeno;
}

/**
 * Automat po stažení z Fio: interní doklady k výplatám Stripe, které
 * přesně sedí, pak úhrada měsíčních faktur za poplatky. Bez klíčů nedělá
 * nic. Vrací { zalozeno: [čísla], ceka: [{ txId, duvod }], faktury: [čísla] }.
 */
export async function zpracujVyplatyStripe(sql, { od = VYPLATY_OD, log, ucty = uctyStripe(), api = stripeApi() } = {}) {
  const vysledek = { zalozeno: [], ceka: [], faktury: [] };
  if (!ucty.length) return vysledek;
  const pohyby = await sql`
    SELECT t.id, t.type, t.amount, t.currency, t.variable_symbol, t.counterparty_account, t.counterparty_name,
           t.message, t.transaction_date::text AS datum,
           EXISTS (SELECT 1 FROM interni_doklady d WHERE d.bank_transaction_id = t.id) AS mel_doklad
      FROM accounting_bank_transactions t
     WHERE t.type = 'credit' AND t.transaction_date >= ${od}::date
       AND t.matched_invoice_id IS NULL AND t.matched_receipt_id IS NULL AND t.matched_interni_doklad_id IS NULL
       AND (replace(t.counterparty_account, ' ', '') = ${UCET_VYPLAT_STRIPE}
            OR t.counterparty_name ~* 'stripe' OR t.message ~* 'stripe')
     ORDER BY t.transaction_date, t.id`;
  for (const p of pohyby) {
    if (p.mel_doklad) { vysledek.ceka.push({ txId: p.id, duvod: 'zruseny' }); continue; }
    let navrh;
    try {
      navrh = await navrhVyplatyStripe(sql, p, { ucty, api });
    } catch (err) {
      log?.warn?.({ pohyb: p.id, chyba: err.message }, 'Výplatu Stripe se nepodařilo dohledat');
      vysledek.ceka.push({ txId: p.id, duvod: 'api' });
      continue;
    }
    if (!navrh.radky) {
      log?.info?.({ pohyb: p.id, castka: p.amount, duvod: navrh.duvod, vyplata: navrh.payout?.id,
        problemy: navrh.platby?.filter((x) => x.problem).map((x) => `${x.objednavka ?? '?'}: ${x.problem}`) },
      'Výplata Stripe čeká na ruční interní doklad');
      vysledek.ceka.push({ txId: p.id, duvod: navrh.duvod });
      continue;
    }
    try {
      const d = await zalozInterniDoklad(sql, {
        txId: p.id, radky: navrh.radky, automaticky: true,
        popis: `Výplata Stripe ${navrh.eshop}, ${navrh.payout.id}`,
        stripe: { payoutId: navrh.payout.id, ucet: navrh.ucet },
      });
      vysledek.zalozeno.push(d.cislo);
      log?.info?.({ pohyb: p.id, doklad: d.cislo, vyplata: navrh.payout.id, platby: navrh.platby.length },
        'Výplata Stripe zlikvidována interním dokladem');
    } catch (err) {
      if (!(err instanceof ChybaDokladu)) throw err;
      log?.warn?.({ pohyb: p.id, chyba: err.kod }, 'Interní doklad k výplatě Stripe se nezaložil');
      vysledek.ceka.push({ txId: p.id, duvod: err.kod });
    }
  }
  vysledek.faktury = await uhradFakturyPoplatku(sql, { log });
  return vysledek;
}
