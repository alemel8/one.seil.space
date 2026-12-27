// Přehledy sekcí Práce, Monitoring, CRM a Obchod: první záložka „Přehled“
// každé sekce v rámci domovské stránky (lišta se stránkami a obdobím, KPI
// karty s mini grafem, graf po krocích, tabulky).
//
// Každá funkce dataXxx vrací totéž:
//   strany   [{ id, nazev, ikona }]  stránky v liště, jen ty, na které uživatel smí
//   obdobi, predchozi, krok, kroky   období a jeho kroky (Práce, CRM, Obchod),
//            stejný tvar jako Finance domovské stránky (src/prehled-domu.js)
//   kpi      { klíč: { hodnota, predtim, format, rada, typ, barva, nazev, popis, varovani, rust } }
//   grafy    { klíč: { format, rady: [{ nazev, barva, data }] } }
//   ukoly    { klíč: [{ klic, nazev, titulek, pocet, ton, href }] }  dlaždice K vyřízení
//   staty    { klíč: [{ klic, nazev, hodnota, pod, ton, href }] }   malé dlaždice
//   tabulky  { klíč: [...] }   řádky tabulek, kreslí je šablona
//   vidi     { … }             co z toho uživatel smí (šablona podle toho kreslí karty)
//
// KPI a grafy kreslí public/js/domov.js (renderSekce) z JSON vloženého do
// stránky, tabulky a dlaždice šablona rovnou. Změna období stránku načte
// znovu s ?obdobi=, data se nestahují zvlášť.
//
// Práva: přehled sám pouští isAllowed (prehledSekce v src/access.js), každá
// karta se ale řídí stránkou, ze které bere čísla: tržby od firem jen
// s Vydanými fakturami, pletařky jen s Pletařkami, sklad jen se Skladem.
//
// Jména firem, úkolů a karet jsou data od uživatelů: šablona je vypisuje
// přes <%= %>, skript jen přes textContent.

import { ukolVRozsahu, znakPodprojektu } from './ukoly.js';
import { krokyObdobi, obdobiPrehledu, predchoziObdobi, radaPodleKroku } from './prehled-domu.js';
import { prazskyCas, pridejDny } from './prazsky-cas.js';
import { stavDomeny, hostPodDomenou, DOMENA_VAROVANI_DNI } from './domeny.js';
import { sVzhledem } from './eshop-vzhled.js';
import { PODEZRELE_HODIN, TASK_STAVY, hodinyMinuty } from './prace.js';
import { NOVE_DNI } from './pletarky.js';
import { DRUHY_PROBLEMU_SKLADU } from './routes/obchod-sklad.js';
import { DRUHY_PROBLEMU_KATALOGU } from './routes/obchod-katalog.js';

// ── Společné ─────────────────────────────────────────────────────

/** Smí uživatel klíč? Bez user.can (testy, skripty) platí isAllowed přes can. */
const smiFn = (user) => (klic) => Boolean(user && (typeof user.can !== 'function' || user.can(klic)));

/** Období, předchozí období a kroky grafu z ?obdobi= (jako domovská stránka). */
function obdobiZDotazu(query, ted) {
  const dnes = prazskyCas(ted).datum;
  const obdobi = obdobiPrehledu(query, dnes);
  const predchozi = predchoziObdobi(obdobi.od, obdobi.do, dnes);
  const { krok, kroky } = krokyObdobi(obdobi.od, obdobi.do, dnes);
  return { dnes, obdobi: { ...obdobi, dnes }, predchozi, krok, kroky };
}

/** Pražské hranice období pro sloupec timestamptz (vzor src/prehled-domu.js). */
const vObdobi = (sql, sloupec, od, doDne) => sql`
  ${sql.unsafe(sloupec)} >= (${od}::date::timestamp AT TIME ZONE 'Europe/Prague')
  AND ${sql.unsafe(sloupec)} < ((${doDne}::date + 1)::timestamp AT TIME ZONE 'Europe/Prague')`;

/** Klíč kroku pro sloupec timestamptz v pražském čase. */
const krokCasu = (sql, krok, sloupec) =>
  sql`to_char(date_trunc(${krok}, ${sql.unsafe(sloupec)} AT TIME ZONE 'Europe/Prague'), 'YYYY-MM-DD')`;

/** Řádky { b, …hodnoty } na řady podle kroků: { klic: [hodnota po krocích] }. */
function rady(radky, kroky, klice) {
  const out = {};
  for (const k of klice) {
    const mapa = {};
    for (const r of radky) mapa[r.b] = (mapa[r.b] || 0) + (Number(r[k]) || 0);
    out[k] = radaPodleKroku(mapa, kroky);
  }
  return out;
}

const soucet = (pole) => pole.reduce((s, v) => s + (Number(v) || 0), 0);
const halere = (v) => Math.round((Number(v) || 0) * 100) / 100;
const podil = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const tvar = (n, jeden, dva, pet) => (n === 1 ? jeden : n >= 2 && n <= 4 ? dva : pet);

/** Ikony stránek v liště (obsah SVG 24×24). */
const IKONY = {
  cas: '<circle cx="12" cy="13" r="8"/><polyline points="12 9 12 13 15 15"/><line x1="9" y1="2" x2="15" y2="2"/>',
  ukoly: '<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  server: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
  domeny: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  zakaznici: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  pletarky: '<path d="M12 21s-7-4.35-7-10a4 4 0 0 1 7-2.65A4 4 0 0 1 19 11c0 5.65-7 10-7 10z"/>',
  sklad: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
  katalog: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/>',
};

/** Stránka lišty a její výběr z ?strana= (neznámá = první). */
const strana = (id, nazev, ikona) => ({ id, nazev, ikona: IKONY[ikona] });
export function vybranaStrana(strany, hodnota) {
  return strany.some(s => s.id === hodnota) ? hodnota : strany[0]?.id ?? null;
}

// ════════════════════════════════════════════════════════════════
//  PRÁCE
// ════════════════════════════════════════════════════════════════
// Čas je vždy jen přihlášeného (jako Můj čas a Výkazy), úkoly v rozsahu
// seznamu Úkolů (src/ukoly.js: správce všechny, ostatní svoje). Tým (čas
// všech lidí) vidí jen správce, jako cizí výkaz.

const POPIS_STAVU = Object.fromEntries(TASK_STAVY);

export async function dataPrace(sql, user, query = {}, ted = new Date()) {
  const smi = smiFn(user);
  const vidi = {
    cas: smi('prace.muj-cas') || smi('prace.vykazy'),
    ukoly: smi('prace.ukoly'),
    vykazy: smi('prace.vykazy'),
    tym: Boolean(user?.is_admin) && smi('prace.vykazy'),
  };
  const { dnes, obdobi, predchozi, krok, kroky } = obdobiZDotazu(query, ted);
  const uid = user?.id ?? null;
  const rozsah = ukolVRozsahu(sql, user, 'tasks');
  const rozsahT = ukolVRozsahu(sql, user, 't');
  const strany = [];
  if (vidi.cas) strany.push(strana('cas', 'Můj čas', 'cas'));
  if (vidi.ukoly) strany.push(strana('ukoly', 'Úkoly', 'ukoly'));

  // Den záznamu jako ve Výkazu (started_at::date), ať součty sedí s ním.
  const casVObdobi = (od, doDne) => sql`started_at::date BETWEEN ${od} AND ${doDne} AND ended_at IS NOT NULL`;
  const nic = Promise.resolve([]);

  const [casKroky, [casPred], kamCas, [problemy], ukolyKroky, [ukolyPred], [stavy], terminy, tym, noveUkolyKroky] = await Promise.all([
    vidi.cas ? sql`
      SELECT to_char(date_trunc(${krok}, started_at::date), 'YYYY-MM-DD') AS b,
             COALESCE(SUM(duration_seconds), 0)::int AS s,
             COALESCE(SUM(duration_seconds) FILTER (WHERE billable), 0)::int AS sf,
             COALESCE(SUM(duration_seconds / 3600.0 * hourly_rate) FILTER (WHERE hourly_rate IS NOT NULL), 0)::float8 AS kc,
             COUNT(*)::int AS n,
             COUNT(*) FILTER (WHERE hourly_rate IS NOT NULL)::int AS se_sazbou
        FROM time_entries WHERE user_id = ${uid} AND ${casVObdobi(obdobi.od, obdobi.do)}
       GROUP BY 1` : nic,
    vidi.cas ? sql`
      SELECT COALESCE(SUM(duration_seconds), 0)::int AS s,
             COALESCE(SUM(duration_seconds) FILTER (WHERE billable), 0)::int AS sf,
             COALESCE(SUM(duration_seconds / 3600.0 * hourly_rate) FILTER (WHERE hourly_rate IS NOT NULL), 0)::float8 AS kc
        FROM time_entries WHERE user_id = ${uid} AND ${casVObdobi(predchozi.od, predchozi.do)}` : [{}],
    vidi.cas ? sql`
      SELECT t.task_id, u.code, u.summary, c.name AS klient,
             SUM(t.duration_seconds)::int AS s, COUNT(*)::int AS n
        FROM time_entries t
        LEFT JOIN tasks u ON u.id = t.task_id
        LEFT JOIN crm_companies c ON c.id = u.company_id
       WHERE t.user_id = ${uid} AND t.started_at::date BETWEEN ${obdobi.od} AND ${obdobi.do} AND t.ended_at IS NOT NULL
       GROUP BY t.task_id, u.code, u.summary, c.name
       ORDER BY s DESC, u.code NULLS LAST
       LIMIT 10` : nic,
    vidi.cas || vidi.ukoly ? sql`
      SELECT (SELECT COUNT(*)::int FROM time_entries
               WHERE user_id = ${uid} AND ended_at IS NULL
                 AND started_at < NOW() - make_interval(hours => ${PODEZRELE_HODIN})) AS zapomenute,
             (SELECT COUNT(*)::int FROM time_entries
               WHERE user_id = ${uid} AND ${casVObdobi(obdobi.od, obdobi.do)} AND task_id IS NULL) AS bez_ukolu,
             (SELECT COUNT(*)::int FROM tasks
               WHERE assignee_id = ${uid} AND status <> 'done' AND due_date < ${dnes}::date) AS po_terminu` : [{}],
    vidi.ukoly ? sql`
      SELECT ${krokCasu(sql, krok, 'done_at')} AS b, COUNT(*)::int AS n,
             COUNT(*) FILTER (WHERE assignee_id = ${uid})::int AS moje
        FROM tasks WHERE status = 'done' AND done_at IS NOT NULL AND ${vObdobi(sql, 'done_at', obdobi.od, obdobi.do)}
         AND ${rozsah}
       GROUP BY 1` : nic,
    vidi.ukoly ? sql`
      SELECT COUNT(*)::int AS n FROM tasks
       WHERE status = 'done' AND done_at IS NOT NULL AND ${vObdobi(sql, 'done_at', predchozi.od, predchozi.do)}
         AND ${rozsah}` : [{}],
    vidi.ukoly ? sql`
      SELECT COUNT(*) FILTER (WHERE status = 'todo')::int AS todo,
             COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress,
             COUNT(*) FILTER (WHERE status = 'testing')::int AS testing,
             COUNT(*) FILTER (WHERE status = 'on_hold')::int AS on_hold,
             COUNT(*) FILTER (WHERE status <> 'done' AND due_date < ${dnes}::date)::int AS po_terminu,
             COUNT(*) FILTER (WHERE status = 'done' AND done_at IS NOT NULL
                                AND ${vObdobi(sql, 'done_at', obdobi.od, obdobi.do)})::int AS hotovo
        FROM tasks WHERE ${rozsah} AND parent_id IS NULL` : [{}],
    vidi.ukoly ? sql`
      SELECT t.id, t.code, t.summary, t.status, t.due_date::text AS termin,
             -- Klient a podprojekt jako v seznamu Úkolů: „SEIL s.r.o. · ISVANA“.
             NULLIF(CONCAT_WS(' · ', c.name, pi.name), '') AS klient,
             c.name AS firma, pi.name AS podprojekt, pi.type AS podprojekt_typ,
             s.name AS eshop_nazev, s.logo_mark_url AS eshop_logo, s.color_primary AS eshop_barva,
             u.first_name, u.last_name
        FROM tasks t
        LEFT JOIN crm_companies c ON c.id = t.company_id
        LEFT JOIN project_items pi ON pi.id = t.project_item_id
        LEFT JOIN shops s ON s.id = pi.shop_id
        LEFT JOIN users u ON u.id = t.assignee_id
       WHERE t.status <> 'done' AND t.due_date IS NOT NULL AND ${rozsahT}
       ORDER BY t.due_date, t.seq DESC NULLS LAST, t.id
       LIMIT 12` : nic,
    vidi.tym ? sql`
      SELECT us.public_id, us.first_name, us.last_name,
             COALESCE(SUM(e.duration_seconds), 0)::int AS s,
             COALESCE(SUM(e.duration_seconds) FILTER (WHERE e.billable), 0)::int AS sf,
             COUNT(*) FILTER (WHERE e.ended_at IS NOT NULL)::int AS n,
             BOOL_OR(e.ended_at IS NULL) AS bezi
        FROM time_entries e JOIN users us ON us.id = e.user_id
       WHERE (e.started_at::date BETWEEN ${obdobi.od} AND ${obdobi.do}) OR e.ended_at IS NULL
       GROUP BY us.id, us.public_id, us.first_name, us.last_name
       ORDER BY s DESC, us.last_name
       LIMIT 12` : nic,
    vidi.ukoly ? sql`
      SELECT ${krokCasu(sql, krok, 'created_at')} AS b, COUNT(*)::int AS n
        FROM tasks WHERE ${vObdobi(sql, 'created_at', obdobi.od, obdobi.do)} AND ${rozsah}
       GROUP BY 1` : nic,
  ]);

  const kpi = {};
  const ukoly = {};
  const tabulky = {};
  const grafy = {};
  const staty = {};

  if (vidi.cas) {
    const r = rady(casKroky, kroky, ['s', 'sf', 'kc']);
    const celkem = soucet(r.s);
    const fakt = soucet(r.sf);
    const kc = soucet(r.kc);
    const zaznamu = soucet(casKroky.map(x => x.n));
    const seSazbou = soucet(casKroky.map(x => x.se_sazbou));
    const dniSPraci = casKroky.filter(x => x.s > 0).length;
    kpi.odpracovano = {
      nazev: 'Odpracováno', hodnota: celkem, predtim: casPred.s ?? 0, format: 'cas', rada: r.s, barva: 'prijmy',
      popis: zaznamu ? `${zaznamu} ${tvar(zaznamu, 'záznam', 'záznamy', 'záznamů')}${krok === 'day' && dniSPraci ? ` · ${dniSPraci} ${tvar(dniSPraci, 'den', 'dny', 'dní')} s prací` : ''}` : 'Žádný záznam v období',
    };
    kpi.fakturovatelne = {
      nazev: 'Fakturovatelné', hodnota: fakt, predtim: casPred.sf ?? 0, format: 'cas', rada: r.sf, barva: 'reklama',
      popis: celkem ? `${podil(fakt, celkem).toLocaleString('cs-CZ')} % odpracovaného času` : 'Žádný záznam v období',
    };
    kpi.hodnota = {
      nazev: 'Hodnota práce', hodnota: seSazbou ? halere(kc) : null, predtim: seSazbou ? halere(casPred.kc) : null,
      format: 'kc', rada: r.kc, barva: 'zisk',
      popis: !zaznamu ? 'Hodiny × sazba' : seSazbou < zaznamu ? `Bez sazby ${zaznamu - seSazbou} ${tvar(zaznamu - seSazbou, 'záznam', 'záznamy', 'záznamů')}` : 'Hodiny × hodinová sazba',
      varovani: Boolean(zaznamu && seSazbou && seSazbou < zaznamu),
    };
    grafy.cas = {
      format: 'cas', skladany: true,
      rady: [
        { nazev: 'Fakturovatelné', barva: 'prijmy', data: r.sf },
        { nazev: 'Ostatní', barva: 'slate', data: r.s.map((v, i) => Math.max(0, v - r.sf[i])) },
      ],
    };
    tabulky.kamCas = kamCas.map(x => ({ ...x, podil: podil(x.s, celkem) }));
  }

  if (vidi.ukoly) {
    const r = rady(ukolyKroky, kroky, ['n', 'moje']);
    kpi.hotoveUkoly = {
      nazev: 'Dokončené úkoly', hodnota: soucet(r.n), predtim: ukolyPred.n ?? 0, format: 'cele', rada: r.n, typ: 'sloupce', barva: 'prijmy',
      popis: `Z toho moje: ${soucet(r.moje)}`,
    };
    grafy.ukoly = {
      format: 'cele',
      rady: [
        { nazev: 'Nové', barva: 'reklama', data: rady(noveUkolyKroky, kroky, ['n']).n },
        { nazev: 'Hotové', barva: 'prijmy', data: r.n },
      ],
    };
    staty.ukoly = [
      { klic: 'todo', nazev: POPIS_STAVU.todo, hodnota: stavy.todo, href: '/prace/ukoly?stav=todo' },
      { klic: 'in_progress', nazev: POPIS_STAVU.in_progress, hodnota: stavy.in_progress, href: '/prace/ukoly?stav=in_progress', ton: stavy.in_progress ? 'ok' : '' },
      { klic: 'testing', nazev: POPIS_STAVU.testing, hodnota: stavy.testing, href: '/prace/ukoly?stav=testing' },
      { klic: 'on_hold', nazev: POPIS_STAVU.on_hold, hodnota: stavy.on_hold, href: '/prace/ukoly?stav=on_hold', ton: stavy.on_hold ? 'pozor' : '' },
      { klic: 'po_terminu', nazev: 'Po termínu', hodnota: stavy.po_terminu, href: '/prace/ukoly', ton: stavy.po_terminu ? 'chyba' : 'ok' },
      { klic: 'hotovo', nazev: 'Hotovo v období', hodnota: stavy.hotovo, href: '/prace/ukoly?stav=done', ton: 'ok' },
    ];
    tabulky.terminy = terminy.map(t => ({
      ...t, stav: POPIS_STAVU[t.status] || t.status, poTerminu: t.termin < dnes, dnes: t.termin === dnes,
      resitel: [t.first_name, t.last_name].filter(Boolean).join(' '),
      znak: znakPodprojektu({ ...t, klient: t.firma }),
    }));
  }

  ukoly.prace = [];
  if (vidi.ukoly) ukoly.prace.push({ klic: 'po-terminu', nazev: 'Po termínu', titulek: 'Moje nehotové úkoly po termínu', pocet: problemy.po_terminu ?? 0, ton: 'chyba', href: '/prace/ukoly', ikona: 'hodiny' });
  if (vidi.cas) {
    ukoly.prace.push({ klic: 'zapomenute', nazev: 'Zapomenuté stopky', titulek: `Stopky běží déle než ${PODEZRELE_HODIN} h`, pocet: problemy.zapomenute ?? 0, ton: 'chyba', href: '/prace', ikona: 'stopky' });
    ukoly.prace.push({ klic: 'bez-ukolu', nazev: 'Bez úkolu', titulek: 'Záznamy v období bez přiřazeného úkolu', pocet: problemy.bez_ukolu ?? 0, ton: 'ceka', href: vidi.vykazy ? '/prace/vykazy' : '/prace', ikona: 'seznam' });
  }

  if (vidi.tym) {
    tabulky.tym = tym.map(t => ({ ...t, jmeno: [t.first_name, t.last_name].filter(Boolean).join(' ') || '(bez jména)' }));
  }

  return { strany, obdobi, predchozi, krok, kroky, kpi, grafy, ukoly, staty, tabulky, vidi };
}

// ════════════════════════════════════════════════════════════════
//  MONITORING
// ════════════════════════════════════════════════════════════════
// Server a aplikace kreslí domov.js z dat domovské stránky (dataMonitoringu
// v src/routes/dashboard.js), tady jsou domény, certifikáty a nasazení.

export async function dataMonitoringSekce(sql, user, ted = new Date()) {
  const smi = smiFn(user);
  const vidi = {
    server: smi('monitoring.vps'),
    domeny: smi('monitoring.domeny'),
    healthchecky: smi('monitoring.healthchecky'),
  };
  const dnes = prazskyCas(ted).datum;
  const strany = [];
  // Id „monitoring“: tak stránku serveru zná domov.js (výběr okna, obnova).
  if (vidi.server) strany.push(strana('monitoring', 'Server a aplikace', 'server'));
  if (vidi.domeny || vidi.server) strany.push(strana('domeny', vidi.domeny ? 'Domény a nasazení' : 'Nasazení', 'domeny'));

  const nic = Promise.resolve([]);
  const [domeny, certy, nasazeni, [souhrnNasazeni]] = await Promise.all([
    vidi.domeny ? sql`
      SELECT d.id, d.name, d.registrar, d.expires_on::text AS expires_on, p.name AS projekt
        FROM domains d LEFT JOIN projects p ON p.id = d.project_id
       ORDER BY d.expires_on NULLS LAST, d.name` : nic,
    vidi.domeny ? sql`SELECT url, ssl_expires_at, ssl_error FROM healthchecks WHERE active AND url ILIKE 'https://%'` : nic,
    vidi.server ? sql`
      SELECT d.app_name, d.status, d.commit_sha, d.commit_message, d.url, d.occurred_at, p.name AS projekt
        FROM app_deployments d
        LEFT JOIN project_items pi ON pi.id = d.project_item_id
        LEFT JOIN projects p ON p.id = pi.project_id
       ORDER BY d.occurred_at DESC, d.id DESC
       LIMIT 12` : nic,
    vidi.server ? sql`
      SELECT COUNT(*)::int AS n,
             COUNT(*) FILTER (WHERE status = 'chyba')::int AS chyby,
             COUNT(*) FILTER (WHERE status = 'probiha')::int AS probiha
        FROM app_deployments WHERE occurred_at >= NOW() - interval '7 days'` : [{}],
  ]);

  const hostitel = (url) => { try { return new URL(url).hostname; } catch { return ''; } };
  const dniDoCasu = (t) => (t ? Math.floor((new Date(t) - ted) / 864e5) : null);
  // Certifikát bez data na konec; dvojí Infinity by v rozdílu dalo NaN.
  const konec = (h) => (h.ssl_expires_at ? new Date(h.ssl_expires_at).getTime() : Infinity);
  const tabulky = {};
  const staty = { domeny: [] };

  if (vidi.domeny) {
    const radky = domeny.map(d => {
      const ssl = certy.filter(h => hostPodDomenou(hostitel(h.url), d.name))
        .sort((a, b) => (konec(a) > konec(b)) - (konec(a) < konec(b)))[0] ?? null;
      return { ...d, stav: stavDomeny(d, dnes), sslDni: ssl ? dniDoCasu(ssl.ssl_expires_at) : null, sslChyba: ssl?.ssl_error || '' };
    });
    tabulky.domeny = radky;
    const brzy = radky.filter(d => d.stav.dni !== null && d.stav.dni >= 0 && d.stav.dni <= DOMENA_VAROVANI_DNI).length;
    const po = radky.filter(d => d.stav.dni !== null && d.stav.dni < 0).length;
    const sslDni = certy.map(h => dniDoCasu(h.ssl_expires_at)).filter(v => v !== null);
    const nejblizsiSsl = sslDni.length ? Math.min(...sslDni) : null;
    const sslBrzy = sslDni.filter(v => v <= 14).length;
    staty.domeny.push(
      { klic: 'celkem', nazev: 'Domény', hodnota: radky.length, href: '/monitoring/domeny' },
      { klic: 'brzy', nazev: `Vyprší do ${DOMENA_VAROVANI_DNI} dní`, hodnota: brzy, ton: brzy ? 'pozor' : 'ok', href: '/monitoring/domeny' },
      { klic: 'po', nazev: 'Po expiraci', hodnota: po, ton: po ? 'chyba' : 'ok', href: '/monitoring/domeny' },
      { klic: 'ssl', nazev: 'SSL do 14 dní', hodnota: sslBrzy, pod: nejblizsiSsl === null ? 'bez certifikátů' : `nejbližší za ${nejblizsiSsl} ${tvar(nejblizsiSsl, 'den', 'dny', 'dní')}`, ton: sslBrzy ? 'pozor' : 'ok' },
    );
  }
  if (vidi.server) {
    tabulky.nasazeni = nasazeni;
    staty.domeny.push(
      { klic: 'nasazeni', nazev: 'Nasazení za 7 dní', hodnota: souhrnNasazeni.n ?? 0, pod: souhrnNasazeni.probiha ? `${souhrnNasazeni.probiha} probíhá` : '' },
      { klic: 'chyby', nazev: 'Neúspěšná nasazení', hodnota: souhrnNasazeni.chyby ?? 0, pod: 'za 7 dní', ton: souhrnNasazeni.chyby ? 'chyba' : 'ok' },
    );
  }
  return { strany, staty, tabulky, vidi };
}

// ════════════════════════════════════════════════════════════════
//  CRM
// ════════════════════════════════════════════════════════════════

export async function dataCrm(sql, user, query = {}, ted = new Date()) {
  const smi = smiFn(user);
  const vidi = {
    firmy: smi('crm.firmy'),
    kontakty: smi('crm.kontakty'),
    pletarky: smi('crm.pletarky'),
    // Tržby firem jsou čísla z vydaných faktur: jen s jejich právem.
    trzby: smi('crm.firmy') && smi('ucetnictvi.vydane-faktury'),
  };
  const { dnes, obdobi, predchozi, krok, kroky } = obdobiZDotazu(query, ted);
  const strany = [];
  if (vidi.firmy || vidi.kontakty) strany.push(strana('zakaznici', 'Zákazníci', 'zakaznici'));
  if (vidi.pletarky) strany.push(strana('pletarky', 'Pletařky', 'pletarky'));

  const nic = Promise.resolve([]);
  const fakturaCzk = sql`castka_czk(f.total_amount, f.currency, COALESCE(f.taxable_date, f.issue_date))`;
  // Tržby: vydané faktury snížené o platné dobropisy (migrace 100), jako src/finance.js.
  const vydaneSDobropisy = sql`(f.type = 'issued' OR (f.type = 'dobropis' AND f.status <> 'Storno'))`;
  const do60 = pridejDny(dnes, 60);

  const [firmyKroky, [firmyPred], kontaktyKroky, [kontaktyPred], interakceKroky, [interakcePred], [vyrizeni],
    trzbyKroky, [trzbyPred], zakaznici, novaFirmy, pletarkyKroky, [pletarkyPred], [pletarkySouhrn], novePletarky] = await Promise.all([
    vidi.firmy ? sql`SELECT ${krokCasu(sql, krok, 'created_at')} AS b, COUNT(*)::int AS n
                       FROM crm_companies WHERE ${vObdobi(sql, 'created_at', obdobi.od, obdobi.do)} GROUP BY 1` : nic,
    vidi.firmy ? sql`SELECT COUNT(*)::int AS n, (SELECT COUNT(*)::int FROM crm_companies) AS celkem
                       FROM crm_companies WHERE ${vObdobi(sql, 'created_at', predchozi.od, predchozi.do)}` : [{}],
    vidi.kontakty ? sql`SELECT ${krokCasu(sql, krok, 'created_at')} AS b, COUNT(*)::int AS n,
                               COUNT(*) FILTER (WHERE is_registered)::int AS reg
                          FROM crm_contacts WHERE ${vObdobi(sql, 'created_at', obdobi.od, obdobi.do)} GROUP BY 1` : nic,
    vidi.kontakty ? sql`SELECT COUNT(*)::int AS n, (SELECT COUNT(*)::int FROM crm_contacts) AS celkem
                          FROM crm_contacts WHERE ${vObdobi(sql, 'created_at', predchozi.od, predchozi.do)}` : [{}],
    vidi.firmy ? sql`SELECT ${krokCasu(sql, krok, 'occurred_at')} AS b, COUNT(*)::int AS n
                       FROM crm_interactions WHERE ${vObdobi(sql, 'occurred_at', obdobi.od, obdobi.do)} GROUP BY 1` : nic,
    vidi.firmy ? sql`SELECT COUNT(*)::int AS n FROM crm_interactions
                      WHERE ${vObdobi(sql, 'occurred_at', predchozi.od, predchozi.do)}` : [{}],
    vidi.firmy ? sql`
      SELECT (SELECT COUNT(*)::int FROM crm_interactions
               WHERE follow_up_date IS NOT NULL AND NOT follow_up_done AND follow_up_date <= ${dnes}::date) AS follow_upy,
             (SELECT COUNT(*)::int FROM crm_contracts
               WHERE end_date BETWEEN ${dnes}::date AND ${do60}::date AND status = 'Aktivní') AS smlouvy` : [{}],
    vidi.trzby ? sql`
      SELECT to_char(date_trunc(${krok}, f.issue_date::timestamp), 'YYYY-MM-DD') AS b,
             COALESCE(SUM(${fakturaCzk}), 0)::float8 AS v, COUNT(*)::int AS n,
             COUNT(*) FILTER (WHERE ${fakturaCzk} IS NULL)::int AS bez_kurzu
        FROM accounting_invoices f
       WHERE ${vydaneSDobropisy} AND f.crm_company_id IS NOT NULL AND f.issue_date BETWEEN ${obdobi.od} AND ${obdobi.do}
       GROUP BY 1` : nic,
    vidi.trzby ? sql`
      SELECT COALESCE(SUM(${fakturaCzk}), 0)::float8 AS v FROM accounting_invoices f
       WHERE ${vydaneSDobropisy} AND f.crm_company_id IS NOT NULL AND f.issue_date BETWEEN ${predchozi.od} AND ${predchozi.do}` : [{}],
    vidi.trzby ? sql`
      SELECT c.id, c.name, c.city, COUNT(*)::int AS faktur, COALESCE(SUM(${fakturaCzk}), 0)::float8 AS v,
             MAX(f.issue_date)::text AS posledni
        FROM accounting_invoices f JOIN crm_companies c ON c.id = f.crm_company_id
       WHERE ${vydaneSDobropisy} AND f.issue_date BETWEEN ${obdobi.od} AND ${obdobi.do}
       GROUP BY c.id, c.name, c.city
       ORDER BY v DESC, c.name
       LIMIT 10` : nic,
    vidi.firmy && !vidi.trzby ? sql`
      SELECT id, name, city, ico, created_at FROM crm_companies
       ORDER BY created_at DESC, id DESC LIMIT 10` : nic,
    vidi.pletarky ? sql`SELECT ${krokCasu(sql, krok, 'registrovana_at')} AS b, COUNT(*)::int AS n
                          FROM pletarky WHERE ${vObdobi(sql, 'registrovana_at', obdobi.od, obdobi.do)} GROUP BY 1` : nic,
    vidi.pletarky ? sql`SELECT COUNT(*)::int AS n FROM pletarky
                         WHERE ${vObdobi(sql, 'registrovana_at', predchozi.od, predchozi.do)}` : [{}],
    vidi.pletarky ? sql`
      SELECT COUNT(*) FILTER (WHERE profil_smazan_at IS NULL AND stav = 'spolupracuje')::int AS spolupracuje,
             COUNT(*) FILTER (WHERE stav = 'nespolupracuje')::int AS nespolupracuje,
             COUNT(*) FILTER (WHERE profil_smazan_at IS NULL AND registrovana_at >= NOW() - make_interval(days => ${NOVE_DNI}))::int AS nove,
             COUNT(*) FILTER (WHERE profil_smazan_at IS NULL AND stav = 'spolupracuje' AND pozvanka_odeslana_at IS NULL)::int AS bez_pozvanky,
             COUNT(*) FILTER (WHERE profil_smazan_at IS NULL AND email_overen_at IS NULL)::int AS neovereny,
             COUNT(*) FILTER (WHERE smazat_po <= ${dnes}::date)::int AS ke_smazani
        FROM pletarky` : [{}],
    vidi.pletarky ? sql`
      SELECT p.id, p.region, p.stav, p.registrovana_at, p.email_overen_at, p.pozvanka_odeslana_at,
             c.first_name, c.last_name, s.name AS eshop
        FROM pletarky p
        JOIN crm_contacts c ON c.id = p.contact_id
        JOIN shops s ON s.id = p.shop_id
       WHERE p.profil_smazan_at IS NULL
       ORDER BY p.registrovana_at DESC, p.id DESC
       LIMIT 10` : nic,
  ]);

  const kpi = {};
  const grafy = {};
  const tabulky = {};
  const staty = {};
  const ukoly = { crm: [] };
  const radyGrafu = [];

  if (vidi.firmy) {
    const r = rady(firmyKroky, kroky, ['n']);
    kpi.noveFirmy = { nazev: 'Nové firmy', hodnota: soucet(r.n), predtim: firmyPred.n ?? 0, format: 'cele', rada: r.n, typ: 'sloupce', barva: 'prijmy',
      popis: `Celkem ${(firmyPred.celkem ?? 0).toLocaleString('cs-CZ')} ${tvar(firmyPred.celkem ?? 0, 'firma', 'firmy', 'firem')} v CRM` };
    radyGrafu.push({ nazev: 'Firmy', barva: 'prijmy', data: r.n });
    const ri = rady(interakceKroky, kroky, ['n']);
    kpi.interakce = { nazev: 'Interakce', hodnota: soucet(ri.n), predtim: interakcePred.n ?? 0, format: 'cele', rada: ri.n, typ: 'sloupce', barva: 'reklama',
      popis: 'Schůzky, hovory a e-maily u firem' };
    ukoly.crm.push(
      { klic: 'follow-upy', nazev: 'Follow-upy', titulek: 'Nesplněné follow-upy s termínem dnes nebo dřív', pocet: vyrizeni.follow_upy ?? 0, ton: 'chyba', href: '/crm/firmy', ikona: 'zvonek' },
      { klic: 'smlouvy', nazev: 'Končící smlouvy', titulek: 'Smlouvy, které skončí do 60 dní', pocet: vyrizeni.smlouvy ?? 0, ton: 'ceka', href: '/crm/firmy', ikona: 'dokument' },
    );
  }
  if (vidi.kontakty) {
    const r = rady(kontaktyKroky, kroky, ['n', 'reg']);
    kpi.noveKontakty = { nazev: 'Nové kontakty', hodnota: soucet(r.n), predtim: kontaktyPred.n ?? 0, format: 'cele', rada: r.n, typ: 'sloupce', barva: 'reklama',
      popis: `Z toho registrovaných v e-shopu: ${soucet(r.reg)}` };
    radyGrafu.push({ nazev: 'Kontakty', barva: 'reklama', data: r.n });
  }
  if (vidi.trzby) {
    const r = rady(trzbyKroky, kroky, ['v']);
    const faktur = soucet(trzbyKroky.map(x => x.n));
    const bezKurzu = soucet(trzbyKroky.map(x => x.bez_kurzu));
    kpi.trzby = { nazev: 'Tržby od firem', hodnota: halere(soucet(r.v)), predtim: halere(trzbyPred.v), format: 'kc', rada: r.v, barva: 'zisk',
      popis: bezKurzu ? `Bez kurzu ČNB, v součtu chybí: ${bezKurzu}` : `${faktur} ${tvar(faktur, 'vydaná faktura', 'vydané faktury', 'vydaných faktur')} firmám s DPH`,
      varovani: bezKurzu > 0 };
    const celkem = soucet(zakaznici.map(z => z.v));
    tabulky.zakaznici = zakaznici.map(z => ({ ...z, v: halere(z.v), podil: podil(z.v, celkem) }));
  } else if (vidi.firmy) {
    tabulky.noveFirmy = novaFirmy;
  }
  if (vidi.pletarky) {
    const r = rady(pletarkyKroky, kroky, ['n']);
    const s = pletarkySouhrn;
    kpi.pletarky = { nazev: 'Nové pletařky', hodnota: soucet(r.n), predtim: pletarkyPred.n ?? 0, format: 'cele', rada: r.n, typ: 'sloupce', barva: 'faktury',
      popis: `Spolupracuje ${s.spolupracuje ?? 0}` };
    radyGrafu.push({ nazev: 'Pletařky', barva: 'faktury', data: r.n });
    ukoly.crm.push({ klic: 'ke-smazani', nazev: 'Ke smazání', titulek: 'Profily pletařek po lhůtě uchování', pocet: s.ke_smazani ?? 0, ton: 'ceka', href: '/crm/pletarky?tab=ke-smazani', ikona: 'kos' });
    staty.pletarky = [
      { klic: 'spolupracuje', nazev: 'Spolupracuje', hodnota: s.spolupracuje ?? 0, href: '/crm/pletarky?tab=spolupracuje', ton: 'ok' },
      { klic: 'nove', nazev: `Nové (${NOVE_DNI} dní)`, hodnota: s.nove ?? 0, href: '/crm/pletarky?tab=nove' },
      { klic: 'bez-pozvanky', nazev: 'Bez pozvánky', hodnota: s.bez_pozvanky ?? 0, pod: 'spolupracuje, pozvánka neodešla', ton: s.bez_pozvanky ? 'pozor' : 'ok', href: '/crm/pletarky?tab=spolupracuje' },
      { klic: 'neovereny', nazev: 'Neověřený e-mail', hodnota: s.neovereny ?? 0, ton: s.neovereny ? 'pozor' : 'ok', href: '/crm/pletarky?tab=vse' },
      { klic: 'nespolupracuje', nazev: 'Nespolupracuje', hodnota: s.nespolupracuje ?? 0, href: '/crm/pletarky?tab=nespolupracuje' },
      { klic: 'ke-smazani', nazev: 'Ke smazání', hodnota: s.ke_smazani ?? 0, ton: s.ke_smazani ? 'chyba' : 'ok', href: '/crm/pletarky?tab=ke-smazani' },
    ];
    tabulky.pletarky = novePletarky.map(p => ({ ...p, jmeno: [p.first_name, p.last_name].filter(Boolean).join(' ') || '(bez jména)' }));
  }
  if (radyGrafu.length) grafy.zakaznici = { format: 'cele', skladany: true, rady: radyGrafu };

  return { strany, obdobi, predchozi, krok, kroky, kpi, grafy, ukoly, staty, tabulky, vidi };
}

// ════════════════════════════════════════════════════════════════
//  OBCHOD
// ════════════════════════════════════════════════════════════════
// Sklad je společný všem e-shopům; katalog a slevové kódy po e-shopech.
// Hodnota skladu = zásoba × poslední nákupní cena karty (bez DPH), stejně
// jako sloupec Poslední cena v Obchod → Sklad.

export async function dataObchod(sql, user, query = {}, ted = new Date()) {
  const smi = smiFn(user);
  const vidi = {
    sklad: smi('obchod.sklad'),
    katalog: smi('obchod.katalog'),
    slevy: smi('obchod.slevy'),
  };
  const { dnes, obdobi, predchozi, krok, kroky } = obdobiZDotazu(query, ted);
  const strany = [];
  if (vidi.sklad) strany.push(strana('sklad', 'Sklad', 'sklad'));
  if (vidi.katalog || vidi.slevy) strany.push(strana('katalog', vidi.katalog ? (vidi.slevy ? 'Katalog a slevy' : 'Katalog') : 'Slevové kódy', 'katalog'));

  const nic = Promise.resolve([]);
  const [pohybyKroky, [pohybyPred], [zasoba], [frontaSkladu], vydavane, katalogy, [problemyKatalogu], kody, [slevyObdobi], [slevyPred]] = await Promise.all([
    vidi.sklad ? sql`
      SELECT ${krokCasu(sql, krok, 'created_at')} AS b,
             COALESCE(SUM(mnozstvi) FILTER (WHERE druh = 'prijem'), 0)::int AS prijem,
             COALESCE(-SUM(mnozstvi) FILTER (WHERE druh = 'vydej'), 0)::int AS vydej,
             COALESCE(SUM(mnozstvi) FILTER (WHERE druh = 'vratka'), 0)::int AS vratka,
             COALESCE(SUM(mnozstvi * nakupni_cena) FILTER (WHERE druh = 'prijem'), 0)::float8 AS kc
        FROM sklad_pohyby WHERE ${vObdobi(sql, 'created_at', obdobi.od, obdobi.do)}
       GROUP BY 1` : nic,
    vidi.sklad ? sql`
      SELECT COALESCE(-SUM(mnozstvi) FILTER (WHERE druh = 'vydej'), 0)::int AS vydej,
             COALESCE(SUM(mnozstvi * nakupni_cena) FILTER (WHERE druh = 'prijem'), 0)::float8 AS kc
        FROM sklad_pohyby WHERE ${vObdobi(sql, 'created_at', predchozi.od, predchozi.do)}` : [{}],
    vidi.sklad ? sql`
      WITH z AS (SELECT sklad_polozka_id AS id, SUM(mnozstvi)::int AS q FROM sklad_pohyby GROUP BY 1),
           c AS (SELECT DISTINCT ON (sklad_polozka_id) sklad_polozka_id AS id, nakupni_cena AS cena
                   FROM sklad_pohyby WHERE druh = 'prijem' AND nakupni_cena IS NOT NULL
                  ORDER BY sklad_polozka_id, created_at DESC, id DESC)
      SELECT COALESCE(SUM(z.q * c.cena) FILTER (WHERE z.q > 0), 0)::float8 AS hodnota,
             COUNT(*) FILTER (WHERE z.q > 0)::int AS karet_skladem,
             COUNT(*) FILTER (WHERE z.q > 0 AND c.cena IS NULL)::int AS bez_ceny,
             COUNT(*) FILTER (WHERE z.q < 0)::int AS zaporne,
             COALESCE(SUM(z.q) FILTER (WHERE z.q > 0), 0)::int AS kusu,
             (SELECT COUNT(*)::int FROM sklad_polozky WHERE aktivni) AS karet
        FROM z LEFT JOIN c ON c.id = z.id` : [{}],
    vidi.sklad ? sql`
      SELECT (SELECT COUNT(*)::int FROM obchod_problemy WHERE vyresen_at IS NULL
                 AND druh = ANY(${DRUHY_PROBLEMU_SKLADU})) AS problemy,
             (SELECT COUNT(DISTINCT sklad_polozka_id)::int FROM sklad_rezervace WHERE stav = 'chybi') AS chybi,
             (SELECT COUNT(DISTINCT order_id)::int FROM sklad_rezervace WHERE stav IN ('aktivni', 'chybi')) AS rezervace,
             (SELECT COALESCE(SUM(mnozstvi), 0)::int FROM sklad_rezervace WHERE stav = 'aktivni') AS rezervovano_ks` : [{}],
    vidi.sklad ? sql`
      SELECT p.id, p.kod, p.nazev, -SUM(h.mnozstvi)::int AS vydano,
             (SELECT COALESCE(SUM(mnozstvi), 0)::int FROM sklad_pohyby WHERE sklad_polozka_id = p.id) AS na_sklade,
             (SELECT COALESCE(SUM(mnozstvi), 0)::int FROM sklad_rezervace WHERE sklad_polozka_id = p.id AND stav IN ('aktivni', 'chybi')) AS rezervace
        FROM sklad_pohyby h JOIN sklad_polozky p ON p.id = h.sklad_polozka_id
       WHERE h.druh = 'vydej' AND ${vObdobi(sql, 'h.created_at', obdobi.od, obdobi.do)}
       GROUP BY p.id, p.kod, p.nazev
       ORDER BY vydano DESC, p.nazev
       LIMIT 10` : nic,
    vidi.katalog ? sql`
      SELECT s.id, s.slug, s.name, s.logo_mark_url, s.color_primary,
             k.aktivni AS katalog_zapnut, se.shop_id IS NOT NULL AS ma_sortiment,
             (SELECT COUNT(*)::int FROM katalog_produkty p WHERE p.shop_id = s.id) AS produktu,
             (SELECT COUNT(*)::int FROM katalog_produkty p WHERE p.shop_id = s.id AND p.zverejneno) AS zverejneno,
             (SELECT COUNT(*)::int FROM sortiment_zaznamy z WHERE z.shop_id = s.id AND z.tabulka = 'produkty') AS sortiment,
             (SELECT COUNT(*)::int FROM obchod_problemy op WHERE op.shop_id = s.id AND op.vyresen_at IS NULL
                 AND op.druh = ANY(${DRUHY_PROBLEMU_KATALOGU})) AS problemy
        FROM shops s
        LEFT JOIN shop_katalog k ON k.shop_id = s.id
        LEFT JOIN sortiment_eshopu se ON se.shop_id = s.id
       WHERE k.shop_id IS NOT NULL OR se.shop_id IS NOT NULL
       ORDER BY s.name, s.id` : nic,
    vidi.katalog ? sql`
      SELECT COUNT(*)::int AS otevrene
        FROM obchod_problemy WHERE vyresen_at IS NULL AND druh = ANY(${DRUHY_PROBLEMU_KATALOGU})` : [{}],
    vidi.slevy ? sql`
      SELECT k.id, k.kod, k.procent, k.platnost_od::text AS od, k.platnost_do::text AS do, s.name AS eshop,
             k.ukonceno_at IS NULL AND k.platnost_od <= ${dnes}::date AND k.platnost_do >= ${dnes}::date AS plati,
             (SELECT COUNT(*)::int FROM slevove_kody_objednavky o WHERE o.slevovy_kod_id = k.id
                AND ${vObdobi(sql, 'o.created_at', obdobi.od, obdobi.do)}) AS v_obdobi,
             (SELECT COUNT(*)::int FROM slevove_kody_objednavky o WHERE o.slevovy_kod_id = k.id) AS celkem
        FROM slevove_kody k JOIN shops s ON s.id = k.shop_id
       WHERE k.ukonceno_at IS NULL AND k.platnost_do >= ${dnes}::date
          OR EXISTS (SELECT 1 FROM slevove_kody_objednavky o WHERE o.slevovy_kod_id = k.id
                      AND ${vObdobi(sql, 'o.created_at', obdobi.od, obdobi.do)})
       ORDER BY v_obdobi DESC, k.platnost_do, k.kod
       LIMIT 12` : nic,
    // Platné kódy počítá databáze, tabulka kódů má jen 12 řádků.
    vidi.slevy ? sql`SELECT COUNT(*)::int AS n,
                            (SELECT COUNT(*)::int FROM slevove_kody WHERE ukonceno_at IS NULL
                                AND platnost_od <= ${dnes}::date AND platnost_do >= ${dnes}::date) AS platne
                       FROM slevove_kody_objednavky WHERE ${vObdobi(sql, 'created_at', obdobi.od, obdobi.do)}` : [{}],
    vidi.slevy ? sql`SELECT COUNT(*)::int AS n FROM slevove_kody_objednavky
                      WHERE ${vObdobi(sql, 'created_at', predchozi.od, predchozi.do)}` : [{}],
  ]);

  const kpi = {};
  const grafy = {};
  const tabulky = {};
  const staty = {};
  const ukoly = { obchod: [] };

  if (vidi.sklad) {
    const r = rady(pohybyKroky, kroky, ['prijem', 'vydej', 'vratka', 'kc']);
    const prijato = soucet(r.prijem);
    kpi.naskladneno = { nazev: 'Naskladněno', hodnota: halere(soucet(r.kc)), predtim: halere(pohybyPred.kc), format: 'kc', rada: r.kc, barva: 'prijmy',
      popis: `${prijato.toLocaleString('cs-CZ')} ks bez DPH v nákupních cenách` };
    kpi.vydano = { nazev: 'Vydáno', hodnota: soucet(r.vydej), predtim: pohybyPred.vydej ?? 0, format: 'ks', rada: r.vydej, typ: 'sloupce', barva: 'naklady',
      popis: soucet(r.vratka) ? `Vráceno ${soucet(r.vratka)} ks` : 'Výdeje k objednávkám' };
    kpi.hodnotaSkladu = { nazev: 'Hodnota skladu', hodnota: halere(zasoba.hodnota), predtim: null, format: 'kc', barva: 'zisk',
      popis: zasoba.bez_ceny ? `Bez nákupní ceny ${zasoba.bez_ceny} ${tvar(zasoba.bez_ceny, 'karta', 'karty', 'karet')}` : `${(zasoba.kusu ?? 0).toLocaleString('cs-CZ')} ks na ${(zasoba.karet_skladem ?? 0).toLocaleString('cs-CZ')} kartách`,
      varovani: zasoba.bez_ceny > 0 };
    kpi.rezervace = { nazev: 'Rezervace', hodnota: frontaSkladu.rezervace ?? 0, predtim: null, format: 'cele', barva: 'reklama',
      popis: `${frontaSkladu.rezervovano_ks ?? 0} ks drží objednávky` };
    grafy.pohyby = {
      format: 'ks',
      rady: [
        { nazev: 'Příjem', barva: 'prijmy', data: r.prijem },
        { nazev: 'Výdej', barva: 'naklady', data: r.vydej },
        ...(soucet(r.vratka) ? [{ nazev: 'Vratky', barva: 'uctenky', data: r.vratka }] : []),
      ],
    };
    ukoly.obchod.push(
      { klic: 'problemy', nazev: 'Problémy', titulek: 'Nevyřešené problémy skladu', pocet: frontaSkladu.problemy ?? 0, ton: 'chyba', href: '/obchod/sklad?tab=problemy', ikona: 'varovani' },
      { klic: 'chybi', nazev: 'Chybí zboží', titulek: 'Karty, které chybí k rezervaci objednávky', pocet: frontaSkladu.chybi ?? 0, ton: 'ceka', href: '/obchod/sklad?tab=rezervace', ikona: 'krabice' },
      { klic: 'zaporne', nazev: 'Záporný stav', titulek: 'Karty se zápornou zásobou (chybí příjemka nebo inventura)', pocet: zasoba.zaporne ?? 0, ton: 'ceka', href: '/obchod/sklad?tab=problemy', ikona: 'minus' },
    );
    tabulky.vydavane = vydavane;
  }
  if (vidi.katalog) {
    const radky = katalogy.map(e => ({ ...sVzhledem({ ...e }), ...e, druh: e.ma_sortiment ? 'Sortiment' : 'Katalog' }));
    tabulky.katalogy = radky;
    const produktu = soucet(radky.map(e => e.produktu));
    const zverejneno = soucet(radky.map(e => e.zverejneno));
    staty.katalog = [
      { klic: 'produkty', nazev: 'Produkty v katalogu', hodnota: produktu, href: '/obchod/katalog' },
      // Koncepty jen pod čarou: se slevami by bylo dlaždic sedm a poslední by zůstala sama na řádku.
      { klic: 'zverejneno', nazev: 'Zveřejněné', hodnota: zverejneno, pod: `konceptů ${produktu - zverejneno}`, ton: 'ok', href: '/obchod/katalog?tab=zverejnene' },
      { klic: 'sortiment', nazev: 'Produkty sortimentu', hodnota: soucet(radky.map(e => e.sortiment)), pod: 'Dílna a Toneráček' },
      { klic: 'problemy', nazev: 'Problémy katalogu', hodnota: problemyKatalogu.otevrene ?? 0, ton: problemyKatalogu.otevrene ? 'chyba' : 'ok', href: '/obchod/katalog?tab=problemy' },
    ];
  }
  if (vidi.slevy) {
    const pouziti = slevyObdobi?.n ?? 0;
    tabulky.kody = kody;
    (staty.katalog ??= []).push(
      { klic: 'kody', nazev: 'Platné slevové kódy', hodnota: slevyObdobi?.platne ?? 0, href: '/obchod/slevove-kody' },
      { klic: 'pouziti', nazev: 'Použití kódů', hodnota: pouziti, pod: `předtím ${slevyPred.n ?? 0}`, ton: pouziti ? 'ok' : '' },
    );
  }

  return { strany, obdobi, predchozi, krok, kroky, kpi, grafy, ukoly, staty, tabulky, vidi };
}

/** Formátování pro šablony přehledů (čísla, peníze, čas, data, barvy karet). */
export const formaty = Object.freeze({
  cislo: (n) => Number(n || 0).toLocaleString('cs-CZ'),
  kc: (v) => `${Math.round(Number(v) || 0).toLocaleString('cs-CZ')} Kč`,
  cas: (sekund) => `${hodinyMinuty(sekund)} h`,
  podil: (p) => (p == null ? '–' : `${p.toLocaleString('cs-CZ')} %`),
  /** „YYYY-MM-DD“ nebo Date na „13. 12. 2026“ (pražský den). */
  datum: (d) => {
    if (!d) return '–';
    const t = d instanceof Date ? prazskyCas(d).datum : String(d).slice(0, 10);
    return `${Number(t.slice(8, 10))}. ${Number(t.slice(5, 7))}. ${t.slice(0, 4)}`;
  },
  /** Okamžik na „13. 12. 2026 14:05“ v pražském čase. */
  kdy: (d) => (d ? new Date(d).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–'),
  /** Barva karty z názvu řady (prijmy, naklady, …) jako CSS hodnota. */
  barva: (token) => (token === 'zisk' ? '#14E6E6' : token === 'slate' ? 'var(--slate)' : `var(--g-${token})`),
  tvar,
});

/** Data pro skript stránky: jen to, co kreslí domov.js (KPI a grafy). */
export function dataProSkript(d) {
  return {
    obdobi: d.obdobi ?? null, predchozi: d.predchozi ?? null, krok: d.krok ?? null, kroky: d.kroky ?? [],
    kpi: d.kpi ?? {}, grafy: d.grafy ?? {},
  };
}
