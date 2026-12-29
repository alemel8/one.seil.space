// Kontroly čísla přijaté faktury, které unikátní index (migrace 045) neumí.
// Jsou to dotazy před zápisem, ne atomické; v souběhu můžou propustit dvojici.

/**
 * Stejné číslo a název dodavatele, jedna kopie bez IČO. Index to vyjádřit nemůže:
 * řádek bez IČO by musel kolidovat s každým IČO, ta spolu ale kolidovat nesmějí.
 * Obě IČO vyplněná a různá jsou různí dodavatelé, stejná IČO řeší index.
 */
export async function shodaBezIco(sql, { number, supplier, ico, krome = '' }) {
  if (!number || !supplier) return null;
  const [shoda] = await sql`
    SELECT id FROM accounting_invoices
    WHERE type = 'received' AND number = ${number} AND id <> ${krome}
      AND lower(btrim(supplier)) = lower(btrim(${supplier}))
      AND (ico_klic(supplier_ico) IS NULL OR ico_klic(${ico}) IS NULL)
    LIMIT 1
  `;
  return shoda ?? null;
}

/**
 * Stejné číslo, datum i částka: tentýž doklad, i když se dodavatel vytěžil nebo
 * zapsal jinak. Dva různí dodavatelé se na všech třech prakticky neshodnou. Číslo
 * se porovnává bez mezer, pomlček a velikosti písmen: FA-77 a fa 77 je totéž.
 */
export async function shodaCislaDataCastky(sql, { number, datum, celkem }) {
  if (!number || !datum) return null;
  const [shoda] = await sql`
    SELECT id FROM accounting_invoices
    WHERE type = 'received'
      AND regexp_replace(upper(number), '[^0-9A-Z]', '', 'g') <> ''
      AND regexp_replace(upper(number), '[^0-9A-Z]', '', 'g') = regexp_replace(upper(${number}), '[^0-9A-Z]', '', 'g')
      AND issue_date = ${datum}::date AND total_amount = ${celkem}::numeric
    LIMIT 1
  `;
  return shoda ?? null;
}

/**
 * Doklad bez vytěženého čísla: stejný dodavatel, datum a částka, jiný znak nezbývá.
 * Dodavatel jako v klíči faktury: stejné IČO, nebo název, když jedna strana IČO nemá.
 */
export async function shodaBezCisla(sql, { supplier, ico, datum, celkem }) {
  if (!datum) return null;
  const [shoda] = await sql`
    SELECT id FROM accounting_invoices
    WHERE type = 'received'
      AND issue_date = ${datum}::date AND total_amount = ${celkem}::numeric
      AND (
        ico_klic(supplier_ico) = ico_klic(${ico})
        OR (lower(btrim(supplier)) = lower(btrim(${supplier})) AND (ico_klic(supplier_ico) IS NULL OR ico_klic(${ico}) IS NULL))
      )
    LIMIT 1
  `;
  return shoda ?? null;
}

/**
 * Faktura pletařky s jiným číslem, než je `cislo`. Za dvě zakázky fakturuje pletařka
 * klidně týž den stejnou částku, IČO, datum a částka z nich tedy jeden doklad nedělají.
 * Čísla se porovnávají podle číslic (2027-0801 = FV20270801). Když jedno chybí nebo je
 * u faktury jen číslo z POHODY, jiné není. Platné vyúčtování taky ne: vystavil ho systém
 * a vlastní faktura k té zakázce nepatří. U dodavatele, který pletařkou není, vždycky ne.
 * Podmínka do dotazu nad accounting_invoices.
 */
export function jinaFakturaPletarkySql(sql, cislo) {
  const cislice = String(cislo || '').replace(/\D/g, '');
  if (!cislice) return sql`FALSE`;
  return sql`(
    EXISTS (SELECT 1 FROM pletarky p WHERE ico_klic(p.ico) = ico_klic(accounting_invoices.supplier_ico))
    AND regexp_replace(
      COALESCE(NULLIF(supplier_number, ''), CASE WHEN pohoda_v_evidenci THEN '' ELSE number END), '[^0-9]', '', 'g'
    ) NOT IN ('', ${cislice})
    AND NOT EXISTS (
      SELECT 1 FROM pletarky_odmeny odm
       WHERE odm.invoice_id = accounting_invoices.id AND odm.druh = 'vyuctovani' AND odm.stav = 'schvalena'
    )
  )`;
}

/**
 * Faktura bez vazby na Disk se stejným číslem od dodavatele (u faktur z POHODY sloupec
 * Doklad). Jediná cesta k dokladu bez IČO a v cizí měně, kde datum ani částka nesedí.
 * Dvě různá IČO jsou různí dodavatelé. Když jedna strana IČO nemá, krátké číslo samo
 * nestačí (číslo 2143 může mít kdokoli), chce aspoň datum nebo částku. Víc shod = žádná.
 * Písmena před číslem se nepočítají (INV17895142 = 17895142, FV20261751 = 20261751):
 * na dokladu je dodavatel píše, v POHODĚ často ne. Jen když za nimi následuje
 * aspoň šest číslic a nic dalšího, IM69EW9T-0011 zůstává celé.
 */
export async function shodaCislaDodavatele(sql, { cislo, ico, datum, celkem }) {
  const klic = String(cislo || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^[A-Z]+(\d{6,})$/, '$1');
  if (!klic) return null;
  const shody = await sql`
    SELECT id, attachment_path FROM accounting_invoices
    WHERE type = 'received' AND gdrive_file_id IS NULL
      AND regexp_replace(regexp_replace(upper(supplier_number), '[^0-9A-Z]', '', 'g'), '^[A-Z]+([0-9]{6,})$', '\\1') = ${klic}
      AND (
        ico_klic(supplier_ico) = ico_klic(${ico})
        OR (
          (ico_klic(supplier_ico) IS NULL OR ico_klic(${ico}) IS NULL)
          AND (${klic.length >= 6} OR issue_date = ${datum}::date OR total_amount = ${celkem}::numeric)
        )
      )
    LIMIT 2
  `;
  return shody.length === 1 ? shody[0] : null;
}
