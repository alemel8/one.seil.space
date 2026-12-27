// Vydané objednávky v Účetnictví – dřív Fakturační podklady v Lidé & Kultura.
//
// Záznam je pořád tentýž řádek hr_work_reports: komu je práce objednaná, čísla
// zakázek, lokality, rozpis práce a výdajů, částka a vazba na vydanou fakturu
// klientovi, nově i firma z CRM, pro kterou se práce dělá. Proti podkladům jde
// záznam založit, upravit i smazat (dřív byly jen k nahlédnutí z Airtable).
//
// Jen pro správce: částky jsou výdělky konkrétních lidí. Položka katalogu je
// adminOnly a tenhle hook to drží i pro staré adresy /lide/podklady.
//
// Od migrace 080 je to záložka Práce; záložka Zboží (objednávky zboží
// dodavatelům) je pod /ucetnictvi/vydane-objednavky/zbozi s vlastním právem
// (src/routes/nakupni-doklady.js). Předchozí krok práce je vydaná nabídka
// zákazníkovi (nabidka_id), další vydaná faktura (invoice_id).
//
// Přehled Vše (rozhodnutí majitele 13. 12. 2026): kdo vidí i zboží, dostane
// na /ucetnictvi/vydane-objednavky práci i zboží v jednom seznamu s logem
// e-shopu (SEIL faviconou); seznam práce s filtry je ?druh=prace. Nová
// objednávka se v přehledu vybírá nabídkou Práce / Zboží (?nova=1 otevře
// okno založení na stránce druhu).

import { getDb, generateId } from '../db.js';
import {
  podkladyPrehled, podkladySouhrn, podkladDetail, PODKLAD_STAVY, KATEGORIE_PRILOH,
} from '../hr.js';
import { addAttachment, isArchivableMime, deleteAttachment } from '../attachments.js';
import { rezimUprav } from '../upravy.js';
import { jenDatum, prazskeDatum } from '../prazsky-cas.js';
import { parametr, strankovani } from '../strankovani.js';
import { isAllowed } from '../access.js';
import { vRozsahu } from '../rozsah-eshopu.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { DRUHY_NAKUPU, popisStavuNakupu, penize } from '../nakupni-doklady.js';
import { CESTA_NABIDEK, nabidkaPodleCisla, nabidkaViditelna, smiNabidky } from '../nabidky.js';

export const CESTA = '/ucetnictvi/vydane-objednavky';
export const MENY = ['CZK', 'EUR', 'USD'];
// Přílohy, které k objednávce patří. Mzdové kategorie sem nesmí – výplatní
// páska pod objednávkou by obešla právo na Mzdy.
export const KATEGORIE_OBJEDNAVKY = ['rozpis_prace', 'vydajovy_doklad', 'vystavena_faktura'];
const MAX_CASTKA = 9999999999.99; // NUMERIC(12,2)

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = {
  __proto__: null,
  osoba: 'Vyberte, komu je objednávka vydaná.',
  datum: 'Datum musí být skutečný kalendářní den.',
  castka: 'Částka musí být číslo, nesmí být záporná ani větší než 9 999 999 999,99.',
  soubor: 'Vyberte aspoň jeden soubor.',
  firma: 'Vybraná firma v CRM už není. Vyberte jinou, nebo nechte bez firmy.',
  nabidka: 'Vydanou nabídku s tímto číslem nenacházíme, nebo k ní nemáte přístup. Číslo má tvar Q26-0001.',
};

/** Záložka Zboží téže stránky (src/routes/nakupni-doklady.js). */
const PRAVO_ZBOZI = 'ucetnictvi.vydane-objednavky-zbozi';

// Proč objednávku nejde smazat. Kód jde adresou, text jen odsud.
const PROC_NELZE_SMAZAT = {
  __proto__: null,
  faktura: 'Objednávka je navázaná na vydanou fakturu. Nejdřív v úpravách smažte číslo faktury.',
  fakturovano: 'Vyfakturovaná objednávka patří do osobního účtu technika. Pokud neplatí, přepněte ji na Storno.',
};

/** Kód překážky smazání, nebo null. Čte řádek hr_work_reports. */
export function prekazkaSmazani(w) {
  if (w.invoice_id) return 'faktura';
  if (w.status === 'fakturovano') return 'fakturovano';
  return null;
}

/** „A-1, B-2; C-3“ → ['A-1', 'B-2', 'C-3'] bez prázdných a duplicit. */
export function rozdelKody(text) {
  return [...new Set(String(text ?? '').split(/[,;\n]/).map(s => s.trim()).filter(Boolean))];
}

/** „Singapore, Singapore“ → město a země. Dělí se na poslední čárce. */
function rozdelLokalitu(text) {
  const s = String(text ?? '').trim();
  const i = s.lastIndexOf(',');
  return i === -1 ? { city: s, country: '' } : { city: s.slice(0, i).trim(), country: s.slice(i + 1).trim() };
}

/** Řádek „Město, Země“ na lokalitu; víc lokalit = víc řádků. */
export function rozdelLokality(text) {
  const videne = new Set();
  return String(text ?? '').split(/\r?\n/)
    .map(rozdelLokalitu)
    .filter(l => l.city)
    .filter(l => {
      const k = `${l.city}\u0000${l.country}`;
      if (videne.has(k)) return false;
      videne.add(k);
      return true;
    });
}

/** Lokality do textového pole: jedna na řádek, stejně jako je rozdelLokality() čte. */
export function lokalityDoPole(lokality) {
  return (lokality || []).map(l => [l.city, l.country].filter(Boolean).join(', ')).join('\n');
}

function castkaZFormulare(hodnota) {
  const s = String(hodnota ?? '').replace(/\s/g, '').replace(',', '.');
  if (s === '') return 0;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= MAX_CASTKA ? Math.round(n * 100) / 100 : null;
}

export default async function vydaneObjednavkyRoutes(fastify) {
  const sql = getDb();

  fastify.addHook('preHandler', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Přístup odepřen');
  });

  // Seznam práce pro hlášky (chyba založení, smazáno): u toho, kdo vidí i
  // zboží, je na /ucetnictvi/vydane-objednavky přehled Vše, práce je ?druh=prace.
  const seznamPrace = (request) => (isAllowed(request.user, PRAVO_ZBOZI) ? `${CESTA}?druh=prace&` : `${CESTA}?`);

  // Komu jde objednávku vydat: aktivní lidé a k tomu ten, komu už patří
  // (i vypnutý účet, jinak by ho výběr potichu přepsal prvním v seznamu).
  async function lideKVyberu(userId = null) {
    return sql`
      SELECT public_id, first_name, last_name, email, is_active
        FROM users
       WHERE is_active OR id = ${userId}
       ORDER BY last_name, first_name, id
    `;
  }

  // Firmy do výběru jsou všechny z CRM (jako u nového projektu), do filtru
  // seznamu jen ty, které nějakou objednávku mají.
  const firmyKVyberu = () => sql`SELECT id, name FROM crm_companies ORDER BY name, id`;

  async function nactiFormular(request) {
    if (!request.isMultipart()) return { fields: request.body || {}, soubory: [] };
    const fields = {};
    const soubory = [];
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        const buf = await part.toBuffer();
        if (buf.length && isArchivableMime(part.mimetype)) {
          soubory.push({ pole: part.fieldname, buf, mime: part.mimetype, originalName: part.filename });
        }
      } else {
        fields[part.fieldname] = part.value;
      }
    }
    return { fields, soubory };
  }

  /** Pole formuláře na sloupce. Vrací { hodnoty } nebo { chyba } s kódem z CHYBY. */
  async function prectiPole(b) {
    const [osoba] = await sql`SELECT id FROM users WHERE public_id = ${parametr(b.osoba)}`;
    if (!osoba) return { chyba: 'osoba' };
    const datum = jenDatum(parametr(b.report_date));
    if (!datum) return { chyba: 'datum' };
    const castka = castkaZFormulare(b.total_amount);
    if (castka === null) return { chyba: 'castka' };
    const stav = parametr(b.status);
    const mena = parametr(b.currency);
    const firmaId = parametr(b.firma);
    let firma = null;
    if (firmaId) {
      [firma] = await sql`SELECT id FROM crm_companies WHERE id = ${firmaId}`;
      if (!firma) return { chyba: 'firma' };
    }
    return {
      hodnoty: {
        user_id: osoba.id,
        report_date: datum,
        title: parametr(b.title).trim(),
        // Víceřádkový text bez trim(): rozpis z Airtable se ukládal doslova
        // a Uložit beze změny ho nesmí přepsat (ani koncový řádek).
        breakdown: String(b.breakdown ?? '').replace(/\r\n/g, '\n'),
        total_amount: castka,
        currency: MENY.includes(mena) ? mena : 'CZK',
        status: PODKLAD_STAVY.some(s => s[0] === stav) ? stav : 'rozpracovano',
        crm_company_id: firma?.id ?? null,
        notes: String(b.notes ?? '').replace(/\r\n/g, '\n'),
      },
      kody: rozdelKody(b.kody),
      lokality: rozdelLokality(b.lokality),
      cisloFaktury: parametr(b.invoice_number).trim(),
      cisloNabidky: parametr(b.nabidka).trim().toUpperCase().slice(0, 40),
    };
  }

  /**
   * Vazba na vydanou nabídku z pole formuláře. Prázdné = bez vazby; číslo
   * navázané nabídky beze změny vazbu nechá (i kdyby ji uživatel neviděl);
   * jinak jen nabídka, kterou uživatel vidí. Vrací { nabidka_id } nebo { chyba }.
   */
  async function nabidkaZPole(user, cislo, puvodni = null) {
    if (!cislo) return { nabidka_id: null };
    if (puvodni?.nabidka_id && cislo === String(puvodni.nabidka_cislo ?? '').toUpperCase()) return { nabidka_id: puvodni.nabidka_id };
    const id = await nabidkaPodleCisla(sql, user, cislo);
    return id ? { nabidka_id: id } : { chyba: 'nabidka' };
  }

  /** Číslo vydané faktury → její id. Bez shody zůstane jen číslo, detail ho ukáže s varováním. */
  async function fakturaPodleCisla(cislo) {
    if (!cislo) return null;
    const [f] = await sql`
      SELECT id FROM accounting_invoices
       WHERE type = 'issued' AND number = ${cislo}
       ORDER BY issue_date DESC NULLS LAST, id DESC LIMIT 1
    `;
    return f?.id ?? null;
  }

  async function ulozVazby(tx, id, { kody, lokality }) {
    await tx`DELETE FROM hr_work_report_projects  WHERE report_id = ${id}`;
    await tx`DELETE FROM hr_work_report_locations WHERE report_id = ${id}`;
    for (const kod of kody) {
      await tx`INSERT INTO hr_work_report_projects (report_id, project_code)
               VALUES (${id}, ${kod}) ON CONFLICT DO NOTHING`;
    }
    for (const l of lokality) {
      await tx`INSERT INTO hr_work_report_locations (report_id, city, country)
               VALUES (${id}, ${l.city}, ${l.country}) ON CONFLICT DO NOTHING`;
    }
  }

  async function ulozPrilohy(request, id, soubory, kategorie) {
    for (const s of soubory) {
      await addAttachment(sql, 'work_report', id, {
        ...s, category: kategorie(s), baseName: 'objednavka',
        uploadedBy: request.user.id, log: request.log,
      }).catch(err => request.log.error({ err, objednavka: id }, 'přílohu objednávky se nepodařilo uložit'));
    }
  }

  // ── Staré adresy z Lidé & Kultura ────────────────────────────
  // Záložky v prohlížeči a odkazy v e-mailech vedou dál, i s filtrem. Vedly na
  // podklady (práci), proto na seznam práce, ne do přehledu Vše.
  const dotaz = (url) => { const i = url.indexOf('?'); return i === -1 ? '' : url.slice(i); };
  fastify.get('/lide/podklady', async (request, reply) => {
    const q = dotaz(request.url);
    return reply.redirect(`${CESTA}?druh=prace${q ? '&' + q.slice(1) : ''}`, 301);
  });
  fastify.get('/lide/podklady/:id', async (request, reply) =>
    reply.redirect(`${CESTA}/${encodeURIComponent(request.params.id)}${dotaz(request.url)}`, 301));

  // ── Přehled Vše: práce i zboží v jednom seznamu ─────────────
  // Jen kdo vidí i zboží (jinak rovnou seznam práce). Zboží v rozsahu
  // e-shopů (správce je bez omezení), součet řádků s cenou jako na detailu.
  async function prehledVse(request, reply) {
    const q = parametr(request.query.q).slice(0, 200);
    const zaklad = sql`
      SELECT 'prace' AS druh, w.id, w.report_date AS datum, w.created_at, ''::text AS cislo,
             COALESCE(NULLIF((SELECT string_agg(p.project_code, ', ' ORDER BY p.project_code)
                                FROM hr_work_report_projects p WHERE p.report_id = w.id), ''), NULLIF(w.title, ''), '') AS predmet,
             COALESCE(c.name, '') AS firma,
             trim(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS clovek,
             w.status AS stav, w.total_amount AS castka, COALESCE(NULLIF(w.currency, ''), 'CZK') AS mena, FALSE AS s_dph,
             NULL::int AS shop_id, COALESCE(i.number, NULLIF(w.invoice_number, ''), '') AS faktura
        FROM hr_work_reports w
        LEFT JOIN crm_companies c ON c.id = w.crm_company_id
        LEFT JOIN users u ON u.id = w.user_id
        LEFT JOIN accounting_invoices i ON i.id = w.invoice_id
      UNION ALL
      SELECT 'zbozi', d.id, d.datum, d.created_at, d.cislo, d.nazev, COALESCE(f.name, ''), '',
             d.stav,
             (SELECT SUM(round(p.pocet * p.cena_za_jednotku, 2)) FROM nakupni_doklady_polozky p
               WHERE p.doklad_id = d.id AND p.cena_za_jednotku IS NOT NULL),
             d.mena, d.ceny_s_dph, d.shop_id,
             COALESCE((SELECT string_agg(COALESCE(NULLIF(i.internal_number, ''), i.number), ', ' ORDER BY i.issue_date)
                         FROM nakupni_doklady_faktury nf JOIN accounting_invoices i ON i.id = nf.invoice_id
                        WHERE nf.doklad_id = d.id), '')
        FROM nakupni_doklady d
        LEFT JOIN crm_companies f ON f.id = d.crm_company_id
       WHERE d.druh = 'vydana_objednavka' AND ${vRozsahu(sql, request.user, sql`d.shop_id`)}`;
    const vzor = '%' + q + '%';
    const kde = q ? sql`WHERE x.cislo ILIKE ${vzor} OR x.predmet ILIKE ${vzor} OR x.firma ILIKE ${vzor}
                          OR x.clovek ILIKE ${vzor} OR x.faktura ILIKE ${vzor}` : sql``;
    const [pocty] = await sql`
      SELECT COUNT(*)::int AS celkem, COUNT(*) FILTER (WHERE x.druh = 'prace')::int AS prace,
             COUNT(*) FILTER (WHERE x.druh = 'zbozi')::int AS zbozi
        FROM (${zaklad}) x ${kde}`;
    const strany = strankovani({ cesta: CESTA, query: request.query, celkem: pocty.celkem, zachovat: ['q'] });
    const [objednavky, shopy] = await Promise.all([
      sql`SELECT x.* FROM (${zaklad}) x ${kde}
           ORDER BY x.datum DESC, x.created_at DESC, x.id DESC
           LIMIT ${strany.naStranku} OFFSET ${strany.offset}`,
      sql`SELECT id, slug, name, logo_mark_url, color_primary FROM shops`,
    ]);
    return reply.view('pages/accounting/vydane-objednavky-vse.ejs', {
      pageTitle: 'Vydané objednávky', currentPath: CESTA,
      user: request.user, objednavky, pocty, strany, q,
      eshopPodleId: Object.fromEntries(shopy.map(s => [s.id, sVzhledem(s)])),
      CESTA_ZBOZI: DRUHY_NAKUPU.vydana_objednavka.cesta, PODKLAD_STAVY, popisStavuNakupu, penize,
    }, { layout: 'layouts/base.ejs' });
  }

  // ── Seznam ───────────────────────────────────────────────────
  fastify.get('/ucetnictvi/vydane-objednavky', async (request, reply) => {
    const pravoZbozi = isAllowed(request.user, PRAVO_ZBOZI);
    if (pravoZbozi && parametr(request.query.druh) !== 'prace') return prehledVse(request, reply);
    const stav = parametr(request.query.stav);
    const filtry = {
      q: parametr(request.query.q),
      stav: PODKLAD_STAVY.some(s => s[0] === stav) ? stav : '',
      osoba: parametr(request.query.osoba),
      firma: parametr(request.query.firma),
    };
    const { pocet, celkem } = await podkladySouhrn(sql, filtry);
    const strany = strankovani({
      cesta: CESTA, query: request.query, celkem: pocet, zachovat: ['q', 'stav', 'osoba', 'firma', 'druh'],
    });
    const [podklady, lide, firmyFiltru, kVyberu, firmy] = await Promise.all([
      podkladyPrehled(sql, filtry, { limit: strany.naStranku, offset: strany.offset }),
      sql`SELECT DISTINCT u.public_id, u.first_name, u.last_name
            FROM users u JOIN hr_work_reports w ON w.user_id = u.id ORDER BY u.last_name`,
      sql`SELECT DISTINCT c.id, c.name
            FROM crm_companies c JOIN hr_work_reports w ON w.crm_company_id = c.id ORDER BY c.name`,
      lideKVyberu(),
      firmyKVyberu(),
    ]);

    return reply.view('pages/accounting/vydane-objednavky.ejs', {
      pageTitle: 'Vydané objednávky', currentPath: CESTA,
      user: request.user, podklady, total: pocet, strany, lide, firmyFiltru, filtry, celkem, PODKLAD_STAVY,
      kVyberu, firmy, MENY, dnes: prazskeDatum(new Date()),
      // Přepínač Vše / Práce / Zboží, když člověk vidí i zboží (seznam práce je pak ?druh=prace).
      pravoZbozi,
      smazano: request.query.smazano === '1',
      error: CHYBY[request.query.error] || null,
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Založení ─────────────────────────────────────────────────
  fastify.post('/ucetnictvi/vydane-objednavky/vytvorit', async (request, reply) => {
    const { fields, soubory } = await nactiFormular(request);
    const pole = await prectiPole(fields);
    if (pole.chyba) return reply.redirect(`${seznamPrace(request)}error=${pole.chyba}`);
    const nabidka = await nabidkaZPole(request.user, pole.cisloNabidky);
    if (nabidka.chyba) return reply.redirect(`${seznamPrace(request)}error=${nabidka.chyba}`);

    const id = generateId();
    const invoiceId = await fakturaPodleCisla(pole.cisloFaktury);
    await sql.begin(async tx => {
      await tx`
        INSERT INTO hr_work_reports ${tx({
          id, ...pole.hodnoty, nabidka_id: nabidka.nabidka_id,
          invoice_id: invoiceId, invoice_number: pole.cisloFaktury,
          created_by: request.user.id, modified_by: request.user.id,
        })}
      `;
      await ulozVazby(tx, id, pole);
    });

    // Rozpis práce a výdajové doklady mají každý své pole, kategorie jde z něj.
    await ulozPrilohy(request, id, soubory.filter(s => s.pole === 'rozpis' || s.pole === 'doklady'),
      s => (s.pole === 'rozpis' ? 'rozpis_prace' : 'vydajovy_doklad'));

    request.log.info({ objednavka: id, userId: request.user.id }, 'vydaná objednávka založena');
    return reply.redirect(`${CESTA}/${id}?saved=1`);
  });

  // ── Detail ───────────────────────────────────────────────────
  fastify.get('/ucetnictvi/vydane-objednavky/:id', async (request, reply) => {
    const data = await podkladDetail(sql, request.params.id);
    if (!data) return reply.code(404).send('Objednávka nenalezena');
    const p = data.podklad;
    const [kVyberu, firmy, nabidkaVidi] = await Promise.all([
      lideKVyberu(p.user_id), firmyKVyberu(),
      p.nabidka_id && smiNabidky(request.user) ? nabidkaViditelna(sql, request.user, p.nabidka_id) : false,
    ]);
    return reply.view('pages/accounting/vydana-objednavka.ejs', {
      pageTitle: 'Vydaná objednávka', currentPath: CESTA,
      user: request.user, ...data, kVyberu, firmy, MENY,
      nabidkaUrl: nabidkaVidi ? `${CESTA_NABIDEK}/${encodeURIComponent(p.nabidka_id)}` : null,
      nelzeSmazat: PROC_NELZE_SMAZAT[prekazkaSmazani(data.podklad)] || null,
      chybaSmazani: PROC_NELZE_SMAZAT[request.query.smazatError] || null,
      KATEGORIE_PRILOH, KATEGORIE_OBJEDNAVKY, PODKLAD_STAVY,
      lokalityPole: lokalityDoPole(data.lokality),
      saved: request.query.saved === '1',
      error: CHYBY[request.query.error] || null,
      rezimUprav: rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Uložení ──────────────────────────────────────────────────
  // Přepisuje všechny sloupce formuláře naráz (docs/moduly.md, režim úprav).
  fastify.post('/ucetnictvi/vydane-objednavky/:id', async (request, reply) => {
    const id = request.params.id;
    const [puvodni] = await sql`
      SELECT w.id, w.invoice_id, w.invoice_number, i.number AS faktura_cislo,
             w.nabidka_id, q.cislo AS nabidka_cislo
        FROM hr_work_reports w
        LEFT JOIN accounting_invoices i ON i.id = w.invoice_id
        LEFT JOIN nabidky q ON q.id = w.nabidka_id
       WHERE w.id = ${id}
    `;
    if (!puvodni) return reply.code(404).send('Objednávka nenalezena');

    const pole = await prectiPole(request.body || {});
    if (pole.chyba) return reply.redirect(`${CESTA}/${encodeURIComponent(id)}?error=${pole.chyba}&upravit=1`);
    const nabidka = await nabidkaZPole(request.user, pole.cisloNabidky, puvodni);
    if (nabidka.chyba) return reply.redirect(`${CESTA}/${encodeURIComponent(id)}?error=${nabidka.chyba}&upravit=1`);

    // Pole ukazuje číslo navázané faktury. Když ho nikdo nezměnil, vazba zůstává,
    // i kdyby se faktura mezitím přečíslovala nebo podklad nesl starší číslo.
    const bezeZmeny = puvodni.invoice_id && pole.cisloFaktury === (puvodni.faktura_cislo ?? '');
    const faktura = bezeZmeny
      ? { invoice_id: puvodni.invoice_id, invoice_number: puvodni.invoice_number }
      : { invoice_id: await fakturaPodleCisla(pole.cisloFaktury), invoice_number: pole.cisloFaktury };

    await sql.begin(async tx => {
      await tx`
        UPDATE hr_work_reports SET ${tx({
          ...pole.hodnoty, ...faktura, nabidka_id: nabidka.nabidka_id, modified_by: request.user.id,
        })}, modified_at = NOW()
         WHERE id = ${id}
      `;
      await ulozVazby(tx, id, pole);
    });
    return reply.redirect(`${CESTA}/${encodeURIComponent(id)}?saved=1`);
  });

  // ── Smazání ──────────────────────────────────────────────────
  // Kontrola a mazání pod zámkem řádku: souběžné uložení s číslem faktury
  // počká a po smazání už nic nenajde. Soubory příloh až po úspěšném zápisu.
  fastify.post('/ucetnictvi/vydane-objednavky/:id/smazat', async (request, reply) => {
    const id = request.params.id;
    const vysledek = await sql.begin(async tx => {
      const [w] = await tx`SELECT * FROM hr_work_reports WHERE id = ${id} FOR UPDATE`;
      if (!w) return null;
      const prekazka = prekazkaSmazani(w);
      if (prekazka) return { prekazka };
      const soubory = await tx`SELECT path FROM attachments WHERE work_report_id = ${id}`;
      await tx`DELETE FROM attachments WHERE work_report_id = ${id}`;
      await tx`DELETE FROM hr_work_reports WHERE id = ${id}`;
      // Soubor, na který ještě něco ukazuje (účtenka, faktura, jiná příloha), zůstane.
      const cesty = soubory.map(x => x.path);
      const drzene = new Set((await tx`SELECT path FROM attachment_files WHERE path = ANY(${cesty})`).map(x => x.path));
      return { w, soubory: cesty.filter(c => !drzene.has(c)), priloh: cesty.length };
    });

    if (!vysledek) return reply.code(404).send('Objednávka nenalezena');
    if (vysledek.prekazka) return reply.redirect(`${CESTA}/${encodeURIComponent(id)}?smazatError=${vysledek.prekazka}`);
    for (const cesta of vysledek.soubory) await deleteAttachment(cesta);
    const { w } = vysledek;
    request.log.info({ objednavka: id, komu: w.user_id, castka: Number(w.total_amount), title: w.title,
      priloh: vysledek.priloh, userId: request.user.id }, 'vydaná objednávka smazána');
    return reply.redirect(`${seznamPrace(request)}smazano=1`);
  });

  // ── Přílohy ──────────────────────────────────────────────────
  fastify.post('/ucetnictvi/vydane-objednavky/:id/prilohy', async (request, reply) => {
    const id = request.params.id;
    const [w] = await sql`SELECT id FROM hr_work_reports WHERE id = ${id}`;
    if (!w) return reply.code(404).send('Objednávka nenalezena');

    const { fields, soubory } = await nactiFormular(request);
    if (!soubory.length) return reply.redirect(`${CESTA}/${encodeURIComponent(id)}?error=soubor`);
    const kategorie = KATEGORIE_OBJEDNAVKY.includes(fields.category) ? fields.category : 'vydajovy_doklad';
    await ulozPrilohy(request, id, soubory, () => kategorie);
    return reply.redirect(`${CESTA}/${encodeURIComponent(id)}?saved=1`);
  });
}
