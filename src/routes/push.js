import { getDb } from '../db.js';
import { getVapidPublicKey, sendPushToUser } from '../push.js';

export default async function pushRoutes(fastify) {
  const sql = getDb();

  fastify.get('/api/push/vapid-key', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized' });
    const key = getVapidPublicKey();
    if (!key) return reply.code(503).send({ error: 'Push není nakonfigurován' });
    return reply.send({ publicKey: key });
  });

  fastify.post('/api/push/subscribe', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized' });
    const { endpoint, keys } = request.body ?? {};
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      return reply.code(400).send({ error: 'Neplatná subscription' });
    }
    await sql`
      INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
      VALUES (${request.user.id}, ${endpoint}, ${keys.p256dh}, ${keys.auth})
      ON CONFLICT (user_id, endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
    `;
    return reply.send({ ok: true });
  });

  fastify.post('/api/push/unsubscribe', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized' });
    const { endpoint } = request.body ?? {};
    if (!endpoint) return reply.code(400).send({ error: 'Chybí endpoint' });
    await sql`DELETE FROM push_subscriptions WHERE user_id = ${request.user.id} AND endpoint = ${endpoint}`;
    return reply.send({ ok: true });
  });

  // Vrátí stav (má uživatel aktivní subscription z tohoto zařízení)
  fastify.post('/api/push/status', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized' });
    const { endpoint } = request.body ?? {};
    if (!endpoint) return reply.send({ subscribed: false });
    const [row] = await sql`
      SELECT id FROM push_subscriptions WHERE user_id = ${request.user.id} AND endpoint = ${endpoint}
    `;
    return reply.send({ subscribed: !!row });
  });

  // Zkušební notifikace na vlastní zařízení. Jediný jiný spouštěč je skutečná
  // objednávka, takže bez tohohle se registrace zařízení ověřit nedá – jen
  // čekáním, jestli něco přijde.
  fastify.post('/api/push/test', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized' });
    const vysledek = await sendPushToUser(request.user.id, {
      title: 'Zkušební notifikace',
      body: 'Push notifikace fungují. Takhle přijde i nová objednávka.',
      url: '/profil?tab=notifikace',
    });
    return reply.send(vysledek);
  });

  // Uložení notifikačních preferencí. Každý přepínač posílá jen svůj klíč;
  // chybějící se nemění (dřív by uložení jednoho přepínače zapnulo druhý).
  fastify.post('/api/push/prefs', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized' });
    const b = request.body ?? {};
    const hodnota = (v) => (typeof v === 'boolean' ? v : null);
    const objednavka = hodnota(b.notify_new_order);
    const projekty = hodnota(b.notify_projekty);
    const poptavka = hodnota(b.notify_nova_poptavka);
    await sql`
      INSERT INTO user_notification_prefs (user_id, notify_new_order, notify_projekty, notify_nova_poptavka, updated_at)
      VALUES (${request.user.id}, ${objednavka ?? true}, ${projekty ?? true}, ${poptavka ?? true}, NOW())
      ON CONFLICT (user_id) DO UPDATE SET
        notify_new_order     = COALESCE(${objednavka}::boolean, user_notification_prefs.notify_new_order),
        notify_projekty      = COALESCE(${projekty}::boolean, user_notification_prefs.notify_projekty),
        notify_nova_poptavka = COALESCE(${poptavka}::boolean, user_notification_prefs.notify_nova_poptavka),
        updated_at = NOW()
    `;
    return reply.send({ ok: true });
  });

  // Načtení notifikačních preferencí
  fastify.get('/api/push/prefs', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized' });
    const [prefs] = await sql`
      SELECT notify_new_order, notify_projekty, notify_nova_poptavka FROM user_notification_prefs WHERE user_id = ${request.user.id}
    `;
    return reply.send({
      notify_new_order: prefs ? prefs.notify_new_order : true,
      notify_projekty: prefs ? prefs.notify_projekty : true,
      notify_nova_poptavka: prefs ? prefs.notify_nova_poptavka : true,
    });
  });
}
