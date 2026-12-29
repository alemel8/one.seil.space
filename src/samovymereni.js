/**
 * Samovyměření DPH u přijatých faktur ze zahraničí, na kterých DPH není.
 *
 * Službu od dodavatele bez sídla v Česku (Google, Meta, Twilio, Anthropic…)
 * daní odběratel (§ 108 odst. 3 ZDPH): 21 % přizná a ve stejném přiznání si je
 * odečte, takže výsledek je 0 Kč. Přiznat to ale musí a v kontrolním hlášení má
 * každý takový doklad vlastní řádek v části A.2, limit 10 000 Kč tu neplatí.
 * Dodavatel registrovaný k DPH v EU patří na řádky 5 a 43 přiznání, ostatní na
 * 12 a 43 (pokyny k přiznání 25 5412).
 *
 * V POHODĚ má sama faktura členění „nezahrnovat do přiznání“ (posílá ho
 * src/pohoda.js) a daň nesou dva interní doklady z průvodce Záznam → Operace →
 * Vyměření DPH. Zkratky jejich členění jsou z článku výrobce (portal.pohoda.cz,
 * Samovyměření DPH v programu POHODA). One SEIL nepozná, co přesně se koupilo
 * (zboží nebo osvobozená finanční služba patří jinam), přehled je proto podklad
 * pro účetní.
 */

import { isVatDeductible, kSamovymereni, mimoPriznani } from './pohoda.js';
import { cizihoStatu, clenEu, statZDic } from './staty.js';

const SAZBA = 0.21;

const registrovanyVEu = (d) => clenEu(statZDic(d.supplier_dic));

/** Chybí stát, nebo u dodavatele z EU platné DIČ? Bez nich nejde poznat řádek přiznání. */
export function chybiUdaje(d) {
  const stat = cizihoStatu(d);
  return !stat || (clenEu(stat) && !registrovanyVEu(d));
}

/** Kam doklad patří: { radky: 'ř. 5 a 43', cleneni: [povinnost, odpočet] }. Bez známého státu prázdné. */
export function zarazeni(d) {
  const stat = cizihoStatu(d);
  if (!stat) return { radky: '', cleneni: [] };
  const [radek, zkratka] = registrovanyVEu(d) ? [5, 'slRegEU'] : [12, clenEu(stat) ? 'ostEU' : 'osDan'];
  return isVatDeductible(d)
    ? { radky: `ř. ${radek} a 43`, cleneni: [`DD${zkratka}`, `PD${zkratka}`] }
    : { radky: `ř. ${radek}, bez odpočtu`, cleneni: [`DD${zkratka}`] };
}

/**
 * Přehled dokladů k samovyměření: { doklady, zaklad, dan }. Základ je v korunách
 * kurzem ČNB (`_czk` z dokladyMesice), bez kurzu null. `vlastni` je členění na
 * faktuře, se kterým do přiznání vstupuje sama (Meta má v POHODĚ PD).
 */
export function prehledSamovymereni(doklady) {
  const radky = doklady.filter(kSamovymereni).map((d) => {
    const zaklad = d._czk ?? null;
    const vlastni = mimoPriznani(d.pohoda_cleneni_dph) ? '' : d.pohoda_cleneni_dph || '';
    return { ...zarazeni(d), doklad: d, vlastni, zaklad, dan: zaklad === null ? null : Math.round(zaklad * SAZBA * 100) / 100 };
  }).sort((a, b) => a.doklad._den.localeCompare(b.doklad._den));
  const soucet = (k) => radky.reduce((s, r) => s + (r[k] ?? 0), 0);
  return { doklady: radky, zaklad: soucet('zaklad'), dan: soucet('dan') };
}
