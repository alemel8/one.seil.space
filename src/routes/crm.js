import { getDb, generateId } from '../db.js';
import { rezimUprav } from '../upravy.js';
import { parametr, strankovani } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import { escapujLike } from '../hledani.js';
import { bezpecnyNavrat } from '../navrat.js';
import { DRUHY_INTERAKCI, casovaOsa, dalsiKrok, interakceZFormulare, popisDruhu, smazatInterakci, splnitKrok, zapsatInterakci } from '../interakce.js';
import { STAVY_SMLUV, TYPY_SMLUV, smlouvaZFormulare, stavSmlouvy, vypovedDo } from '../smlouvy.js';
import { prazskeDatum } from '../prazsky-cas.js';
import { nactiFirmu, normalizujIco, statusChyby } from '../ares.js';
import { isAllowed } from '../access.js';
import { POPISKY_POLI, pocetKandidatu, spustitDoplneni, stavDoplneni } from '../ares-doplneni.js';
import { fakturacniEmailZFormulare } from '../fakturacni-email.js';
import { sparujFaktury } from '../parovani-faktur.js';
import { fakturySJinymDic, prepisDic, propisUdaje } from '../udaje-dodavatele.js';
import { dicNaDoklad } from '../staty.js';
import { STAVY_POPTAVEK, rozsahPoptavek } from '../poptavky.js';
import { posledniZalohova } from '../expedice.js';
import { stavPrehleduSql } from '../stav-prehledu.js';
import { DOVEDNOSTI, PRAVO_PLETARKY, STAVY_PLETAREK, pletarkaKontaktu } from '../pletarky.js';
import { eshopyKontaktu, registraceVEshopu, stavUctu, uctyKontaktu } from '../ucty-eshopu.js';
import { zrusenaOdmenaSql } from '../doklad-odmeny.js';
import { firmaVRozsahu, jeOmezeny, kontaktVRozsahu, vRozsahu, vidiEshop } from '../rozsah-eshopu.js';

const ZALOZKY_FIRMY = [
  ['zakladni', 'Základní informace'],
  ['projekty', 'Projekty'],
  ['interakce', 'Interakce'],
  ['kontakty', 'Kontakty'],
  ['poptavky', 'Přijaté poptávky'],
  ['objednavky', 'Objednávky'],
  ['faktury', 'Faktury'],
  ['smlouvy', 'Smlouvy'],
  ['poznamky', 'Poznámky'],
];

const ZALOZKY_KONTAKTU = [
  ['prehled', 'Přehled'],
  ['pletarka', 'Pletařka'],
  ['poptavky', 'Přijaté poptávky'],
  ['objednavky', 'Objednávky'],
  ['faktury', 'Faktury'],
];

// Záložka Přijaté poptávky jen s právem k Účetnictví → Poptávky → Přijaté
// poptávky: jsou v nich osobní údaje z formulářů webu, které CRM jinak nevidí.
// Záložka Pletařka jen s právem CRM → Pletařky a jen u kontaktu, který profil
// pletařky má (`maPletarku`). Bez nich záložka není a ?tab= otevře výchozí.
// Omezený na e-shopy (src/rozsah-eshopu.js) nevidí záložky bez dat e-shopů:
// projekty, interakce (časová osa skládá doklady všech e-shopů) a smlouvy SEILu.
const BEZ_ESHOPU = ['projekty', 'interakce', 'smlouvy'];
const zalozkyProUzivatele = (zalozky, user, { maPletarku = false } = {}) => zalozky.filter(([klic]) =>
  (klic !== 'poptavky' || user.can('ucetnictvi.poptavky'))
  && (klic !== 'pletarka' || (maPletarku && user.can(PRAVO_PLETARKY)))
  && !(jeOmezeny(user) && BEZ_ESHOPU.includes(klic)));
const POPISKY_STAVU_POPTAVEK = new Map(STAVY_POPTAVEK);
const POPISKY_DOVEDNOSTI = new Map(DOVEDNOSTI);
const POPISKY_STAVU_PLETARKY = new Map(STAVY_PLETAREK);

// Hlášky detailu firmy podle ?error= (adresa nese jen kód, text je tady).
const CHYBY_DETAILU = {
  __proto__: null,
  'interakce-prazdna': 'Vyplňte předmět nebo popis interakce.',
  'ico-existuje': 'Firma s tímto IČO už v CRM je, tady ji máte. Druhou jsem nezakládal.',
  'fakturacni-email': 'Fakturační e-mail musí být platná adresa, např. fakturace@firma.cz; víc adres oddělte čárkou. Nic se neuložilo.',
};

// Hlášky seznamu firem po nepovedeném založení (POST /crm/firmy/vytvorit).
const CHYBY_SEZNAMU = {
  __proto__: null,
  'ico-neplatne': 'IČO nemá platnou kontrolní číslici, firma se nezaložila. Zkontrolujte, jestli v něm není překlep.',
  'ares-nenalezeno': 'Firmu s tímto IČO se z ARES nepodařilo načíst a název nebyl vyplněný, takže se nezaložila. Vyplňte název, nebo to zkuste znovu.',
  nazev: 'Vyplňte název firmy, nebo IČO, podle kterého se údaje načtou z ARES.',
};

/** Přepsat DIČ na přijatých fakturách firmy: chce právo k nim a omezený na e-shopy nesmí, faktury jsou všech e-shopů. */
const smiPrepsatDic = (user) => user.can('ucetnictvi.prijate-faktury') && !jeOmezeny(user);

/** Záložky s počtem řádků v odznaku; záložka bez počtu odznak nemá. */
const sPocty = (seznam, pocty) => seznam.map(([klic, popisek]) => ({ klic, popisek, pocet: pocty[klic] }));

export default async function crmRoutes(fastify) {
  const sql = getDb();

  // Firma se stejným IČO: porovnávají se jen číslice bez nul na začátku, starší
  // záznamy mívají IČO s mezerami („270 82 440“) nebo bez úvodních nul.
  const stejneIco = (ico) => sql`ico <> '' AND ltrim(regexp_replace(ico, '[^0-9]', '', 'g'), '0') = ${ico.replace(/^0+/, '')}`;

  // Firma kontaktu: název připojené firmy, jinak text z účtu. Kontakt založený
  // v aplikaci má jen company_id, účet z e-shopu často jen company_name.
  const firmaKontaktu = sql`COALESCE(NULLIF(co.name, ''), c.company_name)`;
  // Odznak Registrovaný: příznak kontaktu (účet Toneráčku) nebo registrace
  // v kterémkoli e-shopu (crm_contact_shops). Registrace v Dílně příznak
  // kontaktu nechává FALSE, pletařka by jinak svítila jako host.
  const registrovanyKontakt = sql`(c.is_registered OR EXISTS (
    SELECT 1 FROM crm_contact_shops cs WHERE cs.contact_id = c.id AND cs.is_registered))`;

  // ── Firmy ──────────────────────────────────────────────────

  fastify.get('/crm/firmy', async (request, reply) => {
    const q            = parametr(request.query.q);
    const typeFilter   = parametr(request.query.type);
    const sourceFilter = parametr(request.query.source);
    const vzor = `%${escapujLike(q)}%`;

    // Omezený na e-shopy jen firmy s doklady svých e-shopů (src/rozsah-eshopu.js).
    const conditions = [firmaVRozsahu(sql, request.user, sql`crm_companies.id`)];
    if (q)          conditions.push(sql`(name ILIKE ${vzor} OR city ILIKE ${vzor} OR country ILIKE ${vzor} OR ico ILIKE ${vzor})`);
    if (typeFilter) conditions.push(sql`company_type = ${typeFilter}`);
    // „(bez zdroje)" je vlastní volba, aby šlo najít ručně založené záznamy –
    // prázdný řetězec znamená „nefiltrovat", takže NULL potřebuje svůj klíč.
    if (sourceFilter === '-') conditions.push(sql`source IS NULL`);
    else if (sourceFilter)    conditions.push(sql`source = ${sourceFilter}`);
    const where = conditions.length
      ? sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}`
      : sql``;

    const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM crm_companies ${where}`;
    const strany = strankovani({ cesta: '/crm/firmy', query: request.query, celkem: count, zachovat: ['q', 'type', 'source'] });
    const companies = await sql`
      SELECT id, name, company_type, source, country, city, email, phone, created_at
      FROM crm_companies ${where}
      ORDER BY name, id
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;
    const sources     = await sql`
      SELECT DISTINCT source FROM crm_companies WHERE source IS NOT NULL
         AND ${firmaVRozsahu(sql, request.user, sql`crm_companies.id`)} ORDER BY source
    `;
    // Hromadné doplnění z ARES: běžící ukáže každému, výsledek jen po ?doplneni=1
    // (přesměrování po spuštění nebo odkaz v hlavičce), ať nevisí v seznamu napořád.
    // Kdo vidí jen vybrané e-shopy, hromadné doplnění ani založení firmy nemá
    // (adresy jsou v src/rozsah-eshopu.js odepřené), tak se mu ani neukáže.
    const omezeny = jeOmezeny(request.user);
    const doplneni = omezeny ? null : await stavDoplneni(sql);
    const ukazatDoplneni = Boolean(doplneni && (doplneni.bezi || request.query.doplneni === '1'));

    return reply.view('pages/crm/companies.ejs', {
      pageTitle: 'Firmy', currentPath: '/crm/firmy', user: request.user,
      companies, q, typeFilter, sourceFilter, sources, total: count, strany,
      chyba: CHYBY_SEZNAMU[request.query.error] ?? null,
      doplneni: ukazatDoplneni ? doplneni : null,
      posledniDoplneni: doplneni && !ukazatDoplneni ? (doplneni.konec || doplneni.zacatek) : null,
      kandidatuAres: omezeny || doplneni?.bezi ? 0 : await pocetKandidatu(sql),
      POPISKY_POLI, lzeZalozit: !omezeny,
    }, { layout: 'layouts/base.ejs' });
  });

  // Po založení nebo uložení firmy se k ní přiřadí dřívější faktury, které ještě
  // žádnou nemají, a do jejích přijatých faktur se doplní chybějící DIČ a adresa
  // (src/udaje-dodavatele.js). Detail ukáže kolik, log které.
  // Firma je v tu chvíli uložená: chyba ji neshodí, jen se zapíše do logu.
  const doDokladu = async (request, firmaId, puvodniStat = '') => {
    try {
      const { celkem: sparovano } = await sparujFaktury(sql, { firmaId });
      const doplneno = await propisUdaje(sql, { firmaId, puvodniStat });
      if (sparovano || doplneno.length) request.log.info({ firmaId, sparovano, doplneno, userId: request.user.id }, 'Údaje firmy do faktur');
      return { sparovano, doplneno: doplneno.length };
    } catch (err) { request.log.error({ err, firmaId }, 'Údaje firmy do faktur'); return {}; }
  };
  const poUlozeni = (id, pocty) => `/crm/firmy/${encodeURIComponent(id)}?saved=1${Object.entries(pocty).map(([k, n]) => (n ? `&${k}=${n}` : '')).join('')}`;

  // Nová firma. S IČO se údaje doplní z ARES: co vyplnil uživatel, má přednost,
  // prázdná pole a údaje, které formulář nemá (právní forma, spisová značka,
  // datum vzniku, stav), dá ARES. Bez JavaScriptu tak stačí zadat jen IČO.
  // Druhou firmu se stejným IČO nezaloží – faktury se k firmě párují přes IČO
  // (findCrmCompanyId v routes/invoices.js) a vybraly by jen jednu z nich.
  fastify.post('/crm/firmy/vytvorit', async (request, reply) => {
    const b = request.body || {};
    const pole = (k) => String(b[k] ?? '').trim();
    let ico = '';
    if (pole('ico')) {
      ico = normalizujIco(b.ico);
      if (!ico) return reply.redirect('/crm/firmy?error=ico-neplatne');
      const [existujici] = await sql`SELECT id FROM crm_companies WHERE ${stejneIco(ico)} ORDER BY created_at, id LIMIT 1`;
      if (existujici) return reply.redirect(`/crm/firmy/${existujici.id}?error=ico-existuje`);
    }
    let ares = null;
    if (ico) {
      try { ares = await nactiFirmu(ico); }
      catch (err) { request.log.warn({ err, ico }, 'ARES při založení firmy'); }
    }
    const z = ares?.udaje ?? {};
    const name = pole('name') || z.name || '';
    if (!name) return reply.redirect(`/crm/firmy?error=${ico ? 'ares-nenalezeno' : 'nazev'}`);
    const id = generateId();
    await sql`
      INSERT INTO crm_companies ${sql({
        id, name, company_type: b.company_type || 'Zákazník', ico,
        dic: pole('dic') || z.dic || '',
        address: pole('address') || z.address || '',
        city: pole('city') || z.city || '',
        zip: pole('zip') || z.zip || '',
        country: pole('country') || z.country || '',
        email: pole('email'), phone: pole('phone'), website: pole('website'), notes: pole('notes'),
        legal_form: z.legal_form || '', founded_date: z.founded_date || null,
        registration_info: z.registration_info || '', company_status: z.company_status || '',
        ares_data: ares ? sql.json(ares.raw) : null, ares_synced_at: ares ? new Date() : null,
        created_by: request.user?.id || null, modified_by: request.user?.id || null,
      })}
    `;
    return reply.redirect(poUlozeni(id, await doDokladu(request, id)));
  });

  // Hromadné doplnění prázdných údajů z ARES (src/ares-doplneni.js). Běží na
  // pozadí, seznam firem ukazuje průběh přes /stav a po konci výsledek.
  fastify.post('/crm/firmy/doplnit-z-ares', async (request, reply) => {
    await spustitDoplneni(sql, { userId: request.user?.id ?? null, log: fastify.log });
    return reply.redirect('/crm/firmy?doplneni=1');
  });

  fastify.get('/crm/firmy/doplnit-z-ares/stav', async (request, reply) => {
    return reply.send((await stavDoplneni(sql)) ?? { bezi: false });
  });

  fastify.get('/crm/firmy/:id', async (request, reply) => {
    const [company] = await sql`SELECT * FROM crm_companies WHERE id = ${request.params.id}`;
    if (!company) return reply.code(404).send('Firma nenalezena');

    const zalozkyFirmy = zalozkyProUzivatele(ZALOZKY_FIRMY, request.user);
    const tab = zalozka(zalozkyFirmy, request.query.tab);

    // Počty v záložkách a KPI ze SQL: řádky se načítají jen pro otevřenou záložku
    // a po stránkách, z nich by to vyšlo špatně. Fakturováno sčítá vydané doklady
    // všech typů i měn tak, jak to stránka ukazovala vždy; přijaté faktury od firmy
    // (dodavatel, src/dodavatel-faktury.js) mají vlastní součet, bez vyúčtování
    // zrušených odměn (src/doklad-odmeny.js). V seznamu záložky zůstávají.
    // Omezený na e-shopy: kontakty, objednávky a doklady jen svých e-shopů,
    // projekty, smlouvy a interakce vůbec (záložky BEZ_ESHOPU).
    const omezeny = jeOmezeny(request.user);
    const vidiDoklad = vRozsahu(sql, request.user, sql`shop_id`);
    const prijata = sql`type = 'received' AND NOT ${zrusenaOdmenaSql.faktura(sql)}`;
    const [souhrn] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM crm_contacts c WHERE c.company_id = ${company.id} AND ${kontaktVRozsahu(sql, request.user)}) AS kontaktu,
        ${omezeny ? sql`0` : sql`(SELECT COUNT(*)::int FROM crm_contracts WHERE company_id = ${company.id})`} AS smluv,
        ${omezeny ? sql`0` : sql`(SELECT COUNT(*)::int FROM projects WHERE company_id = ${company.id})`} AS projektu,
        ${omezeny ? sql`0` : sql`(SELECT COUNT(*)::int FROM crm_interactions WHERE company_id = ${company.id})`} AS interakci,
        (SELECT COUNT(*)::int FROM poptavky p
          WHERE p.crm_company_id = ${company.id} AND ${rozsahPoptavek(sql, request.user)}) AS poptavek,
        o.objednavek, o.otevrenych, f.faktur, f.zaplacenych, f.fakturovano, f.prijatych, f.prijato
      FROM (
        SELECT COUNT(*)::int AS objednavek,
               (COUNT(*) FILTER (WHERE status NOT IN ('Vyřízena', 'Stornována')))::int AS otevrenych
        FROM shop_orders WHERE crm_company_id = ${company.id} AND ${vidiDoklad}
      ) o CROSS JOIN (
        SELECT COUNT(*)::int AS faktur,
               (COUNT(*) FILTER (WHERE status = 'Zaplacena' AND type <> 'received'))::int AS zaplacenych,
               COALESCE(SUM(total_amount) FILTER (WHERE type <> 'received'), 0) AS fakturovano,
               (COUNT(*) FILTER (WHERE ${prijata}))::int AS prijatych,
               COALESCE(SUM(total_amount) FILTER (WHERE ${prijata}), 0) AS prijato
        FROM accounting_invoices f WHERE crm_company_id = ${company.id} AND ${vidiDoklad}
      ) f
    `;
    const stats = {
      totalInvoiced: Number(souhrn.fakturovano), paidInvoices: souhrn.zaplacenych, openOrders: souhrn.otevrenych,
      receivedInvoices: souhrn.prijatych, totalReceived: Number(souhrn.prijato),
      totalOrders: souhrn.objednavek, totalInvoices: souhrn.faktur, totalContacts: souhrn.kontaktu, totalContracts: souhrn.smluv,
      totalProjects: souhrn.projektu, totalInteractions: souhrn.interakci, totalInquiries: souhrn.poptavek,
    };

    const cesta = `/crm/firmy/${company.id}`;
    const osoba = async (id) => (id ? (await sql`SELECT first_name, last_name, email FROM users WHERE id = ${id}`)[0] || null : null);
    let contacts = [], orders = [], invoices = [], contracts = [], strany = null, creator = null, editor = null;
    let projects = [], osa = [], krok = null, poptavky = [], jineDic = [];
    if (tab === 'zakladni') {
      [creator, editor, jineDic] = await Promise.all([
        osoba(company.created_by), osoba(company.modified_by),
        dicNaDoklad(company.dic) && smiPrepsatDic(request.user) ? fakturySJinymDic(sql, company.id) : [],
      ]);
    } else if (tab === 'projekty') {
      // Aplikace = podprojekt s kontejnerem, healthcheckem nebo produkční URL (src/aplikace.js).
      projects = await sql`
        SELECT p.id, p.name, p.status, p.start_date,
               (SELECT COUNT(*)::int FROM project_items pi WHERE pi.project_id = p.id) AS item_count,
               (SELECT COUNT(*)::int FROM project_items pi WHERE pi.project_id = p.id
                   AND (pi.vps_container <> '' OR pi.healthcheck_id IS NOT NULL OR pi.production_url <> '')) AS app_count,
               (SELECT COUNT(*)::int FROM recurring_invoices r WHERE r.project_id = p.id AND r.active) AS sablon_aktivnich,
               (SELECT COUNT(*)::int FROM tasks t WHERE t.project_id = p.id AND t.status <> 'done') AS ukolu
          FROM projects p WHERE p.company_id = ${company.id}
         ORDER BY p.status = 'Aktivní' DESC, p.modified_at DESC, p.id`;
    } else if (tab === 'interakce') {
      [contacts, projects, osa, krok] = await Promise.all([
        sql`SELECT id, first_name, last_name, email FROM crm_contacts WHERE company_id = ${company.id} ORDER BY last_name, first_name, id`,
        sql`SELECT id, name FROM projects WHERE company_id = ${company.id} ORDER BY name, id`,
        casovaOsa(sql, { firmaId: company.id, limit: 100 }),
        dalsiKrok(sql, { firmaId: company.id }),
      ]);
    } else if (tab === 'kontakty') {
      contacts = await sql`SELECT * FROM crm_contacts c WHERE c.company_id = ${company.id} AND ${kontaktVRozsahu(sql, request.user)} ORDER BY c.last_name, c.first_name, c.id`;
    } else if (tab === 'poptavky') {
      strany = strankovani({ cesta, query: request.query, celkem: stats.totalInquiries, pevne: { tab } });
      // Jen poptávky, které uživatel smí vidět (jeho systémy), stejně jako počet v záložce.
      poptavky = await sql`
        SELECT p.id, p.cislo, p.prijato_at, p.nazev, p.stav, p.jmeno, p.firma
          FROM poptavky p WHERE p.crm_company_id = ${company.id} AND ${rozsahPoptavek(sql, request.user)}
         ORDER BY p.prijato_at DESC, p.id DESC
         LIMIT ${strany.naStranku} OFFSET ${strany.offset}
      `;
    } else if (tab === 'objednavky') {
      strany = strankovani({ cesta, query: request.query, celkem: stats.totalOrders, pevne: { tab } });
      orders = await sql`
        SELECT o.id, o.order_number, ${stavPrehleduSql(sql)} AS status, o.total_price, o.currency, o.created_at, o.first_name, o.last_name, s.name AS eshop
        FROM shop_orders o LEFT JOIN shops s ON s.id = o.shop_id
        ${posledniZalohova(sql)}
        WHERE o.crm_company_id = ${company.id} AND ${vRozsahu(sql, request.user, sql`o.shop_id`)}
        ORDER BY o.created_at DESC, o.id DESC
        LIMIT ${strany.naStranku} OFFSET ${strany.offset}
      `;
    } else if (tab === 'faktury') {
      strany = strankovani({ cesta, query: request.query, celkem: stats.totalInvoices, pevne: { tab } });
      invoices = await sql`
        SELECT id, type, number, status, issue_date, due_date, total_amount, currency
        FROM accounting_invoices WHERE crm_company_id = ${company.id} AND ${vidiDoklad}
        ORDER BY issue_date DESC, id DESC
        LIMIT ${strany.naStranku} OFFSET ${strany.offset}
      `;
    } else if (tab === 'smlouvy') {
      const dnes = prazskeDatum(new Date());
      contracts = (await sql`
        SELECT c.*, p.name AS project_name FROM crm_contracts c LEFT JOIN projects p ON p.id = c.project_id
         WHERE c.company_id = ${company.id} ORDER BY c.created_at DESC, c.id DESC`)
        .map(c => ({ ...c, stav: stavSmlouvy(c, dnes) }));
    }

    return reply.view('pages/crm/company-detail.ejs', {
      pageTitle: company.name, currentPath: '/crm/firmy', user: request.user,
      company, contacts, orders, invoices, contracts, stats, strany,
      creator, editor, projects, osa, krok, DRUHY_INTERAKCI, popisDruhu, poptavky, POPISKY_STAVU_POPTAVEK,
      chyba: CHYBY_DETAILU[request.query.error] ?? null,
      saved: request.query.saved === '1',
      ...Object.fromEntries(['sparovano', 'doplneno', 'prepsano'].map((k) => [k, Math.max(0, Number.parseInt(request.query[k], 10) || 0)])),
      jineDic, dicFirmy: dicNaDoklad(company.dic), tab,
      zalozky: sPocty(zalozkyFirmy, {
        projekty: stats.totalProjects, interakce: stats.totalInteractions, kontakty: stats.totalContacts,
        poptavky: stats.totalInquiries, objednavky: stats.totalOrders, faktury: stats.totalInvoices, smlouvy: stats.totalContracts,
      }),
      rezimUprav: rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  });

  // Úprava firmy z formuláře Základní informace. Platné IČO se uloží na osm
  // číslic, aby sedělo párování faktur přes IČO; neplatné zůstane, jak je
  // (zahraniční identifikátor). ?ares=IČO přidá public/js/ares.js do adresy
  // formuláře, když pole vyplnil z ARES: pak se k firmě zapíše i datum ověření
  // a záznam ARES – jen pokud IČO ve formuláři je pořád to načtené.
  fastify.post('/crm/firmy/:id', async (request, reply) => {
    const b = request.body || {};
    // Fakturační e-mail (migrace 059) jen když ho formulář posílá; neplatný = nic neukládat.
    const fakturacni = b.billing_email !== undefined ? fakturacniEmailZFormulare(b.billing_email) : null;
    if (fakturacni?.chyba) return reply.redirect(`/crm/firmy/${request.params.id}?upravit=1&error=fakturacni-email`);
    const ico = normalizujIco(b.ico) || (b.ico || '').trim();
    const aresIco = normalizujIco(request.query.ares);
    let ares = null;
    if (aresIco && aresIco === ico) {
      try { ares = await nactiFirmu(aresIco); }
      catch (err) { request.log.warn({ err, ico }, 'ARES při uložení firmy'); }
    }
    const [pred] = await sql`SELECT country FROM crm_companies WHERE id = ${request.params.id}`;
    await sql`
      UPDATE crm_companies SET
        name              = ${(b.name             ||'').trim()},
        company_type      = ${b.company_type      ||'Zákazník'},
        ico               = ${ico},
        dic               = ${(b.dic              ||'').trim()},
        country           = ${(b.country          ||'').trim()},
        city              = ${(b.city             ||'').trim()},
        zip               = ${(b.zip              ||'').trim()},
        address           = ${(b.address          ||'').trim()},
        email             = ${(b.email            ||'').trim()},
        ${fakturacni ? sql`billing_email = ${fakturacni.email},` : sql``}
        phone             = ${(b.phone            ||'').trim()},
        website           = ${(b.website          ||'').trim()},
        notes             = ${(b.notes            ||'').trim()},
        legal_form        = ${(b.legal_form       ||'').trim()},
        founded_date      = ${b.founded_date      || null},
        registration_info = ${(b.registration_info||'').trim()},
        company_status    = ${(b.company_status   ||'').trim()},
        ares_data         = ${ares ? sql.json(ares.raw) : sql`ares_data`},
        ares_synced_at    = ${ares ? sql`NOW()` : sql`ares_synced_at`},
        modified_by       = ${request.user?.id    || null},
        modified_at       = NOW()
      WHERE id = ${request.params.id}
    `;
    // Při každém uložení, ne jen při změně IČO, DIČ nebo adresy: bere jen doklady
    // bez firmy a prázdné údaje, takže opakování nic nepokazí a chytí i to, co
    // bylo ve Firmách vyplněné dřív.
    return reply.redirect(poUlozeni(request.params.id, await doDokladu(request, request.params.id, pred?.country)));
  });

  // Jiné DIČ na přijatých fakturách se přepíše jen tady, na výslovné tlačítko.
  // Mění doklady, chce proto i právo k Přijatým fakturám.
  fastify.post('/crm/firmy/:id/dic-do-faktur', async (request, reply) => {
    if (!smiPrepsatDic(request.user)) return reply.code(403).send('Přijaté faktury smí měnit jen člověk s právem k nim.');
    const faktury = await prepisDic(sql, request.params.id);
    request.log.info({ firmaId: request.params.id, faktury, userId: request.user.id }, 'DIČ firmy přepsáno na přijatých fakturách');
    return reply.redirect(poUlozeni(request.params.id, { prepsano: faktury.length }));
  });

  // Záložka Poznámky má formulář jen s textarea. Přes POST /crm/firmy/:id, který
  // přepisuje celý řádek, by musela posílat zbytek firmy v hidden polích – a když
  // se některé zapomnělo (web), každé uložení poznámek ho firmě smazalo.
  fastify.post('/crm/firmy/:id/poznamky', async (request, reply) => {
    const b = request.body || {};
    if (b.notes === undefined) return reply.code(400).send('Chybí pole notes'); // nesmí poznámky smazat
    await sql`
      UPDATE crm_companies SET
        notes       = ${b.notes.trim()},
        modified_by = ${request.user?.id || null},
        modified_at = NOW()
      WHERE id = ${request.params.id}
    `;
    return reply.redirect(`/crm/firmy/${request.params.id}?tab=poznamky&saved=1`);
  });

  // ── Interakce s klientem (src/interakce.js) ────────────────
  // Na firmě jde interakci přiřadit kterémukoli jejímu projektu, nebo nechat
  // „celé firmy“. Splnění a smazání hlídá firma z adresy: id z cizí firmy nic nezmění.

  fastify.post('/crm/firmy/:id/interakce', async (request, reply) => {
    const [company] = await sql`SELECT id FROM crm_companies WHERE id = ${request.params.id}`;
    if (!company) return reply.code(404).send('Firma nenalezena');
    const data = interakceZFormulare(request.body || {});
    if (data.chyba) return reply.redirect(`/crm/firmy/${company.id}?tab=interakce&error=interakce-${data.chyba}`);
    if (data.contactId) {
      const [k] = await sql`SELECT id FROM crm_contacts WHERE id = ${data.contactId}`;
      if (!k) data.contactId = null;
    }
    let projectId = null;
    if (data.projectId) {
      const [p] = await sql`SELECT id FROM projects WHERE id = ${data.projectId} AND company_id = ${company.id}`;
      projectId = p?.id ?? null;
    }
    await zapsatInterakci(sql, { companyId: company.id, projectId, data, userId: request.user?.id || null });
    return reply.redirect(`/crm/firmy/${company.id}?tab=interakce&saved=1`);
  });

  fastify.post('/crm/firmy/:id/interakce/:iid/splneno', async (request, reply) => {
    await splnitKrok(sql, { id: request.params.iid, firmaId: request.params.id });
    return reply.redirect(bezpecnyNavrat(request.body?.returnTo, `/crm/firmy/${request.params.id}?tab=interakce`));
  });

  fastify.post('/crm/firmy/:id/interakce/:iid/smazat', async (request, reply) => {
    await smazatInterakci(sql, { id: request.params.iid, firmaId: request.params.id });
    return reply.redirect(`/crm/firmy/${request.params.id}?tab=interakce`);
  });

  // ── Kontakty ───────────────────────────────────────────────

  fastify.get('/crm/kontakty', async (request, reply) => {
    const q             = parametr(request.query.q);
    const companyFilter = parametr(request.query.company);
    const sourceFilter  = parametr(request.query.source);
    // Registrovaný v e-shopu (slug). Neznámý slug se nepoužije, ať adresa
    // s překlepem nevrátí prázdný seznam, který vypadá jako „nikdo“.
    const eshopy = (await eshopyKontaktu(sql)).filter(e => vidiEshop(request.user, e.id));
    const eshopParam  = parametr(request.query.eshop);
    const eshopFilter = eshopy.some(e => e.slug === eshopParam) ? eshopParam : '';
    const vzor = `%${escapujLike(q)}%`;

    const conditions = [kontaktVRozsahu(sql, request.user)];
    if (q)             conditions.push(sql`(c.first_name ILIKE ${vzor} OR c.last_name ILIKE ${vzor} OR c.email ILIKE ${vzor} OR c.phone ILIKE ${vzor})`);
    if (companyFilter) conditions.push(sql`c.company_id = ${companyFilter}`);
    if (sourceFilter === '-') conditions.push(sql`c.source IS NULL`);
    else if (sourceFilter)    conditions.push(sql`c.source = ${sourceFilter}`);
    if (eshopFilter)   conditions.push(registraceVEshopu(sql, eshopFilter));
    const where = sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}`;

    const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM crm_contacts c ${where}`;
    const strany = strankovani({ cesta: '/crm/kontakty', query: request.query, celkem: count, zachovat: ['q', 'company', 'source', 'eshop'] });
    // Odznak Pletařka jen s právem k pletařkám; záznam po odvolání souhlasu se nepočítá.
    const stavPletarky = request.user.can(PRAVO_PLETARKY)
      ? sql`(SELECT p.stav FROM pletarky p WHERE p.contact_id = c.id AND p.profil_smazan_at IS NULL
              ORDER BY p.registrovana_at DESC, p.id DESC LIMIT 1)`
      : sql`NULL::text`;
    const contacts = await sql`
      SELECT c.id, c.first_name, c.last_name, c.title, c.email, c.phone, c.company_id, c.source, c.is_registered, c.created_at,
             ${firmaKontaktu} AS company_display_name, ${registrovanyKontakt} AS registrovany, ${stavPletarky} AS pletarka_stav
      FROM crm_contacts c
      LEFT JOIN crm_companies co ON c.company_id = co.id
      ${where}
      ORDER BY c.last_name, c.first_name, c.id
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;
    const companies = await sql`SELECT co.id, co.name FROM crm_companies co WHERE ${firmaVRozsahu(sql, request.user)} ORDER BY co.name, co.id`;
    const sources   = await sql`
      SELECT DISTINCT c.source FROM crm_contacts c
       WHERE c.source IS NOT NULL AND ${kontaktVRozsahu(sql, request.user)} ORDER BY c.source
    `;

    return reply.view('pages/crm/contacts.ejs', {
      pageTitle: 'Kontakty', currentPath: '/crm/kontakty', user: request.user,
      contacts, q, companyFilter, sourceFilter, sources, total: count, strany, companies, eshopy, eshopFilter,
      lzeZalozit: !jeOmezeny(request.user),
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.get('/crm/kontakty/:id', async (request, reply) => {
    const [contact] = await sql`
      SELECT c.*, ${firmaKontaktu} AS company_display_name, ${registrovanyKontakt} AS registrovany
      FROM crm_contacts c
      LEFT JOIN crm_companies co ON c.company_id = co.id
      WHERE c.id = ${request.params.id}
    `;
    if (!contact) return reply.code(404).send('Kontakt nenalezen');

    // Profil pletařky (jen s právem) rozhoduje o záložce Pletařka i odznaku.
    const profil = request.user.can(PRAVO_PLETARKY) ? await pletarkaKontaktu(sql, contact.id) : null;
    const pletarka = profil && vidiEshop(request.user, profil.shop_id) ? profil : null;
    const zalozkyKontaktu = zalozkyProUzivatele(ZALOZKY_KONTAKTU, request.user, { maPletarku: Boolean(pletarka) });
    const tab = zalozka(zalozkyKontaktu, request.query.tab);
    // Karta Účty v e-shopech na přehledu: kontakt je jeden na e-mail, účet
    // (registrace, heslo, souhlasy) má v každém e-shopu zvlášť.
    const ucty = tab === 'prehled'
      ? (await uctyKontaktu(sql, contact.id)).filter(u => vidiEshop(request.user, u.shop_id))
      : [];

    /*
     * Zákazník e-shopu má v Seilu i doklady, jen se sem dosud netahaly.
     * Objednávka a faktura na sebe navazují, takže je užitečné vidět obojí
     * na jednom místě – kolik toho u nás nakoupil a co za to bylo vystaveno.
     *
     * Doklady se hledají i přes objednávky: `accounting_invoices` sice má
     * `crm_contact_id`, ale u dokladů vystavených ke starším objednávkám
     * bývá prázdné.
     */
    const dokladyKontaktu = sql`
      (i.crm_contact_id = ${contact.id}
       OR i.order_id IN (SELECT id FROM shop_orders WHERE crm_contact_id = ${contact.id}))
      AND ${vRozsahu(sql, request.user, sql`i.shop_id`)}
    `;
    const objednavkyVRozsahu = vRozsahu(sql, request.user, sql`shop_id`);

    // „Zaplaceno" se počítá z dokladů, ne z objednávek – objednávka může být
    // přijatá a nezaplacená a sečíst ji jako tržbu by bylo zavádějící.
    const [s] = await sql`
      SELECT o.objednavek, o.utraceno, o.posledni, f.faktur, f.zaplaceno,
             (SELECT COUNT(*)::int FROM poptavky p
               WHERE p.crm_contact_id = ${contact.id} AND ${rozsahPoptavek(sql, request.user)}) AS poptavek
      FROM (
        SELECT COUNT(*)::int AS objednavek, COALESCE(SUM(total_price), 0) AS utraceno, MAX(created_at) AS posledni
        FROM shop_orders WHERE crm_contact_id = ${contact.id} AND ${objednavkyVRozsahu}
      ) o CROSS JOIN (
        SELECT COUNT(*)::int AS faktur,
               COALESCE(SUM(i.total_amount) FILTER (WHERE i.status = 'Zaplacena'), 0) AS zaplaceno
        FROM accounting_invoices i WHERE ${dokladyKontaktu}
      ) f
    `;
    const souhrn = {
      objednavek: s.objednavek, faktur: s.faktur, posledni: s.posledni, poptavek: s.poptavek,
      utraceno: Number(s.utraceno), zaplaceno: Number(s.zaplaceno),
    };

    const cesta = `/crm/kontakty/${contact.id}`;
    let orders = [], invoices = [], poptavky = [], strany = null;
    if (tab === 'poptavky') {
      strany = strankovani({ cesta, query: request.query, celkem: souhrn.poptavek, pevne: { tab } });
      poptavky = await sql`
        SELECT p.id, p.cislo, p.prijato_at, p.nazev, p.stav, p.jmeno, p.firma
          FROM poptavky p WHERE p.crm_contact_id = ${contact.id} AND ${rozsahPoptavek(sql, request.user)}
         ORDER BY p.prijato_at DESC, p.id DESC
         LIMIT ${strany.naStranku} OFFSET ${strany.offset}
      `;
    } else if (tab === 'objednavky') {
      strany = strankovani({ cesta, query: request.query, celkem: souhrn.objednavek, pevne: { tab } });
      orders = await sql`
        SELECT o.id, o.order_number, ${stavPrehleduSql(sql)} AS status, o.total_price, o.currency, o.created_at, s.name AS eshop
        FROM shop_orders o LEFT JOIN shops s ON s.id = o.shop_id
        ${posledniZalohova(sql)}
        WHERE o.crm_contact_id = ${contact.id} AND ${vRozsahu(sql, request.user, sql`o.shop_id`)}
        ORDER BY o.created_at DESC, o.id DESC
        LIMIT ${strany.naStranku} OFFSET ${strany.offset}
      `;
    } else if (tab === 'faktury') {
      strany = strankovani({ cesta, query: request.query, celkem: souhrn.faktur, pevne: { tab } });
      invoices = await sql`
        SELECT i.id, i.type, i.number, i.status, i.issue_date, i.due_date, i.total_amount, i.currency
        FROM accounting_invoices i
        WHERE ${dokladyKontaktu}
        ORDER BY i.issue_date DESC, i.id DESC
        LIMIT ${strany.naStranku} OFFSET ${strany.offset}
      `;
    }

    return reply.view('pages/crm/contact-detail.ejs', {
      pageTitle: `${contact.first_name} ${contact.last_name}`.trim() || contact.email || 'Kontakt',
      currentPath: '/crm/kontakty', user: request.user,
      contact, orders, invoices, souhrn, strany, tab, poptavky, POPISKY_STAVU_POPTAVEK,
      pletarka, POPISKY_DOVEDNOSTI, POPISKY_STAVU_PLETARKY, ucty, stavUctu,
      zalozky: sPocty(zalozkyKontaktu, { poptavky: souhrn.poptavek, objednavky: souhrn.objednavek, faktury: souhrn.faktur }),
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/crm/kontakty/vytvorit', async (request, reply) => {
    const b = request.body || {};
    const companyId = b.company_id || null;
    await sql`
      INSERT INTO crm_contacts (id, first_name, last_name, company_id, title, email, phone, notes, created_by, modified_by)
      VALUES (${generateId()}, ${(b.first_name||'').trim()}, ${(b.last_name||'').trim()},
              ${companyId}, ${(b.title||'').trim()},
              ${(b.email||'').trim()}, ${(b.phone||'').trim()}, ${(b.notes||'').trim()},
              ${request.user?.id || null}, ${request.user?.id || null})
    `;
    return reply.redirect(companyId ? `/crm/firmy/${companyId}?tab=kontakty` : '/crm/kontakty');
  });

  // ── Smlouvy (CRUD) ─────────────────────────────────────────────

  fastify.post('/crm/firmy/:id/smlouvy/vytvorit', async (request, reply) => {
    const d = smlouvaZFormulare(request.body || {});
    const id = generateId();
    await sql`
      INSERT INTO crm_contracts ${sql({
        id, company_id: request.params.id, ...d,
        created_by: request.user?.id || null, modified_by: request.user?.id || null,
      })}`;
    // Výpovědní lhůta, prodlužování a SLA se doplní na detailu.
    return reply.redirect(`/crm/smlouvy/${id}`);
  });

  // ── Detail smlouvy (výpovědní lhůta, prodlužování, SLA) ──────
  // Smlouvu jde přiřadit projektu firmy; hlídání termínů a upozornění
  // odpovědné osobě projektu jsou v src/smlouvy.js a src/upozorneni.js.

  const nactiSmlouvu = async (id) => {
    const [c] = await sql`
      SELECT c.*, co.name AS company_name, p.name AS project_name
        FROM crm_contracts c
        LEFT JOIN crm_companies co ON co.id = c.company_id
        LEFT JOIN projects p ON p.id = c.project_id
       WHERE c.id = ${id}`;
    return c ?? null;
  };

  fastify.get('/crm/smlouvy/:id', async (request, reply) => {
    const smlouva = await nactiSmlouvu(request.params.id);
    if (!smlouva) return reply.code(404).send('Smlouva nenalezena');
    const [projekty, kontakty] = await Promise.all([
      smlouva.company_id ? sql`SELECT id, name FROM projects WHERE company_id = ${smlouva.company_id} ORDER BY name, id` : [],
      smlouva.company_id ? sql`SELECT id, first_name, last_name FROM crm_contacts WHERE company_id = ${smlouva.company_id} ORDER BY last_name, first_name, id` : [],
    ]);
    const dnes = prazskeDatum(new Date());
    return reply.view('pages/crm/smlouva-detail.ejs', {
      pageTitle: smlouva.title || 'Smlouva', currentPath: '/crm/firmy', user: request.user,
      smlouva, projekty, kontakty, stav: stavSmlouvy(smlouva, dnes), vypoved: vypovedDo(smlouva),
      STAVY_SMLUV, TYPY_SMLUV,
      saved: request.query.saved === '1',
      rezimUprav: rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/crm/smlouvy/:id', async (request, reply) => {
    const smlouva = await nactiSmlouvu(request.params.id);
    if (!smlouva) return reply.code(404).send('Smlouva nenalezena');
    const b = request.body || {};
    const d = smlouvaZFormulare(b);
    // Projekt a kontakt jen z firmy smlouvy – cizí id z formuláře se zahodí.
    const [projekt] = b.project_id ? await sql`SELECT id FROM projects WHERE id = ${b.project_id} AND company_id = ${smlouva.company_id}` : [];
    const [kontakt] = b.contact_id ? await sql`SELECT id FROM crm_contacts WHERE id = ${b.contact_id}` : [];
    await sql`
      UPDATE crm_contracts SET ${sql({
        ...d, title: d.title || smlouva.title,
        project_id: projekt?.id ?? null, contact_id: kontakt?.id ?? null,
        modified_by: request.user?.id || null,
      })}, modified_at = NOW()
      WHERE id = ${smlouva.id}`;
    return reply.redirect(`/crm/smlouvy/${smlouva.id}?saved=1`);
  });

  fastify.post('/crm/smlouvy/:id/smazat', async (request, reply) => {
    const [c] = await sql`SELECT company_id, project_id FROM crm_contracts WHERE id = ${request.params.id}`;
    await sql`DELETE FROM crm_contracts WHERE id = ${request.params.id}`;
    const zpet = c?.project_id ? `/projekty/${c.project_id}?tab=smlouvy` : c ? `/crm/firmy/${c.company_id}?tab=smlouvy` : '/crm/firmy';
    return reply.redirect(bezpecnyNavrat(request.body?.returnTo, zpet));
  });

  // ── ARES: údaje firmy podle IČO (src/ares.js) ─────────────────
  // Volá formulář nové firmy, režim úprav firmy (public/js/ares.js) a nová
  // přijatá faktura (dodavatel). Klíče odpovědi jsou sloupce crm_companies.
  // vCrm jsou firmy, které už IČO mají – jen pro toho, kdo smí do Firem;
  // ?krome= vynechá firmu, kterou uživatel právě upravuje. Odkaz na firmu
  // posílá server jako url, aby ho vrstva src/verejne-adresy.js přepsala
  // na veřejné ID; interní id prohlížeč nedostane.
  fastify.get('/api/ares/:ico', async (request, reply) => {
    let udaje;
    try {
      ({ udaje } = await nactiFirmu(request.params.ico));
    } catch (err) {
      if (!err?.kod) throw err;
      return reply.code(statusChyby(err)).send({ error: err.message });
    }
    let vCrm = [];
    if (isAllowed(request.user, 'crm.firmy')) {
      const krome = parametr(request.query.krome);
      vCrm = await sql`
        SELECT id, name FROM crm_companies
         WHERE ${stejneIco(udaje.ico)} ${krome ? sql`AND id <> ${krome}` : sql``}
         ORDER BY created_at, id LIMIT 5`;
    }
    return reply.send({ ...udaje, vCrm: vCrm.map((f) => ({ name: f.name, url: `/crm/firmy/${f.id}` })) });
  });

  fastify.post('/crm/kontakty/:id', async (request, reply) => {
    const b = request.body || {};
    await sql`
      UPDATE crm_contacts SET
        first_name = ${(b.first_name||'').trim()},
        last_name  = ${(b.last_name||'').trim()},
        email      = ${(b.email||'').trim() || null},
        phone      = ${(b.phone||'').trim()},
        title      = ${(b.title||'').trim()},
        company_id = ${b.company_id || null},
        address    = ${(b.address||'').trim()},
        city       = ${(b.city||'').trim()},
        zip        = ${(b.zip||'').trim()},
        notes      = ${(b.notes||'').trim()},
        modified_at = NOW()
      WHERE id = ${request.params.id}
    `;
    return reply.redirect(`/crm/kontakty/${request.params.id}`);
  });
}
