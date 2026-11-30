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
import { jenDatum, pridejDny } from './prazsky-cas.js';
import { STAVY_MIMO_TRZBY } from './marketing/kpi.js';
import { posledniDenMesice, rozdilDni, rozsahCesky, vyctiDny } from './marketing/obdobi.js';

export const PRESETY_PREHLEDU = [
  ['tento-mesic', 'Tento měsíc'], ['minuly-mesic', 'Minulý měsíc'],
  ['30-dni', 'Posledních 30 dní'], ['90-dni', 'Posledních 90 dní'],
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
    pKonec = pridejDny(od, -1);
    pOd = pridejDny(pKonec, -delka);
    return { od: pOd, do: pKonec, rozsah: rozsahCesky(pOd, pKonec) };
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
export async function objednavkyPoEshopech(sql, od, doDne, krok) {
  const rows = await sql`
    SELECT to_char(date_trunc(${krok}, o.created_at AT TIME ZONE 'Europe/Prague'), 'YYYY-MM-DD') AS b,
           s.slug AS eshop,
           COUNT(*) FILTER (WHERE o.status NOT IN ${sql(STAVY_MIMO_TRZBY)})::int AS n,
           COALESCE(SUM(castka_czk(o.total_price, o.currency, (o.created_at AT TIME ZONE 'Europe/Prague')::date))
             FILTER (WHERE o.status NOT IN ${sql(STAVY_MIMO_TRZBY)}), 0)::float8 AS v,
           COUNT(*) FILTER (WHERE o.status = 'Přijata')::int AS ceka
      FROM shop_orders o JOIN shops s ON s.id = o.shop_id
     WHERE ${vObdobi(sql, 'o.created_at', od, doDne)}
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
export async function poSplatnostiPodleZdroje(sql, od, doDne) {
  const rows = await sql`
    SELECT COALESCE(s.slug, '') AS eshop, COUNT(*)::int AS n
      FROM accounting_invoices f
      LEFT JOIN shop_orders o ON o.id = f.order_id
      LEFT JOIN shops s ON s.id = o.shop_id
     WHERE f.status = 'Po splatnosti' AND f.issue_date BETWEEN ${od} AND ${doDne}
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
