/**
 * Údaje firmy z CRM na jejích přijatých fakturách. Zadání majitele
 * 29. 12. 2026: DIČ doplněné ve Firmách se na doklad nepropsalo.
 *
 * Faktura si údaje dodavatele drží sama, z nich jde XML pro POHODU a kontrolní
 * hlášení. Po uložení firmy se k ní proto doklady nejen přiřadí
 * (src/parovani-faktur.js), ale chybějící údaje se do nich i doplní.
 *
 * Pravidla:
 * - Doklad musí firmě patřit: stejné IČO, a kde na jedné straně chybí, stejný
 *   název nebo DIČ (skupinové DIČ CZ699… nestačí). Samotná vazba taky ne,
 *   zůstává i po přejmenování firmy (z americké Anthropic, PBC na irskou) nebo
 *   po změně jejího IČO.
 * - Doplní se jen, co chybí: DIČ (i místo „neplátce“ nebo čísel bez předpony)
 *   a prázdné části adresy, když zbytek sedí s firmou. Název zůstává z dokladu.
 * - Stát mají přijaté faktury předvyplněný na Česko (migrace 013). U firmy
 *   z ciziny se proto bere jako nevyplněný. Opravený stát firmy nahradí na
 *   neodeslaných dokladech ten, který z ní přišel: řídí se jím řádek přiznání.
 * - Jiné DIČ se samo nepřepíše, ke dni dokladu mohl mít dodavatel opravdu jiné
 *   (vstup do skupiny DPH). Detail firmy na něj upozorní a přepíše ho až
 *   tlačítko, jen na dokladech, které do POHODY ještě neodešly.
 * - Faktura s naším IČO nebo DIČ na místě dodavatele (chyba vytěžení) se nemění.
 * - Doplní se i doklad, který už v POHODĚ je. Tam ho musí doplnit účetní:
 *   u dokladu odeslaného uzávěrkou na to upozorní, když na DIČ záleží
 *   (src/uzaverka.js), u staršího exportu a importu ne.
 * - Vydané faktury se nemění nikdy, zákazník je už má. Totéž vyúčtování odměny,
 *   které za pletařku vystavil One SEIL: má ho v PDF (src/doklad-odmeny.js).
 */

import { adresaSedi } from './adresa-sedi.js';
import { vazbaFakturySql } from './doklad-odmeny.js';
import { SKUPINOVE_DIC, dicKlic, nazevKlic, sparujFaktury } from './parovani-faktur.js';
import { dicNaDoklad, jeCesko, kodStatu } from './staty.js';

const text = (v) => String(v ?? '').trim();
const cislice = (v) => text(v).replace(/\D/g, '');
const stejnyStat = (a, b) => (kodStatu(a) ?? text(a)) === (kodStatu(b) ?? text(b));
const CASTI_ADRESY = ['address', 'city', 'zip'];

/** Přijatá faktura `i` prokazatelně patří firmě `c`, ke které je přiřazená (viz pravidla výš). */
export const jejiFaktura = (sql) => sql`i.type = 'received'
  AND CASE WHEN ico_klic(i.supplier_ico) IS NOT NULL AND ico_klic(c.ico) IS NOT NULL
           THEN ico_klic(i.supplier_ico) = ico_klic(c.ico) AND ico_klic(c.ico) ~ '[0-9]'
           ELSE ${nazevKlic(sql, sql`i.supplier`)} = ${nazevKlic(sql, sql`c.name`)}
             OR (${dicKlic(sql, sql`i.supplier_dic`)} = ${dicKlic(sql, sql`c.dic`)}
                 AND ${dicKlic(sql, sql`c.dic`)} !~ ${SKUPINOVE_DIC}) END
  AND NOT EXISTS (SELECT 1 FROM company_settings n WHERE ico_klic(n.ico) IN (ico_klic(i.supplier_ico), ico_klic(i.supplier_dic)))
  AND ${vazbaFakturySql(sql, sql`i.id`)} IS DISTINCT FROM 'nas'`;

/**
 * Co na přijaté faktuře chybí a zdroj (firma v CRM nebo údaje z ARES, oba se
 * sloupci dic, address, city, zip, country) to má: { supplier_…: hodnota }.
 * `puvodniStat` je stát firmy před úpravou.
 */
export function chybejiciUdaje(faktura, zdroj, { puvodniStat = '' } = {}) {
  const zmeny = {};
  const dic = dicNaDoklad(zdroj.dic);
  const cisloDic = cislice(faktura.supplier_dic);
  if (dic && !dicNaDoklad(faktura.supplier_dic) && (!cisloDic || cisloDic === cislice(dic))) zmeny.supplier_dic = dic;

  const adresa = Object.fromEntries(CASTI_ADRESY.map((k) => [k, text(faktura[`supplier_${k}`])]));
  if ((text(zdroj.address) || text(zdroj.city)) && adresaSedi(adresa, zdroj)) {
    for (const k of CASTI_ADRESY) if (!adresa[k] && text(zdroj[k])) zmeny[`supplier_${k}`] = text(zdroj[k]);
  }
  const stat = faktura.supplier_country;
  const nevyplneny = !text(stat) || jeCesko(stat) || stejnyStat(stat, puvodniStat);
  if (nevyplneny && text(zdroj.country) && !stejnyStat(stat, zdroj.country)) zmeny.supplier_country = text(zdroj.country);
  return zmeny;
}

/**
 * Doplní chybějící údaje firem do jejich přijatých faktur, s `firmaId` jen té
 * jedné (a s jejím státem před úpravou). Vrací id změněných faktur.
 */
export async function propisUdaje(sql, { firmaId = null, puvodniStat = '' } = {}) {
  return sql.begin(async (tx) => {
    const faktury = await tx`
      SELECT i.id, i.supplier_dic, i.supplier_address, i.supplier_city, i.supplier_zip, i.supplier_country,
             i.pohoda_v_evidenci OR i.pohoda_exported_at IS NOT NULL AS odeslana,
             c.dic, c.address, c.city, c.zip, c.country
        FROM accounting_invoices i JOIN crm_companies c ON c.id = i.crm_company_id
       WHERE ${firmaId ? tx`c.id = ${firmaId}` : tx`TRUE`} AND ${jejiFaktura(tx)}
       ORDER BY i.id
         FOR UPDATE OF i`;
    const zmenene = [];
    for (const f of faktury) {
      const zmeny = chybejiciUdaje(f, f, { puvodniStat: f.odeslana ? '' : puvodniStat }); // řádek nese údaje faktury i firmy
      if (!Object.keys(zmeny).length) continue;
      await tx`UPDATE accounting_invoices SET ${tx(zmeny)}, modified_at = NOW() WHERE id = ${f.id}`;
      zmenene.push(f.id);
    }
    return zmenene;
  });
}

/** Po změně firmy: přiřadí jí faktury bez firmy a do přijatých doplní její údaje. */
export async function udajeDoFaktur(sql, firmaId) {
  await sparujFaktury(sql, { firmaId });
  await propisUdaje(sql, { firmaId });
}

/** Přijaté faktury firmy, které ještě neodešly do POHODY a mají jiné DIČ než ona. */
export function fakturySJinymDic(sql, firmaId) {
  const naFakture = dicKlic(sql, sql`i.supplier_dic`);
  return sql`
    SELECT i.id, i.internal_number, i.number, i.supplier_dic
      FROM accounting_invoices i JOIN crm_companies c ON c.id = i.crm_company_id
     WHERE c.id = ${firmaId} AND ${jejiFaktura(sql)} AND i.status <> 'Storno'
       AND NOT i.pohoda_v_evidenci AND i.pohoda_exported_at IS NULL
       AND ${naFakture} <> ${dicKlic(sql, sql`c.dic`)}
     ORDER BY i.issue_date, i.id`;
}

/** Přepíše DIČ firmy na faktury z fakturySJinymDic. Vrací je i s původním DIČ. */
export async function prepisDic(sql, firmaId) {
  const [firma] = await sql`SELECT dic FROM crm_companies WHERE id = ${firmaId}`;
  const dic = dicNaDoklad(firma?.dic);
  if (!dic) return [];
  const faktury = await fakturySJinymDic(sql, firmaId);
  await sql`
    UPDATE accounting_invoices SET supplier_dic = ${dic}, modified_at = NOW()
     WHERE id = ANY(${faktury.map((f) => f.id)}) AND NOT pohoda_v_evidenci AND pohoda_exported_at IS NULL`;
  return faktury.map((f) => ({ id: f.id, puvodni: f.supplier_dic }));
}
