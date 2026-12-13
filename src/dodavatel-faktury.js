// Dodavatel přijaté faktury: údaje z ARES a firma ve Firmách v CRM.
//
// Rozhodnutí majitele 13. 12. 2026: když vznikne přijatá faktura (import
// z Google Disku, schránka invoice@, ruční formulář), stáhnou se podle IČO
// údaje dodavatele z ARES a faktura se přiřadí k jeho firmě v CRM. Když tam
// firma ještě není, založí se z ARES jako Dodavatel. Dřív přijaté faktury
// firmu nedostaly vůbec (párování src/parovani-faktur.js umělo jen vydané)
// a dodavatel, od kterého chodily faktury, ve Firmách chyběl.
//
// Pravidla:
// - Firma se hledá podle IČO (ico_klic), bez IČO podle DIČ (firmaPodleDic).
//   Mají-li stejné IČO dvě firmy, faktura žádnou nedostane: nejde poznat, ke
//   které patří. Faktura, která už firmu má, ji nemění.
// - Založit firmu jde jen z ARES, tedy jen s platným českým IČO. Zahraniční
//   dodavatel bez IČO (Meta, Google) se nezakládá, faktura se k němu přiřadí,
//   až ho někdo do Firem přidá (párování po uložení firmy).
// - Na faktuře se z ARES doplní jen prázdné údaje: DIČ a adresa jako celek
//   (jen když ulice, město i PSČ chybí). Název dodavatele zůstává z dokladu.
//   Když ARES neodpoví, poslouží údaje firmy v CRM.
// - Vlastní IČO (z Nastavení firmy) se přeskočí: to vytěžení spletlo
//   odběratele s dodavatelem a ARES by na fakturu dal nás.
// - Existující firmu to nemění (typ, údaje). Založení hlídá zámek na IČO,
//   import z Disku a schránka můžou běžet souběžně.
// - Selhání ARES ani CRM fakturu nezastaví: volající chybu jen zaloguje.

import { generateId } from './db.js';
import { nactiFirmu, normalizujIco } from './ares.js';
import { firmaPodleDic, sparujFakturyFirmy } from './parovani-faktur.js';

/** Zdroj firmy založené z přijaté faktury (crm_companies.source, migrace 035). */
export const ZDROJ_FIRMY = 'Přijatá faktura';

function icoZDic(dic) {
  const m = /^CZ(\d{8})$/i.exec(String(dic ?? '').replace(/\s+/g, ''));
  return m ? normalizujIco(m[1]) : null;
}

const prazdne = (v) => !String(v ?? '').trim();

const klicIco = (v) => normalizujIco(v) ?? String(v ?? '').replace(/\s+/g, '').toUpperCase();
const klicDic = (v) => String(v ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^CZ/, '');

/**
 * Změnilo se při úpravě faktury IČO nebo DIČ dodavatele? Pak je to jiný
 * dodavatel a firma v CRM se určuje znovu. Mezery, CZ a úvodní nuly ne.
 */
export function zmenaDodavatele(pred, { ico, dic }) {
  return klicIco(pred.supplier_ico) !== klicIco(ico) || klicDic(pred.supplier_dic) !== klicDic(dic);
}

/**
 * Firma v CRM s tímto IČO: id, když je právě jedna, jinak null.
 * `tx` může být transakce (zámek při zakládání).
 */
async function firmaPodleIco(tx, ico) {
  const firmy = await tx`SELECT id FROM crm_companies WHERE ico_klic(ico) = ico_klic(${ico}) ORDER BY created_at, id LIMIT 2`;
  return { id: firmy.length === 1 ? firmy[0].id : null, vice: firmy.length > 1 };
}

/**
 * Doplní dodavatele přijaté faktury: údaje z ARES a firmu v CRM (najde, nebo
 * založí). Vrací, co udělal: `{ firmaId, zalozena, ares, doplneno, duvod }`.
 * `nacti` je jen pro testy (napodobenina ARES).
 */
export async function doplnDodavatele(sql, invoiceId, { log = null, uzivatelId = null, nacti = nactiFirmu } = {}) {
  const [f] = await sql`
    SELECT id, supplier_ico, supplier_dic, supplier_address, supplier_city, supplier_zip, crm_company_id
      FROM accounting_invoices WHERE id = ${invoiceId} AND type = 'received'`;
  if (!f) return { firmaId: null, zalozena: false, ares: false, doplneno: [], duvod: 'faktura' };

  const ico = normalizujIco(f.supplier_ico) ?? (prazdne(f.supplier_ico) ? icoZDic(f.supplier_dic) : null);
  const [nase] = await sql`SELECT ico FROM company_settings LIMIT 1`;
  if (ico && normalizujIco(nase?.ico) === ico) {
    log?.warn?.({ invoiceId, ico }, 'přijatá faktura má jako dodavatele naše IČO, ARES ani CRM se nepoužily');
    return { firmaId: f.crm_company_id, zalozena: false, ares: false, doplneno: [], duvod: 'vlastni-ico' };
  }

  let ares = null;
  if (ico) {
    try { ares = await nacti(ico); }
    catch (err) { log?.warn?.({ err, invoiceId, ico }, 'ARES pro dodavatele přijaté faktury'); }
    // Odpověď bez názvu nebo s jiným IČO není záznam tohoto dodavatele.
    if (ares && (normalizujIco(ares.udaje?.ico) !== ico || prazdne(ares.udaje?.name))) ares = null;
  }

  // Firma: ta, kterou faktura má, jinak podle IČO, podle DIČ, nebo nová z ARES.
  let firmaId = f.crm_company_id;
  let zalozena = false;
  if (!firmaId && ico) {
    firmaId = await sql.begin(async (tx) => {
      // Dva souběžné importy téhož dodavatele by jinak založily dvě firmy.
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`crm-firma-ico:${ico}`}))`;
      const nalezena = await firmaPodleIco(tx, ico);
      if (nalezena.id || nalezena.vice || !ares) return nalezena.id;
      const z = ares.udaje;
      const id = generateId();
      await tx`
        INSERT INTO crm_companies ${tx({
          id, name: z.name, company_type: 'Dodavatel', ico,
          dic: z.dic || '', address: z.address || '', city: z.city || '', zip: z.zip || '', country: z.country || '',
          legal_form: z.legal_form || '', founded_date: z.founded_date || null,
          registration_info: z.registration_info || '', company_status: z.company_status || '',
          ares_data: tx.json(ares.raw), ares_synced_at: new Date(), source: ZDROJ_FIRMY,
          created_by: uzivatelId, modified_by: uzivatelId,
        })}`;
      zalozena = true;
      return id;
    });
  }
  if (!firmaId && !ico && !prazdne(f.supplier_dic)) {
    firmaId = await firmaPodleDic(sql, { dic: f.supplier_dic, ico: f.supplier_ico || '' });
  }

  // Prázdné údaje faktury: z ARES, bez něj z firmy v CRM.
  let zdroj = ares?.udaje ?? null;
  if (!zdroj && firmaId) {
    [zdroj] = await sql`SELECT dic, address, city, zip, country FROM crm_companies WHERE id = ${firmaId}`;
  }
  const zmeny = {};
  if (zdroj) {
    if (prazdne(f.supplier_dic) && !prazdne(zdroj.dic)) zmeny.supplier_dic = zdroj.dic;
    if (prazdne(f.supplier_address) && prazdne(f.supplier_city) && prazdne(f.supplier_zip)
        && (!prazdne(zdroj.address) || !prazdne(zdroj.city))) {
      Object.assign(zmeny, {
        supplier_address: zdroj.address || '', supplier_city: zdroj.city || '', supplier_zip: zdroj.zip || '',
        ...(prazdne(zdroj.country) ? {} : { supplier_country: zdroj.country }),
      });
    }
  }

  if (Object.keys(zmeny).length || (firmaId && !f.crm_company_id)) {
    // Sloupec bez změny zůstane, jak je v databázi (NULL = beze změny).
    const nove = (k) => zmeny[k] ?? null;
    await sql`
      UPDATE accounting_invoices SET
        supplier_dic     = COALESCE(${nove('supplier_dic')}, supplier_dic),
        supplier_address = COALESCE(${nove('supplier_address')}, supplier_address),
        supplier_city    = COALESCE(${nove('supplier_city')}, supplier_city),
        supplier_zip     = COALESCE(${nove('supplier_zip')}, supplier_zip),
        supplier_country = COALESCE(${nove('supplier_country')}, supplier_country),
        crm_company_id   = COALESCE(crm_company_id, ${firmaId}),
        modified_at      = NOW()
      WHERE id = ${f.id}`;
  }

  // Nová firma si vezme i dřívější doklady téhož IČO (vydané i přijaté).
  if (zalozena) {
    try { await sparujFakturyFirmy(sql, firmaId); }
    catch (err) { log?.error?.({ err, firmaId }, 'párování faktur k firmě založené z přijaté faktury'); }
    log?.info?.({ invoiceId, firmaId, ico }, 'firma dodavatele založena z přijaté faktury');
  }

  return { firmaId, zalozena, ares: Boolean(ares), doplneno: Object.keys(zmeny), duvod: null };
}

/** doplnDodavatele, která nic nevyhodí: pro importy, kde faktura už vznikla. */
export async function doplnDodavateleTise(sql, invoiceId, moznosti = {}) {
  try {
    return await doplnDodavatele(sql, invoiceId, moznosti);
  } catch (err) {
    moznosti.log?.error?.({ err, invoiceId }, 'doplnění dodavatele přijaté faktury');
    return null;
  }
}
