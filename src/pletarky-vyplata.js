// Odměna pletařky: jaký doklad dostane, co k němu chybí, kolik přijde na účet
// a jestli už je zaplaceno. Jen pravidla, bez zápisu, e-mailu a Fastify.
//
// Zvlášť je kvůli src/pletarky-postup.js, který z nich skládá zakázku: tenhle
// modul proto o něm neví. Kdo má na odměnu nárok a kdy ji jde schválit, je tam,
// zápisy (údaje k výplatě a odměny) jsou v src/pletarky-odmeny.js.

import { prazskeDatum, pridejDny } from './prazsky-cas.js';
import { SAZBA_DPH } from './marketing/kpi.js';

/** Do kolika dnů od předání kusu má přijít vlastní faktura (bod 6.6 podmínek). */
const FAKTURA_PO_PREDANI_DNU = 15;

/**
 * Den, kdy odměna odešla z účtu (DATE), nebo NULL. Alias `odm` = pletarky_odmeny.
 * Jediné místo, které ví, že je zaplaceno: den pohybu v bance, na který ukazuje
 * její doklad (párování i interní doklad), jinak ručně zapsaný den platby,
 * kterou s dokladem spárovat nejde. Stav Zaplacena ani paid_date nestačí: bez
 * platby je nastaví ruční změna stavu i import z POHODY.
 */
export const vyplacenoSql = (sql) => sql`COALESCE(
  (SELECT t.transaction_date FROM receipts d JOIN accounting_bank_transactions t ON t.id = d.bank_tx_id
    WHERE d.id = odm.receipt_id),
  (SELECT t.transaction_date FROM accounting_invoices d JOIN accounting_bank_transactions t ON t.id = d.bank_transaction_id
    WHERE d.id = odm.invoice_id),
  odm.vyplaceno_dne)`;

/**
 * Jaký doklad k odměně patří podle dnešních údajů pletařky:
 *   'doklad'     – Doklad o odměně, vystaví SEIL (bez IČO);
 *   'vyuctovani' – vyúčtování, které za ni s jejím souhlasem vystaví SEIL
 *                  (IČO, neplátce DPH);
 *   'faktura'    – vlastní, pošle ji sama (bez souhlasu a každý plátce DPH).
 * vyuctovaniAt = od kdy souhlas s vyúčtováním platí, null = neplatí.
 */
export function druhDokladu({ ico, platceDph, vyuctovaniAt }) {
  if (platceDph) return 'faktura';
  if (!ico) return 'doklad';
  return vyuctovaniAt ? 'vyuctovani' : 'faktura';
}

/** Co je v údajích k výplatě potřeba, v pořadí formuláře. Vlastní faktura nese jméno i adresu sama. */
const POTREBNE_UDAJE = Object.freeze({
  doklad: ['jmeno', 'adresa', 'narozeni', 'ucet'],
  vyuctovani: ['jmeno', 'adresa', 'ucet'],
  faktura: ['ucet'],
});

const maUdaj = (udaje, pole) => (pole === 'adresa' ? Boolean(udaje.ulice && udaje.mesto && udaje.psc) : Boolean(udaje[pole]));

/**
 * Co pro ten druh dokladu chybí: pole z 'jmeno', 'adresa', 'narozeni', 'ucet',
 * prázdné = nic. Bere { jmeno, ulice, mesto, psc, narozeni, ucet }, null = ještě
 * nic nevyplnila.
 */
export const chybiUdaje = (druh, udaje) => POTREBNE_UDAJE[druh].filter((pole) => !maUdaj(udaje ?? {}, pole));

/**
 * Kolik z odměny bez DPH přijde na účet, na haléř. S DPH jen té, která byla
 * plátcem už v závazném potvrzení (bez něj podle profilu) a je jím i teď. Bez
 * částky null. U vlastní faktury je to jen čekaná částka, platí ta na faktuře.
 * Bere řádek nactiZakazky().
 */
export function kVyplate(castka, z) {
  if (castka === null) return null;
  const halere = Math.round(Number(castka) * 100);
  const bylaPlatce = z.potvrzeni ? z.potvrzeni.pletarkaPlatceDph : z.platce_dph;
  return (bylaPlatce && z.platce_dph ? Math.round((halere * (100 + SAZBA_DPH)) / 100) : halere) / 100;
}

/**
 * Do kdy má pletařka poslat vlastní fakturu (YYYY-MM-DD). Když souhlas
 * s vyúčtováním zrušila až po předání, počítá se to od zrušení: do té doby jsme
 * doklad slibovali my. U jiného dokladu a bez předání null. Bere řádek
 * nactiZakazky().
 */
export function fakturaDo(z) {
  if (z.doklad !== 'faktura' || !z.predano_at) return null;
  const [od] = [prazskeDatum(z.predano_at), prazskeDatum(z.vyuctovani_zruseno_at)].filter(Boolean).sort().reverse();
  return pridejDny(od, FAKTURA_PO_PREDANI_DNU);
}
