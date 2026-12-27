// Zobrazený stav přijaté objednávky (požadavek majitele 27. 12. 2026): u převodu
// a QR kódu má být vidět, co už je zaplacené. Přehled, detail, řetěz dokladů,
// záložky objednávek v CRM a export CSV.
//
// Jen zobrazení. V databázi zůstává převod „Přijata“: na uloženém stavu stojí
// expedice, balík po zaplacení, potvrzení platby i slevové kódy a „Čeká na
// platbu“ tam znamená nedokončenou platbu kartou (do skladu nejde, balík ani
// potvrzení platby nedostane).

export const CEKA_NA_PLATBU = 'Čeká na platbu';
export const ZAPLACENO = 'Zaplaceno';

/**
 * Filtr všech objednávek s uloženým stavem Přijata (dobírka i převod, zaplacený
 * i nezaplacený). Vede sem počet z domovské stránky (objednavkyPoEshopech
 * v src/prehled-domu.js), který počítá uložený stav.
 */
export const K_VYRIZENI = 'K vyřízení';

/** Stavy přehledu v pořadí štítků a nabídky filtru. */
export const STAVY_PREHLEDU = ['Přijata', CEKA_NA_PLATBU, ZAPLACENO, 'Vyřízena', 'Stornována'];

/**
 * Zobrazený stav. Převod (i QR, ukládá se stejně) ve stavu Přijata je
 * Zaplaceno se zaplacenou zálohovkou, jinak Čeká na platbu; objednávka
 * z nabídky navíc až se zaplaceno_at (jinak platby zálohovku nepokryly), jako
 * v podmínce expedice. Ostatní objednávky mají uložený stav. Aliasy `o`
 * (shop_orders) a `p` (posledniZalohova v src/expedice.js).
 */
export function stavPrehleduSql(sql) {
  return sql`(CASE
      WHEN o.status <> 'Přijata' OR o.payment_method IS DISTINCT FROM 'Bankovní převod' THEN o.status
      WHEN p.status = 'Zaplacena'
       AND NOT EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id AND n.zaplaceno_at IS NULL) THEN ${ZAPLACENO}::text
      ELSE ${CEKA_NA_PLATBU}::text
    END)`;
}
