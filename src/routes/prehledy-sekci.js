// Přehledy sekcí: první záložka „Přehled“ v Práci, Monitoringu, CRM a Obchodu.
//
// Přístup hlídá strážce matice podle adresy (prehledSekce v src/access.js:
// přehled vidí jen ten, kdo vidí aspoň jednu další stránku sekce), karty
// uvnitř se řídí právy stránek, ze kterých berou čísla (src/prehledy-sekci.js).
// CRM a Obchod jsou bezEshopu: člověk omezený na podprojekty je nevidí.
//
// Stránky kreslí šablony views/pages/prehledy/*.ejs v rámci domovské
// stránky (domov.css, domov.js). Období se mění načtením stránky s ?obdobi=.

import { getDb } from '../db.js';
import {
  dataCrm, dataMonitoringSekce, dataObchod, dataPrace, dataProSkript, formaty, vybranaStrana,
} from '../prehledy-sekci.js';
import { OKNA_MONITORINGU, PRESETY_PREHLEDU, oknoMonitoringu } from '../prehled-domu.js';
import { dataMonitoringu } from './dashboard.js';

const CSS = '<link rel="stylesheet" href="/static/css/domov.css">';
const JS = '<script src="/static/chart.umd.min.js"></script><script src="/static/js/domov.js"></script>';

export default async function prehledySekciRoutes(fastify) {
  const sql = getDb();

  /** Stránka přehledu: data sekce pro šablonu, KPI a grafy i pro skript. */
  function vykresli(request, reply, sablona, { pageTitle, currentPath, d, data = {}, dalsi = {} }) {
    return reply.view(`pages/prehledy/${sablona}.ejs`, {
      pageTitle, currentPath, user: request.user,
      d, strana: vybranaStrana(d.strany, request.query.strana), presety: PRESETY_PREHLEDU,
      data: { sekce: dataProSkript(d), ...data }, f: formaty,
      ...dalsi,
      extraCss: CSS, extraJs: JS,
    }, { layout: 'layouts/base.ejs' });
  }

  fastify.get('/prace/prehled', async (request, reply) => vykresli(request, reply, 'prace', {
    pageTitle: 'Přehled práce', currentPath: '/prace/prehled',
    d: await dataPrace(sql, request.user, request.query),
  }));

  fastify.get('/crm/prehled', async (request, reply) => vykresli(request, reply, 'crm', {
    pageTitle: 'Přehled CRM', currentPath: '/crm/prehled',
    d: await dataCrm(sql, request.user, request.query),
  }));

  fastify.get('/obchod/prehled', async (request, reply) => vykresli(request, reply, 'obchod', {
    pageTitle: 'Přehled obchodu', currentPath: '/obchod/prehled',
    d: await dataObchod(sql, request.user, request.query),
  }));

  // Monitoring: server a aplikace ze stejných dat jako domovská stránka
  // (data.monitoring, obnovuje je domov.js z /monitoring/prehled/data),
  // domény a nasazení ze src/prehledy-sekci.js.
  fastify.get('/monitoring/prehled', async (request, reply) => {
    const d = await dataMonitoringSekce(sql, request.user);
    const okno = oknoMonitoringu(request.query.okno);
    const monitoring = d.vidi.server ? await dataMonitoringu(sql, 24) : null;
    const monitoringOkno = monitoring && okno !== 24 ? await dataMonitoringu(sql, okno) : null;
    return vykresli(request, reply, 'monitoring', {
      pageTitle: 'Přehled monitoringu', currentPath: '/monitoring/prehled', d,
      data: { monitoring, monitoringOkno, admin: Boolean(request.user?.is_admin) },
      dalsi: { okno, okna: OKNA_MONITORINGU },
    });
  });

  // Obnova serveru a aplikací každou minutu a výběr okna (24 h, 3 dny, 7 dní).
  // Pod adresou přehledu ho hlídá týž řádek matice, navíc jen se stavem VPS.
  fastify.get('/monitoring/prehled/data', async (request, reply) => {
    if (typeof request.user?.can === 'function' && !request.user.can('monitoring.vps')) {
      return reply.code(403).send({ error: 'Přístup odepřen' });
    }
    return dataMonitoringu(sql, oknoMonitoringu(request.query.okno));
  });
}
