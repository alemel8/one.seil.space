// Domovská stránka (přehled): období, srovnání s předchozím obdobím, kroky
// grafu a data, ze kterých stránka staví sekce Finance a Monitoring.
//
// Stránka dostane data jako JSON (při načtení vložená do HTML, po změně
// období z /api/prehled/finance) a filtr zdrojů počítá v prohlížeči
// (public/js/domov.js). Peníze se sčítají v src/finance.js, tady se jen
// skládají dohromady.
//
// ## Období
//
// Předvolby i měsíc „YYYY-MM“ bere rozsahObdobi() z filtru dokladů, ať
// „tento měsíc“ znamená na přehledu totéž co v seznamech: celý kalendářní
// měsíc. Dny, které ještě nebyly, zůstanou v grafu prázdné.
//
// ## Srovnání
//
// Běžící období se srovnává se stejně dlouhým kusem předchozího: 1.–29. 11.
// s 1.–29. 10., ne s celým říjnem, jinak by každý měsíc až do konce
// vypadal jako propad.

import { rozsahObdobi } from './filtr-dokladu.js';
import { financePoZdrojich } from './finance.js';
import { sVzhledem } from './eshop-vzhled.js';
import { jenDatum, prazskyCas, pridejDny } from './prazsky-cas.js';
import { STAVY_MIMO_TRZBY } from './marketing/kpi.js';
import { posledniDenMesice, rozdilDni, rozsahCesky, vyctiDny } from './marketing/obdobi.js';

export const PRESETY_PREHLEDU = [
  ['tento-mesic', 'Tento měsíc'], ['minuly-mesic', 'Minulý měsíc'],
  ['30-dni', 'Posledních 30 dní'], ['90-dni', 'Posledních 90 dní'],
  ['12-mesicu', 'Posledních 12 měsíců'],
  ['tento-rok', 'Tento rok'], ['minuly-rok', 'Minulý rok'],
];

/** Nejdelší vlastní období (tři roky): graf jde po měsících, víc by jen zdržovalo. */
export const MAX_DNI_OBDOBI = 1096;

const MESICE = ['Leden', 'Únor', 'Březen', 'Duben', 'Květen', 'Červen', 'Červenec', 'Srpen', 'Září', 'Říjen', 'Listopad', 'Prosinec'];
const MESICE_KRATKE = ['led', 'úno', 'bře', 'dub', 'kvě', 'čvn', 'čvc', 'srp', 'zář', 'říj', 'lis', 'pro'];

const jePrvniDenMesice = (d) => d.endsWith('-01');
const celyMesic = (od, doDne) => jePrvniDenMesice(od) && doDne === posledniDenMesice(od);
const celyRok = (od, doDne) => od.endsWith('-01-01') && doDne === `${od.slice(0, 4)}-12-31`;
const nazevMesice = (d) => `${MESICE[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;

/** Den v týdnu 1 (pondělí) až 7 (neděle) pro „YYYY-MM-DD“. */
function denVTydnu(d) {
  return ((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
}

/** Název období do tlačítka: „Listopad 2026“, „Rok 2026“, „Posledních 30 dní“, nebo rozsah. */
export function nazevObdobi(obdobi, od, doDne) {
  if (obdobi === '30-dni') return 'Posledních 30 dní';
  if (obdobi === '90-dni') return 'Posledních 90 dní';
  if (obdobi === '12-mesicu') return 'Posledních 12 měsíců';
  if (celyMesic(od, doDne)) return nazevMesice(od);
  if (celyRok(od, doDne)) return `Rok ${od.slice(0, 4)}`;
  return rozsahCesky(od, doDne);
}

/**
 * Období z adresy (`?obdobi=` předvolba nebo „YYYY-MM“, případně
 * `?obdobi=vlastni&od=&do=`). Neplatný vstup = tento měsíc, nikdy chyba:
 * domovská stránka se musí ukázat vždycky.
 */
export function obdobiPrehledu(query = {}, dnes) {
  const zadane = typeof query.obdobi === 'string' ? query.obdobi : '';
  if (zadane === 'vlastni') {
    let od = jenDatum(typeof query.od === 'string' ? query.od : '');
    let doDne = jenDatum(typeof query.do === 'string' ? query.do : '');
    if (od && doDne && /^(19|20)\d{2}/.test(od) && /^(19|20)\d{2}/.test(doDne)) {
      if (od > doDne) [od, doDne] = [doDne, od];
      if (rozdilDni(od, doDne) <= MAX_DNI_OBDOBI) {
        return { obdobi: 'vlastni', od, do: doDne, nazev: nazevObdobi('vlastni', od, doDne), rozsah: rozsahCesky(od, doDne) };
      }
    }
  } else if (zadane === '12-mesicu') {
    // Dvanáct celých měsíců včetně tohoto (jako dřívější graf cash flow).
    let od = `${dnes.slice(0, 7)}-01`;
    for (let i = 0; i < 11; i++) od = `${pridejDny(od, -1).slice(0, 7)}-01`;
    const doDne = posledniDenMesice(dnes);
    return { obdobi: zadane, od, do: doDne, nazev: nazevObdobi(zadane, od, doDne), rozsah: rozsahCesky(od, doDne) };
  } else if (zadane) {
    const r = rozsahObdobi(zadane, dnes);
    if (r) return { obdobi: zadane, od: r.od, do: r.do, nazev: nazevObdobi(zadane, r.od, r.do), rozsah: rozsahCesky(r.od, r.do) };
  }
  const r = rozsahObdobi('tento-mesic', dnes);
  return { obdobi: 'tento-mesic', od: r.od, do: r.do, nazev: nazevObdobi('tento-mesic', r.od, r.do), rozsah: rozsahCesky(r.od, r.do) };
}

/**
 * Předchozí období ke srovnání. Měsíc se srovnává s předchozím měsícem, rok
 * s předchozím rokem, jiný rozsah se stejně dlouhým těsně před ním. U období,
 * které ještě běží, jen se stejně dlouhým kusem (viz hlavička).
 */
export function predchoziObdobi(od, doDne, dnes) {
  const bezi = dnes >= od && dnes < doDne;
  const delka = rozdilDni(od, bezi ? dnes : doDne);
  let pOd;
  let pKonec;
  if (celyMesic(od, doDne)) {
    pOd = `${pridejDny(od, -1).slice(0, 7)}-01`;
    pKonec = posledniDenMesice(pOd);
  } else if (celyRok(od, doDne)) {
    const rok = Number(od.slice(0, 4)) - 1;
    pOd = `${rok}-01-01`;
    pKonec = `${rok}-12-31`;
  } else {
    // Stejně dlouhé období těsně před tímto; u běžícího jen jeho uplynulý kus.
    pOd = pridejDny(od, -(rozdilDni(od, doDne) + 1));
    const pDo = pridejDny(pOd, delka);
    return { od: pOd, do: pDo, rozsah: rozsahCesky(pOd, pDo) };
  }
  // Uzavřený měsíc či rok celý proti celému předchozímu (únor proti celému
  // lednu, rok 2025 proti přestupnému 2024), běžící jen proti stejnému kusu.
  const pDo = bezi ? [pridejDny(pOd, delka), pKonec].sort()[0] : pKonec;
  return { od: pOd, do: pDo, rozsah: rozsahCesky(pOd, pDo) };
}

/**
 * Kroky grafu: do 45 dní po dnech, do 200 po týdnech (od pondělí), déle po
 * měsících. Klíč kroku je jeho první den, stejně jako date_trunc v SQL.
 */
export function krokyObdobi(od, doDne, dnes) {
  const dni = rozdilDni(od, doDne) + 1;
  const krok = dni <= 45 ? 'day' : dni <= 200 ? 'week' : 'month';
  const kroky = [];
  if (krok === 'day') {
    for (const d of vyctiDny(od, doDne)) {
      kroky.push({ klic: d, popis: `${Number(d.slice(8))}. ${Number(d.slice(5, 7))}.`, budouci: d > dnes });
    }
  } else if (krok === 'week') {
    for (let d = pridejDny(od, 1 - denVTydnu(od)); d <= doDne; d = pridejDny(d, 7)) {
      const zacatek = d < od ? od : d;
      kroky.push({ klic: d, popis: `${Number(zacatek.slice(8))}. ${Number(zacatek.slice(5, 7))}.`, budouci: zacatek > dnes });
    }
  } else {
    for (let d = `${od.slice(0, 7)}-01`; d <= doDne; d = pridejDny(posledniDenMesice(d), 1)) {
      const kratky = MESICE_KRATKE[Number(d.slice(5, 7)) - 1];
      kroky.push({ klic: d, popis: od.slice(0, 4) === doDne.slice(0, 4) ? kratky : `${kratky} ${d.slice(2, 4)}`, budouci: d > dnes });
    }
  }
  return { krok, kroky };
}

/** Řada zdroje jako pole podle kroků (chybějící krok = 0). */
export function radaPodleKroku(rada, kroky) {
  return kroky.map(k => Math.round((rada[k.klic] || 0) * 100) / 100);
}

// ── Objednávky a úkoly po e-shopech ──────────────────────────────

/** Pražské hranice období pro created_at (vzor src/marketing/kpi.js). */
const vObdobi = (sql, sloupec, od, doDne) => sql`
  ${sql.unsafe(sloupec)} >= (${od}::date::timestamp AT TIME ZONE 'Europe/Prague')
  AND ${sql.unsafe(sloupec)} < ((${doDne}::date + 1)::timestamp AT TIME ZONE 'Europe/Prague')`;

/**
 * Objednávky e-shopů v období po krocích: počet a obrat v Kč s DPH bez
 * stornovaných a nezaplacených kartou (STAVY_MIMO_TRZBY). Navíc kolik jich
 * čeká na vyřízení (stav Přijata).
 */
export async function objednavkyPoEshopech(sql, od, doDne, krok, rozsah = null) {
  const rows = await sql`
    SELECT to_char(date_trunc(${krok}, o.created_at AT TIME ZONE 'Europe/Prague'), 'YYYY-MM-DD') AS b,
           s.slug AS eshop,
           COUNT(*) FILTER (WHERE o.status NOT IN ${sql(STAVY_MIMO_TRZBY)})::int AS n,
           COALESCE(SUM(castka_czk(o.total_price, o.currency, (o.created_at AT TIME ZONE 'Europe/Prague')::date))
             FILTER (WHERE o.status NOT IN ${sql(STAVY_MIMO_TRZBY)}), 0)::float8 AS v,
           COUNT(*) FILTER (WHERE o.status = 'Přijata')::int AS ceka
      FROM shop_orders o JOIN shops s ON s.id = o.shop_id
     WHERE ${vObdobi(sql, 'o.created_at', od, doDne)}
       ${Array.isArray(rozsah) ? sql`AND o.shop_id = ANY(${rozsah}::int[])` : sql``}
     GROUP BY 1, 2
  `;
  const podleEshopu = {};
  for (const r of rows) {
    const e = podleEshopu[r.eshop] ??= { pocet: 0, obrat: 0, ceka: 0, rada: {}, radaObrat: {} };
    e.pocet += r.n;
    e.obrat += r.v;
    e.ceka += r.ceka;
    e.rada[r.b] = (e.rada[r.b] || 0) + r.n;
    e.radaObrat[r.b] = (e.radaObrat[r.b] || 0) + r.v;
  }
  return podleEshopu;
}

/** Vydané faktury po splatnosti z období podle zdroje příjmu (fakturace / e-shop). */
export async function poSplatnostiPodleZdroje(sql, od, doDne, rozsah = null) {
  // S rozsahem e-shopů jako příjmy ve financePoZdrojich: e-shop objednávky,
  // jinak e-shop dokladu, a jen vydané (přijatá faktura není zdroj příjmu).
  const omezeny = Array.isArray(rozsah);
  const eshop = omezeny ? sql`COALESCE(o.shop_id, f.shop_id)` : sql`o.shop_id`;
  const rows = await sql`
    SELECT COALESCE(s.slug, '') AS eshop, COUNT(*)::int AS n
      FROM accounting_invoices f
      LEFT JOIN shop_orders o ON o.id = f.order_id
      LEFT JOIN shops s ON s.id = ${eshop}
     WHERE f.status = 'Po splatnosti' AND f.issue_date BETWEEN ${od} AND ${doDne}
       ${omezeny ? sql`AND f.type = 'issued' AND ${eshop} = ANY(${rozsah}::int[])` : sql``}
     GROUP BY 1
  `;
  return Object.fromEntries(rows.map(r => [r.eshop ? `eshop:${r.eshop}` : 'fakturace', r.n]));
}

// ── Monitoring ───────────────────────────────────────────────────

/** Okna monitoringu v hodinách; výsledky healthchecků se drží 7 dní. */
export const OKNA_MONITORINGU = [[24, '24 h'], [72, '3 dny'], [168, '7 dní']];

export function oknoMonitoringu(hodnota) {
  const h = Number(hodnota);
  return OKNA_MONITORINGU.some(([o]) => o === h) ? h : 24;
}

/** Počet políček stavového pruhu aplikace – stejný pro každé okno. */
export const POLICEK_PRUHU = 48;

/**
 * Sledované aplikace: poslední výsledek, dostupnost a průměrná odezva
 * v okně a pruh po POLICEK_PRUHU stejně dlouhých úsecích (null = úsek bez
 * měření). Úseky se počítají od konce okna, poslední končí teď.
 */
export async function aplikaceVOkne(sql, hodin, ted = new Date()) {
  const usek = Math.round((hodin * 3600) / POLICEK_PRUHU);
  const konec = Math.ceil(ted.getTime() / 1000);
  const zacatek = konec - usek * POLICEK_PRUHU;
  const [checks, useky] = await Promise.all([
    sql`
      SELECT h.id, h.name, h.url, r.ok, r.status_code, r.latency_ms, r.checked_at, r.error
        FROM healthchecks h
        LEFT JOIN LATERAL (
          SELECT ok, status_code, latency_ms, checked_at, error
            FROM healthcheck_results WHERE check_id = h.id
           ORDER BY checked_at DESC LIMIT 1
        ) r ON TRUE
       WHERE h.active = TRUE
       ORDER BY h.name`,
    sql`
      SELECT check_id,
             floor((extract(epoch FROM checked_at) - ${zacatek}) / ${usek})::int AS i,
             COUNT(*)::int AS n, COUNT(*) FILTER (WHERE ok)::int AS ok,
             AVG(latency_ms) FILTER (WHERE ok)::float8 AS odezva
        FROM healthcheck_results
       WHERE checked_at >= to_timestamp(${zacatek})
       GROUP BY 1, 2`,
  ]);
  const podleChecku = new Map();
  for (const u of useky) {
    if (u.i < 0 || u.i >= POLICEK_PRUHU) continue;
    if (!podleChecku.has(u.check_id)) podleChecku.set(u.check_id, []);
    podleChecku.get(u.check_id).push(u);
  }
  return checks.map(c => {
    const pruh = Array(POLICEK_PRUHU).fill(null);
    const odezvy = Array(POLICEK_PRUHU).fill(null);
    let n = 0;
    let ok = 0;
    let soucetOdezvy = 0;
    let mereniOdezvy = 0;
    for (const u of podleChecku.get(c.id) || []) {
      pruh[u.i] = u.ok === u.n ? 1 : u.ok === 0 ? 0 : u.ok / u.n;
      if (u.odezva != null) {
        odezvy[u.i] = Math.round(u.odezva);
        soucetOdezvy += u.odezva * u.ok;
        mereniOdezvy += u.ok;
      }
      n += u.n;
      ok += u.ok;
    }
    return {
      id: c.id, nazev: c.name, url: c.url,
      ok: c.ok ?? null, kod: c.status_code ?? null, odezva: c.ok ? (c.latency_ms ?? null) : null,
      overeno: c.checked_at ? new Date(c.checked_at).toISOString() : null,
      chyba: c.ok === false ? (c.error || (c.status_code ? `HTTP ${c.status_code}` : 'nedostupné')) : '',
      dostupnost: n ? Math.round((ok / n) * 1000) / 10 : null,
      prumerOdezvy: mereniOdezvy ? Math.round(soucetOdezvy / mereniOdezvy) : null,
      pruh, odezvy,
    };
  });
}

/** Stav serveru z latest.json (collector) do tvaru pro přehled; null bez dat. */
export function stavServeru(latest) {
  if (!latest || latest.error) return null;
  const procento = (cast, celek) => (celek ? Math.round((cast / celek) * 1000) / 10 : null);
  const certy = (latest.ssl_certs || []).filter(c => Number.isFinite(c.days_left));
  const nejblizsi = certy.sort((a, b) => a.days_left - b.days_left)[0] || null;
  return {
    zmereno: latest.collected_at || null,
    stariMinut: latest.age_minutes ?? null,
    zastarale: Boolean(latest.stale),
    hostitel: latest.hostname || '',
    ram: latest.memory ? {
      pct: procento(latest.memory.used_mb, latest.memory.total_mb),
      pouzito: latest.memory.used_mb, celkem: latest.memory.total_mb,
    } : null,
    cpu: latest.cpu ? {
      pct: latest.cpu.load_pct_1m ?? null, zatez: latest.cpu.load_1m ?? null,
      zatez5: latest.cpu.load_5m ?? null, jader: latest.cpu.cpu_count ?? null,
    } : null,
    disk: latest.disk ? {
      pct: latest.disk.used_pct ?? procento(latest.disk.used_gb, latest.disk.total_gb),
      pouzito: latest.disk.used_gb, celkem: latest.disk.total_gb,
    } : null,
    uptime: latest.uptime ? { dni: latest.uptime.days ?? null, sekund: latest.uptime.seconds ?? null } : null,
    docker: latest.docker ? {
      bezi: latest.docker.running ?? 0, celkem: latest.docker.total ?? 0,
      nezdrave: (latest.docker.containers || []).filter(k => k.healthy === false).map(k => k.name),
    } : null,
    postgres: latest.postgres ? {
      mb: latest.postgres.total_mb ?? null, spojeni: latest.postgres.active_connections ?? null,
      databaze: (latest.postgres.databases || []).map(d => ({ nazev: d.name, mb: d.size_mb })),
    } : null,
    zaloha: latest.last_backup ? { stariHodin: latest.last_backup.age_hours, mb: latest.last_backup.size_mb } : null,
    ssl: nejblizsi ? { domena: nejblizsi.domain, dni: nejblizsi.days_left, pocet: certy.length } : null,
  };
}

/**
 * Historie z collectoru (řádky history.sqlite) jako řady procent. Collector
 * běží jednou za hodinu, CPU je zátěž vůči počtu jader (load_pct).
 */
export function historieServeru(radky) {
  const procento = (cast, celek) => (celek ? Math.round((cast / celek) * 1000) / 10 : null);
  return {
    cas: radky.map(h => {
      const t = String(h.collected_at || '');
      return /[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`;
    }),
    ram: radky.map(h => procento(h.ram_used_mb, h.ram_total_mb)),
    cpu: radky.map(h => (h.cpu_load_pct != null ? Math.round(h.cpu_load_pct * 10) / 10 : null)),
    disk: radky.map(h => procento(h.disk_used_gb, h.disk_total_gb)),
  };
}

// ── Data sekce Finance (domovská stránka i Finanční přehled) ─────

// Pevné zdroje přehledu Finance; e-shopy přibudou podle tabulky shops.
const ZDROJE_FINANCI = {
  fakturace: { nazev: 'Fakturace', popis: 'Vydané faktury mimo e-shopy', odkaz: '/ucetnictvi/vydane-faktury' },
  faktury:   { nazev: 'Přijaté faktury', popis: 'Faktury od dodavatelů', odkaz: '/ucetnictvi/prijate-faktury' },
  uctenky:   { nazev: 'Účtenky', popis: 'Účtenky a pokladní doklady', odkaz: '/ucetnictvi/uctenky' },
  mzdy:      { nazev: 'Mzdy a odměny', popis: 'Náklad firmy na mzdy, odměny a proplacené nákupy', odkaz: '/ucetnictvi/prehled' },
};

const halere = (v) => Math.round((v || 0) * 100) / 100;

/** Řada zdroje podle kroků, prázdná, když zdroj v období nic nemá. */
const radaZdroje = (z, kroky, klic = 'rada') => radaPodleKroku(z?.[klic] || {}, kroky);

/**
 * Data sekce Finance za období z adresy: zdroje příjmů a nákladů, každý
 * s řadou do grafu, DPH a součtem předchozího období, objednávky po
 * e-shopech a co čeká na vyřízení. Zdroje filtruje až prohlížeč.
 */
export async function dataFinanci(sql, query, ted = new Date(), { rozsah = null } = {}) {
  const dnes = prazskyCas(ted).datum;
  const obdobi = obdobiPrehledu(query, dnes);
  const predchozi = predchoziObdobi(obdobi.od, obdobi.do, dnes);
  const { krok, kroky } = krokyObdobi(obdobi.od, obdobi.do, dnes);
  // Rozsah e-shopů (pole id, src/rozsah-eshopu.js): zdroje, objednávky,
  // upomínky i seznam e-shopů jen z něj. null = všechno.
  const omezeny = Array.isArray(rozsah);

  const [zdroje, predZdroje, objednavky, predObjednavky, poSplatnosti, [upominky], vsechnyEshopy] = await Promise.all([
    financePoZdrojich(sql, obdobi.od, obdobi.do, krok, rozsah),
    financePoZdrojich(sql, predchozi.od, predchozi.do, 'month', rozsah),
    objednavkyPoEshopech(sql, obdobi.od, obdobi.do, krok, rozsah),
    objednavkyPoEshopech(sql, predchozi.od, predchozi.do, 'month', rozsah),
    poSplatnostiPodleZdroje(sql, obdobi.od, obdobi.do, rozsah),
    // Upomínky se neváží na období – je to fronta k vyřízení teď
    omezeny
      ? sql`SELECT COUNT(*)::int AS n FROM invoice_reminders r JOIN accounting_invoices f ON f.id = r.invoice_id
             WHERE r.status = 'ceka' AND f.shop_id = ANY(${rozsah}::int[])`
      : sql`SELECT COUNT(*)::int AS n FROM invoice_reminders WHERE status = 'ceka'`,
    nactiEshopy(sql),
  ]);
  const eshopy = omezeny ? vsechnyEshopy.filter(e => rozsah.includes(e.id)) : vsechnyEshopy;

  const predPodleId = Object.fromEntries(predZdroje.map(z => [z.id, z]));
  const podleId = new Map(zdroje.map(z => [z.id, z]));
  // E-shop do přehledu patří, když je aktivní nebo má v období faktury či objednávky.
  for (const e of eshopy) {
    const id = `eshop:${e.slug}`;
    if (!podleId.has(id) && (e.active || objednavky[e.slug])) {
      podleId.set(id, { id, druh: 'prijem', eshop: e.slug, celkem: 0, pocet: 0, cizi: 0, bezKurzu: 0, dph: 0, rada: {}, radaDph: {} });
    }
  }

  const vystup = seradZdroje([...podleId.values()], eshopy).map(z => {
    const e = z.eshop ? eshopy.find(x => x.slug === z.eshop) : null;
    const pevny = ZDROJE_FINANCI[z.id] || {};
    const obj = e ? objednavky[e.slug] : null;
    return {
      id: z.id, druh: z.druh,
      nazev: e ? e.name : pevny.nazev,
      popis: e ? 'Faktury k objednávkám e-shopu' : pevny.popis,
      odkaz: e ? `/ucetnictvi/objednavky?eshop=${encodeURIComponent(e.slug)}` : pevny.odkaz,
      eshop: e ? { slug: e.slug, barva: e.barva, logo: e.logo, iniciala: e.iniciala } : null,
      celkem: halere(z.celkem), pocet: z.pocet, cizi: z.cizi, bezKurzu: z.bezKurzu, dph: halere(z.dph),
      rada: radaZdroje(z, kroky), radaDph: radaZdroje(z, kroky, 'radaDph'),
      predchozi: halere(predPodleId[z.id]?.celkem), predchoziDph: halere(predPodleId[z.id]?.dph),
      poSplatnosti: poSplatnosti[z.id] || 0,
      objednavky: e ? {
        pocet: obj?.pocet || 0, obrat: halere(obj?.obrat), ceka: obj?.ceka || 0,
        rada: radaPodleKroku(obj?.rada || {}, kroky),
        predchozi: predObjednavky[e.slug]?.pocet || 0,
      } : null,
    };
  });

  return {
    obdobi: { ...obdobi, dnes }, predchozi, krok, kroky,
    zdroje: vystup, upominky: upominky.n,
  };
}

function nactiEshopy(sql) {
  return sql`SELECT id, slug, name, active, logo_mark_url, color_primary FROM shops
              ORDER BY (slug = 'toneracek') DESC, id`.then(r => r.map(sVzhledem));
}

/** Příjmy (fakturace, pak e-shopy v pořadí tabulky) před náklady. */
function seradZdroje(zdroje, eshopy) {
  const poradi = (z) => (z.id === 'fakturace' ? 0 : z.eshop ? 1 + eshopy.findIndex(e => e.slug === z.eshop) : 100);
  return zdroje.sort((a, b) => (a.druh === b.druh ? poradi(a) - poradi(b) : a.druh === 'prijem' ? -1 : 1));
}

// ── Finanční přehled: rok, banka, neuhrazené faktury ─────────────

/**
 * Rok, do kterého patří konec období (budoucí rok se nebere), po měsících
 * a zdrojích. Srovnává se s předchozím rokem; letošek jen do stejného dne.
 */
export async function rokFinanci(sql, obdobi, dnes, rozsah = null) {
  const rok = Math.min(Number(obdobi.do.slice(0, 4)), Number(dnes.slice(0, 4)));
  const od = `${rok}-01-01`;
  const doDne = `${rok}-12-31`;
  const predchozi = predchoziObdobi(od, doDne, dnes);
  const { kroky } = krokyObdobi(od, doDne, dnes);
  const [zdroje, predZdroje] = await Promise.all([
    financePoZdrojich(sql, od, doDne, 'month', rozsah),
    financePoZdrojich(sql, predchozi.od, predchozi.do, 'month', rozsah),
  ]);
  const ids = new Set([...zdroje, ...predZdroje].map(z => z.id));
  const podle = (pole) => Object.fromEntries(pole.map(z => [z.id, z]));
  const ted = podle(zdroje);
  const pred = podle(predZdroje);
  return {
    rok, rozsah: dnes >= od && dnes < doDne ? rozsahCesky(od, dnes) : rozsahCesky(od, doDne), predchozi, kroky,
    zdroje: [...ids].map(id => ({
      id,
      celkem: halere(ted[id]?.celkem), dph: halere(ted[id]?.dph),
      rada: radaZdroje(ted[id], kroky), radaDph: radaZdroje(ted[id], kroky, 'radaDph'),
      predchozi: halere(pred[id]?.celkem), predchoziDph: halere(pred[id]?.dph),
    })),
  };
}

/** Pohyb na účtu v korunách: eurový účet se přepočítá kurzem ČNB ke dni pohybu. */
const pohybCzk = sql => sql`castka_czk(t.amount, t.currency, t.transaction_date)`;

/**
 * Pohyby na bankovních účtech v období: příjmy a výdaje po krocích grafu,
 * součty předchozího období a pět největších příjmů a výdajů.
 */
export async function bankaVObdobi(sql, od, doDne, krok, kroky, predchozi) {
  const [rady, [pred], nejvetsi] = await Promise.all([
    sql`SELECT to_char(date_trunc(${krok}, t.transaction_date::timestamp), 'YYYY-MM-DD') AS b,
               COALESCE(SUM(${pohybCzk(sql)}) FILTER (WHERE t.type = 'credit'), 0)::float8 AS prijem,
               COALESCE(SUM(${pohybCzk(sql)}) FILTER (WHERE t.type = 'debit'), 0)::float8 AS vydej,
               COUNT(*) FILTER (WHERE t.type = 'credit')::int AS n_prijem,
               COUNT(*) FILTER (WHERE t.type = 'debit')::int AS n_vydej,
               COUNT(*) FILTER (WHERE ${pohybCzk(sql)} IS NULL)::int AS bez_kurzu
          FROM accounting_bank_transactions t
         WHERE t.transaction_date BETWEEN ${od} AND ${doDne}
         GROUP BY 1`,
    sql`SELECT COALESCE(SUM(${pohybCzk(sql)}) FILTER (WHERE t.type = 'credit'), 0)::float8 AS prijem,
               COALESCE(SUM(${pohybCzk(sql)}) FILTER (WHERE t.type = 'debit'), 0)::float8 AS vydej
          FROM accounting_bank_transactions t
         WHERE t.transaction_date BETWEEN ${predchozi.od} AND ${predchozi.do}`,
    sql`SELECT * FROM (
          SELECT t.type, t.counterparty_name, t.message, t.transaction_date, t.amount, t.currency,
                 ${pohybCzk(sql)}::float8 AS czk,
                 row_number() OVER (PARTITION BY t.type ORDER BY ${pohybCzk(sql)} DESC NULLS LAST, t.id) AS poradi
            FROM accounting_bank_transactions t
           WHERE t.transaction_date BETWEEN ${od} AND ${doDne}
        ) x WHERE poradi <= 5 ORDER BY type, poradi`,
  ]);
  const prijem = {};
  const vydej = {};
  let nPrijem = 0;
  let nVydej = 0;
  let bezKurzu = 0;
  for (const r of rady) {
    prijem[r.b] = r.prijem;
    vydej[r.b] = r.vydej;
    nPrijem += r.n_prijem;
    nVydej += r.n_vydej;
    bezKurzu += r.bez_kurzu;
  }
  const pohyb = (r) => ({
    nazev: (r.counterparty_name || '').trim() || (r.message || '').trim() || 'Bez protistrany',
    zprava: r.counterparty_name ? (r.message || '').trim() : '',
    datum: jenDatum(r.transaction_date), czk: r.czk, castka: Number(r.amount), mena: r.currency || 'CZK',
  });
  return {
    prijmy: halere(Object.values(prijem).reduce((a, b) => a + b, 0)),
    vydaje: halere(Object.values(vydej).reduce((a, b) => a + b, 0)),
    pocetPrijmu: nPrijem, pocetVydaju: nVydej, bezKurzu,
    radaPrijmu: radaPodleKroku(prijem, kroky), radaVydaju: radaPodleKroku(vydej, kroky),
    predchoziPrijmy: halere(pred.prijem), predchoziVydaje: halere(pred.vydej),
    nejvetsiPrijmy: nejvetsi.filter(r => r.type === 'credit').map(pohyb),
    nejvetsiVydaje: nejvetsi.filter(r => r.type === 'debit').map(pohyb),
  };
}

/**
 * Neuhrazené faktury teď (bez ohledu na období): pohledávky = vydané,
 * závazky = přijaté; každé celkem a z toho po splatnosti.
 */
export async function neuhrazeneFaktury(sql, rozsah = null) {
  const rows = await sql`
    SELECT f.type,
           COUNT(*)::int AS n,
           COALESCE(SUM(castka_czk(f.total_amount, f.currency, COALESCE(f.taxable_date, f.issue_date))), 0)::float8 AS v,
           COUNT(*) FILTER (WHERE f.status = 'Po splatnosti')::int AS n_po,
           COALESCE(SUM(castka_czk(f.total_amount, f.currency, COALESCE(f.taxable_date, f.issue_date)))
             FILTER (WHERE f.status = 'Po splatnosti'), 0)::float8 AS v_po
      FROM accounting_invoices f
     WHERE f.type IN ('issued', 'received') AND f.status IN ('Nezaplacena', 'Po splatnosti')
       ${Array.isArray(rozsah) ? sql`AND f.shop_id = ANY(${rozsah}::int[])` : sql``}
     GROUP BY f.type`;
  const typ = (t) => {
    const r = rows.find(x => x.type === t);
    return { pocet: r?.n || 0, castka: halere(r?.v), poSplatnosti: { pocet: r?.n_po || 0, castka: halere(r?.v_po) } };
  };
  return { pohledavky: typ('issued'), zavazky: typ('received') };
}

/** Všechno pro Finanční přehled: data Finance + rok, banka a neuhrazené faktury. */
export async function dataFinancnihoPrehledu(sql, query, ted = new Date(), { rozsah = null } = {}) {
  const dnes = prazskyCas(ted).datum;
  const obdobi = obdobiPrehledu(query, dnes);
  const predchozi = predchoziObdobi(obdobi.od, obdobi.do, dnes);
  const { krok, kroky } = krokyObdobi(obdobi.od, obdobi.do, dnes);
  // Omezený na e-shopy banku nevidí (pohyby účtu k e-shopu nepatří): banka null
  // a stránka Cash flow v přehledu chybí (src/routes/accounting.js).
  const [finance, rok, banka, neuhrazeno] = await Promise.all([
    dataFinanci(sql, query, ted, { rozsah }),
    rokFinanci(sql, obdobi, dnes, rozsah),
    Array.isArray(rozsah) ? null : bankaVObdobi(sql, obdobi.od, obdobi.do, krok, kroky, predchozi),
    neuhrazeneFaktury(sql, rozsah),
  ]);
  return { ...finance, rok, banka, neuhrazeno };
}
