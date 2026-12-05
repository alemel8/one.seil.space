// Doklady ze schránky invoice@ (src/schranka-dokladu.js) a ruční opakování nahrání
// přijaté faktury na Google Disk (src/gdrive-nahravani.js). Přístup hlídá matice
// v src/access.js podle cesty /ucetnictvi/prijate-faktury.

import { getDb } from '../db.js';
import { strankovani } from '../strankovani.js';
import { isConfigured, nastaveni, zkusitZnovu, MAX_POKUSU } from '../schranka-dokladu.js';
import { nahratBrzy } from '../gdrive-nahravani.js';

export default async function schrankaRoutes(fastify) {
  const sql = getDb();

  fastify.get('/ucetnictvi/prijate-faktury/schranka', async (request, reply) => {
    const [{ celkem }] = await sql`SELECT count(*)::int AS celkem FROM email_doklady`;
    const strany = strankovani({ cesta: '/ucetnictvi/prijate-faktury/schranka', query: request.query, celkem });
    const doklady = await sql`
      SELECT d.*, i.internal_number, i.number AS cislo_faktury, i.supplier AS dodavatel_faktury
      FROM email_doklady d
      LEFT JOIN accounting_invoices i ON i.id = d.invoice_id
      ORDER BY d.prijato DESC NULLS LAST, d.id DESC
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;
    const [firma] = await sql`SELECT schranka_posledni_kontrola, schranka_posledni_chyba FROM company_settings LIMIT 1`;
    return reply.view('pages/invoices/schranka.ejs', {
      pageTitle: 'Doklady ze schránky', currentPath: '/ucetnictvi/prijate-faktury',
      user: request.user, doklady, strany, MAX_POKUSU,
      nastavena: isConfigured(),
      ucet: nastaveni().user,
      kontrola: firma?.schranka_posledni_kontrola || null,
      chyba: firma?.schranka_posledni_chyba || '',
      znovu: request.query.znovu === '1',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/prijate-faktury/schranka/:id/znovu', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(404).send('Doklad nenalezen');
    await zkusitZnovu(sql, id);
    return reply.redirect('/ucetnictvi/prijate-faktury/schranka?znovu=1');
  });

  fastify.post('/ucetnictvi/prijate-faktury/:id/disk-znovu', async (request, reply) => {
    await sql`
      UPDATE accounting_invoices SET gdrive_nahravani_pokusy = 0, gdrive_nahravani_chyba = '', gdrive_nahravani_pokus = NULL
      WHERE id = ${request.params.id} AND type = 'received'
    `;
    nahratBrzy(fastify.log);
    return reply.redirect(`/ucetnictvi/prijate-faktury/${encodeURIComponent(request.params.id)}`);
  });
}
