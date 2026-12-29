/**
 * Daňový doklad k přijaté platbě: objednávka zaplacená předem (převod, karta)
 * a zrušená dřív, než dostala fakturu.
 *
 * Povinnost přiznat DPH vznikla už přijetím peněz (§ 20a odst. 2 ZDPH, zboží
 * i sazba jsou z objednávky známé), i když se nic nedodalo. Vrácení peněz
 * mění výši přijaté úplaty a daň opravuje (§ 42 odst. 1 písm. c). Zálohová
 * faktura daňovým dokladem není, dobropis se k ní vystavit nedá. Proto dva
 * doklady: doklad k přijaté platbě s datem přijetí peněz a k němu dobropis.
 *
 * Doklad je vydaná faktura s příznakem `doklad_k_platbe`: číslo z řady e-shopu,
 * DUZP a úhradu určuje uhradaFakturyObjednavky() jako u běžné faktury. Dobropis,
 * export do POHODY i přehledy ho tak berou bez výjimek a tržba vyjde nula.
 *
 * Dobírka sem nepatří: bez faktury za ni nikdo nezaplatil a daň nevznikla.
 */

import { denPlatbyKartou } from './danovy-doklad.js';
import { jenDatum } from './prazsky-cas.js';
import { pokrytiZalohove } from './zaplaceni-zalohove.js';

/**
 * Přijatá platba objednávky bez faktury: { den, castka, mena } nebo null.
 * U karty rozhoduje paid_at, u objednávky před stornem i stav Zaplaceno
 * (denPlatbyKartou), proto volající předává řádek načtený před změnou stavu.
 */
export function prijataPlatba(order, { invoice = null, proforma = null } = {}) {
  if (!order || invoice) return null;
  const castka = Number(order.total_price);
  if (!(castka > 0)) return null;
  const den = order.payment_method === 'Bankovní převod'
    ? (proforma?.status === 'Zaplacena' ? jenDatum(proforma.paid_date) : null)
    : order.payment_method === 'Platba kartou' ? denPlatbyKartou(order) : null;
  return den ? { den, castka, mena: order.currency || 'CZK' } : null;
}

export const CHYBY_DOKLADU_K_PLATBE = Object.freeze({
  __proto__: null,
  neni: 'Objednávka nemá zaplacenou platbu bez faktury, doklad k platbě není potřeba.',
  castka: 'Přijaté platby se nerovnají částce objednávky. Doklad k platbě vystavte ručně na skutečně přijatou částku.',
});

export class ChybaDokladuKPlatbe extends Error {
  constructor(kod) {
    super(CHYBY_DOKLADU_K_PLATBE[kod] ?? kod);
    this.kod = kod;
  }
}

/**
 * Vystaví doklad k přijaté platbě a vrátí ho. Pod zámkem objednávky a po
 * novém ověření, že fakturu mezitím nevystavil nikdo jiný. Částka dokladu je
 * částka objednávky; přeplatek ani nedoplatek nad 1 Kč sám nevystaví.
 */
export async function vystavDokladKPlatbe(sql, { order, now = new Date() }) {
  const { podZamkemObjednavky } = await import('./vyrizeni-objednavky.js');
  const { generateInvoiceForOrder } = await import('./routes/invoices.js');
  return podZamkemObjednavky(sql, order.id, async (tx) => {
    const [invoice] = await tx`
      SELECT id FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'issued' AND status <> 'Storno' LIMIT 1`;
    const [proforma] = await tx`
      SELECT * FROM accounting_invoices
       WHERE order_id = ${order.id} AND type = 'proforma' AND status <> 'Storno'
       ORDER BY created_at DESC, id DESC LIMIT 1`;
    const platba = prijataPlatba(order, { invoice, proforma });
    if (!platba) throw new ChybaDokladuKPlatbe('neni');
    if (order.payment_method === 'Bankovní převod') {
      const p = await pokrytiZalohove(tx, proforma);
      if (Math.abs(p.zaplaceno - platba.castka) > 1) throw new ChybaDokladuKPlatbe('castka');
    }
    const doklad = await generateInvoiceForOrder(tx, order, { fromProforma: proforma, now });
    const [hotovy] = await tx`
      UPDATE accounting_invoices
         SET doklad_k_platbe = TRUE, taxable_date = ${platba.den}, paid_date = ${platba.den},
             notes = ${`Daňový doklad k přijaté platbě za objednávku ${order.order_number}`}
       WHERE id = ${doklad.id} RETURNING *`;
    return hotovy;
  });
}

/**
 * Storno zaplacené objednávky bez faktury: doklad k přijaté platbě a hned
 * dobropis na celou částku. E-mail (null = na adresu zákazníka, '' = neposílat)
 * nese oba doklady. Když selže dobropis, doklad zůstane a dobropis jde
 * vystavit z jeho detailu. Vrací { doklad, dobropis, odeslani }.
 */
export async function vystavDokladySeStornem(sql, { order, email = null, uzivatelId = null, log = null, now = new Date() }) {
  const doklad = await vystavDokladKPlatbe(sql, { order, now });
  const { vystavAOdesliDobropis } = await import('./routes/invoices.js');
  const { dobropis, odeslani } = await vystavAOdesliDobropis(sql, {
    invoiceId: doklad.id, duvod: 'storno', email, uzivatelId, log,
  });
  return { doklad, dobropis, odeslani };
}
