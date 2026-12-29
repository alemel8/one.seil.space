/**
 * Vyřízení objednávky e-shopu: vydaná faktura, e-mail s ní zákazníkovi
 * a stav „Vyřízena“.
 *
 * Dva volající:
 * - obsluha přepne stav na detailu objednávky (routes/toneracek.js),
 * - sledování zásilek (src/sledovani-zasilek.js), když Zásilkovna hlásí, že
 *   balík převzala.
 *
 * Objednávka ze schválené nabídky dostane fakturu dřív, hned po zaplacení
 * zálohovky (vystavFakturuPoZaplaceni níž, volá ji src/nabidky-po-zaplaceni.js):
 * u dlouhé výroby by jinak uplynula 15denní lhůta daňového dokladu. Vyřízení
 * pak fakturu najde a jen přepne stav, druhou nevystaví a e-mail nepošle.
 *
 * ## Zámek
 *
 * Oba můžou přijít naráz: obsluha klikne ve chvíli, kdy tik zrovna vyřizuje
 * tutéž objednávku. Na vydanou fakturu k objednávce není unikátní index,
 * takže bez zámku by vznikly dvě faktury a zákazník by dostal dva e-maily.
 * Proto `pg_advisory_xact_lock` na id objednávky a kontrola existující
 * faktury až pod ním. Zámek drží transakce na vlastním spojení, práce jde
 * přes běžný pool – po pádu procesu se spojení zavře a zámek pustí.
 *
 * ## Co se liší mezi obsluhou a automatem
 *
 * Obsluha dostane přesně to, co dřív: stav se přepne, i když faktura nebo
 * e-mail selže (chyba jde do logu). Automat je opatrnější, protože ho nikdo
 * nevidí: když faktura nevznikne, stav nechá, zapíše důvod k objednávce
 * a zkusí to při další kontrole. Když neodejde jen e-mail, objednávka se
 * vyřídí (faktura existuje) a důvod zůstane na detailu.
 */

import { brandForShopId } from './brand.js';
import { podejBalik, sMistemPodani } from './balik-po-zaplaceni.js';
import { zobrazeniUhrady } from './danovy-doklad.js';
import { ceskeDatum } from './prazsky-cas.js';
import { zapisUdalostNabidky } from './nabidky.js';
import { pokrytiZalohove } from './zaplaceni-zalohove.js';

/** První klíč dvouklíčového advisory locku – jmenný prostor „vyřízení objednávky“. */
export const ZAMEK_VYRIZENI = 52_001;

export const VYRIZENA = 'Vyřízena';

/**
 * Spustí `fn` pod zámkem objednávky, týmž jako vyřízení: zálohovka po
 * schválení nabídky i tlačítkem, konečná faktura po zaplacení a ruční
 * „Vystavit fakturu“ se tak nesrazí s vyřízením ani mezi sebou. Zámek drží
 * transakce, `fn` pracuje přes vlastní spojení (jako provedVyrizeni), takže
 * doklad je zapsaný hned a e-mail z `fn` neodejde k dokladu, který by se
 * vrátil zpět.
 */
export async function podZamkemObjednavky(sql, orderId, fn) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ZAMEK_VYRIZENI}, hashtext(${String(orderId)}))`;
    // `tx` dostane `fn`, které chce zápisy v téže transakci jako zámek
    // (faktura po zaplacení a zaplaceno_at naráz).
    return fn(tx);
  });
}

/**
 * Výchozí doručení faktury: PDF a e-mail „vyřízena a předána dopravci“.
 * Text e-mailu je tentýž, jaký dřív posílalo přepnutí stavu v routách.
 * Faktura po zaplacení zálohovky posílá vlastní `predmet` a `uvod`
 * a bez sledovacího čísla (balík ještě neodešel).
 *
 * Každý pokus se zapíše do invoice_emails jako tlačítko na detailu faktury:
 * detail ukáže, že zákazník fakturu dostal, a smazání faktury pak její
 * číslo do řady nevrátí. Chyba e-mailu se zapíše a vyhodí dál.
 */
export async function odesliFakturuZakaznikovi(sql, order, invoice, { predmet = null, uvod = null, sledovani = true } = {}) {
  const { calcVatSummary, logInvoiceEmail } = await import('./routes/invoices.js');
  const { renderInvoicePdf } = await import('./pdf.js');
  const { sendInvoiceEmail } = await import('./email.js');

  const items = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${invoice.id}`;
  const [company] = await sql`SELECT * FROM company_settings LIMIT 1`;
  const issuer = company || {};

  // Táž chyba jako u zálohovky: bez klíče `total` tiskla šablona
  // v rekapitulaci DPH "NaN Kč".
  const vatSummary = calcVatSummary(items);

  // Tracking je k dispozici: u karty ho zapsal Stripe webhook,
  // u dobírky založení objednávky a u převodu balík po zaplacení nebo
  // podejBalik() ve vyridObjednavku(). Jde ven jedním e-mailem spolu
  // s fakturou.
  // Bez brandu by tenhle e-mail – nejdůležitější zpráva celé
  // objednávky – odešel jako SEIL s.r.o. <noreply@seil.cz>, tedy
  // od firmy, o které zákazník e-shopu nikdy neslyšel.
  const brand = await brandForShopId(order.shop_id);
  // Karta a převod jsou v tuhle chvíli zaplacené a doklad nevyzývá
  // k další platbě. Dobírka ne: zákazník platí až při převzetí,
  // takže razítko ZAPLACENO by u nevyzvednuté zásilky lhalo – PDF
  // místo něj i místo čísla účtu napíše, že se platí dobírkou.
  const uhrada = zobrazeniUhrady({ invoice, paymentMethod: order.payment_method });
  const pdfBuffer = await renderInvoicePdf({
    invoice, items, issuer, vatSummary, brand,
    paid: uhrada.zaplaceno, paymentMethod: order.payment_method,
  });
  // Vyřízená objednávka je vždycky zároveň předaná dopravci, takže
  // je to jedna zpráva, ne dvě varianty. Sledovací číslo tu bývá
  // (e-shop ho pošle hned po podání zásilky), ale když chybí,
  // zbytek e-mailu dává smysl i bez něj.
  const tracking = sledovani ? order.tracking_number || '' : '';
  const subject = predmet ?? `Objednávka #${order.order_number} vyřízena a předána dopravci`;
  try {
    await sendInvoiceEmail({
      invoice, issuer, brand, email: order.email, pdfBuffer,
      paid: uhrada.zaplaceno, paymentMethod: order.payment_method,
      trackingNumber: tracking || undefined,
      subject,
      intro: uvod ?? `Vaše objednávka č. <strong>${order.order_number}</strong> byla vyřízena a předána dopravci.<br>V příloze naleznete fakturu${tracking ? ', níže sledovací číslo zásilky' : ''}.${uhrada.dobirka ? '<br>Částku zaplatíte při převzetí zásilky.' : ''}`,
    });
  } catch (err) {
    await logInvoiceEmail(sql, { invoiceId: invoice.id, kind: 'faktura', email: order.email, subject, status: 'chyba', error: err.message })
      .catch(() => {});
    throw err;
  }
  await logInvoiceEmail(sql, { invoiceId: invoice.id, kind: 'faktura', email: order.email, subject, status: 'odeslano' });
}

// Pokrytí zálohovky platbami je ve sdíleném modulu (potvrzení platby a balík po
// zaplacení ho potřebují bez importu tohoto souboru); re-export kvůli
// stávajícím volajícím.
export { pokrytiZalohove };

const kc = (n) => `${Number(n || 0).toLocaleString('cs-CZ')} Kč`;

/**
 * Konečná faktura k objednávce ze schválené nabídky hned po zaplacení
 * zálohovky (rozhodnutí majitele z 6. 12. 2026). Vrací:
 *
 * - `{ vysledek: 'vystavena', faktura, email, chyba }`: faktura vznikla,
 *   `email` je 'odeslan' | 'chyba' | 'bez-adresy';
 * - `{ vysledek: 'existovala', faktura }`: fakturu vystavil člověk dřív,
 *   jen se zapsalo zaplaceno_at;
 * - `{ vysledek: 'nizsi', zaplaceno, castka }`: platby nepokryly zálohovku,
 *   faktura nevznikla (přijmout nižší platbu jde s `prijmoutNizsi`);
 * - `{ vysledek: 'stornovana', proforma }`: objednávka je stornovaná,
 *   faktura nevznikne;
 * - `{ vysledek: 'nezaplaceno' | 'hotovo' | 'neni' }`: není co dělat.
 *
 * Pod zámkem objednávky (týž jako vyřízení a ruční „Vystavit fakturu“) se
 * vše znovu ověří a faktura i `nabidky.zaplaceno_at` se zapíšou v jedné
 * transakci; e-mail až po commitu. zaplaceno_at se nastaví jednou a nemaže:
 * smazaná faktura proto sama znovu nevznikne, novou vystaví člověk. DUZP
 * i den úhrady je `paid_date` zálohovky (uhradaFakturyObjednavky), tedy den
 * pohybu na účtu.
 */
export async function vystavFakturuPoZaplaceni(sql, log, {
  orderId, prijmoutNizsi = false, uzivatelId = null, now = new Date(), odesliFakturu = odesliFakturuZakaznikovi,
} = {}) {
  const v = await podZamkemObjednavky(sql, orderId, async (tx) => {
    const [n] = await tx`SELECT id, cislo, stav, zaplaceno_at FROM nabidky WHERE shop_order_id = ${orderId}`;
    if (!n || n.stav !== 'schvalena') return { vysledek: 'neni' };
    if (n.zaplaceno_at) return { vysledek: 'hotovo', nabidka: n };
    const [order] = await tx`SELECT * FROM shop_orders WHERE id = ${orderId}`;
    if (!order) return { vysledek: 'neni' };
    const [proforma] = await tx`
      SELECT * FROM accounting_invoices
       WHERE order_id = ${orderId} AND type = 'proforma' AND status <> 'Storno'
       ORDER BY created_at DESC, id DESC LIMIT 1`;
    if (!proforma || proforma.status !== 'Zaplacena') return { vysledek: 'nezaplaceno', nabidka: n, order };
    // Stornovaná objednávka daňový doklad nedostane, i když zákazník zaplatil:
    // obsluha platbu vrátí, nebo objednávku obnoví (pak ji vezme další běh).
    if (order.status === 'Stornována') return { vysledek: 'stornovana', nabidka: n, order, proforma };

    // Stornovaná faktura se nepočítá: platná faktura k objednávce není.
    const [existujici] = await tx`
      SELECT * FROM accounting_invoices WHERE order_id = ${orderId} AND type = 'issued' AND status <> 'Storno' LIMIT 1`;
    if (existujici) {
      await tx`UPDATE nabidky SET zaplaceno_at = NOW() WHERE id = ${n.id}`;
      await zapisUdalostNabidky(tx, n.id, 'platba',
        `Zálohová faktura ${proforma.number} je zaplacená. Faktura ${existujici.number} už byla vystavená dřív, nová nevznikla.`,
        { proformaId: proforma.id, fakturaId: existujici.id }, uzivatelId);
      return { vysledek: 'existovala', nabidka: n, order, faktura: existujici };
    }

    const pokryti = await pokrytiZalohove(tx, proforma);
    if (!pokryti.pokryto && !prijmoutNizsi) return { vysledek: 'nizsi', nabidka: n, order, proforma, ...pokryti };

    const { generateInvoiceForOrder } = await import('./routes/invoices.js');
    const faktura = await generateInvoiceForOrder(tx, order, { fromProforma: proforma, now });
    await tx`UPDATE nabidky SET zaplaceno_at = NOW() WHERE id = ${n.id}`;
    const nizsi = !pokryti.pokryto ? ` Obsluha přijala nižší platbu ${kc(pokryti.zaplaceno)} z ${kc(pokryti.castka)}.` : '';
    await zapisUdalostNabidky(tx, n.id, 'platba',
      `Zálohová faktura ${proforma.number} zaplacena, vystavena faktura ${faktura.number} s datem plnění ${ceskeDatum(faktura.taxable_date)}.${nizsi}`,
      { proformaId: proforma.id, fakturaId: faktura.id, zaplaceno: pokryti.zaplaceno, castka: pokryti.castka, prijmoutNizsi: !pokryti.pokryto },
      uzivatelId);
    return { vysledek: 'vystavena', nabidka: n, order, faktura, proforma };
  });
  if (v.vysledek !== 'vystavena') return v;

  const { order, faktura } = v;
  log?.info?.({ orderId, invoiceId: faktura.id, number: faktura.number }, 'Faktura po zaplacení zálohovky vystavena');
  if (!order.email) return { ...v, email: 'bez-adresy', chyba: '' };
  try {
    await odesliFakturu(sql, order, faktura, {
      predmet: `Děkujeme za platbu objednávky #${order.order_number}`,
      uvod: `Platbu za objednávku č. <strong>${order.order_number}</strong> jsme přijali, v příloze je faktura.`,
      sledovani: false,
    });
    return { ...v, email: 'odeslan', chyba: '' };
  } catch (err) {
    log?.error?.({ err, orderId }, 'E-mail s fakturou po zaplacení neodešel');
    return { ...v, email: 'chyba', chyba: `E-mail s fakturou ${faktura.number} zákazníkovi neodešel: ${err.message}` };
  }
}

/**
 * Vyřídí objednávku. Vrací, co se stalo:
 *
 * - `{ vysledek: 'vyrizena', faktura, novaFaktura, email, chyba, balik }` – stav
 *   je „Vyřízena“; `email` je 'odeslan' | 'chyba' | 'bez-adresy' | 'neposilal'
 *   (faktura existovala už dřív, e-mail tedy odešel tehdy); `balik` je
 *   výsledek podejBalik, když vyřízení balík žádalo, jinak null. S `kod`
 *   'nejiste' balík nevznikl a e-mail s fakturou odešel bez čísla zásilky:
 *   zásilka mohla v Zásilkovně vzniknout, znovu ji podá jen ikona,
 * - `{ vysledek: 'proforma-nezaplacena' }` – převod bez zaplacené zálohovky
 *   (u automatu i s `chyba`, zapsanou k objednávce),
 * - `{ vysledek: 'chyba', chyba }` – jen automat: faktura nevznikla, stav beze změny,
 * - `{ vysledek: 'preskoceno', stav }` – jen automat: mezitím ji vyřídil
 *   nebo stornoval člověk,
 * - `{ vysledek: 'nenalezena' }`.
 */
export async function vyridObjednavku(sql, log, orderId, { automat = false, odesliFakturu = odesliFakturuZakaznikovi } = {}) {
  const vyrid = () => sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ZAMEK_VYRIZENI}, hashtext(${String(orderId)}))`;
    return provedVyrizeni(sql, log, orderId, { automat, odesliFakturu, tx });
  });
  // Vyřízení bez faktury a bez čísla zásilky podá balík (provedVyrizeni)
  // a počítá se mezi souběžná podání (MAX_SOUBEZNYCH_PODANI). Místo bere
  // před transakcí, ať na ně nečeká s drženým spojením; zámek balíku pak
  // bere v ní. Po nejistém výsledku balík nepodává (jen ikona), na místo
  // tedy nečeká. Čte se bez zámku: když se to pod ním změní, místo zůstane
  // nevyužité, nebo podání jde bez místa s jedním spojením jako každé
  // vyřízení.
  const [predem] = await sql`
    SELECT COALESCE(o.tracking_number, '') = ''
           AND NOT EXISTS (SELECT 1 FROM accounting_invoices i WHERE i.order_id = o.id AND i.type = 'issued')
           AND NOT EXISTS (SELECT 1 FROM podani_baliku b WHERE b.order_id = o.id AND b.kod = 'nejiste') AS podani
      FROM shop_orders o WHERE o.id = ${orderId}`;
  return predem?.podani ? sMistemPodani(vyrid) : vyrid();
}

async function provedVyrizeni(sql, log, orderId, { automat, odesliFakturu, tx }) {
  // Čte se až pod zámkem: stav i tracking mohl mezitím změnit druhý volající.
  const [order] = await sql`SELECT * FROM shop_orders WHERE id = ${orderId}`;
  if (!order) return { vysledek: 'nenalezena' };
  if (automat && (order.status === VYRIZENA || order.status === 'Stornována')) {
    return { vysledek: 'preskoceno', stav: order.status };
  }

  const [existujici] = await sql`
    SELECT * FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'issued' AND NOT doklad_k_platbe LIMIT 1`;

  let faktura = existujici ?? null;
  let email = 'neposilal';
  let chyba = '';
  let balik = null;

  if (!faktura) {
    const isTransfer = order.payment_method === 'Bankovní převod';
    const [proforma] = await sql`
      SELECT * FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'proforma' LIMIT 1`;
    if (isTransfer && (!proforma || proforma.status !== 'Zaplacena')) {
      // Do skladu nezaplacený převod nejde (podminkaKExpedici), takže
      // u automatu je to anomálie pro člověka – ať je vidět na detailu.
      if (!automat) return { vysledek: 'proforma-nezaplacena' };
      chyba = 'Zálohová faktura není zaplacená, objednávka zůstala nevyřízená';
      await sql`UPDATE shop_orders SET auto_fulfill_error = ${chyba} WHERE id = ${order.id}`;
      return { vysledek: 'proforma-nezaplacena', chyba };
    }

    /*
     * Teprve tady je jisté, že jsou peníze na účtu – u převodu to hlídá
     * kontrola zálohovky o pár řádků výš, u karty Stripe webhook, který
     * balík podal už dřív. Převod ho většinou má už od zaplacení (balík po
     * zaplacení, src/balik-po-zaplaceni.js), jinak se zakládá tady.
     *
     * Musí to být PŘED sestavením e-mailu s fakturou: ten nese sledovací
     * číslo. Automat sem s prázdným trackingem nikdy nepřijde – sleduje
     * jen zásilky.
     *
     * Přes podejBalik: zámek balíku (52_010) pod zámkem vyřízení (52_001)
     * v téže transakci (bez dalšího spojení; místo mezi souběžnými podáními
     * vzal vyridObjednavku před ní), záznam pokusu a překážky jako u ikony
     * na detailu, takže stornovaná objednávka balík nedostane. U karty ruční
     * vyřízení samo potvrzuje platbu (zdroj 'vyrizeni', prekazkaBalikuSql):
     * balík se vyžádá i bez stavu Zaplaceno, třeba když Stripe webhook
     * nedošel nebo obsluha stav přepsala na Přijata, ať e-mail s fakturou
     * nese číslo zásilky. Převod hlídá zaplacená zálohovka výš. Chyba
     * (i chybějící identita e-shopu) vyřízení nezastaví, jen jde do logu.
     *
     * Po nejistém výsledku (kód 'nejiste', rozhodnutí majitele 16. 12. 2026)
     * podejBalik web nevolá: zásilka mohla v Zásilkovně vzniknout a znovu
     * ji podá jen ikona. Objednávka se vyřídí, e-mail s fakturou odejde bez
     * čísla zásilky a výsledek vyřízení to nese v `balik` (hláška na detailu).
     */
    if (!order.tracking_number) {
      try {
        balik = await podejBalik(sql, log, order.id, { cekat: true, zdroj: 'vyrizeni', transakce: tx });
        if (balik.tracking) order.tracking_number = balik.tracking;
      } catch (err) {
        log?.error?.({ err, order: order.order_number }, 'Balík k vyřízení objednávky se nepodařilo podat');
      }
    }

    try {
      const { generateInvoiceForOrder } = await import('./routes/invoices.js');
      faktura = await generateInvoiceForOrder(sql, order, { fromProforma: isTransfer ? proforma : null });
      log?.info?.({ invoiceId: faktura.id, number: faktura.number, automat }, 'Auto-faktura vygenerována');
    } catch (err) {
      log?.error?.({ err, order: order.order_number, automat }, 'Fakturu k vyřízení objednávky se nepodařilo vystavit');
      chyba = `Faktura nevznikla: ${err.message}`;
      if (automat) {
        await sql`
          UPDATE shop_orders SET auto_fulfill_error = ${chyba.slice(0, 500)}, modified_at = NOW()
          WHERE id = ${order.id}`;
        return { vysledek: 'chyba', chyba };
      }
    }

    if (faktura && !order.email) email = 'bez-adresy';
    if (faktura && order.email) {
      try {
        await odesliFakturu(sql, order, faktura);
        email = 'odeslan';
        log?.info?.({ email: order.email, tracking: order.tracking_number || null, automat }, 'Email s fakturou odeslán');
      } catch (err) {
        email = 'chyba';
        chyba = `E-mail s fakturou zákazníkovi neodešel: ${err.message}`;
        log?.error?.({ err, order: order.order_number, automat }, 'Chyba při odeslání e-mailu s fakturou při vyřízení objednávky');
      }
    }
  }

  // Ruční vyřízení starou chybu automatu maže – obsluha ji tím vyřešila.
  await sql`
    UPDATE shop_orders
    SET status = ${VYRIZENA},
        auto_fulfilled_at = ${automat ? sql`NOW()` : sql`auto_fulfilled_at`},
        auto_fulfill_error = ${automat ? chyba.slice(0, 500) : ''},
        modified_at = NOW()
    WHERE id = ${order.id}`;

  return { vysledek: 'vyrizena', faktura, novaFaktura: !existujici && Boolean(faktura), email, chyba, balik };
}
