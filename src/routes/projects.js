// Projekty: obálka klienta z CRM. Detail projektu skládá na jedno místo, co
// se klienta týká – údaje z CRM, aplikace na VPS (podprojekty s kontejnerem
// a healthcheckem), fakturaci včetně šablon opakovaných faktur, práci (úkoly
// a naměřený čas) a interakce s klientem. Popis v docs/moduly.md → Projekty.

import { getDb, generateId } from '../db.js';
import { rezimUprav } from '../upravy.js';
import { parametr, strankovani } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import { bezpecnyNavrat } from '../navrat.js';
import { jenDatum, prazskeDatum } from '../prazsky-cas.js';
import { parseItemRows } from './invoices.js';
import {
  FREKVENCE, castkySablony, mesicniZaklad, platnaFrekvence, popisFrekvence, terminPoVystaveni, vystavitZeSablony, adresaFirmy,
} from '../recurring.js';
import { aplikaceProjektu, najdiKontejner, procenta, souhrnAplikaci, sslAplikace, stavAplikace, stavVps, healthchecky } from '../aplikace.js';
import { DRUHY_INTERAKCI, casovaOsa, dalsiKrok, interakceZFormulare, popisDruhu, smazatInterakci, splnitKrok, zapsatInterakci } from '../interakce.js';
import { TASK_STAVY, hodinyMinuty } from '../prace.js';
import { ziskovostProjektu, letos } from '../ziskovost.js';
import { STAVY_SMLUV, TYPY_SMLUV, smlouvaZFormulare, stavSmlouvy } from '../smlouvy.js';
import { domenyProjektu, hostPodDomenou, nazevDomeny, stavDomeny, wedosNastaven } from '../domeny.js';
import { POPIS_STAVU, TON_STAVU, coolifyApiNastaveno, nasazeniPodprojektu, stahnoutHistorii } from '../nasazeni.js';
import { hostitel } from '../aplikace.js';
import { ZDROJE_FAKTURACNIHO_EMAILU, fakturacniEmailZFormulare, nactiPodklady, vyberFakturacniEmail } from '../fakturacni-email.js';
import { skrytaKopieFaktur } from '../email.js';
import { jeOmezeny, omezeniSPodprojektem, podprojektVRozsahu, projektVRozsahu } from '../rozsah-eshopu.js';

// Typy podprojektů – jediné místo pravdy pro label/ikonu/barvu, sdílené routami i views.
export const PROJECT_TYPES = {
  web:             { label: 'Web',                      icon: 'web.svg',             color: '#14E6E6' },
  eshop:           { label: 'Eshop',                     icon: 'eshop.svg',           color: '#0F7E89' },
  erp:             { label: 'ERP',                       icon: 'erp.svg',             color: '#3B82F6' },
  konzultace:      { label: 'Konzultace',                icon: 'konzultace.svg',      color: '#22C55E' },
  mobilni:         { label: 'Mobilní aplikace',          icon: 'mobilni.svg',         color: '#8A93A3' },
  design:          { label: 'Design',                    icon: 'design.svg',          color: '#EC4899' },
  marketing:       { label: 'Marketing & kampaně',       icon: 'marketing.svg',       color: '#F59E0B' },
  podpora:         { label: 'Podpora & údržba',          icon: 'podpora.svg',         color: '#EF4444' },
  integrace:       { label: 'Integrace & automatizace',  icon: 'integrace.svg',       color: '#6D28D9' },
  infrastruktura:  { label: 'Infrastruktura & hosting',  icon: 'infrastruktura.svg',  color: '#0A1626' },
};

export const PROJECT_STATUSES = ['Aktivní', 'Pozastaveno', 'Dokončeno', 'Archivováno'];
export const ITEM_STATUSES    = ['V přípravě', 'Aktivní', 'Pozastaveno', 'Dokončeno'];
export const MENY = ['CZK', 'EUR'];

// Záložky detailu projektu; počty v odznacích doplňuje routa. Aplikace na VPS
// jsou podprojekty s provozem a ukazují se na záložce Podprojekty; dřívější
// samostatná záložka ?tab=aplikace vede tam (STARE_ZALOZKY).
export const ZALOZKY_PROJEKTU = [
  ['prehled', 'Přehled'],
  ['podprojekty', 'Podprojekty'],
  ['fakturace', 'Fakturace'],
  ['smlouvy', 'Smlouvy'],
  ['prace', 'Práce'],
  ['interakce', 'Interakce'],
];
// Záložky, které se sloučily do jiných: staré odkazy (záložky prohlížeče,
// push upozornění odeslaná před sloučením) vedou na nové místo.
const STARE_ZALOZKY = { __proto__: null, aplikace: 'podprojekty' };

// Hlášky podle ?error=. Text nikdy nejde z adresy.
export const CHYBY_PROJEKTU = {
  __proto__: null,
  'sablona-nazev':    'Vyplňte název šablony.',
  'sablona-polozky':  'Šablona musí mít aspoň jednu položku s popisem.',
  'sablona-datum':    'Vyplňte platné datum dalšího vystavení.',
  'sablona-castka':   'Celková částka šablony musí být větší než nula.',
  'sablona-vystaveni': 'Fakturu ze šablony se nepodařilo vystavit. Zkontrolujte číselnou řadu.',
  'interakce-prazdna': 'Vyplňte předmět nebo popis interakce.',
  'healthcheck-url':  'Healthcheck potřebuje produkční URL začínající https:// nebo http://.',
  'healthcheck-admin': 'Healthcheck může založit jen administrátor.',
  'smlouva-nazev':    'Vyplňte název smlouvy.',
  'domena-nazev':     'Zadejte doménu ve tvaru firma.cz.',
  'fakturacni-email': 'Fakturační e-mail musí být platná adresa, např. fakturace@firma.cz; víc adres oddělte čárkou.',
  'domena-obsazena':  'Tahle doména už je u jiného projektu. Přeřadit ji jde v Monitoringu, Domény.',
  'coolify-api':      'Historii nasazení se z Coolify nepodařilo stáhnout. Zkontrolujte COOLIFY_API_URL a COOLIFY_API_TOKEN.',
  'coolify-kontejner': 'Podprojekt nemá vyplněný kontejner (UUID aplikace v Coolify).',
};

const ANO = new Set(['on', '1', 'true']);
const orez = (v) => String(v ?? '').trim();
const cislo = (v, { min, max, vychozi }) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : vychozi;
};

/** Součty podle měny: { CZK: 1200, EUR: 30 } → přičte `castka` k `mena`. */
function pricti(soucty, mena, castka) {
  const m = mena || 'CZK';
  soucty[m] = Math.round(((soucty[m] || 0) + Number(castka || 0)) * 100) / 100;
  return soucty;
}

/**
 * Šablona z formuláře: hodnoty k uložení, nebo { chyba }. Položky přicházejí
 * z editoru views/includes/invoice-items.ejs (item_name, item_qty, …)
 * a ukládají se ve tvaru, který čte src/recurring.js.
 */
export function sablonaZFormulare(b = {}, dnes = prazskeDatum(new Date())) {
  const name = orez(b.name);
  if (!name) return { chyba: 'sablona-nazev' };
  const items = parseItemRows(b).map(it => ({
    name: it.name, quantity: it.quantity, unit: it.unit, price: it.pricePerUnit, vat_rate: it.vatRate,
  }));
  if (!items.length) return { chyba: 'sablona-polozky' };
  if (castkySablony(items).total <= 0) return { chyba: 'sablona-castka' };
  const nextRun = b.next_run_date === undefined || b.next_run_date === '' ? dnes : jenDatum(b.next_run_date);
  if (!nextRun) return { chyba: 'sablona-datum' };
  return {
    name: name.slice(0, 200),
    series_id: parseInt(b.series_id, 10) || null,
    frequency: platnaFrekvence(b.frequency),
    day_of_month: cislo(b.day_of_month, { min: 1, max: 31, vychozi: 1 }),
    due_days: cislo(b.due_days, { min: 0, max: 365, vychozi: 14 }),
    next_run_date: nextRun,
    currency: MENY.includes(b.currency) ? b.currency : 'CZK',
    client_email: orez(b.client_email).toLowerCase(),
    send_email: ANO.has(String(b.send_email ?? '')),
    items,
  };
}

export default async function projectsRoutes(fastify) {
  const sql = getDb();

  const nactiProjekt = async (id) => {
    const [p] = await sql`
      SELECT p.*, c.name AS company_name
        FROM projects p JOIN crm_companies c ON c.id = p.company_id
       WHERE p.id = ${id}`;
    return p ?? null;
  };

  /** Fakturace projektu po měnách: vystaveno celkem, letos, neuhrazeno, počet po splatnosti. */
  const financeProjektu = async (projektId) => {
    const rokOd = `${prazskeDatum(new Date()).slice(0, 4)}-01-01`;
    const radky = await sql`
      SELECT currency,
             COALESCE(SUM(total_amount) FILTER (WHERE status <> 'Storno'), 0) AS celkem,
             COALESCE(SUM(total_amount) FILTER (WHERE status <> 'Storno' AND issue_date >= ${rokOd}), 0) AS letos,
             COALESCE(SUM(total_amount) FILTER (WHERE status IN ('Nezaplacena', 'Po splatnosti')), 0) AS neuhrazeno,
             (COUNT(*) FILTER (WHERE status = 'Po splatnosti'))::int AS po_splatnosti
        FROM accounting_invoices
       WHERE project_id = ${projektId} AND type = 'issued'
       GROUP BY currency`;
    const f = { celkem: {}, letos: {}, neuhrazeno: {}, poSplatnosti: 0 };
    for (const r of radky) {
      if (Number(r.celkem)) pricti(f.celkem, r.currency, r.celkem);
      if (Number(r.letos)) pricti(f.letos, r.currency, r.letos);
      if (Number(r.neuhrazeno)) pricti(f.neuhrazeno, r.currency, r.neuhrazeno);
      f.poSplatnosti += r.po_splatnosti;
    }
    return f;
  };

  /** Šablony projektu (nebo všechny) s dopočtenými částkami. */
  const sablony = async ({ projektId = undefined } = {}) => {
    const kde = projektId === undefined ? sql`` : sql`WHERE r.project_id = ${projektId}`;
    const radky = await sql`
      SELECT r.*, s.name AS series_name, p.name AS project_name, c.name AS company_name
        FROM recurring_invoices r
        LEFT JOIN invoice_number_series s ON s.id = r.series_id
        LEFT JOIN projects p ON p.id = r.project_id
        LEFT JOIN crm_companies c ON c.id = COALESCE(p.company_id, r.company_id)
        ${kde}
       ORDER BY r.active DESC, r.next_run_date, r.name, r.id`;
    return radky.map(t => ({ ...t, castky: castkySablony(t.items), mesicne: mesicniZaklad(t) }));
  };

  /** Pravidelný měsíční příjem z aktivních šablon po měnách. */
  const mesicnePoMenach = (seznam) => seznam.filter(t => t.active).reduce((s, t) => pricti(s, t.currency, t.mesicne), {});

  const radyFaktur = () => sql`
    SELECT id, name, shop_id FROM invoice_number_series
     WHERE active = TRUE AND entity_type = 'faktura' ORDER BY shop_id NULLS FIRST, name`;

  // ── Seznam projektů ────────────────────────────────────────────

  fastify.get('/projekty', async (request, reply) => {
    const q            = parametr(request.query.q);
    const statusFilter = parametr(request.query.status);

    // Omezený na podprojekty (src/rozsah-eshopu.js) vidí jen projekty se svým
    // podprojektem a v počtech jen svoje podprojekty; šablony faktur ne.
    const omezeny = jeOmezeny(request.user);
    const mujPodprojekt = podprojektVRozsahu(sql, request.user, sql`pi.id`);
    const conditions = [projektVRozsahu(sql, request.user)];
    if (q)            conditions.push(sql`(p.name ILIKE ${'%' + q + '%'} OR c.name ILIKE ${'%' + q + '%'})`);
    if (statusFilter) conditions.push(sql`p.status = ${statusFilter}`);
    const where = conditions.length
      ? sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}`
      : sql``;

    const [{ count }] = await sql`
      SELECT COUNT(*)::int AS count
      FROM projects p
      JOIN crm_companies c ON c.id = p.company_id
      ${where}
    `;
    const strany = strankovani({ cesta: '/projekty', query: request.query, celkem: count, zachovat: ['q', 'status'] });
    const projects = await sql`
      SELECT p.*, c.name AS company_name,
             (SELECT COUNT(*)::int FROM project_items pi WHERE pi.project_id = p.id AND ${mujPodprojekt}) AS item_count,
             (SELECT array_agg(DISTINCT pi.type) FROM project_items pi WHERE pi.project_id = p.id AND ${mujPodprojekt}) AS item_types,
             (SELECT COUNT(*)::int FROM project_items pi WHERE pi.project_id = p.id AND ${mujPodprojekt}
                 AND (pi.vps_container <> '' OR pi.healthcheck_id IS NOT NULL OR pi.production_url <> '')) AS app_count,
             ${omezeny ? sql`0` : sql`(SELECT COUNT(*)::int FROM recurring_invoices r WHERE r.project_id = p.id AND r.active)`} AS sablon_aktivnich
      FROM projects p
      JOIN crm_companies c ON c.id = p.company_id
      ${where}
      ORDER BY p.modified_at DESC, p.id DESC
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;
    const companies = omezeny ? [] : await sql`SELECT id, name FROM crm_companies ORDER BY name`;
    const [{ bez_projektu: sablonBezProjektu }] = omezeny
      ? [{ bez_projektu: 0 }]
      : await sql`SELECT COUNT(*)::int AS bez_projektu FROM recurring_invoices WHERE project_id IS NULL`;

    return reply.view('pages/projects/list.ejs', {
      pageTitle: 'Projekty', currentPath: '/projekty', user: request.user,
      projects, total: count, strany, companies, q, statusFilter, sablonBezProjektu, omezeny,
      PROJECT_TYPES, PROJECT_STATUSES,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/projekty/vytvorit', async (request, reply) => {
    const b = request.body || {};
    if (!b.company_id) return reply.redirect('/projekty');

    const [company] = await sql`SELECT name FROM crm_companies WHERE id = ${b.company_id}`;
    if (!company) return reply.redirect('/projekty');

    const id = generateId();
    await sql`
      INSERT INTO projects (id, company_id, name, status, start_date, created_by, modified_by)
      VALUES (${id}, ${b.company_id}, ${orez(b.name) || company.name}, ${PROJECT_STATUSES.includes(b.status) ? b.status : 'Aktivní'},
              ${jenDatum(b.start_date)}, ${request.user?.id || null}, ${request.user?.id || null})
    `;
    return reply.redirect(`/projekty/${id}`);
  });

  // ── Přehled šablon faktur ──────────────────────────────────────
  // Hlavní místo šablon je záložka Fakturace na projektu. Tady je souhrn
  // napříč projekty (pravidelný příjem) a šablony, které projekt ještě nemají
  // – vznikly v Účetnictví, než se šablony přestěhovaly.

  fastify.get('/projekty/sablony', async (request, reply) => {
    const vsechny = await sablony();
    const projekty = await sql`
      SELECT p.id, p.name, p.company_id, c.name AS company_name
        FROM projects p JOIN crm_companies c ON c.id = p.company_id
       ORDER BY c.name, p.name`;
    return reply.view('pages/projects/sablony.ejs', {
      pageTitle: 'Šablony faktur', currentPath: '/projekty', user: request.user,
      sablony: vsechny, projekty, mesicne: mesicnePoMenach(vsechny), popisFrekvence,
      prirazeno: request.query.prirazeno === '1',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/projekty/sablony/:sid/projekt', async (request, reply) => {
    const projekt = await nactiProjekt(orez(request.body?.project_id));
    if (!projekt) return reply.redirect('/projekty/sablony');
    await sql`
      UPDATE recurring_invoices
         SET project_id = ${projekt.id}, company_id = ${projekt.company_id},
             modified_by = ${request.user?.id || null}, modified_at = NOW()
       WHERE id = ${parseInt(request.params.sid, 10) || 0}`;
    return reply.redirect('/projekty/sablony?prirazeno=1');
  });

  // ── Detail šablony ─────────────────────────────────────────────

  const nactiSablonu = async (sid) => {
    const [t] = await sql`
      SELECT r.*, s.name AS series_name, p.name AS project_name, p.company_id AS project_company_id,
             c.name AS company_name
        FROM recurring_invoices r
        LEFT JOIN invoice_number_series s ON s.id = r.series_id
        LEFT JOIN projects p ON p.id = r.project_id
        LEFT JOIN crm_companies c ON c.id = COALESCE(p.company_id, r.company_id)
       WHERE r.id = ${parseInt(sid, 10) || 0}`;
    return t ?? null;
  };

  fastify.get('/projekty/sablony/:sid', async (request, reply) => {
    const sablona = await nactiSablonu(request.params.sid);
    if (!sablona) return reply.code(404).send('Šablona nenalezena');
    const [rady, faktury, podklady] = await Promise.all([
      radyFaktur(),
      sql`SELECT id, number, status, issue_date, due_date, total_amount, currency
            FROM accounting_invoices WHERE recurring_id = ${sablona.id}
           ORDER BY issue_date DESC, id DESC LIMIT 24`,
      nactiPodklady(sql, { projektId: sablona.project_id, firmaId: sablona.project_company_id ?? sablona.company_id }),
    ]);
    return reply.view('pages/projects/sablona-detail.ejs', {
      pageTitle: sablona.name, currentPath: '/projekty', user: request.user,
      sablona, castky: castkySablony(sablona.items), rady, faktury, FREKVENCE, MENY, popisFrekvence,
      // Kam faktura odejde – stejné pořadí jako generátor (src/recurring.js odberatel).
      prijemce: vyberFakturacniEmail({ sablona, ...podklady }),
      prijemceBezSablony: vyberFakturacniEmail(podklady),
      ZDROJE_FAKTURACNIHO_EMAILU, skrytaKopie: skrytaKopieFaktur(),
      chyba: CHYBY_PROJEKTU[request.query.error] ?? null,
      saved: request.query.saved === '1',
      rezimUprav: rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/projekty/sablony/:sid', async (request, reply) => {
    const sablona = await nactiSablonu(request.params.sid);
    if (!sablona) return reply.code(404).send('Šablona nenalezena');
    const d = sablonaZFormulare(request.body || {});
    if (d.chyba) return reply.redirect(`/projekty/sablony/${sablona.id}?upravit=1&error=${d.chyba}`);
    await sql`
      UPDATE recurring_invoices SET
        name = ${d.name}, series_id = ${d.series_id}, frequency = ${d.frequency},
        day_of_month = ${d.day_of_month}, due_days = ${d.due_days}, next_run_date = ${d.next_run_date},
        currency = ${d.currency}, client_email = ${d.client_email}, send_email = ${d.send_email},
        items = ${sql.json(d.items)},
        modified_by = ${request.user?.id || null}, modified_at = NOW()
      WHERE id = ${sablona.id}`;
    return reply.redirect(`/projekty/sablony/${sablona.id}?saved=1`);
  });

  fastify.post('/projekty/sablony/:sid/prepnout', async (request, reply) => {
    const sablona = await nactiSablonu(request.params.sid);
    if (!sablona) return reply.code(404).send('Šablona nenalezena');
    // Zapnutá šablona se starým termínem by hned vystavila fakturu za
    // uplynulé období – termín se posune na nejbližší budoucí.
    const dnes = prazskeDatum(new Date());
    const termin = jenDatum(sablona.next_run_date);
    const dalsi = !sablona.active && termin < dnes
      ? terminPoVystaveni(termin, sablona.frequency, sablona.day_of_month, dnes)
      : termin;
    await sql`
      UPDATE recurring_invoices SET active = NOT active, next_run_date = ${dalsi},
             modified_by = ${request.user?.id || null}, modified_at = NOW()
       WHERE id = ${sablona.id}`;
    return reply.redirect(bezpecnyNavrat(request.body?.returnTo, sablona.project_id ? `/projekty/${sablona.project_id}?tab=fakturace` : '/projekty/sablony'));
  });

  // Faktura hned, mimo plán: termín šablony se nemění.
  fastify.post('/projekty/sablony/:sid/vystavit', async (request, reply) => {
    const sablona = await nactiSablonu(request.params.sid);
    if (!sablona) return reply.code(404).send('Šablona nenalezena');
    try {
      const faktura = await vystavitZeSablony(sql, sablona, { userId: request.user?.id || null });
      return reply.redirect(`/ucetnictvi/vydane-faktury/${faktura.id}`);
    } catch (err) {
      request.log.error({ err, sablona: sablona.id }, 'Vystavení faktury ze šablony selhalo');
      return reply.redirect(`/projekty/sablony/${sablona.id}?error=sablona-vystaveni`);
    }
  });

  fastify.post('/projekty/sablony/:sid/smazat', async (request, reply) => {
    const sablona = await nactiSablonu(request.params.sid);
    if (!sablona) return reply.redirect('/projekty/sablony');
    await sql`DELETE FROM recurring_invoices WHERE id = ${sablona.id}`;
    return reply.redirect(sablona.project_id ? `/projekty/${sablona.project_id}?tab=fakturace` : '/projekty/sablony');
  });

  // ── Detail projektu ─────────────────────────────────────────────

  fastify.get('/projekty/:id', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    // Omezený na podprojekty (projekt mu pustil strážce, src/rozsah-eshopu.js)
    // vidí jen záložku Podprojekty se svými podprojekty a jejich doménami.
    // Přehled, fakturace, smlouvy, práce a interakce patří projektu celému.
    const omezeny = jeOmezeny(request.user);
    const zalozkyProjektu = omezeny ? ZALOZKY_PROJEKTU.filter(([k]) => k === 'podprojekty') : ZALOZKY_PROJEKTU;
    const tab = omezeny ? 'podprojekty' : zalozka(ZALOZKY_PROJEKTU, STARE_ZALOZKY[request.query.tab] ?? request.query.tab);
    const vps = stavVps();

    const [[firma], items, [pocty], healthcheckySeznam, shops] = await Promise.all([
      sql`SELECT * FROM crm_companies WHERE id = ${project.company_id}`,
      sql`SELECT * FROM project_items
           WHERE project_id = ${project.id} AND ${podprojektVRozsahu(sql, request.user, sql`id`)}
           ORDER BY created_at DESC, id`,
      sql`SELECT
            (SELECT COUNT(*)::int FROM accounting_invoices WHERE project_id = ${project.id} AND type IN ('issued', 'proforma')) AS faktur,
            (SELECT COUNT(*)::int FROM recurring_invoices WHERE project_id = ${project.id}) AS sablon,
            (SELECT COUNT(*)::int FROM tasks WHERE project_id = ${project.id} AND status <> 'done') AS ukolu,
            (SELECT COUNT(*)::int FROM crm_contracts WHERE project_id = ${project.id}) AS smluv,
            (SELECT COUNT(*)::int FROM crm_interactions
               WHERE company_id = ${project.company_id} AND (project_id = ${project.id} OR project_id IS NULL)) AS interakci`,
      sql`SELECT id, name FROM healthchecks ORDER BY name`,
      sql`SELECT id, name FROM shops ORDER BY name`,
    ]);
    const aplikace = await aplikaceProjektu(sql, items, vps);
    const stavPodprojektu = new Map(aplikace.map(a => [a.item.id, a.stav]));

    const contacts = omezeny ? [] : await sql`
      SELECT id, first_name, last_name, email, phone, title FROM crm_contacts
       WHERE company_id = ${project.company_id} ORDER BY last_name, first_name, id`;
    // Kontakt mohl přejít k jiné firmě (POST /crm/kontakty/:id mění company_id).
    // Výběr ho musí nabídnout se jménem, jinak by ukazoval interní ID.
    if (!omezeny && project.primary_contact_id && !contacts.some(c => c.id === project.primary_contact_id)) {
      const [cizi] = await sql`SELECT id, first_name, last_name, email, phone, title FROM crm_contacts WHERE id = ${project.primary_contact_id}`;
      if (cizi) contacts.push({ ...cizi, last_name: `${cizi.last_name || ''} (jiná firma)`.trim() });
    }
    const kontakt = contacts.find(c => c.id === project.primary_contact_id) ?? null;

    const dnes = prazskeDatum(new Date());
    const data = {
      finance: null, sablony: [], mesicne: {}, rady: [], faktury: [], fakturyFirmy: [], fakturyFirmyCelkem: 0,
      strany: null, hodiny: null, ukoly: [], mesice: [], lide: [], uzivatele: [], osa: [], krok: null,
      smlouvy: [], smlouvyFirmy: [], ziskovost: null, ziskovostCelkem: null, naklady: [], prijateKPrirazeni: [],
      domeny: [], nasazeni: new Map(), tym: [], kontaktTym: null,
    };
    const [odpovedny] = !omezeny && (project.owner_id || project.created_by)
      ? await sql`SELECT id, first_name, last_name, email FROM users WHERE id = ${project.owner_id || project.created_by}`
      : [null];
    const zakladHodin = sql`
      FROM time_entries e JOIN tasks t ON t.id = e.task_id
     WHERE t.project_id = ${project.id} AND e.ended_at IS NOT NULL`;
    const tentoMesic = sql`e.started_at >= (date_trunc('month', NOW() AT TIME ZONE 'Europe/Prague') AT TIME ZONE 'Europe/Prague')`;

    if (tab === 'prehled') {
      const [finance, seznam, [hodiny], krok, osa, smlouvy] = await Promise.all([
        financeProjektu(project.id),
        sablony({ projektId: project.id }),
        sql`SELECT COALESCE(SUM(e.duration_seconds), 0)::int AS sekund,
                   COALESCE(SUM(e.duration_seconds) FILTER (WHERE e.billable AND t.billable), 0)::int AS fakturovatelnych
              ${zakladHodin} AND ${tentoMesic}`,
        dalsiKrok(sql, { firmaId: project.company_id, projektId: project.id }),
        casovaOsa(sql, { firmaId: project.company_id, projektId: project.id, limit: 4 }),
        // Smlouvy projektu první, pak smlouvy firmy bez projektu.
        sql`SELECT * FROM crm_contracts
             WHERE project_id = ${project.id} OR (company_id = ${project.company_id} AND project_id IS NULL)
             ORDER BY project_id IS NULL, status = 'Aktivní' DESC, end_date NULLS LAST, created_at DESC LIMIT 5`,
      ]);
      const [ziskovost, tym] = await Promise.all([
        ziskovostProjektu(sql, project.id, letos(dnes)),
        // Lidé & Kultura → Tým: aktivní pro odpovědnou i kontaktní osobu, k tomu
        // už vybraný kontakt, i když mezitím skončil (výběr ho nesmí ztratit).
        sql`SELECT id, public_id, first_name, last_name, email, phone, position, is_active FROM users
             WHERE is_active = TRUE OR id = ${project.primary_contact_user_id ?? null}
             ORDER BY first_name, last_name, id`,
      ]);
      Object.assign(data, {
        tym, kontaktTym: tym.find(u => u.id === project.primary_contact_user_id) ?? null,
        uzivatele: tym.filter(u => u.is_active),
        finance, sablony: seznam, mesicne: mesicnePoMenach(seznam), hodiny, krok, osa, ziskovost,
        smlouvy: smlouvy.map(c => ({ ...c, stav: stavSmlouvy(c, dnes) })),
      });
    } else if (tab === 'fakturace') {
      const cesta = `/projekty/${project.id}`;
      const strany = strankovani({ cesta, query: request.query, celkem: pocty.faktur, pevne: { tab } });
      const [finance, seznam, rady, faktury, fakturyFirmy, [{ n }]] = await Promise.all([
        financeProjektu(project.id),
        sablony({ projektId: project.id }),
        radyFaktur(),
        sql`SELECT f.id, f.type, f.number, f.status, f.issue_date, f.due_date, f.total_amount, f.currency, f.source, f.gdrive_file_id, f.recurring_id
              FROM accounting_invoices f WHERE f.project_id = ${project.id} AND f.type IN ('issued', 'proforma')
             ORDER BY f.issue_date DESC, f.id DESC
             LIMIT ${strany.naStranku} OFFSET ${strany.offset}`,
        sql`SELECT id, type, number, status, issue_date, total_amount, currency
              FROM accounting_invoices
             WHERE crm_company_id = ${project.company_id} AND project_id IS NULL
               AND type IN ('issued', 'proforma') AND order_id IS NULL
             ORDER BY issue_date DESC, id DESC LIMIT 20`,
        sql`SELECT COUNT(*)::int AS n FROM accounting_invoices
             WHERE crm_company_id = ${project.company_id} AND project_id IS NULL
               AND type IN ('issued', 'proforma') AND order_id IS NULL`,
      ]);
      const [ziskovost, ziskovostCelkem, naklady, prijateKPrirazeni] = await Promise.all([
        ziskovostProjektu(sql, project.id, letos(dnes)),
        ziskovostProjektu(sql, project.id),
        sql`SELECT id, number, internal_number, supplier, issue_date, amount, total_amount, currency, status
              FROM accounting_invoices WHERE project_id = ${project.id} AND type = 'received'
             ORDER BY issue_date DESC, id DESC LIMIT 100`,
        // Nabídka pro přiřazení nákladu: přijaté faktury posledního roku bez projektu.
        sql`SELECT id, number, internal_number, supplier, issue_date, total_amount, currency
              FROM accounting_invoices
             WHERE type = 'received' AND project_id IS NULL AND issue_date >= ${dnes}::date - 365
             ORDER BY issue_date DESC, id DESC LIMIT 150`,
      ]);
      Object.assign(data, {
        finance, sablony: seznam, mesicne: mesicnePoMenach(seznam), rady, faktury, strany, fakturyFirmy, fakturyFirmyCelkem: n,
        ziskovost, ziskovostCelkem, naklady, prijateKPrirazeni,
      });
    } else if (tab === 'smlouvy') {
      const [smlouvy, smlouvyFirmy] = await Promise.all([
        sql`SELECT c.*, k.first_name AS kontakt_jmeno, k.last_name AS kontakt_prijmeni
              FROM crm_contracts c LEFT JOIN crm_contacts k ON k.id = c.contact_id
             WHERE c.project_id = ${project.id}
             ORDER BY c.status = 'Aktivní' DESC, c.end_date NULLS LAST, c.created_at DESC`,
        sql`SELECT id, title, type, status, end_date FROM crm_contracts
             WHERE company_id = ${project.company_id} AND project_id IS NULL ORDER BY created_at DESC`,
      ]);
      // Skutečná dostupnost aplikací za 7 dní vedle garantované v SLA.
      const uptime = aplikace.map(a => a.health?.uptime_7d).filter(v => v !== null && v !== undefined);
      Object.assign(data, {
        smlouvy: smlouvy.map(c => ({ ...c, stav: stavSmlouvy(c, dnes) })), smlouvyFirmy,
        uptime7d: uptime.length ? Math.min(...uptime.map(Number)) : null,
      });
    } else if (tab === 'podprojekty') {
      const hosts = items.flatMap(i => [hostitel(i.production_url), hostitel(i.staging_url)]).filter(Boolean);
      const [vsechnyDomeny, nasazeni] = await Promise.all([
        domenyProjektu(sql, project.id, hosts),
        nasazeniPodprojektu(sql, aplikace.map(a => a.item), 5),
      ]);
      // Omezený jen domény adres svých podprojektů, ne všechny domény klienta.
      const domeny = omezeny ? vsechnyDomeny.filter(d => hosts.some(h => hostPodDomenou(h, d.name))) : vsechnyDomeny;
      Object.assign(data, { domeny: domeny.map(d => ({ ...d, stav: stavDomeny(d, dnes) })), nasazeni });
    } else if (tab === 'prace') {
      const [[hodiny], ukoly, mesice, lide, uzivatele] = await Promise.all([
        sql`SELECT COALESCE(SUM(e.duration_seconds), 0)::int AS sekund,
                   COALESCE(SUM(e.duration_seconds) FILTER (WHERE e.billable AND t.billable), 0)::int AS fakturovatelnych,
                   COALESCE(SUM(e.duration_seconds) FILTER (WHERE ${tentoMesic}), 0)::int AS mesic
              ${zakladHodin}`,
        sql`SELECT t.id, t.code, t.summary, t.status, t.due_date, t.billable,
                   u.first_name, u.last_name, pi.name AS podprojekt,
                   COALESCE((SELECT SUM(duration_seconds) FROM time_entries e WHERE e.task_id = t.id), 0)::int AS sekund
              FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id
              LEFT JOIN project_items pi ON pi.id = t.project_item_id
             WHERE t.project_id = ${project.id}
             ORDER BY t.status = 'done', COALESCE(t.due_date, '9999-12-31'), t.seq DESC NULLS LAST, t.created_at DESC
             LIMIT 100`,
        sql`SELECT to_char(date_trunc('month', e.started_at AT TIME ZONE 'Europe/Prague'), 'YYYY-MM') AS mesic,
                   SUM(e.duration_seconds)::int AS sekund,
                   COALESCE(SUM(e.duration_seconds) FILTER (WHERE e.billable AND t.billable), 0)::int AS fakturovatelnych
              ${zakladHodin} AND e.started_at > NOW() - INTERVAL '12 months'
             GROUP BY 1 ORDER BY 1 DESC`,
        sql`SELECT u.first_name, u.last_name, SUM(e.duration_seconds)::int AS sekund
              FROM time_entries e JOIN tasks t ON t.id = e.task_id JOIN users u ON u.id = e.user_id
             WHERE t.project_id = ${project.id} AND e.ended_at IS NOT NULL AND ${tentoMesic}
             GROUP BY u.id, u.first_name, u.last_name ORDER BY sekund DESC`,
        sql`SELECT id, first_name, last_name FROM users WHERE is_active = TRUE ORDER BY first_name, last_name, id`,
      ]);
      Object.assign(data, { hodiny, ukoly, mesice, lide, uzivatele });
    } else if (tab === 'interakce') {
      const [osa, krok] = await Promise.all([
        casovaOsa(sql, { firmaId: project.company_id, projektId: project.id, limit: 100 }),
        dalsiKrok(sql, { firmaId: project.company_id, projektId: project.id }),
      ]);
      Object.assign(data, { osa, krok });
    }

    return reply.view('pages/projects/detail.ejs', {
      pageTitle: project.name, currentPath: '/projekty', user: request.user,
      project, firma: firma ?? {}, kontakt, contacts, items, healthchecks: healthcheckySeznam, shops,
      // Fakturační e-mail: co platí teď a co by platilo bez vlastní adresy projektu.
      fakturacni: vyberFakturacniEmail({ projekt: project, firma, kontakt }),
      fakturacniBezProjektu: vyberFakturacniEmail({ firma, kontakt }),
      ZDROJE_FAKTURACNIHO_EMAILU,
      aplikace, stavPodprojektu, souhrn: souhrnAplikaci(aplikace), vps, ...data,
      kontejnery: vps.docker?.containers ?? [],
      PROJECT_TYPES, PROJECT_STATUSES, ITEM_STATUSES, MENY, FREKVENCE, TASK_STAVY, DRUHY_INTERAKCI,
      popisFrekvence, popisDruhu, hodinyMinuty, procenta, adresaFirmy,
      odpovedny: odpovedny ?? null, dnes, STAVY_SMLUV, TYPY_SMLUV, POPIS_STAVU, TON_STAVU,
      wedos: wedosNastaven(), coolifyApi: coolifyApiNastaveno(),
      tab, omezeny,
      zalozky: zalozkyProjektu.map(([klic, popisek]) => ({
        klic, popisek,
        pocet: { podprojekty: items.length, fakturace: pocty.faktur, smlouvy: pocty.smluv, prace: pocty.ukolu, interakce: pocty.interakci }[klic],
      })),
      pocty,
      chyba: CHYBY_PROJEKTU[request.query.error] ?? null,
      saved: request.query.saved === '1',
      rezimUprav: rezimUprav(request.query),
      isAdmin: Boolean(request.user?.is_admin),
    }, { layout: 'layouts/base.ejs' });
  });

  // Základní informace, brand a poznámky (záložka Přehled). Fakturace má
  // vlastní formulář a routu níž – kdyby ji přepisoval i tenhle UPDATE,
  // musel by Přehled nosit fakturační pole schovaná a každé vypadlé by
  // uložení vynulovalo.
  fastify.post('/projekty/:id', async (request, reply) => {
    const b = request.body || {};
    // Kontaktní osoba: id kontaktu firmy z CRM, nebo „tym:<id>“ pro člena
    // týmu (Lidé & Kultura → Tým). Sloupce se vylučují (migrace 057).
    const kontakt = String(b.primary_contact_id ?? '').trim();
    const zTymu = /^tym:(\d{1,9})$/.exec(kontakt);
    const [clenTymu] = zTymu ? await sql`SELECT id FROM users WHERE id = ${parseInt(zTymu[1], 10)}` : [];
    await sql`
      UPDATE projects SET
        name                        = ${orez(b.name)},
        status                      = ${orez(b.status) || 'Aktivní'},
        primary_contact_id          = ${zTymu ? null : kontakt || null},
        primary_contact_user_id     = ${clenTymu?.id ?? null},
        ${b.owner_id !== undefined ? sql`owner_id = ${parseInt(b.owner_id, 10) || null},` : sql``}
        start_date                  = ${jenDatum(b.start_date)},
        brand_primary_color         = ${orez(b.brand_primary_color)},
        brand_secondary_color       = ${orez(b.brand_secondary_color)},
        brand_fonts                 = ${orez(b.brand_fonts)},
        brand_assets_url            = ${orez(b.brand_assets_url)},
        brand_notes                 = ${orez(b.brand_notes)},
        notes                       = ${orez(b.notes)},
        modified_by                 = ${request.user?.id || null},
        modified_at                 = NOW()
      WHERE id = ${request.params.id}
    `;
    return reply.redirect(`/projekty/${request.params.id}?tab=${zalozka(ZALOZKY_PROJEKTU, b.tab)}&saved=1`);
  });

  fastify.post('/projekty/:id/fakturace', async (request, reply) => {
    const b = request.body || {};
    const sazba = parseFloat(String(b.billing_hourly_rate ?? '').replace(',', '.'));
    // Fakturační e-mail projektu (migrace 059): jedna nebo víc adres oddělených čárkou, prázdné = podle firmy.
    const { email, chyba: spatnyEmail } = fakturacniEmailZFormulare(b.billing_email);
    if (spatnyEmail) {
      return reply.redirect(`/projekty/${request.params.id}?tab=fakturace&upravit=1&error=fakturacni-email`);
    }
    await sql`
      UPDATE projects SET
        billing_payment_terms_days  = ${b.billing_payment_terms_days ? cislo(b.billing_payment_terms_days, { min: 0, max: 365, vychozi: null }) : null},
        billing_currency            = ${orez(b.billing_currency) || 'CZK'},
        billing_hourly_rate         = ${Number.isFinite(sazba) ? sazba : null},
        billing_notes               = ${orez(b.billing_notes)},
        ${b.billing_email !== undefined ? sql`billing_email = ${email}` : sql`billing_email = billing_email`},
        modified_by                 = ${request.user?.id || null},
        modified_at                 = NOW()
      WHERE id = ${request.params.id}
    `;
    return reply.redirect(`/projekty/${request.params.id}?tab=fakturace&saved=1`);
  });

  fastify.post('/projekty/:id/smazat', async (request, reply) => {
    await sql`DELETE FROM projects WHERE id = ${request.params.id}`;
    return reply.redirect('/projekty');
  });

  // ── Šablony faktur projektu ───────────────────────────────────

  fastify.post('/projekty/:id/sablony/vytvorit', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    const d = sablonaZFormulare(request.body || {});
    if (d.chyba) return reply.redirect(`/projekty/${project.id}?tab=fakturace&error=${d.chyba}`);
    // Údaje firmy se do šablony opisují jen jako záloha: vystavení je bere
    // z CRM (src/recurring.js), dokud firma existuje.
    const [firma] = await sql`SELECT * FROM crm_companies WHERE id = ${project.company_id}`;
    const [{ id }] = await sql`
      INSERT INTO recurring_invoices
        (name, series_id, project_id, company_id, client_name, client_ico, client_dic, client_address, client_email,
         items, frequency, day_of_month, due_days, next_run_date, currency, active, send_email, created_by, modified_by)
      VALUES (
        ${d.name}, ${d.series_id}, ${project.id}, ${project.company_id},
        ${firma?.name || ''}, ${firma?.ico || ''}, ${firma?.dic || ''}, ${firma ? adresaFirmy(firma) : ''}, ${d.client_email},
        ${sql.json(d.items)}, ${d.frequency}, ${d.day_of_month}, ${d.due_days}, ${d.next_run_date}, ${d.currency},
        TRUE, ${d.send_email}, ${request.user?.id || null}, ${request.user?.id || null}
      ) RETURNING id`;
    return reply.redirect(`/projekty/sablony/${id}`);
  });

  // ── Faktury firmy bez projektu → projekt ──────────────────────

  fastify.post('/projekty/:id/faktury/:fid/priradit', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    await sql`
      UPDATE accounting_invoices SET project_id = ${project.id}, modified_at = NOW()
       WHERE id = ${request.params.fid} AND crm_company_id = ${project.company_id} AND project_id IS NULL`;
    return reply.redirect(`/projekty/${project.id}?tab=fakturace`);
  });

  fastify.post('/projekty/:id/faktury/:fid/odebrat', async (request, reply) => {
    await sql`
      UPDATE accounting_invoices SET project_id = NULL, modified_at = NOW()
       WHERE id = ${request.params.fid} AND project_id = ${request.params.id} AND type IN ('issued', 'proforma')`;
    return reply.redirect(`/projekty/${request.params.id}?tab=fakturace`);
  });

  // ── Interakce s klientem ──────────────────────────────────────

  fastify.post('/projekty/:id/interakce', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    const data = interakceZFormulare(request.body || {});
    if (data.chyba) return reply.redirect(`/projekty/${project.id}?tab=interakce&error=interakce-${data.chyba}`);
    if (data.contactId) {
      const [k] = await sql`SELECT id FROM crm_contacts WHERE id = ${data.contactId}`;
      if (!k) data.contactId = null;
    }
    await zapsatInterakci(sql, { companyId: project.company_id, projectId: project.id, data, userId: request.user?.id || null });
    return reply.redirect(`/projekty/${project.id}?tab=interakce&saved=1`);
  });

  fastify.post('/projekty/:id/interakce/:iid/splneno', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    await splnitKrok(sql, { id: request.params.iid, firmaId: project.company_id });
    return reply.redirect(bezpecnyNavrat(request.body?.returnTo, `/projekty/${project.id}?tab=interakce`));
  });

  fastify.post('/projekty/:id/interakce/:iid/smazat', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    await smazatInterakci(sql, { id: request.params.iid, firmaId: project.company_id });
    return reply.redirect(`/projekty/${project.id}?tab=interakce`);
  });

  // ── Náklady projektu: přijaté faktury ────────────────────────
  // Přiřadit jde i z detailu přijaté faktury (pole Projekt v úpravách).

  fastify.post('/projekty/:id/naklady/priradit', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    const fid = orez(request.body?.invoice_id);
    if (fid) {
      await sql`UPDATE accounting_invoices SET project_id = ${project.id}, modified_at = NOW()
                 WHERE id = ${fid} AND type = 'received' AND project_id IS NULL`;
    }
    return reply.redirect(`/projekty/${project.id}?tab=fakturace`);
  });

  fastify.post('/projekty/:id/naklady/:fid/odebrat', async (request, reply) => {
    await sql`UPDATE accounting_invoices SET project_id = NULL, modified_at = NOW()
               WHERE id = ${request.params.fid} AND project_id = ${request.params.id} AND type = 'received'`;
    return reply.redirect(`/projekty/${request.params.id}?tab=fakturace`);
  });

  // ── Smlouvy projektu ──────────────────────────────────────────
  // Detail a úpravy smlouvy jsou v CRM (/crm/smlouvy/:id), tady se zakládají
  // a přiřazují smlouvy firmy k projektu.

  fastify.post('/projekty/:id/smlouvy/vytvorit', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    const d = smlouvaZFormulare(request.body || {});
    if (!d.title) return reply.redirect(`/projekty/${project.id}?tab=smlouvy&error=smlouva-nazev`);
    const id = generateId();
    await sql`
      INSERT INTO crm_contracts ${sql({
        id, company_id: project.company_id, project_id: project.id, ...d,
        created_by: request.user?.id || null, modified_by: request.user?.id || null,
      })}`;
    return reply.redirect(`/crm/smlouvy/${id}`);
  });

  fastify.post('/projekty/:id/smlouvy/:cid/priradit', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    await sql`UPDATE crm_contracts SET project_id = ${project.id}, modified_at = NOW()
               WHERE id = ${request.params.cid} AND company_id = ${project.company_id} AND project_id IS NULL`;
    return reply.redirect(`/projekty/${project.id}?tab=smlouvy`);
  });

  // ── Domény projektu ───────────────────────────────────────────
  // Ručně přidaná doména (jiný registrátor než WEDOS, nebo než proběhne
  // synchronizace). Existující doména bez projektu se jen přiřadí.

  fastify.post('/projekty/:id/domeny/pridat', async (request, reply) => {
    const project = await nactiProjekt(request.params.id);
    if (!project) return reply.code(404).send('Projekt nenalezen');
    const nazev = nazevDomeny(request.body?.name);
    if (!nazev) return reply.redirect(`/projekty/${project.id}?tab=podprojekty&error=domena-nazev`);
    const [d] = await sql`
      INSERT INTO domains (name, project_id, expires_on, notes)
      VALUES (${nazev}, ${project.id}, ${jenDatum(request.body?.expires_on)}, ${orez(request.body?.notes)})
      ON CONFLICT (name) DO UPDATE SET
        project_id = COALESCE(domains.project_id, EXCLUDED.project_id),
        expires_on = COALESCE(EXCLUDED.expires_on, domains.expires_on),
        modified_at = NOW()
      RETURNING project_id`;
    if (d.project_id !== project.id) return reply.redirect(`/projekty/${project.id}?tab=podprojekty&error=domena-obsazena`);
    return reply.redirect(`/projekty/${project.id}?tab=podprojekty`);
  });

  // ── Podprojekty ──────────────────────────────────────────────

  fastify.post('/projekty/:id/podprojekty/vytvorit', async (request, reply) => {
    const b = request.body || {};
    if (!b.type || !PROJECT_TYPES[b.type]) return reply.redirect(`/projekty/${request.params.id}?tab=podprojekty`);

    const id = generateId();
    await sql`
      INSERT INTO project_items (id, project_id, type, name, status, description, hosting_provider,
                                  production_url, staging_url, repo_url, tech_stack, vps_container,
                                  shop_id, healthcheck_id, go_live_date, notes, created_by, modified_by)
      VALUES (${id}, ${request.params.id}, ${b.type}, ${orez(b.name) || PROJECT_TYPES[b.type].label},
              ${ITEM_STATUSES.includes(b.status) ? b.status : 'V přípravě'}, ${orez(b.description)}, ${orez(b.hosting_provider)},
              ${orez(b.production_url)}, ${orez(b.staging_url)}, ${orez(b.repo_url)},
              ${orez(b.tech_stack)}, ${orez(b.vps_container)},
              ${b.shop_id || null}, ${b.healthcheck_id ? parseInt(b.healthcheck_id, 10) : null},
              ${jenDatum(b.go_live_date)}, ${orez(b.notes)},
              ${request.user?.id || null}, ${request.user?.id || null})
    `;
    return reply.redirect(`/projekty/podprojekty/${id}`);
  });

  fastify.get('/projekty/podprojekty/:id', async (request, reply) => {
    const [item] = await sql`
      SELECT pi.*, p.name AS project_name, p.company_id, c.name AS company_name
      FROM project_items pi
      JOIN projects p ON p.id = pi.project_id
      JOIN crm_companies c ON c.id = p.company_id
      WHERE pi.id = ${request.params.id}
    `;
    if (!item) return reply.code(404).send('Podprojekt nenalezen');

    const vps = stavVps();
    const health = item.healthcheck_id ? (await healthchecky(sql, [item.healthcheck_id])).get(Number(item.healthcheck_id)) ?? null : null;
    const kontejner = najdiKontejner(vps.docker?.containers, item.vps_container);
    const ssl = sslAplikace(health, vps, item.production_url);

    let shop = null;
    if (item.shop_id) {
      const [s] = await sql`SELECT id, name, url, active FROM shops WHERE id = ${item.shop_id}`;
      shop = s || null;
    }

    // Omezený (podprojekt mu pustil strážce) ho jen prohlíží. Kdo smí na
    // Přístupy, vidí, kdo z omezených lidí podprojekt má.
    const omezeny = jeOmezeny(request.user);
    const [healthchecks, shops, ukoly, uzivatele] = await Promise.all([
      sql`SELECT id, name FROM healthchecks ORDER BY name`,
      sql`SELECT id, name FROM shops ORDER BY name`,
      // Úkoly podprojektu (tasks.project_item_id), pořadí jako seznam Úkolů.
      sql`SELECT t.id, t.code, t.summary, t.status, t.due_date, t.priority_label,
                 u.first_name, u.last_name,
                 COALESCE((SELECT SUM(duration_seconds) FROM time_entries e WHERE e.task_id = t.id), 0)::int AS sekund
            FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id
           WHERE t.project_item_id = ${item.id}
           ORDER BY t.status = 'done', COALESCE(t.due_date, '9999-12-31'), t.seq NULLS LAST, t.created_at, t.id`,
      omezeny ? [] : sql`SELECT id, first_name, last_name FROM users WHERE is_active = TRUE ORDER BY first_name, last_name, id`,
    ]);

    const nasazeni = (await nasazeniPodprojektu(sql, [item], 20)).get(item.id) ?? [];
    const smiPristupy = request.user.can('lide.pristupy');
    const lideSPristupem = smiPristupy ? await omezeniSPodprojektem(sql, item.id) : [];

    return reply.view('pages/projects/item-detail.ejs', {
      pageTitle: item.name, currentPath: '/projekty', user: request.user,
      item, health, shop, healthchecks, shops, kontejner, ssl, vps, omezeny, smiPristupy, lideSPristupem,
      nasazeni, POPIS_STAVU, TON_STAVU, coolifyApi: coolifyApiNastaveno(),
      ukoly, uzivatele, TASK_STAVY, hodinyMinuty,
      stav: stavAplikace({ item, kontejner, health, ssl, vps }), procenta,
      kontejnery: vps.docker?.containers ?? [],
      PROJECT_TYPES, ITEM_STATUSES,
      chyba: CHYBY_PROJEKTU[request.query.error] ?? null,
      saved: request.query.saved === '1',
      rezimUprav: rezimUprav(request.query),
      isAdmin: Boolean(request.user?.is_admin),
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/projekty/podprojekty/:id', async (request, reply) => {
    const b = request.body || {};
    await sql`
      UPDATE project_items SET
        name              = ${orez(b.name)},
        status            = ${orez(b.status) || 'V přípravě'},
        description       = ${orez(b.description)},
        hosting_provider  = ${orez(b.hosting_provider)},
        production_url    = ${orez(b.production_url)},
        staging_url       = ${orez(b.staging_url)},
        repo_url          = ${orez(b.repo_url)},
        tech_stack        = ${orez(b.tech_stack)},
        vps_container     = ${orez(b.vps_container)},
        shop_id           = ${b.shop_id || null},
        healthcheck_id    = ${b.healthcheck_id ? parseInt(b.healthcheck_id, 10) : null},
        go_live_date      = ${jenDatum(b.go_live_date)},
        notes             = ${orez(b.notes)},
        modified_by       = ${request.user?.id || null},
        modified_at       = NOW()
      WHERE id = ${request.params.id}
    `;
    return reply.redirect(`/projekty/podprojekty/${request.params.id}?saved=1`);
  });

  // Healthcheck z produkční URL jedním kliknutím. Zakládat healthchecky smí
  // jen administrátor (jako v Monitoringu, src/routes/monitoring.js).
  fastify.post('/projekty/podprojekty/:id/healthcheck', async (request, reply) => {
    const [item] = await sql`
      SELECT pi.*, p.name AS project_name FROM project_items pi JOIN projects p ON p.id = pi.project_id
       WHERE pi.id = ${request.params.id}`;
    if (!item) return reply.code(404).send('Podprojekt nenalezen');
    const zpet = bezpecnyNavrat(request.body?.returnTo, `/projekty/podprojekty/${item.id}`);
    const sChybou = (kod) => `${zpet}${zpet.includes('?') ? '&' : '?'}error=${kod}`;
    if (!request.user?.is_admin) return reply.redirect(sChybou('healthcheck-admin'));
    const url = orez(item.production_url);
    if (!/^https?:\/\/\S+$/i.test(url)) return reply.redirect(sChybou('healthcheck-url'));
    if (!item.healthcheck_id) {
      await sql.begin(async tx => {
        const [h] = await tx`
          INSERT INTO healthchecks (name, url, interval_s, shop_id)
          VALUES (${`${item.project_name} – ${item.name}`}, ${url}, 300, ${item.shop_id || null}) RETURNING id`;
        await tx`UPDATE project_items SET healthcheck_id = ${h.id}, modified_by = ${request.user.id}, modified_at = NOW() WHERE id = ${item.id}`;
      });
    }
    return reply.redirect(zpet);
  });

  // Historie nasazení z API Coolify (jinak chodí jen z webhooku, od jeho zapnutí).
  fastify.post('/projekty/podprojekty/:id/nasazeni', async (request, reply) => {
    const [item] = await sql`SELECT id, vps_container FROM project_items WHERE id = ${request.params.id}`;
    if (!item) return reply.code(404).send('Podprojekt nenalezen');
    const uuid = orez(item.vps_container);
    if (!uuid) return reply.redirect(`/projekty/podprojekty/${item.id}?error=coolify-kontejner`);
    try {
      await stahnoutHistorii(sql, uuid);
    } catch (err) {
      request.log.warn({ err, item: item.id }, 'Historie nasazení z Coolify se nestáhla');
      return reply.redirect(`/projekty/podprojekty/${item.id}?error=coolify-api`);
    }
    return reply.redirect(`/projekty/podprojekty/${item.id}?saved=1`);
  });

  fastify.post('/projekty/podprojekty/:id/smazat', async (request, reply) => {
    const [i] = await sql`SELECT project_id FROM project_items WHERE id = ${request.params.id}`;
    await sql`DELETE FROM project_items WHERE id = ${request.params.id}`;
    return reply.redirect(i ? `/projekty/${i.project_id}?tab=podprojekty` : '/projekty');
  });
}
