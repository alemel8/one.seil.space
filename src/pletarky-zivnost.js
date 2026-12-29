// Živnost pletařky a zakázky bez IČO: co má obsluha vědět, než pletařku vybere.
//
// S IČO se živnost ověřuje v ARES (src/ares.js). Karta poptávky na něj nečeká,
// stavy si doplní dodatečně (zivnostiOslovenych). Stav z chvíle výběru se uloží
// k oslovení (zivnostProVyber, sloupec zivnost). Bez IČO se počítají zakázky za
// posledních 12 měsíců (zakazekBezIco) a karta je porovná se
// shop_poptavky.zakazek_bez_ico. Obojí jen varuje, výběr nezastaví.
//
// Do logu nic: IČO fyzické osoby je osobní údaj.

import { nactiPlatceDph, nactiZivnost } from './ares.js';
import { prazskeDatum } from './prazsky-cas.js';
import { pridejMesice } from './poptavky.js';
import { ciselneId } from './pletarky-podminky.js';

/** Kolika pletařkám u jedné poptávky se živnost ověří a kolik dotazů na ARES běží najednou. */
const NEJVYS_OVERENI = 20;
const NAJEDNOU = 2;

/** Limit zakázek bez IČO se počítá za tolik měsíců zpátky (bod 13.1 podmínek spolupráce). */
const BEZ_ICO_MESICU = 12;

/** Stav živnosti z nactiZivnost() → věta pro obsluhu. */
export const VETY_ZIVNOSTI = Object.freeze({
  plati: 'Volná živnost podle ARES platí.',
  prerusena: 'Volná živnost je podle ARES přerušená.',
  zanikla: 'Volná živnost podle ARES skončila.',
  neni: 'Podle ARES u tohoto IČO volná živnost není.',
  nezjisteno: 'Živnost se teď nepodařilo ověřit.',
});
const VETA_PLATCE_DPH = 'Podle ARES je plátce DPH, zaškrtněte to na kartě pletařky.';

/**
 * Živnost pletařek s IČO, které u poptávky nabídly cenu (i vybrané, dokud nemá
 * závazné potvrzení). Nejvýš 20, po dvou najednou. Vrací
 * { [osloveniId]: { stav (jako nactiZivnost), text, dph } }, `dph` je věta, když
 * je podle ARES plátce DPH a na kartě to nemá, jinak null. Nic nepřepisuje.
 *
 * `volby` jde do ARES (fetchImpl, now).
 */
export async function zivnostiOslovenych(sql, poptavkaId, volby = {}) {
  const fronta = [...await sql`
    SELECT o.id, p.ico, p.platce_dph
      FROM poptavky_pletarky o JOIN pletarky p ON p.id = o.pletarka_id
     WHERE o.poptavka_id = ${String(poptavkaId)} AND p.ico <> ''
       AND (o.stav = 'nabidla' OR (o.stav = 'vybrana' AND o.potvrzeno_at IS NULL))
     ORDER BY o.id LIMIT ${NEJVYS_OVERENI}
  `];
  const zivnosti = {};
  const delnik = async () => {
    for (let r = fronta.shift(); r; r = fronta.shift()) {
      const { stav } = await nactiZivnost(r.ico, volby);
      const chybiDph = !r.platce_dph && await nactiPlatceDph(r.ico, volby);
      zivnosti[r.id] = { stav, text: VETY_ZIVNOSTI[stav], dph: chybiDph ? VETA_PLATCE_DPH : null };
    }
  };
  await Promise.all(Array.from({ length: NAJEDNOU }, delnik));
  return zivnosti;
}

/**
 * Živnost pro uložení k oslovení při výběru (sloupec zivnost): { ico, stav,
 * zjisteno }, nebo null u pletařky bez IČO. Volá se před transakcí výběru, ať
 * se na ARES nečeká se zamčenou poptávkou. Většinou ji už zná z karty; když
 * ARES neodpoví, je stav 'nezjisteno' a výběr jde dál.
 */
export async function zivnostProVyber(sql, osloveniId, volby = {}) {
  const oid = ciselneId(osloveniId);
  const [p] = oid ? await sql`
    SELECT p.ico FROM poptavky_pletarky o JOIN pletarky p ON p.id = o.pletarka_id WHERE o.id = ${oid}
  ` : [];
  return p?.ico ? { ico: p.ico, ...await nactiZivnost(p.ico, volby) } : null;
}

/**
 * Kolik zakázek pletařky za posledních 12 měsíců dostaly: Map(id → počet),
 * v mapě je každé id. Počítá vybranou u poptávky, která není zrušená (ode dne
 * výběru), a zrušenou, která už měla závazné potvrzení (ode dne potvrzení:
 * výměna pletařky den rozhodnutí přepíše).
 */
export async function zakazekBezIco(sql, pletarkaIds = [], { now = new Date() } = {}) {
  const ids = [...new Set(pletarkaIds.map(String))];
  const pocty = new Map(ids.map((id) => [id, 0]));
  if (!ids.length) return pocty;
  const radky = await sql`
    SELECT o.pletarka_id, COUNT(*)::int AS zakazek
      FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id
     WHERE o.pletarka_id = ANY(${ids})
       AND (CASE WHEN o.stav = 'vybrana' AND q.stav <> 'zrusena' THEN o.rozhodnuto_at
                 WHEN o.stav = 'zrusena' THEN o.potvrzeno_at END AT TIME ZONE 'Europe/Prague')::date
           >= ${pridejMesice(prazskeDatum(now), -BEZ_ICO_MESICU)}::date
     GROUP BY o.pletarka_id
  `;
  for (const r of radky) pocty.set(r.pletarka_id, r.zakazek);
  return pocty;
}
