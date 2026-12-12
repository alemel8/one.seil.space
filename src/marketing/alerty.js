/**
 * Upozornění sekce Marketing: selhání nočního stahování, PNO nad prahem
 * e-shopu a problém s produktovým feedem. Jedou stejnou cestou jako výpadky
 * a faktury po splatnosti – pravidla v Nastavení → Healthchecky
 * (`notification_rules`, event_type `marketing_sync_failed` /
 * `marketing_pno_high` / `marketing_feed_problem`) přes dispatchAlert
 * z healthcheck-worker.js; bez pravidla aspoň push všem registrovaným
 * zařízením (sendPushToAll), ať se o chybě někdo dozví.
 *
 * Dedupe přes `notification_log`: řádek se zapíše PŘED odesláním (důvod v
 * healthcheck-worker.js checkUninvoicedPaidOrders – bez VAPID klíčů by se
 * push jinak zkoušel každý tik). Selhání jednoho zdroje se hlásí jednou za
 * den běhu, PNO jednou za pražský den a e-shop, problém feedu jednou za
 * pražský den, feed a druh problému.
 */

import { dispatchAlert } from '../healthcheck-worker.js';
import { sendPushToAll } from '../push.js';

export const UDALOST_SYNC = 'marketing_sync_failed';
export const UDALOST_PNO = 'marketing_pno_high';
export const UDALOST_FEED = 'marketing_feed_problem';

const kc = (v) => Number(v || 0).toLocaleString('cs-CZ', { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + ' Kč';

async function uzHlaseno(sql, eventType, eventKey) {
  const [row] = await sql`
    SELECT 1 FROM notification_log WHERE event_type = ${eventType} AND event_key = ${eventKey} LIMIT 1`;
  return Boolean(row);
}

// shopId: notifikace pro všechny jde omezeným na e-shopy jen s jejich e-shopem (src/push.js).
async function posli(sql, log, { eventType, eventKey, title, message, url, shopId = null }) {
  await sql`INSERT INTO notification_log (event_type, event_key, message) VALUES (${eventType}, ${eventKey}, ${message})`;
  let kanaly = 0;
  try {
    kanaly = (await dispatchAlert(eventType, eventKey, message, { title, url })) ?? 0;
  } catch (err) {
    log?.error?.({ err, eventType }, 'Marketing: odeslání upozornění přes pravidla selhalo');
  }
  if (!kanaly) {
    const { odeslano, duvod } = await sendPushToAll({ title, body: message, url }, eventType, { shopId });
    if (!odeslano) log?.warn?.({ eventType, duvod }, 'Marketing: upozornění nikam neodešlo');
  }
}

/** Selhání stažení zdroje – jednou za zdroj a den běhu. */
export async function oznamSelhaniSyncu(sql, log, { zdroj, beh, shopName, shopSlug }) {
  const eventKey = `${zdroj.id}:${beh.run_date instanceof Date ? beh.run_date.toISOString().slice(0, 10) : String(beh.run_date).slice(0, 10)}`;
  if (await uzHlaseno(sql, UDALOST_SYNC, eventKey)) return false;
  const message = `Marketing: ${zdroj.platform} (${shopName}) se nepodařilo stáhnout${beh.permanent ? ' – trvalá chyba, čeká na opravu v nastavení' : ` (pokus ${beh.attempt})`}: ${String(beh.error || '').slice(0, 300)}`;
  await posli(sql, log, {
    eventType: UDALOST_SYNC, eventKey, message,
    title: `Marketing: stažení ${zdroj.platform} selhalo`,
    url: `/marketing/sync${shopSlug ? `?eshop=${encodeURIComponent(shopSlug)}` : ''}`,
    shopId: zdroj.shop_id ?? null,
  });
  return true;
}

/** PNO měsíce nad prahem e-shopu – jednou za pražský den. */
export async function oznamPno(sql, log, { shop, datum, pno, prah, naklady, trzby, mesicPopis }) {
  const eventKey = `${shop.id}:${datum}`;
  if (await uzHlaseno(sql, UDALOST_PNO, eventKey)) return false;
  const message = `PNO ${shop.name} ${Number(pno).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} % (práh ${Number(prah).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} %): náklady ${kc(naklady)} / tržby ${kc(trzby)} bez DPH za ${mesicPopis}`;
  await posli(sql, log, {
    eventType: UDALOST_PNO, eventKey, message,
    title: `Marketing: PNO ${shop.name} nad prahem`,
    // E-shop vždy v adrese: /marketing bez parametru je celkový přehled.
    url: `/marketing${shop.slug ? `?eshop=${encodeURIComponent(shop.slug)}` : ''}`,
    shopId: shop.id,
  });
  return true;
}

/**
 * Problém produktového feedu (src/marketing/feedy.js) – jednou za pražský
 * den, feed a druh (`chyba`, `pokles`, `stary`, `zamitnute`).
 */
export async function oznamProblemFeedu(sql, log, { shop, feed, druh, datum, zprava, nadpis }) {
  const eventKey = `${feed.id}:${datum}:${druh}`;
  if (await uzHlaseno(sql, UDALOST_FEED, eventKey)) return false;
  await posli(sql, log, {
    eventType: UDALOST_FEED, eventKey,
    message: `${shop.name}: ${zprava}`.slice(0, 500),
    title: `Feedy: ${nadpis}`,
    url: `/marketing/feedy${shop.slug ? `?eshop=${encodeURIComponent(shop.slug)}` : ''}`,
    shopId: shop.id ?? null,
  });
  return true;
}
