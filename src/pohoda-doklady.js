/**
 * Co doklad potřebuje z databáze, než jde do POHODY: položky, částku v korunách,
 * platbu z banky, objednávku a vzor účtování. Uzávěrka i ruční export to berou
 * odtud, aby se týž doklad účtoval oběma cestami stejně.
 */

import { symbolOdmenySql } from './doklad-odmeny.js';
import { historiePredkontaci, najdiVzor } from './pohoda-vzor.js';

/** Den, podle kterého faktura `i` patří do přiznání: DUZP, dobropis pozdější z opravy a vystavení (§ 42 odst. 6 ZDPH). */
export const denDphSql = (sql) => sql`
  CASE WHEN i.type = 'dobropis' THEN GREATEST(COALESCE(i.taxable_date, i.issue_date), i.issue_date)
       ELSE COALESCE(i.taxable_date, i.issue_date) END`;

/**
 * Částka faktury `i` v korunách a kurz, bez kurzu null. Kurz je z předchozího pracovního
 * dne jako v POHODĚ: ČNB ho vyhlašuje odpoledne, ráno platí ještě včerejší.
 */
export const czkSql = (sql) => sql`
  castka_czk(i.total_amount, i.currency, (${denDphSql(sql)}) - 1)::float8 AS _czk,
  kurz_czk(i.currency, (${denDphSql(sql)}) - 1)::float8 AS _kurz`;

export async function sPolozkami(sql, faktury) {
  if (!faktury.length) return [];
  const polozky = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ANY(${faktury.map((f) => f.id)}) ORDER BY id`;
  const podle = new Map(faktury.map((f) => [f.id, []]));
  for (const p of polozky) podle.get(p.invoice_id).push(p);
  return faktury.map((f) => ({ ...f, _items: podle.get(f.id) }));
}

/**
 * Doplní dokladům `_vs_platby` (symbol spárované platby, u vydané i přes její zálohovou
 * fakturu), `_objednavka` { cislo, den, eshop, dobirka } a `_vzor` z předchozích dokladů partnera.
 * Hromadná výplata dobírek a karet je v bance spárovaná s interním dokladem, její symbol
 * k jedné faktuře nepatří. Doklad o odměně pletařky má symbol odměny i před zaplacením.
 */
export async function doplnProPohodu(sql, doklady) {
  const faktury = doklady.filter((d) => d._type !== 'receipt').map((d) => d.id);
  const uctenky = doklady.filter((d) => d._type === 'receipt').map((d) => d.id);
  const navic = await sql`
    SELECT i.id, o.order_number AS cislo, (o.created_at AT TIME ZONE 'Europe/Prague')::date::text AS den, COALESCE(s.name, '') AS eshop, o.payment_method = 'Dobírka' AS dobirka,
           (SELECT t.variable_symbol FROM accounting_bank_transactions t
             WHERE t.matched_invoice_id IN (i.id, i.proforma_invoice_id) AND t.variable_symbol ~ '[1-9]'
             ORDER BY t.transaction_date, t.id LIMIT 1) AS vs
      FROM accounting_invoices i
      LEFT JOIN shop_orders o ON o.id = i.order_id
      LEFT JOIN shops s ON s.id = o.shop_id
     WHERE i.id = ANY(${faktury})`;
  const platbyUctenek = await sql`
    SELECT DISTINCT ON (matched_receipt_id) matched_receipt_id AS id, variable_symbol AS vs FROM accounting_bank_transactions
     WHERE matched_receipt_id = ANY(${uctenky}) AND variable_symbol ~ '[1-9]' ORDER BY matched_receipt_id, transaction_date, id`;
  const odmeny = await sql`SELECT r.id, ${symbolOdmenySql(sql, sql`r.id`)} AS vs FROM receipts r WHERE r.id = ANY(${uctenky})`;
  const symbolOdmeny = new Map(odmeny.map((r) => [r.id, r.vs]));
  const [podleFaktury, podleUctenky] = [navic, platbyUctenek].map((radky) => new Map(radky.map((r) => [r.id, r])));

  const historie = {};
  for (const type of ['received', 'issued']) {
    if (doklady.some((d) => d._type !== 'receipt' && !d.pohoda_predkontace && (d.type === 'received') === (type === 'received'))) {
      historie[type] = await historiePredkontaci(sql, type);
    }
  }
  return doklady.map((d) => {
    if (d._type === 'receipt') return { ...d, _vs_platby: symbolOdmeny.get(d.id) ?? podleUctenky.get(d.id)?.vs };
    const n = podleFaktury.get(d.id);
    // Dobropis se účtuje jako faktury téhož zákazníka.
    const type = d.type === 'dobropis' ? 'issued' : d.type;
    return {
      ...d,
      _vs_platby: n?.vs,
      _objednavka: n?.cislo ? { cislo: n.cislo, den: n.den, eshop: n.eshop, dobirka: n.dobirka } : null,
      _vzor: d.pohoda_predkontace ? null : najdiVzor({ ...d, type }, historie[type] ?? []),
    };
  });
}
