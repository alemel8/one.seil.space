// Měsíční uzávěrka pro POHODU (src/uzaverka.js): kontroly, jeden soubor XML
// za měsíc, jeho opakované stažení a zrušení. Uzávěrka nemá vlastní stránku,
// v adrese akcí je rovnou public_id.

import { getDb } from '../db.js';
import { parametr } from '../strankovani.js';
import {
  ChybaUzaverky, DRUHY, obdobiMesice, predchoziMesic, pripravUzaverku, uzaverkyMesice, vytvorUzaverku, zrusUzaverku,
} from '../uzaverka.js';

const CHYBY = {
  __proto__: null,
  ico: 'Chybí IČO firmy, POHODA bez něj nepozná účetní jednotku. Doplňte ho v Nastavení firmy na záložce Základní údaje.',
  chyby: 'Soubor se nevytvořil: kontroly našly chyby. Opravte je, nebo zaškrtněte, že je znáte.',
  prazdna: 'Soubor se nevytvořil: v měsíci není žádný doklad, který by ještě neodešel.',
};

const cesta = (mesic, dotaz = '') => `/ucetnictvi/uzaverka?mesic=${mesic}${dotaz}`;

export default async function uzaverkaRoutes(fastify) {
  const sql = getDb();

  fastify.get('/ucetnictvi/uzaverka', async (request, reply) => {
    const obdobi = obdobiMesice(parametr(request.query.mesic)) ?? obdobiMesice(predchoziMesic());
    const p = await pripravUzaverku(sql, obdobi);
    const pocty = Object.entries(DRUHY).map(([druh, popis]) => {
      const nove = p.nove.filter((d) => d._druh === druh);
      return {
        popis, nove: nove.length, opozdene: p.opozdene.filter((d) => d._druh === druh).length,
        odeslane: p.odeslane.filter((d) => d._druh === druh).length,
      };
    }).filter((r) => r.nove || r.opozdene || r.odeslane);
    return reply.view('pages/accounting/uzaverka.ejs', {
      pageTitle: 'Uzávěrka pro POHODU', currentPath: '/ucetnictvi/uzaverka', user: request.user,
      p, pocty, celkem: p.nove.length + p.opozdene.length, uzaverky: await uzaverkyMesice(sql, obdobi),
      chyba: CHYBY[parametr(request.query.chyba)] || '', hotovo: request.query.hotovo === '1', zruseno: request.query.zruseno === '1',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/uzaverka', async (request, reply) => {
    const obdobi = obdobiMesice(parametr(request.body?.mesic));
    if (!obdobi) return reply.code(400).send('Neplatný měsíc');
    try {
      const u = await vytvorUzaverku(sql, obdobi, { presto: request.body?.presto === '1', uzivatelId: request.user.id });
      request.log.info({ uzaverka: u.id, mesic: obdobi.mesic, dokladu: u.pocet, userId: request.user.id }, 'Uzávěrka pro POHODU vytvořena');
      return reply.redirect(cesta(obdobi.mesic, '&hotovo=1'));
    } catch (err) {
      if (!(err instanceof ChybaUzaverky)) throw err;
      return reply.redirect(cesta(obdobi.mesic, `&chyba=${err.kod}`));
    }
  });

  fastify.get('/ucetnictvi/uzaverka/:uzaverka/xml', async (request, reply) => {
    const [u] = await sql`SELECT xml, poradi, to_char(mesic, 'YYYY-MM') AS mesic FROM uzaverky WHERE public_id = ${request.params.uzaverka}`;
    if (!u) return reply.code(404).send('Uzávěrka nenalezena');
    reply.header('Content-Type', 'application/xml; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="pohoda-uzaverka-${u.mesic}${u.poradi > 1 ? `-${u.poradi}` : ''}.xml"`);
    return reply.send(u.xml);
  });

  fastify.post('/ucetnictvi/uzaverka/:uzaverka/zrusit', async (request, reply) => {
    const [zaznam] = await sql`SELECT id FROM uzaverky WHERE public_id = ${request.params.uzaverka}`;
    const u = zaznam && await zrusUzaverku(sql, zaznam.id, { uzivatelId: request.user.id });
    if (!u) return reply.code(404).send('Uzávěrka nenalezena nebo už je zrušená');
    return reply.redirect(cesta(u.mesic.slice(0, 7), '&zruseno=1'));
  });
}
