// Párování vydaných faktur k firmě v CRM podle IČO, a kde IČO chybí, podle DIČ.
//
// Faktura dostane firmu při vystavení (findCrmCompanyId v routes/invoices.js,
// pomáhá mu firmaPodleDic) nebo při importu z POHODY
// (scripts/import-faktury-xlsx.js), jenže jen když firma v tu chvíli už existuje.
// Firma založená až po fakturách by je jinak na kartě neviděla. sparujFaktury
// je opačný směr: po založení firmy, po uložení firmy a po importu se k firmám
// přiřadí vydané doklady, které zatím žádnou firmu nemají.
//
// Pravidla:
// - IČO se porovná přes ico_klic (migrace 045): mezery, CZ na začátku a úvodní
//   nuly nehrají roli.
// - DIČ (dicKlic: jen písmena a číslice, velká, bez CZ na začátku) rozhoduje,
//   jen když IČO chybí aspoň na jedné straně – typicky zahraniční firma, která
//   české IČO nemá. Mají-li IČO firma i faktura, platí jen IČO: skupinové DIČ
//   sdílí víc firem s různým IČO. Patří-li IČO z faktury jiné firmě v CRM,
//   podle DIČ se nepáruje.
// - Doklad už přiřazený jiné firmě se nepřepisuje.
// - Když má stejné IČO (nebo DIČ) víc firem, nepáruje se podle něj nic – nedá
//   se poznat, ke které doklad patří.

/** Klíč DIČ pro porovnání v SQL; `vyraz` je sloupec (sql`c.dic`) nebo hodnota. */
export const dicKlic = (sql, vyraz) =>
  sql`NULLIF(regexp_replace(upper(regexp_replace(COALESCE(${vyraz}, ''), '[^0-9A-Za-z]', '', 'g')), '^CZ', ''), '')`;

/**
 * Přiřadí nespárované vydané doklady firmám podle IČO, pak podle DIČ.
 * Bez `firmaId` projde všechny firmy (po importu), s ním jen tu jednu.
 * @returns {Promise<{ podleIco: number, podleDic: number, celkem: number }>}
 */
export async function sparujFaktury(sql, { firmaId = null } = {}) {
  const firma = firmaId ? sql`c.id = ${firmaId}` : sql`TRUE`;
  const cDic = dicKlic(sql, sql`c.dic`);

  const podleIco = await sql`
    UPDATE accounting_invoices i SET crm_company_id = c.id
      FROM crm_companies c
     WHERE ${firma}
       AND ico_klic(c.ico) IS NOT NULL
       AND i.type = 'issued'
       AND i.crm_company_id IS NULL
       AND ico_klic(i.client_ico) = ico_klic(c.ico)
       AND NOT EXISTS (
         SELECT 1 FROM crm_companies d WHERE d.id <> c.id AND ico_klic(d.ico) = ico_klic(c.ico)
       )
    RETURNING i.id`;

  const podleDic = await sql`
    UPDATE accounting_invoices i SET crm_company_id = c.id
      FROM crm_companies c
     WHERE ${firma}
       AND ${cDic} IS NOT NULL
       AND i.type = 'issued'
       AND i.crm_company_id IS NULL
       AND ${dicKlic(sql, sql`i.client_dic`)} = ${cDic}
       AND (ico_klic(c.ico) IS NULL OR ico_klic(i.client_ico) IS NULL)
       AND NOT EXISTS (
         SELECT 1 FROM crm_companies e WHERE e.id <> c.id AND ico_klic(e.ico) = ico_klic(i.client_ico)
       )
       AND NOT EXISTS (
         SELECT 1 FROM crm_companies d WHERE d.id <> c.id AND ${dicKlic(sql, sql`d.dic`)} = ${cDic}
       )
    RETURNING i.id`;

  return { podleIco: podleIco.length, podleDic: podleDic.length, celkem: podleIco.length + podleDic.length };
}

/** Přiřadí firmě její nespárované vydané doklady; vrací jejich počet. */
export async function sparujFakturyFirmy(sql, firmaId) {
  return (await sparujFaktury(sql, { firmaId })).celkem;
}

/**
 * Firma pro nově vystavenou fakturu podle DIČ, když IČO nerozhodlo: DIČ musí
 * patřit právě jedné firmě a firma nebo faktura nesmí mít IČO (viz pravidla výš).
 * @returns {Promise<string|null>} id firmy
 */
export async function firmaPodleDic(sql, { dic, ico = '' }) {
  if (!dic) return null;
  const firmy = await sql`
    SELECT c.id,
           (ico_klic(c.ico) IS NULL OR ico_klic(${ico}) IS NULL) AS smi,
           EXISTS (SELECT 1 FROM crm_companies e WHERE e.id <> c.id AND ico_klic(e.ico) = ico_klic(${ico})) AS ico_jinde
      FROM crm_companies c
     WHERE ${dicKlic(sql, sql`c.dic`)} = ${dicKlic(sql, dic)}
     LIMIT 2`;
  return firmy.length === 1 && firmy[0].smi && !firmy[0].ico_jinde ? firmy[0].id : null;
}
