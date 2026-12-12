import webpush from 'web-push';
import { getDb } from './db.js';
import { isAllowed } from './access.js';

const VAPID_PUBLIC  = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
const VAPID_EMAIL   = process.env.VAPID_EMAIL || 'mailto:info@seil.cz';

let configured = false;

function ensureConfigured() {
  if (configured) return;
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    console.warn('[push] VAPID klíče nejsou nastaveny – push notifikace vypnuty');
    return;
  }
  webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC, VAPID_PRIVATE);
  configured = true;
}

export function getVapidPublicKey() {
  return VAPID_PUBLIC || null;
}

/**
 * Notifikace všem, kdo mají daný typ zapnutý. `type` ('new_order' | jiný
 * řetězec) se filtruje podle `user_notification_prefs`; kdo tam řádek nemá,
 * bere se jako zapnutý.
 *
 * Vrací souhrn `{ odeslano, selhalo, duvod }`, aby šlo zjistit, proč
 * notifikace nepřišla. Dřív to zjistit nešlo: funkce mlčky skončila bez VAPID
 * klíčů i bez jediné subscription a obě volání u nové objednávky měla
 * `.catch(() => {})`, takže „push nikomu nechodí“, „nikdo nemá registrované
 * zařízení“ a „Apple to odmítl“ vypadaly v logu stejně – totiž nijak.
 *
 * `duvod` je prázdný, když aspoň jedna notifikace odešla.
 */
export async function sendPushToAll(payload, type = 'new_order', { shopId = null } = {}) {
  ensureConfigured();
  if (!configured) return { odeslano: 0, selhalo: 0, duvod: 'nejsou nastavené VAPID klíče' };

  const sql = getDb();

  // Načti subscriptions uživatelů, kteří mají daný typ notifikace povolený.
  // Uživatelé bez záznamu v prefs mají výchozí hodnotu TRUE.
  // Člověk omezený na vybrané e-shopy (migrace 078) dostane jen notifikaci
  // e-shopu svého rozsahu (`shopId`); bez e-shopu (VPS, lhůty faktur) žádnou.
  const subs = await sql`
    SELECT ps.endpoint, ps.p256dh, ps.auth
    FROM push_subscriptions ps
    JOIN users u ON u.id = ps.user_id
    LEFT JOIN user_notification_prefs p ON p.user_id = ps.user_id
    WHERE
      CASE ${type}
        WHEN 'new_order' THEN COALESCE(p.notify_new_order, TRUE)
        ELSE TRUE
      END
      AND (NOT u.jen_vybrane_eshopy
           OR EXISTS (SELECT 1 FROM user_eshopy e WHERE e.user_id = u.id AND e.shop_id = ${shopId}::int))
  `;

  if (!subs.length) {
    return { odeslano: 0, selhalo: 0, duvod: `žádné registrované zařízení s povoleným typem „${type}“` };
  }

  return odesli(sql, subs, payload);
}

// Preference (sloupec user_notification_prefs) pro sendPushOpravnenym; kdo řádek nemá, má zapnuto.
const PREFERENCE = { nova_poptavka: 'notify_nova_poptavka' };

/**
 * Notifikace jen aktivním uživatelům, kteří smějí na `pravo` (matice přístupů,
 * stejné pravidlo jako strážce rout v src/access.js) a mají zapnutou preferenci
 * `pref`. `krome` je id uživatele, který akci udělal sám (ruční poptávka)
 * a upozornění nepotřebuje. `vyber` zúží příjemce dál (poptávka jde jen
 * člověku jejího systému, src/poptavky.js); dostává řádek s id, is_admin
 * a access. Na rozdíl od sendPushToAll nepošle nic tomu, kdo by po kliknutí
 * na notifikaci dostal „Přístup odepřen“ – a hlavně mu do telefonu nepošle
 * jméno zákazníka.
 */
export async function sendPushOpravnenym({ pravo, pref, krome = null, vyber = null }, payload) {
  ensureConfigured();
  if (!configured) return { odeslano: 0, selhalo: 0, duvod: 'nejsou nastavené VAPID klíče' };

  const sql = getDb();
  const ids = await prijemciPushe(sql, { pravo, pref, krome, vyber });
  if (!ids.length) {
    return { odeslano: 0, selhalo: 0, duvod: `nikdo z příjemců (právo „${pravo}“) nemá zapnutý typ a registrované zařízení` };
  }

  const subs = await sql`SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ANY(${ids})`;
  return odesli(sql, subs, payload);
}

/** Id uživatelů pro sendPushOpravnenym: aktivní, s právem, vybraní, se zapnutým typem a se zařízením. */
export async function prijemciPushe(sql, { pravo, pref, krome = null, vyber = null }) {
  const sloupec = PREFERENCE[pref];
  if (!sloupec) throw new Error(`Neznámá preference notifikace: ${pref}`);
  // Rozsah e-shopů se veze s uživatelem jako v src/server.js: isAllowed
  // i `vyber` (poptávka jen lidem jejího e-shopu) ho potřebují.
  const lide = await sql`
    SELECT u.id, u.is_admin, u.jen_vybrane_eshopy,
           COALESCE((SELECT jsonb_object_agg(a.access_key, a.allowed)
                       FROM user_access a WHERE a.user_id = u.id), '{}'::jsonb) AS access,
           COALESCE((SELECT array_agg(e.shop_id) FROM user_eshopy e WHERE e.user_id = u.id), '{}'::int[]) AS eshopy
      FROM users u
      LEFT JOIN user_notification_prefs p ON p.user_id = u.id
     WHERE u.is_active
       AND u.id IS DISTINCT FROM ${krome}::int
       AND COALESCE(p.${sql(sloupec)}, TRUE)
       AND EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id)
  `;
  return lide.filter(u => isAllowed(u, pravo) && (!vyber || vyber(u))).map(u => u.id);
}

/**
 * Notifikace jen na zařízení jednoho uživatele. Pohání zkušební odeslání
 * v nastavení – bez něj je jediný spouštěč push notifikace skutečná
 * objednávka, takže se registrace zařízení nedá ověřit jinak než čekáním.
 */
export async function sendPushToUser(userId, payload) {
  ensureConfigured();
  if (!configured) return { odeslano: 0, selhalo: 0, duvod: 'nejsou nastavené VAPID klíče' };

  const sql = getDb();
  const subs = await sql`
    SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ${userId}
  `;

  if (!subs.length) {
    return { odeslano: 0, selhalo: 0, duvod: 'tenhle účet nemá registrované žádné zařízení' };
  }

  return odesli(sql, subs, payload);
}

async function odesli(sql, subs, payload) {
  const message = JSON.stringify(payload);
  let odeslano = 0;
  let selhalo = 0;
  let duvod = '';

  await Promise.allSettled(
    subs.map(async sub => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          message
        );
        odeslano++;
      } catch (err) {
        selhalo++;
        // 410/404 je odhlášené zařízení – úklid, ne chyba k řešení. Cokoli
        // jiného (401 za špatné VAPID klíče, 413 za velký payload) si zaslouží
        // dostat se ven, jinak se hledá po hmatu.
        if (err.statusCode === 410 || err.statusCode === 404) {
          await sql`DELETE FROM push_subscriptions WHERE endpoint = ${sub.endpoint}`.catch(() => {});
        } else {
          duvod = `${err.statusCode ?? '?'} ${err.body || err.message}`.trim().slice(0, 200);
        }
      }
    })
  );

  if (!odeslano && !duvod) duvod = 'všechna registrovaná zařízení byla mezitím odhlášena';
  return { odeslano, selhalo, duvod: odeslano ? '' : duvod };
}
