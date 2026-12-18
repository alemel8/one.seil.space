// Ziskovost projektu: tržby z vydaných faktur projektu minus přijaté faktury
// přiřazené k projektu minus práce (naměřený čas × nákladová sazba člověka).
//
// Částky jsou v korunách přes kurz ČNB ke dni dokladu (castka_czk, migrace
// 049) – stejně jako přehledy firmy v src/finance.js. Doklad bez kurzu se do
// součtu nepřičte a vrátí se v počtu `bezKurzu`, ať nikdo nesčítá eura jako koruny.
//
// Plátce DPH počítá bez DPH: daň na výstupu odvede, na vstupu si odečte.
// Výjimka je přijatá faktura bez nároku na odpočet (vat_deductible = FALSE),
// ta jde do nákladů celá. Neplátce počítá všude s DPH.
//
// Nákladová sazba je hourly_rate uložená u měření (sazba platná v době
// měření, src/prace.js), jinak aktuální sazba z aktivního pracovního poměru.
// Čas lidí bez sazby (jednatel, měsíční mzda) se ukáže zvlášť – nula v nákladech
// by zisk nadsadila potichu.

const zaokrouhlit = (n) => Math.round(Number(n || 0) * 100) / 100;

/**
 * Období jako { od, do } (YYYY-MM-DD, včetně) nebo null = celá historie.
 * Faktury se řadí podle data vystavení (DUZP, když je), čas podle pražského dne.
 */
export async function ziskovostProjektu(sql, projektId, obdobi = null) {
  const [nastaveni] = await sql`SELECT vat_payer FROM company_settings LIMIT 1`;
  const platce = nastaveni ? nastaveni.vat_payer !== false : true;
  const denFaktury = sql`COALESCE(f.taxable_date, f.issue_date)`;
  const vObdobi = (den) => (obdobi ? sql`AND ${den} BETWEEN ${obdobi.od} AND ${obdobi.do}` : sql``);

  const [[trzby], [faktury], [prace]] = await Promise.all([
    sql`
      SELECT COALESCE(SUM(k.czk), 0)::float8 AS czk, COUNT(*)::int AS pocet,
             (COUNT(*) FILTER (WHERE k.czk IS NULL))::int AS bez_kurzu
        FROM accounting_invoices f
        CROSS JOIN LATERAL (SELECT castka_czk(${platce ? sql`f.amount` : sql`f.total_amount`}, f.currency, ${denFaktury}) AS czk) k
       WHERE f.project_id = ${projektId} AND f.type IN ('issued', 'dobropis') AND f.status <> 'Storno' ${vObdobi(denFaktury)}`,
    sql`
      SELECT COALESCE(SUM(k.czk), 0)::float8 AS czk, COUNT(*)::int AS pocet,
             (COUNT(*) FILTER (WHERE k.czk IS NULL))::int AS bez_kurzu
        FROM accounting_invoices f
        CROSS JOIN LATERAL (SELECT castka_czk(
          CASE WHEN ${platce} AND f.vat_deductible IS DISTINCT FROM FALSE THEN f.amount ELSE f.total_amount END,
          f.currency, ${denFaktury}) AS czk) k
       WHERE f.project_id = ${projektId} AND f.type = 'received' AND f.status <> 'Storno' ${vObdobi(denFaktury)}`,
    sql`
      SELECT COALESCE(SUM(e.duration_seconds), 0)::int AS sekund,
             COALESCE(SUM(e.duration_seconds) FILTER (WHERE s.sazba IS NULL), 0)::int AS sekund_bez_sazby,
             COALESCE(SUM(e.duration_seconds / 3600.0 * s.sazba), 0)::float8 AS czk
        FROM time_entries e
        JOIN tasks t ON t.id = e.task_id
        CROSS JOIN LATERAL (SELECT COALESCE(e.hourly_rate, (
          SELECT hourly_rate FROM hr_employments
           WHERE user_id = e.user_id AND active = TRUE AND hourly_rate IS NOT NULL
           ORDER BY started_on DESC NULLS LAST LIMIT 1)) AS sazba) s
       WHERE t.project_id = ${projektId} AND e.ended_at IS NOT NULL
             ${vObdobi(sql`(e.started_at AT TIME ZONE 'Europe/Prague')::date`)}`,
  ]);

  const naklady = zaokrouhlit(faktury.czk + prace.czk);
  const zisk = zaokrouhlit(trzby.czk - naklady);
  return {
    platce,
    trzby: { czk: zaokrouhlit(trzby.czk), pocet: trzby.pocet, bezKurzu: trzby.bez_kurzu },
    faktury: { czk: zaokrouhlit(faktury.czk), pocet: faktury.pocet, bezKurzu: faktury.bez_kurzu },
    prace: { czk: zaokrouhlit(prace.czk), sekund: prace.sekund, sekundBezSazby: prace.sekund_bez_sazby },
    naklady,
    zisk,
    // Marže jen z kladných tržeb – „−250 %“ z nulových tržeb nic neříká.
    marze: trzby.czk > 0 ? Math.round((zisk / trzby.czk) * 1000) / 10 : null,
  };
}

/** Letošek podle pražského kalendáře. */
export function letos(dnes) {
  const rok = String(dnes).slice(0, 4);
  return { od: `${rok}-01-01`, do: `${rok}-12-31` };
}
