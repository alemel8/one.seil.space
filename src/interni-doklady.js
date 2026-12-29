/**
 * Interní doklady: jeden pohyb v bance zlikviduje víc dokladů najednou.
 *
 * Zásilkovna i Stripe posílají peníze zákazníků souhrnně a vlastní poplatky
 * si strhnou předem, takže pohyb v bance nesedí na žádnou jednu fakturu.
 * Interní doklad (ID26-0001) ho rozepíše jako v účetnictví:
 *
 *   + vydané faktury zákazníků (dobírky, platby kartou)
 *   − přijaté faktury uhrazené srážkou (týdenní faktura Zásilkovny,
 *     měsíční faktura Stripe za poplatky)
 *   − poplatky a jiné řádky bez dokladu
 *   = pohyb v bance, na haléř.
 *
 * Uložení dokladu likviduje: nezaplacené faktury zaplatí ke dni pohybu
 * (zaplatDokladPohybem), zaplaceným jen připojí pohyb, pohyb dostane
 * `matched_interni_doklad_id`. Faktura v dokladu má `bank_transaction_id`
 * pohybu, takže ji párování, zpětná likvidace ani okno „Zlikvidovat bankou“
 * znovu nenabídnou a smazat nejde. Rozhodnutí majitele 16. 12. 2026, účetní
 * interní doklady nedělá, zdrojem je One SEIL.
 *
 * ## Výplata dobírek od Zásilkovny (ověřeno na produkci 16. 12. 2026)
 *
 * Zásilkovna má jeden účet pro všechny e-shopy. Výplata přichází z účtu
 * 2534330118/2600, její VS je číslo týdenní faktury Zásilkovny a SS den
 * v týdnu odeslání. První výplata s daným VS má odečtenou celou tu fakturu
 * (zápočet), další ne. Dobírky ve výplatě (výplata + zápočet) jsou vždy
 * nejstarší doručené dobírky podle dne doručení (packetStatus „delivered“,
 * shop_orders.doruceno_at z src/sledovani-zasilek.js), souvislá řada bez děr.
 *
 * Automat (zpracujVyplatyZasilkovny, po každém stažení z Fio) proto:
 *   1. bere nezlikvidované výplaty Zásilkovny od nejstarší,
 *   2. podle VS najde fakturu Zásilkovny; když ještě nemá pohyb, odečte ji,
 *   3. z nejstarších doručených dobírek bez dokladu skládá řadu, dokud součet
 *      přesně nedá výplatu + zápočet; víc nebo míň = nic nezaloží.
 * Výplata, která nesedí, zastaví zpracování dalších: pozdější výplata by si
 * jinak vzala dobírky, které patří té dřívější. Rozhodne člověk ručním
 * interním dokladem (stránka nabídne tentýž návrh), pak automat pokračuje.
 * Pohyb, jehož interní doklad člověk zrušil, automat sám znovu nezaloží
 * a dodatečné párování po stažení z Fio ho podle VS samo nespáruje
 * (sparujNezlikvidovane v src/banka.js, viz zrusInterniDoklad).
 *
 * ## Stripe
 *
 * Výplata Stripe nese VS 0 a zprávu jen „STRIPE“, rozpis dá jen API Stripe
 * (omezený klíč jen pro čtení). Automat i návrh pro ruční doklad jsou
 * v src/stripe-vyplaty.js. Doklad výplaty nese stripe_payout_id a
 * stripe_ucet, řádek poplatku měsíc (obdobi) a po úhradě měsíční faktury
 * Stripe za poplatky odkaz na ni (faktura_poplatku_id, migrace 098).
 */

import { klicVs, pripojPohybKZaplaceneFakture, zaplatDokladPohybem } from './banka.js';

/** Od kdy automat bere výplaty Zásilkovny a doručené dobírky (první výplata dobírek 30. 11. 2026). */
export const VYPLATY_OD = '2026-11-01';

export const ZASILKOVNA = Object.freeze({
  ico: '28408306',
  ucty: Object.freeze(['2534330118/2600']),
  nazev: /z[aá]silkovna/i,
});
const NAZEV_ZASILKOVNY_SQL = 'z[aá]silkovna';
const STRIPE = /stripe/i;

/** Druh interního dokladu podle protistrany pohybu. */
export const DRUHY_DOKLADU = Object.freeze({
  zasilkovna: 'Výplata dobírek Zásilkovna',
  stripe: 'Výplata Stripe',
  jine: 'Interní doklad',
  zapocet: 'Zápočet dobropisu',
});

/** Řádky: vydana (+), prijata a dobropis (−) s dokladem, poplatek a jine bez dokladu. */
export const DRUHY_RADKU = Object.freeze({
  vydana: 'Vydaná faktura',
  prijata: 'Přijatá faktura',
  dobropis: 'Dobropis',
  poplatek: 'Poplatek',
  jine: 'Jiné',
});

/** Chyby založení řečí obsluhy; kód jde přes adresu formuláře (?chyba=). */
export const CHYBY = Object.freeze({
  pohyb: 'Pohyb v bance nebyl nalezen.',
  zlikvidovany: 'Pohyb už je zlikvidovaný. Nejdřív zrušte jeho párování nebo interní doklad.',
  prazdny: 'Interní doklad nemá žádný řádek.',
  radek: 'Některý řádek nedává smysl: řádek bez faktury potřebuje popis a nenulovou částku.',
  dvakrat: 'Stejná faktura je v dokladu dvakrát.',
  faktura: 'Některá faktura nebyla nalezena.',
  'druh-faktury': 'Zálohovou fakturu interním dokladem likvidovat nejde, platí se převodem pod svým symbolem.',
  storno: 'Stornovanou fakturu do dokladu dát nejde.',
  mena: 'Faktura je v jiné měně než pohyb.',
  'faktura-zlikvidovana': 'Některá faktura už má pohyb v bance nebo je v jiném interním dokladu.',
  nesedi: 'Součet řádků se nerovná částce pohybu.',
  'vyplata-v-dokladu': 'Tahle výplata Stripe už je v jiném platném interním dokladu.',
  'stripe-api': 'Stripe se nepodařilo zeptat na výplatu. Zkuste doklad uložit znovu.',
  'stripe-vyplata': 'Výplata Stripe z formuláře k pohybu nesedí. Otevřete formulář znovu.',
});

export class ChybaDokladu extends Error {
  constructor(kod, data = {}) {
    super(CHYBY[kod] || kod);
    this.kod = kod;
    this.data = data;
  }
}

const halere = (x) => Math.round(Number(x) * 100);
const zHaleru = (h) => (h / 100).toFixed(2);

/** Druh dokladu podle protistrany pohybu: zasilkovna, stripe, jine. */
export function druhPohybu(t) {
  const ucet = String(t?.counterparty_account ?? '').replace(/\s/g, '');
  if (ZASILKOVNA.ucty.includes(ucet) || ZASILKOVNA.nazev.test(t?.counterparty_name ?? '')) return 'zasilkovna';
  if (STRIPE.test(t?.counterparty_name ?? '') || STRIPE.test(t?.message ?? '')) return 'stripe';
  return 'jine';
}

const DRUH_FAKTURY = Object.freeze({ issued: 'vydana', received: 'prijata', dobropis: 'dobropis' });

/** Částka pohybu se znaménkem: příjem kladně, výdaj záporně. */
export const castkaPohybu = (t) => (t.type === 'debit' ? -1 : 1) * Number(t.amount);

/** Číslo faktury, jak ho zná obsluha: přijatá interní PF…, jinak číslo dokladu. */
export const cisloFaktury = (f) => (f.type === 'received' && f.internal_number) ? f.internal_number : f.number;

/**
 * Dobírky do výplaty: nejkratší začátek seznamu (seřazeného podle doručení),
 * jehož součet je přesně `cil`. Když součet cíl přeskočí nebo seznam dojde,
 * null: dobírky ve výplatě jdou za sebou, přeskakovat se nesmí.
 */
export function vyberDobirky(kandidati, cil) {
  const cilH = halere(cil);
  if (!(cilH > 0)) return null;
  let soucet = 0;
  for (let i = 0; i < kandidati.length; i++) {
    soucet += halere(kandidati[i].castka);
    if (soucet === cilH) return kandidati.slice(0, i + 1);
    if (soucet > cilH) return null;
  }
  return null;
}

/** Měsíc poplatku RRRR-MM. */
export const OBDOBI = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

/**
 * Řádky z formuláře nebo automatu: [{ invoiceId }] nebo
 * [{ druh: 'poplatek'|'jine', popis, castka, obdobi? }]. Částku řádku
 * s fakturou určuje faktura, ne formulář. Měsíc (obdobi) nese jen poplatek
 * Stripe; podle něj se později uhradí měsíční faktura za poplatky.
 */
function prectiRadky(radky) {
  if (!Array.isArray(radky) || !radky.length) throw new ChybaDokladu('prazdny');
  return radky.map((r) => {
    const invoiceId = typeof r?.invoiceId === 'string' && r.invoiceId.trim() ? r.invoiceId.trim() : null;
    const popis = String(r?.popis ?? '').trim().slice(0, 300);
    if (invoiceId) return { invoiceId, popis };
    const druh = r?.druh === 'jine' ? 'jine' : 'poplatek';
    const castka = halere(String(r?.castka ?? '').replace(/\s/g, '').replace(',', '.'));
    if (!popis || !Number.isFinite(castka) || castka === 0 || Math.abs(castka) > 1e11) throw new ChybaDokladu('radek');
    const obdobi = druh === 'poplatek' && r?.obdobi ? String(r.obdobi) : null;
    if (obdobi && !OBDOBI.test(obdobi)) throw new ChybaDokladu('radek');
    return { druh, popis, castkaH: castka, obdobi };
  });
}

/**
 * Založí interní doklad k pohybu a zlikviduje jím všechny doklady v řádcích.
 * Vrací { id, public_id, cislo }; chybu hlásí ChybaDokladu s kódem z CHYBY.
 * Všechno v jedné transakci se zámkem pohybu i faktur. `stripe`
 * ({ payoutId, ucet }) zapíše výplatu Stripe, kterou doklad rozepisuje.
 */
export async function zalozInterniDoklad(sql, { txId, radky, popis = '', automaticky = false, uzivatelId = null, stripe = null }) {
  const vstup = prectiRadky(radky);
  return sql.begin(async (tx) => {
    const [t] = await tx`
      SELECT id, type, amount, currency, counterparty_name, counterparty_account, message, variable_symbol,
             transaction_date::text AS datum, matched_invoice_id, matched_receipt_id, matched_interni_doklad_id
        FROM accounting_bank_transactions WHERE id = ${txId} FOR UPDATE`;
    if (!t) throw new ChybaDokladu('pohyb');
    if (t.matched_invoice_id || t.matched_receipt_id || t.matched_interni_doklad_id) throw new ChybaDokladu('zlikvidovany');
    const mena = t.currency || 'CZK';

    const idsFaktur = vstup.filter((r) => r.invoiceId).map((r) => r.invoiceId);
    if (new Set(idsFaktur).size !== idsFaktur.length) throw new ChybaDokladu('dvakrat');
    const faktury = idsFaktur.length ? await tx`
      SELECT id, type, status, number, internal_number, total_amount, currency, bank_transaction_id,
             COALESCE(NULLIF(client_name, ''), supplier, '') AS nazev
        FROM accounting_invoices WHERE id = ANY(${idsFaktur}) ORDER BY id FOR UPDATE` : [];
    const podleId = new Map(faktury.map((f) => [f.id, f]));
    const vJinem = idsFaktur.length ? await tx`
      SELECT invoice_id FROM interni_doklady_radky WHERE invoice_id = ANY(${idsFaktur}) AND platny` : [];
    if (vJinem.length) throw new ChybaDokladu('faktura-zlikvidovana');

    const hotove = vstup.map((r) => {
      if (!r.invoiceId) return { druh: r.druh, invoiceId: null, cisloDokladu: '', popis: r.popis, castkaH: r.castkaH, zaplatit: false, obdobi: r.obdobi };
      const f = podleId.get(r.invoiceId);
      if (!f) throw new ChybaDokladu('faktura');
      if (!['issued', 'received', 'dobropis'].includes(f.type)) throw new ChybaDokladu('druh-faktury');
      if (f.status === 'Storno') throw new ChybaDokladu('storno');
      if ((f.currency || 'CZK') !== mena) throw new ChybaDokladu('mena');
      if (f.bank_transaction_id != null) throw new ChybaDokladu('faktura-zlikvidovana');
      const druh = DRUH_FAKTURY[f.type];
      return {
        druh, invoiceId: f.id, cisloDokladu: cisloFaktury(f), popis: r.popis || f.nazev,
        // Dobropis má částku zápornou sám.
        castkaH: (druh === 'prijata' ? -1 : 1) * halere(f.total_amount), zaplatit: f.status !== 'Zaplacena',
      };
    });

    const soucet = hotove.reduce((a, r) => a + r.castkaH, 0);
    const pohyb = halere(castkaPohybu(t));
    if (soucet !== pohyb) throw new ChybaDokladu('nesedi', { rozdil: zHaleru(pohyb - soucet) });

    if (stripe?.payoutId) {
      const [jinde] = await tx`
        SELECT 1 FROM interni_doklady WHERE stripe_payout_id = ${stripe.payoutId} AND zrusen_at IS NULL`;
      if (jinde) throw new ChybaDokladu('vyplata-v-dokladu');
    }

    const [{ cislo }] = await tx`SELECT dalsi_interni_cislo('ID', ${t.datum}::date) AS cislo`;
    const [doklad] = await tx`
      INSERT INTO interni_doklady ${tx({
        cislo, druh: druhPohybu(t), bank_transaction_id: t.id, datum: t.datum, castka: zHaleru(pohyb), mena,
        popis: String(popis ?? '').trim().slice(0, 300), automaticky: Boolean(automaticky), created_by: uzivatelId,
        stripe_payout_id: stripe?.payoutId ?? null, stripe_ucet: stripe?.ucet ?? null,
      })}
      RETURNING id, public_id, cislo`;

    for (const [i, r] of hotove.entries()) {
      if (r.invoiceId) {
        await pripojPohybKZaplaceneFakture(tx, { docId: r.invoiceId, txId: t.id });
        await zaplatDokladPohybem(tx, { docId: r.invoiceId, txId: t.id });
      }
      await tx`
        INSERT INTO interni_doklady_radky ${tx({
          doklad_id: doklad.id, poradi: i + 1, druh: r.druh, invoice_id: r.invoiceId, cislo_dokladu: r.cisloDokladu,
          popis: r.popis, castka: zHaleru(r.castkaH), zaplatil: r.zaplatit, obdobi: r.obdobi ?? null,
        })}`;
    }
    await tx`
      UPDATE accounting_bank_transactions
         SET matched_interni_doklad_id = ${doklad.id}, matched_at = NOW(), matched_by = ${uzivatelId}
       WHERE id = ${t.id}`;
    return doklad;
  });
}

/**
 * Zápočet dobropisu s nezaplacenou fakturou, kterou celou ruší (nevyzvednutá
 * dobírka, storno neuhrazené faktury): peníze se nehýbou, oba doklady se
 * vyrovnají interním dokladem bez pohybu v bance. Volá ho vystavDobropis()
 * ve své transakci. Vrací doklad, nebo null, když se započítat nemá: faktura
 * má platbu, dobropis je jen na část, nebo dobírku zákazník převzal (peníze
 * má Zásilkovna a pošle je, vrácení je pak skutečná platba).
 */
export async function zapoctiDobropis(tx, { faktura, dobropis, uzivatelId = null }) {
  if (faktura.status === 'Zaplacena' || faktura.status === 'Storno' || faktura.bank_transaction_id != null) return null;
  if (halere(faktura.total_amount) + halere(dobropis.total_amount) !== 0) return null;
  const [prevzata] = faktura.order_id
    ? await tx`SELECT 1 FROM shop_orders WHERE id = ${faktura.order_id} AND payment_method = 'Dobírka' AND doruceno_at IS NOT NULL` : [];
  const [jinde] = await tx`SELECT 1 FROM interni_doklady_radky WHERE invoice_id = ${faktura.id} AND platny`;
  // Částečná platba spárovaná bez odkazu na faktuře.
  const [pohyb] = await tx`SELECT 1 FROM accounting_bank_transactions WHERE matched_invoice_id = ${faktura.id}`;
  if (prevzata || jinde || pohyb) return null;

  const [{ cislo }] = await tx`SELECT dalsi_interni_cislo('ID', ${dobropis.issue_date}::date) AS cislo`;
  const [doklad] = await tx`
    INSERT INTO interni_doklady ${tx({
      cislo, druh: 'zapocet', bank_transaction_id: null, datum: dobropis.issue_date, castka: 0,
      mena: faktura.currency || 'CZK', popis: `Zápočet faktury ${faktura.number} s dobropisem ${dobropis.number}`,
      automaticky: true, created_by: uzivatelId,
    })} RETURNING id, public_id, cislo`;
  for (const [i, d] of [faktura, dobropis].entries()) {
    await tx`
      INSERT INTO interni_doklady_radky ${tx({
        doklad_id: doklad.id, poradi: i + 1, druh: DRUH_FAKTURY[d.type], invoice_id: d.id, cislo_dokladu: d.number,
        popis: d.client_name || '', castka: zHaleru(halere(d.total_amount)), zaplatil: true,
      })}`;
  }
  await tx`
    UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${dobropis.issue_date}, modified_at = NOW()
     WHERE id IN (${faktura.id}, ${dobropis.id})`;
  await tx`UPDATE invoice_reminders SET status = 'zrusena' WHERE invoice_id = ${faktura.id} AND status = 'ceka'`;
  return doklad;
}

/** Platný zápočet dobropisu ({ id, public_id, cislo }), nebo null. */
export async function zapocetDobropisu(sql, dobropisId) {
  const [d] = await sql`
    SELECT d.id, d.public_id, d.cislo FROM interni_doklady d JOIN interni_doklady_radky r ON r.doklad_id = d.id
     WHERE r.invoice_id = ${dobropisId} AND r.platny AND d.druh = 'zapocet' AND d.zrusen_at IS NULL`;
  return d ?? null;
}

/**
 * Zruší interní doklad: faktury, které zaplatil, vrátí na Nezaplacena (hlídání
 * splatnosti je pak samo přeřadí na Po splatnosti), ostatním vezme jen odkaz
 * na pohyb, pohyb uvolní. Doklad zůstává v historii jako zrušený a automat
 * pohyb sám znovu nezaloží. Měsíční faktura Stripe za poplatky, kterou
 * řádky dokladu pomohly uhradit, je zase nezaplacená: bez nich její měsíc
 * nesedí (řádky ostatních dokladů na ni odkaz ztratí taky).
 * Vrací { zrusen } nebo null, když doklad není.
 *
 * Uvolněný pohyb dostane značku jako po zrušení párování v Bance
 * (matched_by = kdo zrušil, bez dokladu): dodatečné párování po stažení
 * z Fio (sparujNezlikvidovane v src/banka.js) ho podle VS samo nespáruje,
 * jinak by třeba platbu zákazníka do 10 minut spárovalo se zálohovkou a automat
 * po zaplacení by podal balík. Bez `uzivatelId` (skript) zůstane matched_by
 * prázdné a pohyb pohlídá zrušený doklad sám: dodatečné párování přeskočí
 * každý pohyb, který interní doklad měl (stejně jako automat výplat, mel_doklad).
 * Ručně ho zlikvidovat jde dál (Zlikvidovat, nový interní doklad, zpětná
 * likvidace s varováním), zalozInterniDoklad matched_by nečte.
 */
export async function zrusInterniDoklad(sql, { id, uzivatelId = null }) {
  return sql.begin(async (tx) => {
    const [d] = await tx`SELECT id, bank_transaction_id, zrusen_at FROM interni_doklady WHERE id = ${id} FOR UPDATE`;
    if (!d) return null;
    if (d.zrusen_at) return { zrusen: false };
    const radky = await tx`
      SELECT invoice_id, zaplatil FROM interni_doklady_radky
       WHERE doklad_id = ${d.id} AND platny AND invoice_id IS NOT NULL`;
    for (const r of radky) {
      if (r.zaplatil) {
        await tx`
          UPDATE accounting_invoices SET status = 'Nezaplacena', paid_date = NULL, modified_at = NOW()
           WHERE id = ${r.invoice_id} AND status = 'Zaplacena'
             AND bank_transaction_id IS NOT DISTINCT FROM ${d.bank_transaction_id}`;
      }
      await tx`
        UPDATE accounting_invoices SET bank_transaction_id = NULL, modified_at = NOW()
         WHERE id = ${r.invoice_id} AND bank_transaction_id IS NOT DISTINCT FROM ${d.bank_transaction_id}`;
    }
    const fakturyPoplatku = await tx`
      SELECT DISTINCT faktura_poplatku_id AS id FROM interni_doklady_radky
       WHERE doklad_id = ${d.id} AND platny AND faktura_poplatku_id IS NOT NULL`;
    for (const f of fakturyPoplatku) {
      await tx`
        UPDATE accounting_invoices SET status = 'Nezaplacena', paid_date = NULL, modified_at = NOW()
         WHERE id = ${f.id} AND status = 'Zaplacena' AND bank_transaction_id IS NULL`;
      await tx`UPDATE interni_doklady_radky SET faktura_poplatku_id = NULL WHERE faktura_poplatku_id = ${f.id}`;
    }
    await tx`UPDATE interni_doklady_radky SET platny = FALSE WHERE doklad_id = ${d.id}`;
    if (d.bank_transaction_id != null) {
      await tx`
        UPDATE accounting_bank_transactions
           SET matched_interni_doklad_id = NULL, matched_at = NULL, matched_by = ${uzivatelId}
         WHERE id = ${d.bank_transaction_id} AND matched_interni_doklad_id = ${d.id}`;
    }
    await tx`UPDATE interni_doklady SET zrusen_at = NOW(), zrusil = ${uzivatelId} WHERE id = ${d.id}`;
    return { zrusen: true };
  });
}

/** Proč výplata Zásilkovny nemá návrh, řečí obsluhy. */
export const DUVODY_NAVRHU = Object.freeze({
  'neni-zasilkovna': 'Pohyb není příjem od Zásilkovny.',
  'bez-vs': 'Výplata nemá variabilní symbol, faktura Zásilkovny se podle něj nedá najít.',
  'chybi-faktura': 'Faktura Zásilkovny s číslem z variabilního symbolu v One SEIL zatím není. Automat počká, až přijde, nebo ji vyberte ručně.',
  'vic-faktur': 'Variabilní symbol sedí na víc faktur Zásilkovny.',
  nesedi: 'Z nejstarších doručených dobírek se částka výplaty složit nedá. Chybí doručení některé dobírky, nebo výplata obsahuje něco jiného.',
  zruseny: 'Interní doklad tohoto pohybu už jednou někdo zrušil, automat ho proto sám nezakládá.',
  'drivejsi-vyplata': 'Čeká se na dřívější výplatu Zásilkovny, která nesedí.',
});

/** Fakturu Zásilkovny ve VS výplaty: přijatá od IČO Zásilkovny (nebo podle názvu), číslo dodavatele = VS. */
async function fakturyZasilkovny(sql, { vs, mena }) {
  const klic = klicVs(vs);
  if (!klic) return [];
  return sql`
    SELECT i.id, i.type, i.number, i.internal_number, i.supplier_number, i.total_amount, i.status, i.bank_transaction_id,
           NOT EXISTS (SELECT 1 FROM interni_doklady_radky r WHERE r.invoice_id = i.id AND r.platny) AS volna_v_dokladech
      FROM accounting_invoices i
     WHERE i.type = 'received' AND i.status <> 'Storno' AND i.currency = ${mena}
       AND (regexp_replace(COALESCE(i.supplier_ico, ''), '[^0-9]', '', 'g') = ${ZASILKOVNA.ico}
            OR i.supplier ~* ${NAZEV_ZASILKOVNY_SQL})
       AND LTRIM(RIGHT(REGEXP_REPLACE(COALESCE(NULLIF(i.supplier_number, ''), i.number), '[^0-9]', '', 'g'), 10), '0') = ${klic}`;
}

/**
 * Doručené dobírky, které ještě nejsou v žádném dokladu ani nemají pohyb,
 * od nejstarší podle doručení. Jen doručené nejpozději v den výplaty.
 */
export async function volneDobirky(sql, { doDne, mena = 'CZK', od = VYPLATY_OD }) {
  const radky = await sql`
    SELECT i.id AS invoice_id, i.number, i.status, i.total_amount, o.order_number, o.shop_id, s.name AS eshop,
           o.doruceno_at, (o.doruceno_at AT TIME ZONE 'Europe/Prague')::date::text AS doruceno
      FROM shop_orders o
      JOIN accounting_invoices i ON i.order_id = o.id AND i.type = 'issued' AND i.status <> 'Storno'
      LEFT JOIN shops s ON s.id = o.shop_id
     WHERE o.payment_method = 'Dobírka' AND o.doruceno_at IS NOT NULL
       AND (o.doruceno_at AT TIME ZONE 'Europe/Prague')::date >= ${od}::date
       AND (o.doruceno_at AT TIME ZONE 'Europe/Prague')::date <= ${doDne}::date
       AND i.currency = ${mena} AND i.bank_transaction_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM interni_doklady_radky r WHERE r.invoice_id = i.id AND r.platny)
     ORDER BY o.doruceno_at, o.id, i.id`;
  return radky.map((r) => ({ ...r, castka: Number(r.total_amount) }));
}

/**
 * Návrh dokladu k výplatě Zásilkovny `t` (řádek pohybu s `datum`). Vrací
 * { radky, faktura, zapocet, dobirky, kandidati } nebo { duvod, ... } bez
 * řádků, když se výplata složit nedá (DUVODY_NAVRHU).
 */
export async function navrhVyplatyZasilkovny(sql, t, { od = VYPLATY_OD } = {}) {
  if (t.type !== 'credit' || druhPohybu(t) !== 'zasilkovna') return { duvod: 'neni-zasilkovna' };
  const mena = t.currency || 'CZK';
  const kandidati = await volneDobirky(sql, { doDne: t.datum, mena, od });
  if (!klicVs(t.variable_symbol)) return { duvod: 'bez-vs', kandidati };
  const faktury = await fakturyZasilkovny(sql, { vs: t.variable_symbol, mena });
  if (!faktury.length) return { duvod: 'chybi-faktura', kandidati };
  if (faktury.length > 1) return { duvod: 'vic-faktur', kandidati };
  const [faktura] = faktury;
  // Odečtená je jen v první výplatě se svým číslem: pak už má pohyb.
  const zapocet = faktura.bank_transaction_id == null && faktura.volna_v_dokladech ? Number(faktura.total_amount) : 0;
  const dobirky = vyberDobirky(kandidati, (halere(t.amount) + halere(zapocet)) / 100);
  if (!dobirky) return { duvod: 'nesedi', faktura, zapocet, kandidati };
  return {
    faktura, zapocet, dobirky, kandidati,
    radky: [...dobirky.map((d) => ({ invoiceId: d.invoice_id })), ...(zapocet ? [{ invoiceId: faktura.id }] : [])],
  };
}

/**
 * Automat po stažení z Fio: interní doklady k výplatám Zásilkovny, které
 * přesně sedí, od nejstarší. První, která nesedí, zastaví ty po ní (viz
 * hlavička). Vrací { zalozeno: [čísla], ceka: { txId, duvod } | null }.
 */
export async function zpracujVyplatyZasilkovny(sql, { od = VYPLATY_OD, log } = {}) {
  const pohyby = await sql`
    SELECT t.id, t.type, t.amount, t.currency, t.variable_symbol, t.counterparty_account, t.counterparty_name,
           t.message, t.transaction_date::text AS datum,
           EXISTS (SELECT 1 FROM interni_doklady d WHERE d.bank_transaction_id = t.id) AS mel_doklad
      FROM accounting_bank_transactions t
     WHERE t.type = 'credit' AND t.transaction_date >= ${od}::date
       AND t.matched_invoice_id IS NULL AND t.matched_receipt_id IS NULL AND t.matched_interni_doklad_id IS NULL
       AND (replace(t.counterparty_account, ' ', '') = ANY(${ZASILKOVNA.ucty}) OR t.counterparty_name ~* ${NAZEV_ZASILKOVNY_SQL})
     ORDER BY t.transaction_date, t.id`;
  const zalozeno = [];
  for (const p of pohyby) {
    if (p.mel_doklad) return { zalozeno, ceka: { txId: p.id, duvod: 'zruseny' } };
    const navrh = await navrhVyplatyZasilkovny(sql, p, { od });
    if (!navrh.radky) {
      log?.info?.({ pohyb: p.id, castka: p.amount, vs: p.variable_symbol, duvod: navrh.duvod }, 'Výplata Zásilkovny čeká na ruční interní doklad');
      return { zalozeno, ceka: { txId: p.id, duvod: navrh.duvod } };
    }
    try {
      const d = await zalozInterniDoklad(sql, {
        txId: p.id, radky: navrh.radky, automaticky: true,
        popis: `Výplata dobírek Zásilkovny, VS ${p.variable_symbol}`,
      });
      zalozeno.push(d.cislo);
      log?.info?.({ pohyb: p.id, doklad: d.cislo, dobirky: navrh.dobirky.length, zapocet: navrh.zapocet }, 'Výplata Zásilkovny zlikvidována interním dokladem');
    } catch (err) {
      // Mezitím pohyb nebo fakturu zlikvidoval člověk: další kolo to vezme znovu.
      if (!(err instanceof ChybaDokladu)) throw err;
      log?.warn?.({ pohyb: p.id, chyba: err.kod }, 'Interní doklad k výplatě Zásilkovny se nezaložil');
      return { zalozeno, ceka: { txId: p.id, duvod: err.kod } };
    }
  }
  return { zalozeno, ceka: null };
}

/** Platný interní doklad faktury pro její detail, nebo null. */
export async function dokladFaktury(sql, invoiceId) {
  const [d] = await sql`
    SELECT d.id, d.public_id, d.cislo, d.druh, d.datum::text AS datum, d.castka AS castka_dokladu, d.mena,
           r.castka, r.zaplatil, t.counterparty_name, t.variable_symbol
      FROM interni_doklady_radky r
      JOIN interni_doklady d ON d.id = r.doklad_id
      LEFT JOIN accounting_bank_transactions t ON t.id = d.bank_transaction_id
     WHERE r.invoice_id = ${invoiceId} AND r.platny AND d.zrusen_at IS NULL
     LIMIT 1`;
  return d ?? null;
}

/** Detail dokladu s řádky a pohybem, nebo null. */
export async function detailDokladu(sql, id) {
  const [d] = await sql`
    SELECT d.*, d.datum::text AS datum,
           trim(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS zalozil,
           trim(COALESCE(z.first_name, '') || ' ' || COALESCE(z.last_name, '')) AS zrusil_jmeno,
           t.id AS pohyb_id, t.public_id AS pohyb_public_id, t.type AS pohyb_typ, t.amount AS pohyb_castka,
           t.counterparty_name, t.counterparty_account, t.variable_symbol, t.specific_symbol, t.message,
           t.transaction_date::text AS pohyb_datum, t.bank_account_id
      FROM interni_doklady d
      LEFT JOIN users u ON u.id = d.created_by
      LEFT JOIN users z ON z.id = d.zrusil
      LEFT JOIN accounting_bank_transactions t ON t.id = d.bank_transaction_id
     WHERE d.id = ${id}`;
  if (!d) return null;
  const radky = await sql`
    SELECT r.*, i.type AS faktura_typ, i.status AS faktura_stav, i.order_id,
           COALESCE(NULLIF(i.client_name, ''), i.supplier, '') AS faktura_nazev, o.order_number, s.name AS eshop,
           fp.public_id AS faktura_poplatku_public_id, COALESCE(NULLIF(fp.supplier_number, ''), fp.number) AS faktura_poplatku_cislo
      FROM interni_doklady_radky r
      LEFT JOIN accounting_invoices i ON i.id = r.invoice_id
      LEFT JOIN accounting_invoices fp ON fp.id = r.faktura_poplatku_id
      LEFT JOIN shop_orders o ON o.id = i.order_id
      LEFT JOIN shops s ON s.id = COALESCE(o.shop_id, i.shop_id)
     WHERE r.doklad_id = ${d.id}
     ORDER BY r.poradi, r.id`;
  return { ...d, radky };
}

/**
 * Interní doklady, jejichž poplatky uhradily měsíční fakturu Stripe
 * `invoiceId` (detail přijaté faktury). Prázdné, když ji neuhradily.
 */
export async function dokladyPoplatku(sql, invoiceId) {
  return sql`
    SELECT d.id, d.public_id, d.cislo, d.datum::text AS datum, d.castka AS castka_dokladu, d.mena,
           SUM(r.castka) AS castka
      FROM interni_doklady_radky r
      JOIN interni_doklady d ON d.id = r.doklad_id
     WHERE r.faktura_poplatku_id = ${invoiceId} AND r.platny AND d.zrusen_at IS NULL
     GROUP BY d.id
     ORDER BY d.datum, d.id`;
}
