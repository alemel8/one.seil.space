// Párování vydaných faktur k firmě v CRM podle IČO.
//
// Faktura dostane firmu při vystavení (findCrmCompanyId v routes/invoices.js)
// nebo při importu z POHODY (scripts/import-faktury-xlsx.js), jenže jen když
// firma v tu chvíli už existuje. Firma založená až po fakturách by je jinak
// na kartě neviděla. Tohle je opačný směr: po založení firmy nebo po uložení
// jejího IČO se k ní přiřadí vydané doklady se stejným IČO, které zatím žádnou
// firmu nemají.
//
// IČO se porovná přes ico_klic (migrace 045): mezery, CZ na začátku a úvodní
// nuly nehrají roli. Doklad už přiřazený jiné firmě se nepřepisuje. Když má
// stejné IČO víc firem (starší duplicity), nepáruje se nic – nedá se poznat,
// ke které doklad patří, a karta by ukazovala jen náhodnou polovinu.

/**
 * Přiřadí firmě nespárované vydané doklady se stejným IČO.
 * @returns {Promise<number>} kolik dokladů se přiřadilo
 */
export async function sparujFakturyFirmy(sql, firmaId) {
  const radky = await sql`
    UPDATE accounting_invoices i SET crm_company_id = c.id
      FROM crm_companies c
     WHERE c.id = ${firmaId}
       AND ico_klic(c.ico) IS NOT NULL
       AND i.type = 'issued'
       AND i.crm_company_id IS NULL
       AND ico_klic(i.client_ico) = ico_klic(c.ico)
       AND NOT EXISTS (
         SELECT 1 FROM crm_companies d WHERE d.id <> c.id AND ico_klic(d.ico) = ico_klic(c.ico)
       )
    RETURNING i.id`;
  return radky.length;
}
