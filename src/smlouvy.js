// Smlouvy a SLA u projektu (crm_contracts, migrace 014 a 055).
//
// Hlídají se dva termíny: konec smlouvy (end_date) a poslední den pro
// výpověď (end_date − notice_days). Smlouva s automatickým prodloužením se po
// konci posune o renew_months dál (prodlouzitSmlouvy, jednou denně) a do
// interakcí firmy se zapíše, že se to stalo – jinak by si nikdo nevšiml,
// že servisní smlouva běží další rok.

import { generateId } from './db.js';
import { jenDatum, pridejDny } from './prazsky-cas.js';

export const TYPY_SMLUV = ['Servisní smlouva', 'Smlouva o dílo', 'Rámcová smlouva', 'SLA', 'NDA', 'Nájemní smlouva', 'Jiná'];
export const STAVY_SMLUV = ['Aktivní', 'Návrh', 'Pozastavená', 'Ukončená'];

/** Kolik dní předem se na blížící se termín upozorňuje. */
export const UPOZORNIT_DNI = 30;

const dniMezi = (od, do_) => Math.round((Date.parse(`${do_}T00:00:00Z`) - Date.parse(`${od}T00:00:00Z`)) / 86_400_000);

/** „2026-01-31“ + 1 měsíc → „2026-02-28“ (den oříznutý na konec měsíce). */
export function pridejMesice(datum, mesicu) {
  const [r, m, d] = jenDatum(datum).split('-').map(Number);
  const cil = new Date(Date.UTC(r, m - 1 + Number(mesicu), 1));
  const posledni = new Date(Date.UTC(cil.getUTCFullYear(), cil.getUTCMonth() + 1, 0)).getUTCDate();
  cil.setUTCDate(Math.min(d, posledni));
  return cil.toISOString().slice(0, 10);
}

/** Poslední den pro doručení výpovědi, nebo null (bez konce nebo bez lhůty). */
export function vypovedDo(smlouva) {
  const konec = jenDatum(smlouva.end_date);
  if (!konec || smlouva.notice_days === null || smlouva.notice_days === undefined || smlouva.notice_days === '') return null;
  return pridejDny(konec, -Number(smlouva.notice_days));
}

/**
 * Stav smlouvy k danému dni: { ton, text, termin, dni }.
 * `termin` je den, na který se upozorňuje (výpověď nebo konec), `dni` kolik
 * do něj zbývá. Tóny jako odznaky v src/stavy.js.
 */
export function stavSmlouvy(smlouva, dnes) {
  if (smlouva.status && smlouva.status !== 'Aktivní') return { ton: 'neutral', text: smlouva.status, termin: null, dni: null };
  const konec = jenDatum(smlouva.end_date);
  if (!konec) {
    const lhuta = smlouva.notice_days ? `, výpovědní lhůta ${smlouva.notice_days} dní` : '';
    return { ton: 'ok', text: `Na dobu neurčitou${lhuta}`, termin: null, dni: null };
  }
  const vypoved = vypovedDo(smlouva);
  const doKonce = dniMezi(dnes, konec);
  if (smlouva.auto_renew) {
    if (vypoved && vypoved >= dnes) {
      const dni = dniMezi(dnes, vypoved);
      return { ton: dni <= UPOZORNIT_DNI ? 'varovani' : 'ok', text: `Výpověď nejpozději ${ceske(vypoved)}, jinak se prodlouží`, termin: vypoved, dni };
    }
    return { ton: 'info', text: `Prodlouží se ${ceske(konec)}${smlouva.renew_months ? ` o ${smlouva.renew_months} měs.` : ''}`, termin: konec, dni: doKonce };
  }
  if (doKonce < 0) return { ton: 'chyba', text: `Skončila ${ceske(konec)}`, termin: konec, dni: doKonce };
  if (vypoved && vypoved >= dnes && dniMezi(dnes, vypoved) <= UPOZORNIT_DNI) {
    return { ton: 'varovani', text: `Výpověď nejpozději ${ceske(vypoved)}, končí ${ceske(konec)}`, termin: vypoved, dni: dniMezi(dnes, vypoved) };
  }
  return { ton: doKonce <= UPOZORNIT_DNI ? 'varovani' : 'ok', text: `Platí do ${ceske(konec)}`, termin: konec, dni: doKonce };
}

function ceske(datum) {
  const [r, m, d] = datum.split('-');
  return `${Number(d)}. ${Number(m)}. ${r}`;
}

/** Hodnoty smlouvy z formuláře; prázdná čísla jsou null. */
export function smlouvaZFormulare(b = {}) {
  const cele = (v, min = 0) => {
    const n = parseInt(String(v ?? '').trim(), 10);
    return Number.isFinite(n) && n >= min ? n : null;
  };
  const desetinne = (v) => {
    const n = parseFloat(String(v ?? '').replace(',', '.').trim());
    return Number.isFinite(n) ? n : null;
  };
  const uptime = desetinne(b.sla_uptime);
  return {
    title: String(b.title ?? '').trim().slice(0, 300),
    type: String(b.type ?? '').trim(),
    status: String(b.status ?? '').trim() || 'Aktivní',
    signed_date: jenDatum(b.signed_date),
    start_date: jenDatum(b.start_date),
    end_date: jenDatum(b.end_date),
    notice_days: cele(b.notice_days),
    auto_renew: ['on', '1', 'true'].includes(String(b.auto_renew ?? '')),
    renew_months: cele(b.renew_months, 1),
    amount: desetinne(b.amount),
    currency: String(b.currency ?? '').trim() || 'CZK',
    sla_uptime: uptime !== null && uptime >= 0 && uptime <= 100 ? uptime : null,
    sla_response_hours: cele(b.sla_response_hours),
    sla_resolution_hours: cele(b.sla_resolution_hours),
    sla_support_hours: String(b.sla_support_hours ?? '').trim().slice(0, 200),
    notes: String(b.notes ?? '').trim(),
  };
}

/**
 * Prodlouží aktivní smlouvy s automatickým prodloužením, kterým uplynul
 * konec: posune end_date o renew_months tolikrát, aby byl dnes nebo později,
 * a zapíše interakci. Vrací prodloužené smlouvy.
 */
export async function prodlouzitSmlouvy(sql, dnes) {
  const smlouvy = await sql`
    SELECT id, company_id, project_id, title, end_date, renew_months
      FROM crm_contracts
     WHERE status = 'Aktivní' AND auto_renew AND renew_months > 0
       AND end_date IS NOT NULL AND end_date < ${dnes} AND company_id IS NOT NULL`;
  const hotove = [];
  for (const s of smlouvy) {
    let konec = jenDatum(s.end_date);
    for (let i = 0; konec < dnes && i < 100; i++) konec = pridejMesice(konec, s.renew_months);
    await sql.begin(async tx => {
      await tx`UPDATE crm_contracts SET end_date = ${konec}, modified_at = NOW() WHERE id = ${s.id}`;
      await tx`
        INSERT INTO crm_interactions (id, company_id, project_id, kind, subject, body)
        VALUES (${generateId()}, ${s.company_id}, ${s.project_id}, 'poznamka',
                ${`Smlouva „${s.title || 'bez názvu'}“ se automaticky prodloužila`},
                ${`Nový konec smlouvy: ${ceske(konec)}. Prodlouženo o ${s.renew_months} měs., protože nebyla vypovězena.`})`;
    });
    hotove.push({ ...s, end_date: konec });
  }
  return hotove;
}

/** Milník upozornění: 30, 7, nebo 1 den před termínem. */
export const milnik = (dni) => (dni <= 1 ? 1 : dni <= 7 ? 7 : 30);

/**
 * Smlouvy, jejichž termín (výpověď nebo konec) je do 30 dní. Upozornění
 * odchází po milnících 30, 7 a 1 den (klíč obsahuje termín i milník), takže
 * každý přijde jednou, i když server zrovna v ten den neběžel.
 */
export async function smlouvyKUpozorneni(sql, dnes) {
  const smlouvy = await sql`
    SELECT c.*, p.name AS project_name, co.name AS company_name
      FROM crm_contracts c
      LEFT JOIN projects p ON p.id = c.project_id
      LEFT JOIN crm_companies co ON co.id = c.company_id
     WHERE c.status = 'Aktivní' AND c.end_date IS NOT NULL
       AND c.end_date BETWEEN ${pridejDny(dnes, -1)} AND ${pridejDny(dnes, 400)}`;
  const vysledek = [];
  for (const s of smlouvy) {
    const stav = stavSmlouvy(s, dnes);
    if (stav.termin && stav.dni >= 0 && stav.dni <= UPOZORNIT_DNI && stav.ton !== 'ok') vysledek.push({ smlouva: s, stav, milnik: milnik(stav.dni) });
  }
  return vysledek;
}
