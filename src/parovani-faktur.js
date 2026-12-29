// Párování faktur k firmě v CRM podle IČO, a kde IČO chybí, podle DIČ. Přijatý
// doklad bez IČO i DIČ (potvrzení o platbě od zahraniční služby) podle názvu.
//
// Vydaná faktura dostane firmu při vystavení (findCrmCompanyId v
// routes/invoices.js, pomáhá mu firmaPodleDic) nebo při importu z POHODY
// (scripts/import-faktury-xlsx.js), přijatá při vzniku (src/dodavatel-faktury.js),
// jenže jen když firma v tu chvíli už existuje. Firma založená až po fakturách
// by je jinak na kartě neviděla. sparujFaktury je opačný směr: po založení
// firmy, po uložení firmy a po importu se k firmám přiřadí doklady, které
// zatím žádnou firmu nemají. Vydané podle odběratele (client_ico, client_dic),
// přijaté podle dodavatele (supplier_ico, supplier_dic), od 13. 12. 2026.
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
// - Když má stejné IČO víc firem, nepáruje se podle něj nic – nedá se poznat,
//   ke které doklad patří. Stejné DIČ u víc firem rozhodne shodný název
//   a u skupiny DPH (CZ699…) musí název sedět vždy: další členy CRM nemusí znát.
// - Podle názvu (nazevKlic: jen písmena a číslice) se páruje jen přijatý doklad,
//   který nemá české IČO ani DIČ, a jen k firmě bez českého IČO, jejíž název
//   jiná firma nemá. Doklad s DIČ ne, ani když ho firma nemá: „Anthropic, PBC“
//   je na dokladech s irským DIČ a ve Firmách americká. Vydané taky ne: soukromý
//   zákazník se může jmenovat stejně jako firma v CRM. Číslo OSS (EU…) se jako
//   DIČ nepočítá, číslo z cizího rejstříku jako IČO taky ne: vytěžení je tam
//   u zahraničních služeb dává.

/** Klíč DIČ pro porovnání v SQL; `vyraz` je sloupec (sql`c.dic`) nebo hodnota. Text bez číslic („neplátce“) klíč nemá. */
export const dicKlic = (sql, vyraz) =>
  sql`substring(regexp_replace(upper(regexp_replace(COALESCE(${vyraz}, ''), '[^0-9A-Za-z]', '', 'g')), '^CZ', '') FROM '^.*[0-9].*$')`;

/** Klíč názvu pro porovnání v SQL: „Twilio Ireland, Ltd.“ → „twilioirelandltd“. */
export const nazevKlic = (sql, vyraz) => sql`NULLIF(regexp_replace(lower(COALESCE(${vyraz}, '')), '[^[:alnum:]]', '', 'g'), '')`;

/** Klíč DIČ skupiny DPH: 699 a šest číslic. */
export const SKUPINOVE_DIC = '^699[0-9]{6}$';

const bezCeskehoIco = (sql, vyraz) => sql`regexp_replace(COALESCE(${vyraz}, ''), '[^0-9]', '', 'g') !~ '^[0-9]{8}$'`;

/**
 * Strany dokladu, podle kterých se páruje: odběratel vydaného dokladu,
 * dodavatel přijatého. Zálohové faktury dostávají firmu z objednávky.
 */
const STRANY = (sql) => [
  { typ: 'issued', ico: sql`i.client_ico`, dic: sql`i.client_dic`, nazev: sql`i.client_name` },
  { typ: 'received', ico: sql`i.supplier_ico`, dic: sql`i.supplier_dic`, nazev: sql`i.supplier` },
];

/**
 * Přiřadí nespárované vydané i přijaté doklady firmám podle IČO, pak podle DIČ
 * a přijaté bez obojího podle názvu. S `firmaId` jen k té jedné firmě,
 * s `fakturaId` jen ten jeden doklad, bez nich všechno (po importu).
 * @returns {Promise<{ podleIco: number, podleDic: number, podleNazvu: number, celkem: number, vydanych: number, prijatych: number }>}
 */
export async function sparujFaktury(sql, { firmaId = null, fakturaId = null } = {}) {
  const vyber = firmaId ? sql`c.id = ${firmaId}` : fakturaId ? sql`i.id = ${fakturaId}` : sql`TRUE`;
  const cDic = dicKlic(sql, sql`c.dic`);
  const cNazev = nazevKlic(sql, sql`c.name`);
  const pocty = { podleIco: 0, podleDic: 0, podleNazvu: 0, celkem: 0, vydanych: 0, prijatych: 0 };

  for (const s of STRANY(sql)) {
    const podleIco = await sql`
      UPDATE accounting_invoices i SET crm_company_id = c.id
        FROM crm_companies c
       WHERE ${vyber}
         AND ico_klic(c.ico) ~ '[0-9]'
         AND i.type = ${s.typ}
         AND i.crm_company_id IS NULL
         AND ico_klic(${s.ico}) = ico_klic(c.ico)
         AND NOT EXISTS (
           SELECT 1 FROM crm_companies d WHERE d.id <> c.id AND ico_klic(d.ico) = ico_klic(c.ico)
         )
      RETURNING i.id`;

    const podleDic = await sql`
      UPDATE accounting_invoices i SET crm_company_id = c.id
        FROM crm_companies c
       WHERE ${vyber}
         AND ${cDic} IS NOT NULL
         AND i.type = ${s.typ}
         AND i.crm_company_id IS NULL
         AND ${dicKlic(sql, s.dic)} = ${cDic}
         AND (${cDic} !~ ${SKUPINOVE_DIC} OR ${nazevKlic(sql, s.nazev)} = ${cNazev})
         AND (ico_klic(c.ico) IS NULL OR ico_klic(${s.ico}) IS NULL)
         AND NOT EXISTS (
           SELECT 1 FROM crm_companies e WHERE e.id <> c.id AND ico_klic(e.ico) = ico_klic(${s.ico})
         )
         AND NOT EXISTS (
           SELECT 1 FROM crm_companies d WHERE d.id <> c.id AND ${dicKlic(sql, sql`d.dic`)} = ${cDic}
              AND (${nazevKlic(sql, s.nazev)} IS DISTINCT FROM ${cNazev} OR ${nazevKlic(sql, sql`d.name`)} = ${cNazev})
         )
      RETURNING i.id`;

    pocty.podleIco += podleIco.length;
    pocty.podleDic += podleDic.length;
    pocty[s.typ === 'issued' ? 'vydanych' : 'prijatych'] += podleIco.length + podleDic.length;
  }

  const dicPrijate = dicKlic(sql, sql`i.supplier_dic`);
  const podleNazvu = await sql`
    UPDATE accounting_invoices i SET crm_company_id = c.id
      FROM crm_companies c
     WHERE ${vyber}
       AND i.type = 'received'
       AND i.crm_company_id IS NULL
       AND ${bezCeskehoIco(sql, sql`c.ico`)} AND ${bezCeskehoIco(sql, sql`i.supplier_ico`)}
       AND (${dicPrijate} IS NULL OR ${dicPrijate} ~ '^EU[0-9]')
       AND ${nazevKlic(sql, sql`i.supplier`)} = ${cNazev}
       AND NOT EXISTS (SELECT 1 FROM crm_companies d WHERE d.id <> c.id AND ${nazevKlic(sql, sql`d.name`)} = ${cNazev})
    RETURNING i.id`;
  pocty.podleNazvu = podleNazvu.length;
  pocty.prijatych += podleNazvu.length;
  pocty.celkem = pocty.podleIco + pocty.podleDic + pocty.podleNazvu;
  return pocty;
}

/**
 * Firma pro nový doklad podle DIČ, když IČO nerozhodlo: firma nebo doklad
 * nesmí mít IČO a DIČ musí patřit jediné firmě. U skupiny DPH nebo dvou firem
 * se stejným DIČ rozhodne `nazev` z dokladu (viz pravidla výš).
 * @returns {Promise<string|null>} id firmy
 */
export async function firmaPodleDic(sql, { dic, ico = '', nazev = '' }) {
  if (!dic) return null;
  const firmy = await sql`
    SELECT c.id,
           (ico_klic(c.ico) IS NULL OR ico_klic(${ico}) IS NULL) AS smi,
           COALESCE(${nazevKlic(sql, sql`c.name`)} = ${nazevKlic(sql, nazev)}, FALSE) AS nazev_sedi,
           ${dicKlic(sql, dic)} ~ ${SKUPINOVE_DIC} AS skupina,
           EXISTS (SELECT 1 FROM crm_companies e WHERE e.id <> c.id AND ico_klic(e.ico) = ico_klic(${ico})) AS ico_jinde
      FROM crm_companies c
     WHERE ${dicKlic(sql, sql`c.dic`)} = ${dicKlic(sql, dic)}`;
  const vyber = firmy.length > 1 || firmy[0]?.skupina ? firmy.filter((f) => f.nazev_sedi) : firmy;
  return vyber.length === 1 && vyber[0].smi && !vyber[0].ico_jinde ? vyber[0].id : null;
}
