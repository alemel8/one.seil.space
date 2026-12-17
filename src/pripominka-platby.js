/**
 * Připomínka platby převodem.
 *
 * Zákazník e-shopu (Dílna, Toneráček, každý e-shop se zálohovkou) objedná
 * s platbou převodem, dostane potvrzení se zálohovou fakturou a pak se nic
 * neděje: zboží u Dílny je odepsané ze skladu a čeká. Když peníze do
 * PRIPOMENOUT_PO_DNECH dní od vystavení zálohovky nedorazí, pošle mu tenhle
 * plánovač jednou připomínku s platebními údaji, QR kódem a zálohovkou
 * v příloze (pripominkaPlatby() v src/email.js). Podruhé už ne: další krok
 * (storno, telefon) je na obsluze.
 *
 * ## Kdy se posílá
 *
 * Tik každých 5 minut, posílá se jen od OD_HODINY do DO_HODINY pražského
 * času, ať e-mail nechodí v noci. Objednávka ze 2. 12. večer tak dostane
 * připomínku 5. 12. v devět ráno.
 *
 * Jen zálohovky vystavené za posledních NEJSTARSI_DNI dní. Starší nezaplacená
 * objednávka patří obsluze (storno), ne automatu, a hlavně první nasazení
 * nerozešle připomínky ke všemu, co kdy zůstalo nezaplacené.
 *
 * ## Kdy se neposílá
 *
 * Připomínka zákazníkovi, který zaplatil, je horší než žádná. Proto:
 *
 * - Banka musí stahovat: účet v měně zálohovky se z Fio API stáhl úspěšně
 *   za posledních BANKA_CERSTVA_MIN minut (src/fio-banka.js). Když stahování
 *   stojí (prošlý token, výpadek Fio), nevíme, kdo zaplatil, a čeká se.
 * - Na účtu není nespárovaná příchozí platba se stejnou částkou a měnou od
 *   vystavení zálohovky. To bývá zákazník, který zapomněl variabilní symbol.
 *   Připomínka neodejde a správci dostanou push, ať platbu zlikvidují ručně.
 * - Objednávka není stornovaná, vyřízená, zaplacená ani odeslaná do skladu
 *   a zálohovka není zaplacená ani stornovaná.
 * - Zálohovka ještě žádnou upomínku nemá (invoice_emails, kind 'upominka'),
 *   ani neúspěšnou. Chyba odeslání se znovu nezkouší: zapíše se do historie
 *   zálohovky a správci dostanou push.
 *
 * ## Souběh
 *
 * Při nasazení běží chvíli starý i nový kontejner a oba tikají. Odeslání
 * proto drží advisory lock na id zálohovky a pod ním se znovu ptá, jestli
 * připomínka už neodešla, stejně jako vyřízení objednávky
 * (src/vyrizeni-objednavky.js).
 */

import { getDb } from './db.js';
import { brandForShopId } from './brand.js';
import { sendPaymentReminderEmail } from './email.js';
import { renderInvoicePdf } from './pdf.js';
import { paymentVs } from './series-format.js';
import { ceskeDatum, prazskeDatum, prazskyCas, pridejDny } from './prazsky-cas.js';
import { sendPushToAll } from './push.js';
import { adresaObjednavky } from './detail-objednavky.js';

/** Po kolika dnech od vystavení zálohovky připomenout (rozhodnutí majitele 5. 12. 2026). */
export const PRIPOMENOUT_PO_DNECH = 3;

/** Starší zálohovky automat nechává obsluze. */
export const NEJSTARSI_DNI = 14;

/** Okno odesílání v pražském čase: od 9:00 do 19:59. */
export const OD_HODINY = 9;
export const DO_HODINY = 20;

/** Jak čerstvé musí být poslední úspěšné stažení z banky. Fio se stahuje à 10 min. */
export const BANKA_CERSTVA_MIN = 60;

/** První klíč advisory locku, jmenný prostor „připomínka platby“ (52_001 je vyřízení). */
const ZAMEK_PRIPOMINKY = 52_002;

const TIK_MS = 5 * 60_000;

export function jeCasPripominat(now = new Date()) {
  const { hodina } = prazskyCas(now);
  return hodina >= OD_HODINY && hodina < DO_HODINY;
}

/**
 * Den, kdy připomínka k zálohovce vystavené `issueDate` odejde (nejdřív,
 * od OD_HODINY). Pro detail objednávky.
 */
export function denPripominky(issueDate) {
  const den = typeof issueDate === 'string' ? issueDate.slice(0, 10) : prazskeDatum(issueDate);
  return pridejDny(den, PRIPOMENOUT_PO_DNECH);
}

/**
 * Řádek o připomínce pro detail objednávky, nebo null. `pripominka` je
 * poslední záznam z invoice_emails (kind 'upominka') k zálohovce.
 */
export function popisPripominky({ order, proforma, pripominka, now = new Date() }) {
  if (!proforma || order?.payment_method !== 'Bankovní převod') return null;
  if (pripominka?.status === 'odeslano') {
    return { ton: 'ok', text: `Připomínka platby odeslána ${ceskeDatum(prazskeDatum(pripominka.sent_at))} na ${pripominka.email}.` };
  }
  if (pripominka) {
    return { ton: 'chyba', text: `Připomínka platby neodešla: ${pripominka.error || 'neznámá chyba'}. Sama se znovu nepošle.` };
  }
  if (!['Nezaplacena', 'Po splatnosti'].includes(proforma.status)) return null;
  if (['Vyřízena', 'Stornována'].includes(order.status) || order.warehouse_sent_at || order.paid_at) return null;

  const dnes = prazskeDatum(now);
  const den = denPripominky(proforma.issue_date);
  if (pridejDny(den, NEJSTARSI_DNI - PRIPOMENOUT_PO_DNECH) < dnes) return null;
  if (!order.email) return { ton: 'neutral', text: 'Objednávka nemá e-mail, připomínka platby se nepošle.' };
  if (den > dnes) {
    return { ton: 'neutral', text: `Když platba nedorazí, zákazník dostane ${ceskeDatum(den)} od ${OD_HODINY}:00 připomínku se zálohovkou.` };
  }
  return { ton: 'varovani', text: `Připomínka platby je na řadě a odejde mezi ${OD_HODINY} a ${DO_HODINY} h, jakmile se stáhne banka. Nespárovaná platba se stejnou částkou ji zastaví.` };
}

/**
 * Zálohovky, kterým je čas připomenout platbu. Podmínky viz hlavička.
 * `banka_cerstva` a `mozna_zaplaceno` se vrací jako sloupce, ne jako filtr:
 * volající podle nich rozhoduje, jestli čekat, nebo upozornit obsluhu.
 * `shopId` zúží výběr na jeden e-shop (testy ve sdílené databázi).
 */
export async function najdiKPripomenuti(sql, { now = new Date(), shopId = null } = {}) {
  const dnes = prazskeDatum(now);
  return sql`
    SELECT i.id, i.number, i.total_amount, i.currency, i.issue_date,
           o.id AS order_id, o.order_number, o.email,
           EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id) AS z_nabidky,
           EXISTS (
             SELECT 1 FROM fio_stahovani f
             JOIN accounting_bank_accounts a ON a.id = f.bank_account_id
             WHERE a.currency = i.currency
               AND f.posledni_uspech_at > ${now}::timestamptz - make_interval(mins => ${BANKA_CERSTVA_MIN})
           ) AS banka_cerstva,
           EXISTS (
             SELECT 1 FROM accounting_bank_transactions t
             WHERE t.type = 'credit' AND t.matched_invoice_id IS NULL AND t.matched_receipt_id IS NULL
               AND t.matched_interni_doklad_id IS NULL
               AND t.amount = i.total_amount AND t.currency = i.currency
               AND t.transaction_date >= i.issue_date
           ) AS mozna_zaplaceno
    FROM accounting_invoices i
    JOIN shop_orders o ON o.id = i.order_id
    WHERE i.type = 'proforma'
      AND i.status IN ('Nezaplacena', 'Po splatnosti')
      AND i.issue_date <= ${pridejDny(dnes, -PRIPOMENOUT_PO_DNECH)}::date
      AND i.issue_date >= ${pridejDny(dnes, -NEJSTARSI_DNI)}::date
      AND o.payment_method = 'Bankovní převod'
      AND o.status NOT IN ('Vyřízena', 'Stornována')
      AND o.paid_at IS NULL
      AND o.warehouse_sent_at IS NULL
      AND o.email <> ''
      ${shopId ? sql`AND o.shop_id = ${shopId}` : sql``}
      AND NOT EXISTS (
        SELECT 1 FROM invoice_emails e WHERE e.invoice_id = i.id AND e.kind = 'upominka'
      )
    ORDER BY i.issue_date, o.order_number`;
}

/**
 * Všechno, co připomínka potřebuje, bez odeslání a bez zápisu. Sdílí ji
 * odeslání a náhled (scripts/nahled-pripominky-platby.js), ať náhled ukazuje
 * přesně to, co dostane zákazník.
 */
export async function pripravPripominku(sql, proformaId) {
  const [proforma] = await sql`SELECT * FROM accounting_invoices WHERE id = ${proformaId} AND type = 'proforma'`;
  if (!proforma) throw new Error(`Zálohová faktura ${proformaId} neexistuje`);
  const [order] = await sql`SELECT * FROM shop_orders WHERE id = ${proforma.order_id}`;
  if (!order) throw new Error(`Zálohová faktura ${proforma.number} nemá objednávku`);

  const items = await sql`SELECT name, quantity, price FROM shop_order_items WHERE order_id = ${order.id} ORDER BY id`;
  // Objednávka ze schválené nabídky (zakázka na míru): jiná věta o tom, co
  // bude po platbě (rozhodnutí majitele ze 7. 12. 2026).
  const [zNabidky] = await sql`SELECT 1 FROM nabidky WHERE shop_order_id = ${order.id} LIMIT 1`;
  const invoiceItems = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${proforma.id} ORDER BY id`;
  const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;
  const brand = await brandForShopId(order.shop_id);
  const vs = paymentVs(proforma, order.order_number);

  // Tatáž zálohovka, jakou zákazník dostal s potvrzením objednávky.
  const { calcVatSummary } = await import('./routes/invoices.js');
  const pdfBuffer = await renderInvoicePdf({
    invoice: proforma, items: invoiceItems, issuer: issuer || {},
    vatSummary: calcVatSummary(invoiceItems), brand, vs,
  });

  return {
    brand, issuer: issuer || {}, order, items, proforma, email: order.email, pdfBuffer, zNabidky: Boolean(zNabidky),
    paymentDetails: {
      bankAccount: issuer?.bank_account || '',
      iban: issuer?.iban || '',
      variableSymbol: vs,
      dueDate: ceskeDatum(proforma.due_date),
    },
  };
}

async function zapisDoHistorie(sql, { invoiceId, email, subject, status, error = '' }) {
  await sql`
    INSERT INTO invoice_emails (invoice_id, kind, reminder_level, email, subject, status, error)
    VALUES (${invoiceId}, 'upominka', 1, ${email}, ${subject}, ${status}, ${String(error).slice(0, 500)})`;
}

/**
 * Pošle připomínku k jedné zálohovce. Pod zámkem znovu ověří, že je pořád
 * k připomenutí (mezitím mohla přijít platba nebo ji poslal druhý kontejner).
 * Vrací { vysledek: 'odeslano' | 'preskoceno' | 'chyba', chyba? }.
 */
export async function odesliPripominku(sql, kandidat, { now = new Date(), odeslat = sendPaymentReminderEmail, priprav = pripravPripominku } = {}) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ZAMEK_PRIPOMINKY}, hashtext(${String(kandidat.id)}))`;
    const porad = await najdiKPripomenuti(sql, { now });
    if (!porad.some((k) => k.id === kandidat.id)) return { vysledek: 'preskoceno' };

    let subject = `Připomínka platby k objednávce #${kandidat.order_number}`;
    try {
      const zprava = await priprav(sql, kandidat.id);
      ({ subject } = await odeslat(zprava));
      await zapisDoHistorie(sql, { invoiceId: kandidat.id, email: kandidat.email, subject, status: 'odeslano' });
      return { vysledek: 'odeslano' };
    } catch (err) {
      await zapisDoHistorie(sql, { invoiceId: kandidat.id, email: kandidat.email, subject, status: 'chyba', error: err.message });
      return { vysledek: 'chyba', chyba: err.message };
    }
  });
}

/**
 * Push správcům, nejvýš jednou na zálohovku a důvod. Bez jména zákazníka,
 * jen číslo objednávky. Odkaz na záložku Doklady (karta Faktura s připomínkou).
 */
async function oznam(sql, { druh, kandidat, zprava }, notify, log) {
  const klic = `${druh}:${kandidat.id}`;
  const [uz] = await sql`
    SELECT 1 FROM notification_log WHERE event_type = 'pripominka_platby' AND event_key = ${klic} LIMIT 1`;
  if (uz) return;
  await sql`
    INSERT INTO notification_log (event_type, event_key, message)
    VALUES ('pripominka_platby', ${klic}, ${zprava.slice(0, 500)})`;
  await notify({
    title: druh === 'chyba' ? 'Připomínka platby neodešla' : 'Možná zaplaceno bez variabilního symbolu',
    body: zprava,
    url: adresaObjednavky(kandidat.order_id, 'doklady'),
  }, 'pripominka_platby').catch((err) => log?.warn?.({ err }, 'Push o připomínce platby neodešel'));
}

let bezi = false;

/** Jeden průchod. Závislosti jdou podstrčit kvůli testům; v provozu se volá jen s `log`. */
export async function tikPripominkyPlatby(log, {
  sql = getDb(), now = new Date(), odeslat = sendPaymentReminderEmail, priprav = pripravPripominku,
  notify = sendPushToAll, shopId = null,
} = {}) {
  if (bezi) return { preskoceno: 'bezi' };
  if (!jeCasPripominat(now)) return { preskoceno: 'mimo-cas' };

  bezi = true;
  try {
    const kandidati = await najdiKPripomenuti(sql, { now, shopId });
    const odeslane = [];
    const cekaji = [];
    for (const k of kandidati) {
      if (!k.banka_cerstva) {
        cekaji.push(k.order_number);
        continue;
      }
      if (k.mozna_zaplaceno) {
        await oznam(sql, {
          druh: 'mozna-zaplaceno', kandidat: k,
          zprava: `#${k.order_number}: na účtu je nespárovaná platba ${Number(k.total_amount)} ${k.currency}. Připomínka neodešla, zlikvidujte platbu v Bance.`,
        }, notify, log);
        continue;
      }
      const v = await odesliPripominku(sql, k, { now, odeslat, priprav });
      if (v.vysledek === 'odeslano') {
        odeslane.push(k.order_number);
        log?.info?.({ order: k.order_number, proforma: k.number }, 'Připomínka platby odeslána');
      } else if (v.vysledek === 'chyba') {
        log?.error?.({ order: k.order_number, chyba: v.chyba }, 'Připomínka platby neodešla');
        await oznam(sql, { druh: 'chyba', kandidat: k, zprava: `#${k.order_number}: ${v.chyba}` }, notify, log);
      }
    }
    if (cekaji.length) log?.warn?.({ objednavky: cekaji }, 'Připomínky platby čekají: banka se v poslední hodině nestáhla');
    return { kandidatu: kandidati.length, odeslane, cekaji };
  } finally {
    bezi = false;
  }
}

export function startPripominkaPlatbyScheduler(log) {
  const tik = () => tikPripominkyPlatby(log).catch((err) => log?.error?.({ err }, 'připomínka platby tick error'));
  setTimeout(tik, 120_000);
  setInterval(tik, TIK_MS);
}
