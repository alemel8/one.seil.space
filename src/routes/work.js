// Sekce Práce – úkoly, stopky a výkazy.
//
// Není admin-only: kdo si měří čas, musí se ke svým úkolům dostat.
// Rozsah dat řeší routy, ne přístupová matice – ta umí jen „vidí / nevidí
// URL", ne „vidí jen svoje". /prace a /prace/vykazy jsou proto vždy
// omezené na přihlášeného a parametr osoby se běžnému uživateli ignoruje,
// místo aby padalo 403. Úkoly vidí správce všechny, ostatní jen svoje
// (src/ukoly.js, podprávo Všechny úkoly).

import { getDb, generateId } from '../db.js';
import {
  beziciMereni, spustStopky, zastavStopky, zaznamyDne, zapomenuteStopky,
  ukoly, pocetUkolu, vykaz, hodinyMinuty, TASK_STAVY, PODEZRELE_HODIN,
} from '../prace.js';
import { parametr, strankovani } from '../strankovani.js';
import { bezpecnyNavrat } from '../navrat.js';
import { zalozka } from '../zalozky.js';
import { rezimUprav } from '../upravy.js';
import { jenDatum } from '../prazsky-cas.js';
import { sendPushToUser } from '../push.js';
import {
  ukolVRozsahu, vidiUkol, vidiVsechnyUkoly, ZALOZKY_UKOLU, PRIORITY, cisloPriority,
  zapisInterakci, zmenyUkolu, casovaOsaUkolu, lideKOznaceni, najdiZminky, zpravaHtml, zpravyUkolu, znakPodprojektu,
} from '../ukoly.js';

const dnesek = () => new Date().toISOString().slice(0, 10);

export default async function workRoutes(fastify) {
  const sql = getDb();

  fastify.addHook('preHandler', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
  });

  // ── Můj čas ──────────────────────────────────────────────────
  fastify.get('/prace', async (request, reply) => {
    const [bezi, dnes, zapomenute, posledni] = await Promise.all([
      beziciMereni(sql, request.user.id),
      zaznamyDne(sql, request.user.id, dnesek()),
      zapomenuteStopky(sql, request.user.id),
      sql`SELECT DISTINCT ON (t.id) t.id, t.code, t.summary
            FROM tasks t JOIN time_entries e ON e.task_id = t.id
           WHERE e.user_id = ${request.user.id} AND t.status <> 'done'
           ORDER BY t.id, e.started_at DESC LIMIT 6`,
    ]);
    const celkemDnes = dnes.reduce((a, z) => a + (z.sekund ?? 0), 0);

    return reply.view('pages/prace/dnes.ejs', {
      pageTitle: 'Můj čas', currentPath: '/prace', user: request.user,
      bezi, dnes, zapomenute, posledni, celkemDnes, hodinyMinuty, PODEZRELE_HODIN,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/prace/stopky/start', async (request, reply) => {
    const b = request.body || {};
    // Měřit jde jen na úkol, který člověk vidí (src/ukoly.js).
    if (b.ukol_id && !(await vidiUkol(sql, request.user, b.ukol_id))) return reply.code(404).send('Úkol nenalezen');
    await spustStopky(sql, request.user.id, {
      taskId: b.ukol_id || null,
      note: (b.poznamka || '').trim(),
    });
    return reply.redirect(bezpecnyNavrat(request.body?.back, '/prace'));
  });

  fastify.post('/prace/stopky/stop', async (request, reply) => {
    await zastavStopky(sql, request.user.id);
    return reply.redirect(bezpecnyNavrat(request.body?.back, '/prace'));
  });

  // Zapomenuté stopky nikdy neukončujeme sami – vymyšlený čas ve výkazu
  // je horší než chybějící. Tohle je ruční dořešení s konkrétním časem.
  fastify.post('/prace/stopky/:id/dokoncit', async (request, reply) => {
    const b = request.body || {};
    const kdy = b.konec === 'ted' ? sql`NOW()`
      : b.konec === 'vecer' ? sql`date_trunc('day', started_at) + interval '18 hours'`
      : b.konec_rucne ? sql`${b.konec_rucne}::timestamptz` : sql`NOW()`;
    await sql`
      UPDATE time_entries SET ended_at = GREATEST(${kdy}, started_at), source = 'rucne', modified_at = NOW()
       WHERE id = ${request.params.id} AND user_id = ${request.user.id} AND ended_at IS NULL
    `;
    return reply.redirect(bezpecnyNavrat(request.body?.back, '/prace'));
  });

  fastify.post('/prace/zaznamy/vytvorit', async (request, reply) => {
    const b = request.body || {};
    const den = b.den || dnesek();
    if (!b.od || !b.do) return reply.redirect('/prace?error=cas');
    if (b.ukol_id && !(await vidiUkol(sql, request.user, b.ukol_id))) return reply.code(404).send('Úkol nenalezen');
    await sql`
      INSERT INTO time_entries (user_id, task_id, started_at, ended_at, note, source)
      VALUES (${request.user.id}, ${b.ukol_id || null},
              ${`${den} ${b.od}`}::timestamptz, ${`${den} ${b.do}`}::timestamptz,
              ${(b.poznamka || '').trim()}, 'rucne')
    `;
    return reply.redirect(bezpecnyNavrat(request.body?.back, '/prace'));
  });

  fastify.post('/prace/zaznamy/:id/smazat', async (request, reply) => {
    // user_id v podmínce, aby nešlo smazat cizí měření podvrženým ID
    await sql`DELETE FROM time_entries WHERE id = ${request.params.id} AND user_id = ${request.user.id}`;
    return reply.redirect(bezpecnyNavrat(request.body?.back, '/prace'));
  });

  // ── Úkoly ────────────────────────────────────────────────────
  // Kdo který úkol vidí, řeší src/ukoly.js (ukolVRozsahu): správce
  // a podprávo Všechny úkoly všechny, ostatní jen svoje. Cizí úkol je 404,
  // stejně jako neexistující, ať se z odpovědi nedá poznat, že existuje.
  fastify.get('/prace/ukoly', async (request, reply) => {
    const stav = parametr(request.query.stav);
    const vse = parametr(request.query.vse) === '1';
    const rozsah = ukolVRozsahu(sql, request.user);
    const filtry = {
      q: parametr(request.query.q),
      stav: TASK_STAVY.some(s => s[0] === stav) ? stav : '',
      klient: parametr(request.query.klient),
      podprojekt: parametr(request.query.podprojekt),
      vse,
      // Hotové skrývá jen výchozí pohled. Kdo si vybral stav Hotovo, chce je vidět.
      jenNehotove: !vse && stav !== 'done',
    };
    // To-Do jsou na záložce svého úkolu; hledání podle textu nebo kódu je najde i tady.
    const dotaz = { ...filtry, rozsah, jenHlavni: !filtry.q };
    const celkem = await pocetUkolu(sql, dotaz);
    const strany = strankovani({
      cesta: '/prace/ukoly', query: request.query, celkem, zachovat: ['q', 'stav', 'klient', 'podprojekt', 'vse'],
    });
    const [seznam, klienti, podprojekty, bezi] = await Promise.all([
      ukoly(sql, dotaz, { limit: strany.naStranku, offset: strany.offset }),
      sql`SELECT DISTINCT c.id, c.name FROM crm_companies c
            JOIN tasks t ON t.company_id = c.id WHERE ${rozsah} ORDER BY c.name`,
      sql`SELECT DISTINCT pi.id, pi.name, p.name AS projekt FROM project_items pi
            JOIN projects p ON p.id = pi.project_id
            JOIN tasks t ON t.project_item_id = pi.id WHERE ${rozsah} ORDER BY p.name, pi.name`,
      beziciMereni(sql, request.user.id),
    ]);
    return reply.view('pages/prace/ukoly.ejs', {
      pageTitle: 'Úkoly', currentPath: '/prace/ukoly', user: request.user,
      ukoly: seznam, total: celkem, strany, klienti, podprojekty, filtry, bezi, hodinyMinuty, TASK_STAVY,
      vsechny: vidiVsechnyUkoly(request.user), znakPodprojektu,
    }, { layout: 'layouts/base.ejs' });
  });

  /** Úkol, který přihlášený vidí, se jmény a vzhledem podprojektu; jinak null. */
  async function nactiUkol(request, id = request.params.id) {
    const [ukol] = await sql`
      SELECT t.*, c.name AS klient, u.first_name, u.last_name,
             pi.name AS podprojekt, pi.type AS podprojekt_typ,
             s.name AS eshop_nazev, s.logo_mark_url AS eshop_logo, s.color_primary AS eshop_barva,
             r.code AS rodic_kod, r.summary AS rodic_souhrn,
             a.first_name AS autor_jmeno, a.last_name AS autor_prijmeni
        FROM tasks t
        LEFT JOIN crm_companies c ON c.id = t.company_id
        LEFT JOIN users u ON u.id = t.assignee_id
        LEFT JOIN users a ON a.id = t.author_id
        LEFT JOIN project_items pi ON pi.id = t.project_item_id
        LEFT JOIN shops s ON s.id = pi.shop_id
        LEFT JOIN tasks r ON r.id = t.parent_id
       WHERE t.id = ${String(id ?? '')} AND ${ukolVRozsahu(sql, request.user)}
    `;
    return ukol ?? null;
  }

  const adresaUkolu = (id, tab, dalsi = '') => `/prace/ukoly/${id}?tab=${tab}${dalsi}`;
  const aktivniLide = () => sql`SELECT id, first_name, last_name FROM users WHERE is_active ORDER BY first_name, last_name, id`;
  const jmenoCloveka = (u) => [u?.first_name, u?.last_name].filter(Boolean).join(' ');

  const CHYBY_UKOLU = {
    souhrn: 'Souhrn nesmí být prázdný.',
    resitel: 'Vybraný řešitel není aktivní člověk.',
    termin: 'Termín není platné datum.',
    text: 'Napište text.',
    'todo-cas': 'To-Do s naměřeným časem, přílohou nebo vlastním To-Do smazat nejde. Označte ho jako hotové.',
  };

  fastify.get('/prace/ukoly/:id', async (request, reply) => {
    const ukol = await nactiUkol(request);
    if (!ukol) return reply.code(404).send('Úkol nenalezen');
    const tab = zalozka(ZALOZKY_UKOLU, parametr(request.query.tab));

    // Součet přes všechna měření, ne přes načtenou stránku: hlavička musí sedět se seznamem úkolů.
    const [[souhrn], podukoly, [pocty], bezi] = await Promise.all([
      sql`SELECT COUNT(*)::int AS pocet, COALESCE(SUM(duration_seconds), 0)::float8 AS sekund
            FROM time_entries WHERE task_id = ${ukol.id}`,
      sql`SELECT d.id, d.code, d.summary, d.status, d.due_date, d.assignee_id, u.first_name, u.last_name,
                 COALESCE((SELECT SUM(e.duration_seconds) FROM time_entries e WHERE e.task_id = d.id), 0)::int AS sekund,
                 EXISTS (SELECT 1 FROM time_entries e WHERE e.task_id = d.id)
                   OR EXISTS (SELECT 1 FROM attachments a WHERE a.task_id = d.id)
                   OR EXISTS (SELECT 1 FROM tasks dd WHERE dd.parent_id = d.id) AS drzi
            FROM tasks d LEFT JOIN users u ON u.id = d.assignee_id
           WHERE d.parent_id = ${ukol.id}
           ORDER BY d.status = 'done', d.seq NULLS LAST, d.created_at, d.id`,
      sql`SELECT (SELECT COUNT(*)::int FROM task_interakce WHERE task_id = ${ukol.id}) AS interakce,
                 (SELECT COUNT(*)::int FROM task_zpravy WHERE task_id = ${ukol.id}) AS zpravy`,
      beziciMereni(sql, request.user.id),
    ]);

    const data = {};
    if (tab === 'zakladni') {
      [data.uzivatele, data.prilohy] = await Promise.all([
        aktivniLide(),
        sql`SELECT id, original_name, mime, size, category FROM attachments
             WHERE task_id = ${ukol.id} ORDER BY sort_order, id`,
      ]);
      data.KATEGORIE_PRILOH = (await import('../hr.js')).KATEGORIE_PRILOH;
    } else if (tab === 'interakce') {
      data.osa = await casovaOsaUkolu(sql, ukol);
    } else if (tab === 'todo') {
      data.uzivatele = await aktivniLide();
    } else if (tab === 'cas') {
      data.strany = strankovani({ cesta: `/prace/ukoly/${ukol.id}`, query: request.query, celkem: souhrn.pocet, pevne: { tab: 'cas' } });
      [data.mereni, data.poOsobach] = await Promise.all([
        sql`SELECT e.*, e.duration_seconds AS sekund, us.first_name, us.last_name
              FROM time_entries e JOIN users us ON us.id = e.user_id
             WHERE e.task_id = ${ukol.id}
             ORDER BY e.started_at DESC, e.id DESC
             LIMIT ${data.strany.naStranku} OFFSET ${data.strany.offset}`,
        sql`SELECT us.first_name, us.last_name, COUNT(*)::int AS pocet,
                   COALESCE(SUM(e.duration_seconds), 0)::int AS sekund,
                   COALESCE(SUM(e.duration_seconds) FILTER (WHERE e.billable), 0)::int AS fakturovat,
                   MIN(e.started_at) AS prvni, MAX(e.started_at) AS posledni,
                   BOOL_OR(e.ended_at IS NULL) AS bezi
              FROM time_entries e JOIN users us ON us.id = e.user_id
             WHERE e.task_id = ${ukol.id}
             GROUP BY us.id, us.first_name, us.last_name
             ORDER BY sekund DESC, us.last_name`,
      ]);
    } else if (tab === 'komunikace') {
      [data.zpravy, data.lide] = await Promise.all([
        zpravyUkolu(sql, ukol.id),
        lideKOznaceni(sql, ukol, request.user.id),
      ]);
    }

    const chyba = CHYBY_UKOLU[parametr(request.query.error)] || '';
    return reply.view('pages/prace/ukol-detail.ejs', {
      pageTitle: ukol.code || 'Úkol', currentPath: '/prace/ukoly', user: request.user,
      ukol, tab, ZALOZKY_UKOLU, podukoly, pocty, celkem: souhrn.sekund, pocetMereni: souhrn.pocet, bezi,
      hodinyMinuty, TASK_STAVY, PRIORITY, zpravaHtml, znakPodprojektu,
      rezimUprav: rezimUprav(request.query) && tab === 'zakladni',
      saved: parametr(request.query.saved) === '1', chyba,
      zpet: data.strany?.aktualni || adresaUkolu(ukol.id, tab),
      ...data,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/prace/ukoly/vytvorit', async (request, reply) => {
    const b = request.body || {};
    const souhrn = (b.summary || '').trim();
    // Úkol z detailu projektu (záložka Práce) se vrací na projekt.
    const zpet = bezpecnyNavrat(b.returnTo, '/prace/ukoly');
    if (!souhrn) return reply.redirect(`${zpet}${zpet.includes('?') ? '&' : '?'}error=souhrn`);
    // Projekt určuje i firmu: úkol projektu musí být vidět i u klienta.
    // Úkol z detailu podprojektu bere projekt i firmu z podprojektu.
    let projekt = null;
    let podprojekt = null;
    if (b.project_item_id) {
      [podprojekt] = await sql`
        SELECT pi.id, pi.project_id, p.company_id FROM project_items pi JOIN projects p ON p.id = pi.project_id
         WHERE pi.id = ${b.project_item_id}`;
      if (podprojekt) projekt = { id: podprojekt.project_id, company_id: podprojekt.company_id };
    }
    if (!projekt && b.project_id) [projekt] = await sql`SELECT id, company_id FROM projects WHERE id = ${b.project_id}`;
    const [{ max }] = await sql`SELECT COALESCE(MAX(seq), 0) AS max FROM tasks`;
    await sql`
      INSERT INTO tasks (id, seq, code, summary, description, company_id, project_id, project_item_id, status,
                         due_date, assignee_id, author_id, created_by)
      VALUES (${generateId()}, ${max + 1}, ${'GUK-' + (max + 1)}, ${souhrn},
              ${(b.description || '').trim()}, ${projekt?.company_id || b.company_id || null}, ${projekt?.id || null},
              ${podprojekt?.id || null}, 'todo',
              ${b.due_date || null}, ${b.assignee_id || request.user.id},
              ${request.user.id}, ${request.user.id})
    `;
    return reply.redirect(zpet);
  });

  // Základní informace: režim úprav (tužka → pole → Uložit), změny jdou do Interakcí.
  fastify.post('/prace/ukoly/:id', async (request, reply) => {
    const ukol = await nactiUkol(request);
    if (!ukol) return reply.code(404).send('Úkol nenalezen');
    const b = request.body || {};
    const chyba = (kod) => reply.redirect(adresaUkolu(ukol.id, 'zakladni', `&upravit=1&error=${kod}`));

    const summary = String(b.summary ?? '').trim();
    if (!summary) return chyba('souhrn');
    const dueDate = String(b.due_date ?? '').trim() || null;
    if (dueDate && (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(dueDate)))) return chyba('termin');
    const assigneeId = String(b.assignee_id ?? '').trim() ? Number(b.assignee_id) : null;
    let resitelPo = null;
    if (assigneeId !== null) {
      [resitelPo] = Number.isInteger(assigneeId)
        ? await sql`SELECT id, first_name, last_name FROM users WHERE id = ${assigneeId} AND is_active` : [];
      // Dosavadní řešitel zůstane vybraný, i když mezitím odešel.
      if (!resitelPo && assigneeId !== ukol.assignee_id) return chyba('resitel');
      if (!resitelPo) [resitelPo] = await sql`SELECT id, first_name, last_name FROM users WHERE id = ${assigneeId}`;
    }
    const priorityLabel = String(b.priority_label ?? '').trim();
    const po = {
      summary,
      description: String(b.description ?? '').trim(),
      poznamky: String(b.poznamky ?? '').trim(),
      assignee_id: assigneeId,
      due_date: dueDate,
      priority_label: priorityLabel,
    };
    const pred = { ...ukol, due_date: ukol.due_date ? jenDatum(ukol.due_date) : null };
    const zmeny = zmenyUkolu(pred, po, {
      resitelPred: { first_name: ukol.first_name, last_name: ukol.last_name },
      resitelPo,
    });
    await sql.begin(async tx => {
      await tx`
        UPDATE tasks SET summary = ${po.summary}, description = ${po.description}, poznamky = ${po.poznamky},
               assignee_id = ${po.assignee_id}, due_date = ${po.due_date},
               priority_label = ${po.priority_label}, priority = ${cisloPriority(po.priority_label)},
               modified_by = ${request.user.id}, modified_at = NOW()
         WHERE id = ${ukol.id}
      `;
      for (const z of zmeny) await zapisInterakci(tx, { taskId: ukol.id, userId: request.user.id, ...z });
    });
    return reply.redirect(adresaUkolu(ukol.id, 'zakladni', '&saved=1'));
  });

  fastify.post('/prace/ukoly/:id/stav', async (request, reply) => {
    const ukol = await nactiUkol(request);
    if (!ukol) return reply.code(404).send('Úkol nenalezen');
    const stav = TASK_STAVY.some(s => s[0] === request.body?.status) ? request.body.status : null;
    if (stav && stav !== ukol.status) {
      const popis = (k) => (TASK_STAVY.find(s => s[0] === k) || [, k])[1];
      await sql.begin(async tx => {
        await tx`
          UPDATE tasks SET status = ${stav}, modified_by = ${request.user.id}, modified_at = NOW(),
                           done_at = ${stav === 'done' ? tx`NOW()` : tx`NULL`}
           WHERE id = ${ukol.id}
        `;
        await zapisInterakci(tx, { taskId: ukol.id, userId: request.user.id, druh: 'stav', text: `Stav: ${popis(ukol.status)} → ${popis(stav)}` });
        // Splnění nebo znovuotevření To-Do je vidět i na ose úkolu nad ním.
        if (ukol.parent_id && (stav === 'done' || ukol.status === 'done')) {
          await zapisInterakci(tx, {
            taskId: ukol.parent_id, userId: request.user.id, druh: 'todo',
            text: `${stav === 'done' ? 'To-Do splněno' : 'To-Do znovu otevřeno'}: ${ukol.summary}`,
          });
        }
      });
    }
    return reply.redirect(bezpecnyNavrat(request.body?.back, '/prace/ukoly'));
  });

  // ── To-Do: úkoly s rodičem (dřív Podúkoly) ──
  // Zůstávají plnohodnotnými úkoly (kód, stopky, přílohy), jen se zakládají
  // a odškrtávají na záložce To-Do. Projekt, podprojekt a firmu berou z úkolu.
  fastify.post('/prace/ukoly/:id/todo', async (request, reply) => {
    const ukol = await nactiUkol(request);
    if (!ukol) return reply.code(404).send('Úkol nenalezen');
    const b = request.body || {};
    const souhrn = String(b.summary ?? '').trim();
    if (!souhrn) return reply.redirect(adresaUkolu(ukol.id, 'todo', '&error=souhrn'));
    const termin = String(b.due_date ?? '').trim() || null;
    if (termin && (!/^\d{4}-\d{2}-\d{2}$/.test(termin) || Number.isNaN(Date.parse(termin)))) {
      return reply.redirect(adresaUkolu(ukol.id, 'todo', '&error=termin'));
    }
    let resitel = ukol.assignee_id ?? request.user.id;
    if (String(b.assignee_id ?? '').trim()) {
      const [r] = Number.isInteger(Number(b.assignee_id))
        ? await sql`SELECT id FROM users WHERE id = ${Number(b.assignee_id)} AND is_active` : [];
      if (!r) return reply.redirect(adresaUkolu(ukol.id, 'todo', '&error=resitel'));
      resitel = r.id;
    }
    await sql.begin(async tx => {
      const [{ max }] = await tx`SELECT COALESCE(MAX(seq), 0) AS max FROM tasks`;
      await tx`
        INSERT INTO tasks (id, seq, code, summary, company_id, project_id, project_item_id, parent_id, status,
                           due_date, billable, assignee_id, author_id, created_by)
        VALUES (${generateId()}, ${max + 1}, ${'GUK-' + (max + 1)}, ${souhrn}, ${ukol.company_id}, ${ukol.project_id},
                ${ukol.project_item_id}, ${ukol.id}, 'todo', ${termin}, ${ukol.billable ?? true},
                ${resitel}, ${request.user.id}, ${request.user.id})
      `;
      await zapisInterakci(tx, { taskId: ukol.id, userId: request.user.id, druh: 'todo', text: `Přidáno To-Do: ${souhrn}` });
    });
    return reply.redirect(adresaUkolu(ukol.id, 'todo'));
  });

  fastify.post('/prace/ukoly/:id/todo/smazat', async (request, reply) => {
    const ukol = await nactiUkol(request);
    if (!ukol) return reply.code(404).send('Úkol nenalezen');
    const todoId = String(request.body?.todo_id ?? '');
    const smazano = await sql.begin(async tx => {
      // Jen To-Do bez čehokoli, co by smazáním zmizelo (čas, přílohy, vlastní To-Do).
      const [d] = await tx`
        DELETE FROM tasks d
         WHERE d.id = ${todoId} AND d.parent_id = ${ukol.id}
           AND NOT EXISTS (SELECT 1 FROM time_entries e WHERE e.task_id = d.id)
           AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.task_id = d.id)
           AND NOT EXISTS (SELECT 1 FROM tasks dd WHERE dd.parent_id = d.id)
         RETURNING d.summary
      `;
      if (d) await zapisInterakci(tx, { taskId: ukol.id, userId: request.user.id, druh: 'todo', text: `Smazáno To-Do: ${d.summary}` });
      return Boolean(d);
    });
    return reply.redirect(adresaUkolu(ukol.id, 'todo', smazano ? '' : '&error=todo-cas'));
  });

  // ── Interakce: ruční poznámky na časové ose ──
  fastify.post('/prace/ukoly/:id/interakce', async (request, reply) => {
    const ukol = await nactiUkol(request);
    if (!ukol) return reply.code(404).send('Úkol nenalezen');
    const text = String(request.body?.text ?? '').trim().slice(0, 5000);
    if (!text) return reply.redirect(adresaUkolu(ukol.id, 'interakce', '&error=text'));
    await zapisInterakci(sql, { taskId: ukol.id, userId: request.user.id, druh: 'poznamka', text });
    return reply.redirect(adresaUkolu(ukol.id, 'interakce'));
  });

  // Smazat jde jen vlastní ruční poznámku (správce kteroukoli). Záznamy změn zůstávají.
  fastify.post('/prace/ukoly/:id/interakce/smazat', async (request, reply) => {
    const ukol = await nactiUkol(request);
    if (!ukol) return reply.code(404).send('Úkol nenalezen');
    const id = Number(request.body?.interakce_id);
    if (Number.isInteger(id)) {
      await sql`
        DELETE FROM task_interakce
         WHERE id = ${id} AND task_id = ${ukol.id} AND druh = 'poznamka'
           AND (user_id = ${request.user.id} OR ${Boolean(request.user.is_admin)})
      `;
    }
    return reply.redirect(adresaUkolu(ukol.id, 'interakce'));
  });

  // ── Komunikace: chat s označováním ──
  fastify.post('/prace/ukoly/:id/zpravy', async (request, reply) => {
    const ukol = await nactiUkol(request);
    if (!ukol) return reply.code(404).send('Úkol nenalezen');
    const text = String(request.body?.text ?? '').trim().slice(0, 5000);
    if (!text) return reply.redirect(adresaUkolu(ukol.id, 'komunikace', '&error=text'));
    const oznaceni = najdiZminky(text, await lideKOznaceni(sql, ukol, request.user.id));
    await sql.begin(async tx => {
      const [z] = await tx`
        INSERT INTO task_zpravy (task_id, user_id, text) VALUES (${ukol.id}, ${request.user.id}, ${text}) RETURNING id
      `;
      for (const o of oznaceni) {
        await tx`INSERT INTO task_zminky (zprava_id, task_id, user_id) VALUES (${z.id}, ${ukol.id}, ${o.id}) ON CONFLICT DO NOTHING`;
      }
    });
    // Push až po uložení a bez čekání: zpráva nesmí viset na doručení.
    const autor = jmenoCloveka(request.user) || 'Někdo';
    const ukazka = text.length > 140 ? text.slice(0, 139) + '…' : text;
    for (const o of oznaceni) {
      sendPushToUser(o.id, {
        title: `Označení v úkolu ${ukol.code || ''}`.trim(),
        body: `${autor}: ${ukazka}`,
        url: adresaUkolu(ukol.id, 'komunikace'),
      }).catch(err => request.log.error({ err, ukol: ukol.id }, 'Push o označení v úkolu selhal'));
    }
    return reply.redirect(adresaUkolu(ukol.id, 'komunikace') + '#zpravy-konec');
  });

  fastify.post('/prace/ukoly/:id/zpravy/smazat', async (request, reply) => {
    const ukol = await nactiUkol(request);
    if (!ukol) return reply.code(404).send('Úkol nenalezen');
    const id = Number(request.body?.zprava_id);
    if (Number.isInteger(id)) {
      await sql`
        DELETE FROM task_zpravy
         WHERE id = ${id} AND task_id = ${ukol.id}
           AND (user_id = ${request.user.id} OR ${Boolean(request.user.is_admin)})
      `;
    }
    return reply.redirect(adresaUkolu(ukol.id, 'komunikace'));
  });

  // ── Výkazy ───────────────────────────────────────────────────
  fastify.get('/prace/vykazy', async (request, reply) => {
    const ted = new Date();
    const rok = /^\d{4}$/.test(request.query.rok || '') ? Number(request.query.rok) : ted.getFullYear();
    const mesic = /^\d{1,2}$/.test(request.query.mesic || '') ? Number(request.query.mesic) : ted.getMonth() + 1;

    // Cizí osobu smí zobrazit jen správce; běžnému uživateli se parametr
    // prostě ignoruje, takže se sem nedá omylem prokliknout.
    let osoba = request.user;
    if (request.user.is_admin && request.query.osoba) {
      const [j] = await sql`SELECT id, public_id, first_name, last_name FROM users WHERE public_id = ${request.query.osoba}`;
      if (j) osoba = j;
    }
    const [data, lide] = await Promise.all([
      vykaz(sql, osoba.id, rok, mesic),
      request.user.is_admin
        ? sql`SELECT DISTINCT u.public_id, u.first_name, u.last_name FROM users u
                JOIN time_entries e ON e.user_id = u.id ORDER BY u.last_name`
        : Promise.resolve([]),
    ]);
    return reply.view('pages/prace/vykaz.ejs', {
      pageTitle: 'Výkaz hodin', currentPath: '/prace/vykazy', user: request.user,
      ...data, rok, mesic, osoba, lide, hodinyMinuty,
    }, { layout: 'layouts/base.ejs' });
  });
}
