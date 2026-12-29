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
 * Příchozí platby s vydanými fakturami a zálohovkami, odchozí jen s přijatými
 * fakturami (najdiPrijatouKPlatbe). Odchozí platba dodavateli nese VS jeho
 * faktury a ten se snadno trefí do čísla naší: zálohovka by se „zaplatila“
 * a objednávka odešla do skladu bez peněz. Proto výdaj nikdy nehledá mezi
 * vydanými a u přijatých musí sedět i částka a měna.
 *
 * Pohyb, ke kterému se doklad hned nenašel, zkouší sparujNezlikvidovane()
 * po každém stažení znovu: faktura mohla přijít až po platbě. Pohyb
 * zlikvidovaný interním dokladem (src/interni-doklady.js) ne, a pohyb, jehož
 * párování nebo interní doklad někdo zrušil, taky ne: spárovat ho jde jen ručně.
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

import { prazskeDatum, pridejDny } from './prazsky-cas.js';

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
  const zaplacene = await sql`
    UPDATE accounting_invoices
    SET status = 'Zaplacena',
        paid_date = COALESCE(
          (SELECT transaction_date FROM accounting_bank_transactions WHERE id = ${txId}),
          ${prazskeDatum(now)}::date
        ),
        bank_transaction_id = ${txId}, modified_at = NOW()
    WHERE id = ${docId} AND status != 'Zaplacena'
    RETURNING id
  `;
  // Zaplacená faktura nemá v Upomínkách co čekat na odeslání. Odeslané
  // upomínky zůstávají v historii.
  if (zaplacene.length) {
    await sql`UPDATE invoice_reminders SET status = 'zrusena' WHERE invoice_id = ${docId} AND status = 'ceka'`;
  }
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
 * Přijatá faktura, kterou platí odchozí platba, nebo null. VS se porovná
 * s číslem od dodavatele (bez něj s číslem faktury) stejně jako u příjmů,
 * a navíc musí sedět částka i měna: VS si volí dodavatel a čísla různých
 * dodavatelů se můžou opakovat. Nabízí se i zaplacená faktura, která ještě
 * nemá pohyb (z POHODY), té se jen připojí. Páruje se jen jednoznačná shoda.
 */
export async function najdiPrijatouKPlatbe(sql, { vs, castka, mena }) {
  const klic = klicVs(vs);
  if (!klic || !(castka > 0)) return null;
  const kandidati = await sql`
    SELECT i.id FROM accounting_invoices i
    WHERE i.type = 'received' AND i.status != 'Storno' AND i.bank_transaction_id IS NULL
      AND i.currency = ${mena || 'CZK'} AND i.total_amount = ROUND(${castka}::numeric, 2)
      AND LTRIM(RIGHT(REGEXP_REPLACE(COALESCE(NULLIF(i.supplier_number, ''), i.number), '[^0-9]', '', 'g'), 10), '0') = ${klic}
  `;
  return vyberDokladKPlatbe(kandidati)?.id ?? null;
}

/**
 * Dobropis, který vrací odchozí platba, nebo null: VS je číslo dobropisu,
 * opravované faktury nebo objednávky a sedí přesná částka i měna.
 */
export async function najdiDobropisKPlatbe(sql, { vs, castka, mena }) {
  const klic = klicVs(vs);
  if (!klic || !(castka > 0)) return null;
  const kandidati = await sql`
    SELECT i.id FROM accounting_invoices i
      LEFT JOIN accounting_invoices f ON f.id = i.opravuje_invoice_id
      LEFT JOIN shop_orders o ON o.id = i.order_id
    WHERE i.type = 'dobropis' AND i.status != 'Storno' AND i.bank_transaction_id IS NULL
      AND i.currency = ${mena || 'CZK'} AND -i.total_amount = ROUND(${castka}::numeric, 2)
      AND NOT EXISTS (SELECT 1 FROM interni_doklady_radky r WHERE r.invoice_id = i.id AND r.platny)
      AND ${klic} IN (
        LTRIM(RIGHT(REGEXP_REPLACE(i.number, '[^0-9]', '', 'g'), 10), '0'),
        LTRIM(RIGHT(REGEXP_REPLACE(COALESCE(f.number, ''), '[^0-9]', '', 'g'), 10), '0'),
        LTRIM(RIGHT(REGEXP_REPLACE(COALESCE(o.order_number, ''), '[^0-9]', '', 'g'), 10), '0'))
  `;
  return vyberDokladKPlatbe(kandidati)?.id ?? null;
}

/**
 * Doklad k pohybu: příjem k vydané faktuře nebo zálohovce, výdaj k přijaté
 * faktuře nebo dobropisu. Výdaj, který sedí na obojí, nechá obsluze.
 */
export async function najdiDokladKPohybu(sql, { type, vs, castka, mena }) {
  if (type === 'credit') return najdiDokladKPlatbe(sql, vs);
  const prijata = await najdiPrijatouKPlatbe(sql, { vs, castka, mena });
  const dobropis = await najdiDobropisKPlatbe(sql, { vs, castka, mena });
  return prijata && dobropis ? null : prijata ?? dobropis;
}

/** Zapíše likvidaci pohybu dokladem: nezaplacený zaplatí ke dni pohybu, zaplacenému jen připojí pohyb. */
async function zlikvidujPohyb(sql, { txId, docId }) {
  await sql`
    UPDATE accounting_bank_transactions
    SET matched_invoice_id = ${docId}, matched_at = NOW()
    WHERE id = ${txId}
  `;
  await pripojPohybKZaplaceneFakture(sql, { docId, txId });
  await zaplatDokladPohybem(sql, { docId, txId });
}

/** Kolik dní zpátky se zkoušejí nespárované pohyby znovu. */
export const DODATECNE_DNU = 90;

/**
 * Znovu zkusí spárovat pohyby, ke kterým se při stažení doklad nenašel:
 * faktura mohla přijít až po platbě (přijatá z Disku, vydaná později).
 * Volá se po každém stažení z Fio, tedy nejpozději do 10 minut od vzniku faktury.
 *
 * Jen pohyby, které přišly z banky samy (Fio, webhook: external_id a ne import
 * CSV) za posledních DODATECNE_DNU dní, a jen s VS. Starší ani ručně zapsané
 * se nebudí: zaplacená zálohovka pošle objednávku do skladu. Pohyb, který
 * mezitím zlikvidoval člověk (faktura, účtenka) nebo interní doklad
 * (matched_interni_doklad_id, src/interni-doklady.js), se přeskočí.
 *
 * Přeskočí se i pohyb, jehož párování člověk zrušil (matched_by bez dokladu,
 * POST /ucetnictvi/banka/:id/zrusit-parovani): VS by ho po příštím stažení
 * spároval zpátky, nejčastěji k téže zálohovce, kterou zrušení vrátilo na
 * Nezaplacena (poZruseniParovani). Ta by byla zase Zaplacena, automat po
 * zaplacení by podal balík a expedice ji poslala do skladu. Ručně spárovat
 * takový pohyb jde dál (POST …/parovat). Stejně se přeskočí pohyb, jehož
 * interní doklad někdo zrušil (zrusInterniDoklad v src/interni-doklady.js):
 * ten značku matched_by zapíše taky, ale skript bez uživatele ji zapsat
 * nemá komu, proto hlídá i samotný zrušený doklad (jako automat výplat,
 * mel_doklad). Vrací počet spárovaných.
 */
export async function sparujNezlikvidovane(sql, { now = new Date() } = {}) {
  const od = pridejDny(prazskeDatum(now), -DODATECNE_DNU);
  const pohyby = await sql`
    SELECT t.id FROM accounting_bank_transactions t
    WHERE t.matched_invoice_id IS NULL AND t.matched_receipt_id IS NULL AND t.matched_interni_doklad_id IS NULL
      AND t.matched_by IS NULL
      AND NOT EXISTS (SELECT 1 FROM interni_doklady d WHERE d.bank_transaction_id = t.id)
      AND t.external_id IS NOT NULL AND t.import_id IS NULL
      AND t.transaction_date >= ${od} AND t.variable_symbol ~ '[1-9]'
    ORDER BY t.id
  `;
  let sparovano = 0;
  for (const { id } of pohyby) {
    const hotovo = await sql.begin(async tx => {
      const [t] = await tx`
        SELECT t.id, t.type, t.amount, t.currency, t.variable_symbol FROM accounting_bank_transactions t
        WHERE t.id = ${id} AND t.matched_invoice_id IS NULL AND t.matched_receipt_id IS NULL AND t.matched_interni_doklad_id IS NULL
          AND t.matched_by IS NULL
          AND NOT EXISTS (SELECT 1 FROM interni_doklady d WHERE d.bank_transaction_id = t.id)
        FOR UPDATE
      `;
      if (!t) return false;
      const docId = await najdiDokladKPohybu(tx, { type: t.type, vs: t.variable_symbol, castka: Number(t.amount), mena: t.currency });
      if (!docId) return false;
      await zlikvidujPohyb(tx, { txId: t.id, docId });
      return true;
    });
    if (hotovo) sparovano++;
  }
  return sparovano;
}

/**
 * Uloží pohyby na účet a spáruje je s doklady (příjmy s vydanými, výdaje
 * s přijatými, viz najdiDokladKPohybu). Pohyb:
 *   { externalId, datum: 'YYYY-MM-DD', castka (záporná = výdaj), mena,
 *     protiucet, nazevProtiuctu, vs, ks, ss, zprava, poznamka }
 *
 * Každý pohyb ve vlastní databázové transakci: vložení, spárování a zaplacení
 * dokladu buď proběhnou celé, nebo vůbec. Vrací { imported, skipped, matched }.
 *
 * Doplnění starých pohybů z Fio (doplnHistorii v src/fio-banka.js) posílá
 * `parovat: false` a `importId`: staré pohyby se jen uloží jako import
 * a spárují se až po kontrole v návrhu zpětné likvidace
 * (src/zpetna-likvidace.js), dodatečné párování je s importem nebudí.
 */
export async function ulozPohyby(sql, { bankAccountId, pohyby, parovat = true, importId = null }) {
  let imported = 0, skipped = 0, matched = 0;

  for (const p of pohyby) {
    const castka = Number(p.castka);
    if (!Number.isFinite(castka) || !p.datum) { skipped++; continue; }
    const type = castka < 0 ? 'debit' : 'credit';

    const vysledek = await sql.begin(async tx => {
      const [radek] = await tx`
        INSERT INTO accounting_bank_transactions
          (bank_account_id, import_id, external_id, type, amount, currency,
           counterparty_account, counterparty_name,
           variable_symbol, constant_symbol, specific_symbol,
           message, transaction_date, notes)
        VALUES (
          ${bankAccountId}, ${importId}, ${p.externalId ? String(p.externalId) : null},
          ${type}, ${Math.abs(castka)}, ${p.mena || 'CZK'},
          ${p.protiucet || ''}, ${p.nazevProtiuctu || ''},
          ${p.vs || ''}, ${p.ks || ''}, ${p.ss || ''},
          ${p.zprava || ''}, ${p.datum}, ${p.poznamka || ''}
        )
        ON CONFLICT (external_id) DO NOTHING
        RETURNING id
      `;
      if (!radek) return 'duplicita';
      if (!parovat) return 'ulozeno';

      const docId = await najdiDokladKPohybu(tx, { type, vs: p.vs, castka: Math.abs(castka), mena: p.mena || 'CZK' });
      if (!docId) return 'ulozeno';

      await zlikvidujPohyb(tx, { txId: radek.id, docId });
      return 'sparovano';
    });

    if (vysledek === 'duplicita') { skipped++; continue; }
    imported++;
    if (vysledek === 'sparovano') matched++;
  }

  return { imported, skipped, matched };
}
