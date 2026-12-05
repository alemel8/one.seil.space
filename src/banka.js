/**
 * Uložení pohybů z banky a jejich automatické spárování s doklady.
 *
 * Jedna cesta pro všechny zdroje, které pohyby posílají samy: webhook
 * (POST /api/webhook/banka) i stahování z Fio API (src/fio-banka.js).
 * Ruční import CSV výpisů (scripts/import-vypisy-csv.js) má vlastní párování
 * i na výdaje a přijaté faktury, protože ho spouští člověk a výsledek čte.
 *
 * ## Duplicity
 *
 * Pohyb nese ID z banky (`external_id`, v databázi UNIQUE). Vkládá se
 * s ON CONFLICT DO NOTHING, takže stejný pohyb nezdvojí opakované stažení,
 * překryv období, CSV import ani webhook a Fio API současně.
 *
 * ## Párování
 *
 * Jen příchozí platby. Odchozí platba dodavateli nese VS jeho faktury a ten
 * se snadno trefí do čísla naší: zálohovka by se „zaplatila“ a objednávka
 * odešla do skladu bez peněz.
 *
 * Variabilní symbol se porovnává celý, ne jako podřetězec čísla dokladu.
 * Na doklad se tiskne invoiceVs() (posledních 10 číslic čísla), takže se
 * porovnávají právě ty, obojí bez úvodních nul. Dřív stačilo, aby VS byl
 * kdekoli uvnitř čísla; dokud pohyby chodily jen ručně, nevadilo to, ale ze
 * stahování z banky sem jde každý příchozí pohyb včetně výplat Zásilkovny
 * pod jejich vlastním symbolem a krátký nebo cizí VS by mohl sednout na
 * náhodný doklad.
 *
 * Dvě větve, protože doklady nemají jednotný symbol: běžná faktura se platí
 * pod svým číslem, zálohová faktura k objednávce e-shopu pod číslem
 * objednávky (paymentVs() v src/series-format.js). Druhá větev se zkouší
 * jen tehdy, když první nenašla nic.
 *
 * Faktury k dobírce se podle čísla nepárují: zákazník platí dopravci
 * a Zásilkovna posílá peníze souhrnně pod vlastním symbolem. Stornované
 * a zaplacené doklady taky ne.
 *
 * Víc kandidátů znamená žádné párování, viz vyberDokladKPlatbe(). Spárovaná
 * zálohovka je „Zaplacena“ a expedice (src/expedice.js) podle toho pošle
 * objednávku do skladu, proto radši nespárovat než spárovat špatně.
 */

import { prazskeDatum } from './prazsky-cas.js';

/**
 * Doklad, ke kterému se příchozí platba sama spáruje, nebo null.
 *
 * Jeden symbol sedí i na víc dokladů: vydaná faktura e-shopu 20260042,
 * zálohovka ZF-20260042 i B2B faktura ve starém tvaru FV-2026-0042 mají
 * všechny VS 20260042. Dřív se vzal kterýkoli z nich (LIMIT 1 bez pořadí)
 * a platba skončila u cizího dokladu – ten, kdo zaplatil, pak dostal upomínku.
 *
 * Páruje se proto jen jednoznačná shoda. Víc kandidátů znamená, že platba
 * zůstane nespárovaná a rozhodne obsluha v přehledu banky – ani shoda částky
 * nerozhoduje: dvě objednávky na stejnou částku jsou u e-shopu běžné a chybné
 * spárování je dražší než ruční. Jediný kandidát se páruje, i když částka
 * nesedí (doplatek, zaokrouhlení).
 */
export function vyberDokladKPlatbe(kandidati) {
  return kandidati.length === 1 ? kandidati[0] : null;
}

/**
 * VS pro porovnání s číslem dokladu: jen číslice, posledních 10 (víc banka
 * nepřijme, viz invoiceVs()), bez úvodních nul. Prázdný řetězec = nepárovat.
 */
export function klicVs(vs) {
  return String(vs ?? '').replace(/\D/g, '').slice(-10).replace(/^0+/, '');
}

/**
 * Ručně spárovaný doklad je zaplacený ke dni pohybu na účtu, ne ke dni, kdy
 * ho obsluha spárovala – u zálohovky z něj vystavená faktura bere DUZP
 * a hlídání lhůty den, od kterého lhůta běží. Stejně jako automatické
 * párování. Pražský dnešek jen jako pojistka pro případ, že by pohyb
 * mezitím zmizel (sloupec `transaction_date` je NOT NULL).
 */
export async function zaplatDokladPohybem(sql, { docId, txId, now = new Date() }) {
  await sql`
    UPDATE accounting_invoices
    SET status = 'Zaplacena',
        paid_date = COALESCE(
          (SELECT transaction_date FROM accounting_bank_transactions WHERE id = ${txId}),
          ${prazskeDatum(now)}::date
        ),
        bank_transaction_id = ${txId}, modified_at = NOW()
    WHERE id = ${docId} AND status != 'Zaplacena'
  `;
}

/**
 * Likvidace pohybu fakturou, která už je zaplacená (z POHODY, ručně, kartou):
 * faktura dostane odkaz na pohyb, stav i den úhrady zůstávají. Na nezaplacenou
 * fakturu nesahá, tu zaplatí zaplatDokladPohybem().
 */
export async function pripojPohybKZaplaceneFakture(sql, { docId, txId }) {
  await sql`
    UPDATE accounting_invoices SET bank_transaction_id = ${txId}, modified_at = NOW()
    WHERE id = ${docId} AND status = 'Zaplacena' AND bank_transaction_id IS NULL
  `;
}

/**
 * Id dokladu, ke kterému patří příchozí platba s tímto VS, nebo null.
 * Číslo dokladu i objednávky se v SQL zkracuje stejně jako VS v klicVs():
 * jen číslice, posledních 10, bez úvodních nul.
 */
export async function najdiDokladKPlatbe(sql, vs) {
  const klic = klicVs(vs);
  if (!klic) return null;

  const podleCisla = await sql`
    SELECT i.id FROM accounting_invoices i
    WHERE i.type IN ('issued', 'proforma') AND i.status NOT IN ('Zaplacena', 'Storno')
      AND LTRIM(RIGHT(REGEXP_REPLACE(i.number, '[^0-9]', '', 'g'), 10), '0') = ${klic}
      AND NOT EXISTS (
        SELECT 1 FROM shop_orders o
        WHERE o.id = i.order_id AND o.payment_method = 'Dobírka'
      )
  `;
  if (podleCisla.length) return vyberDokladKPlatbe(podleCisla)?.id ?? null;

  const podleObjednavky = await sql`
    SELECT i.id FROM accounting_invoices i
    JOIN shop_orders o ON o.id = i.order_id
    WHERE i.type = 'proforma' AND i.status NOT IN ('Zaplacena', 'Storno')
      AND LTRIM(RIGHT(REGEXP_REPLACE(o.order_number, '[^0-9]', '', 'g'), 10), '0') = ${klic}
  `;
  return vyberDokladKPlatbe(podleObjednavky)?.id ?? null;
}

/**
 * Uloží pohyby na účet a příchozí spáruje. Pohyb:
 *   { externalId, datum: 'YYYY-MM-DD', castka (záporná = výdaj), mena,
 *     protiucet, nazevProtiuctu, vs, ks, ss, zprava, poznamka }
 *
 * Každý pohyb ve vlastní databázové transakci: vložení, spárování a zaplacení
 * dokladu buď proběhnou celé, nebo vůbec. Vrací { imported, skipped, matched }.
 */
export async function ulozPohyby(sql, { bankAccountId, pohyby }) {
  let imported = 0, skipped = 0, matched = 0;

  for (const p of pohyby) {
    const castka = Number(p.castka);
    if (!Number.isFinite(castka) || !p.datum) { skipped++; continue; }
    const type = castka < 0 ? 'debit' : 'credit';

    const vysledek = await sql.begin(async tx => {
      const [radek] = await tx`
        INSERT INTO accounting_bank_transactions
          (bank_account_id, external_id, type, amount, currency,
           counterparty_account, counterparty_name,
           variable_symbol, constant_symbol, specific_symbol,
           message, transaction_date, notes)
        VALUES (
          ${bankAccountId}, ${p.externalId ? String(p.externalId) : null},
          ${type}, ${Math.abs(castka)}, ${p.mena || 'CZK'},
          ${p.protiucet || ''}, ${p.nazevProtiuctu || ''},
          ${p.vs || ''}, ${p.ks || ''}, ${p.ss || ''},
          ${p.zprava || ''}, ${p.datum}, ${p.poznamka || ''}
        )
        ON CONFLICT (external_id) DO NOTHING
        RETURNING id
      `;
      if (!radek) return 'duplicita';
      if (type !== 'credit') return 'ulozeno';

      const docId = await najdiDokladKPlatbe(tx, p.vs);
      if (!docId) return 'ulozeno';

      await tx`
        UPDATE accounting_bank_transactions
        SET matched_invoice_id = ${docId}, matched_at = NOW()
        WHERE id = ${radek.id}
      `;
      await zaplatDokladPohybem(tx, { docId, txId: radek.id });
      return 'sparovano';
    });

    if (vysledek === 'duplicita') { skipped++; continue; }
    imported++;
    if (vysledek === 'sparovano') matched++;
  }

  return { imported, skipped, matched };
}
