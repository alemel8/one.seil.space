// Úkoly: kdo který úkol vidí, časová osa (Interakce) a chat (Komunikace).
//
// Rozsah (požadavek majitele 14. 12. 2026): správce a ten, komu matice
// Přístupů dá podprávo Práce → Úkoly → Všechny úkoly, vidí všechny úkoly.
// Ostatní jen svoje: ty, které řeší nebo založili, To-Do takového úkolu,
// úkol, ve kterém řeší nějaké To-Do, a úkol, ve kterém je někdo v chatu
// označil. Platí všude, kde jsou úkoly vidět: seznam a detail úkolů, akce
// na nich, stopky, přehled Práce, hledání a úkoly na projektu a podprojektu.
//
// Interakce: ruční poznámky a záznamy, které aplikace zapisuje sama při
// změně (task_interakce, migrace 092). Text záznamu je hotová věta, ať osa
// čte přesně to, co platilo v okamžiku změny.
//
// Komunikace: zprávy s označením @Jméno Příjmení (task_zpravy, task_zminky).
// Koho jde označit, určuje lideKOznaceni(); označení dostane push a úkol
// se mu od té chvíle ukazuje.

import { isAllowed } from './access.js';
import { ceskeDatum } from './prazsky-cas.js';
import { sVzhledem } from './eshop-vzhled.js';
import { PROJECT_TYPES } from './typy-projektu.js';

/** Podprávo, které otevře všechny úkoly i člověku, který není správce. */
export const PRAVO_VSECHNY_UKOLY = 'prace.ukoly-vse';

/** Vidí člověk všechny úkoly? Správce vždy (jako u rozsahu podprojektů). */
export function vidiVsechnyUkoly(user) {
  return Boolean(user?.is_admin) || isAllowed(user, PRAVO_VSECHNY_UKOLY);
}

/**
 * Podmínka do WHERE: úkol s aliasem `alias` člověk vidí. Bez omezení TRUE.
 * Rodič To-Do se dohledává jen o úroveň výš, To-Do v To-Do aplikace nezakládá.
 */
export function ukolVRozsahu(sql, user, alias = 't') {
  if (vidiVsechnyUkoly(user)) return sql`TRUE`;
  const uid = user?.id ?? null;
  if (uid === null) return sql`FALSE`;
  const t = sql(alias);
  return sql`(
    ${t}.assignee_id = ${uid} OR ${t}.author_id = ${uid} OR ${t}.created_by = ${uid}
    OR EXISTS (SELECT 1 FROM task_zminky zm WHERE zm.task_id = ${t}.id AND zm.user_id = ${uid})
    OR EXISTS (SELECT 1 FROM tasks td WHERE td.parent_id = ${t}.id AND td.assignee_id = ${uid})
    OR EXISTS (SELECT 1 FROM tasks tr WHERE tr.id = ${t}.parent_id AND (
         tr.assignee_id = ${uid} OR tr.author_id = ${uid} OR tr.created_by = ${uid}
         OR EXISTS (SELECT 1 FROM task_zminky zr WHERE zr.task_id = tr.id AND zr.user_id = ${uid})))
  )`;
}

/** Vidí člověk úkol `id`? Neexistující úkol = false. */
export async function vidiUkol(sql, user, id) {
  if (!id) return false;
  const [r] = await sql`SELECT 1 FROM tasks t WHERE t.id = ${String(id)} AND ${ukolVRozsahu(sql, user)}`;
  return Boolean(r);
}

// ── Malé logo podprojektu ───────────────────────────────────────

/**
 * Znak podprojektu u úkolu (seznam Úkolů, přehled Práce, detail): logo
 * e-shopu podprojektu z Nastavení → Eshopy, bez e-shopu ikona typu
 * podprojektu. Úkol bez podprojektu null. Řádek nese podprojekt,
 * podprojekt_typ, eshop_nazev, eshop_logo, eshop_barva a klient.
 */
export function znakPodprojektu(radek) {
  if (!radek?.podprojekt) return null;
  const titulek = [radek.klient, radek.podprojekt].filter(Boolean).join(' · ');
  if (radek.eshop_nazev) {
    return { titulek, eshop: sVzhledem({ name: radek.eshop_nazev, logo_mark_url: radek.eshop_logo, color_primary: radek.eshop_barva }), typ: null };
  }
  const typ = PROJECT_TYPES[radek.podprojekt_typ] || { label: radek.podprojekt_typ || 'Podprojekt', icon: 'web.svg', color: 'var(--text-muted)' };
  return { titulek, eshop: null, typ };
}

// ── Záložky detailu ─────────────────────────────────────────────

export const ZALOZKY_UKOLU = [
  ['zakladni', 'Základní informace'],
  ['interakce', 'Interakce'],
  ['todo', 'To-Do'],
  ['cas', 'Naměřený čas'],
  ['komunikace', 'Komunikace'],
];

// ── Priorita ────────────────────────────────────────────────────

/**
 * Nabídka priority v úpravě. Úkoly z Airtable mají vlastní popisky
 * („4 | Wanted“), ty pole.ejs nechá vybrané, i když tu nejsou.
 */
export const PRIORITY = [
  ['9 | Kritická', '9 | Kritická'],
  ['7 | Vysoká', '7 | Vysoká'],
  ['5 | Střední', '5 | Střední'],
  ['3 | Nízká', '3 | Nízká'],
];

/** Číslo priority z popisku („7 | Vysoká“ → 7), mimo 1–10 null. */
export function cisloPriority(popisek) {
  const n = Number(String(popisek ?? '').match(/^\s*(\d{1,2})\b/)?.[1]);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : null;
}

// ── Interakce ───────────────────────────────────────────────────

const jmeno = (u) => [u?.first_name, u?.last_name].filter(Boolean).join(' ');

/** Zapíše záznam časové osy. Prázdný text se nezapisuje. */
export async function zapisInterakci(sql, { taskId, userId, druh, text }) {
  const t = String(text ?? '').trim();
  if (!t) return;
  await sql`INSERT INTO task_interakce (task_id, user_id, druh, text) VALUES (${taskId}, ${userId ?? null}, ${druh}, ${t})`;
}

/** Popis termínu do věty osy. */
const termin = (d) => (d ? ceskeDatum(d) : 'bez termínu');

/**
 * Záznamy osy pro uložení základních informací: co se změnilo mezi `pred`
 * a `po` (řádky tasks, `po` doplněné o jméno řešitele).
 */
export function zmenyUkolu(pred, po, { resitelPred = null, resitelPo = null } = {}) {
  const zmeny = [];
  if (String(pred.assignee_id ?? '') !== String(po.assignee_id ?? '')) {
    zmeny.push({ druh: 'resitel', text: `Řeší: ${jmeno(resitelPred) || 'nikdo'} → ${jmeno(resitelPo) || 'nikdo'}` });
  }
  const dPred = pred.due_date ? String(pred.due_date).slice(0, 10) : '';
  const dPo = po.due_date ? String(po.due_date).slice(0, 10) : '';
  if (dPred !== dPo) zmeny.push({ druh: 'termin', text: `Termín: ${termin(dPred)} → ${termin(dPo)}` });
  if ((pred.priority_label ?? '') !== (po.priority_label ?? '')) {
    zmeny.push({ druh: 'priorita', text: `Priorita: ${pred.priority_label || 'bez priority'} → ${po.priority_label || 'bez priority'}` });
  }
  const texty = [['summary', 'souhrn'], ['description', 'popis'], ['poznamky', 'poznámky']]
    .filter(([k]) => (pred[k] ?? '') !== (po[k] ?? '')).map(([, n]) => n);
  if (texty.length) zmeny.push({ druh: 'upraveno', text: `Upraveno: ${texty.join(', ')}` });
  return zmeny;
}

/** Časová osa úkolu od nejnovějšího; poslední položkou je založení úkolu. */
export async function casovaOsaUkolu(sql, ukol) {
  const radky = await sql`
    SELECT i.id, i.druh, i.text, i.created_at, i.user_id, u.first_name, u.last_name
      FROM task_interakce i LEFT JOIN users u ON u.id = i.user_id
     WHERE i.task_id = ${ukol.id}
     ORDER BY i.created_at DESC, i.id DESC
  `;
  const [autor] = ukol.author_id
    ? await sql`SELECT first_name, last_name FROM users WHERE id = ${ukol.author_id}` : [];
  return [
    ...radky.map(r => ({ ...r, kdo: jmeno(r) })),
    { id: null, druh: 'zalozeno', text: 'Úkol založen', created_at: ukol.created_at, kdo: jmeno(autor) },
  ];
}

// ── Komunikace ──────────────────────────────────────────────────

/**
 * Koho jde v chatu úkolu označit: aktivní lidé s Práce → Úkoly, kteří jsou
 * na úkolu (řeší ho nebo jeho To-Do, založili ho, psali nebo byli označeni),
 * na jeho podprojektu (Přístupy → rozsah podprojektů) a správci. Sám sebe
 * člověk neoznačuje.
 */
export async function lideKOznaceni(sql, ukol, kromeId = null) {
  const lide = await sql`
    SELECT u.id, u.first_name, u.last_name, u.is_admin,
           COALESCE((SELECT jsonb_object_agg(a.access_key, a.allowed)
                       FROM user_access a WHERE a.user_id = u.id), '{}'::jsonb) AS access
      FROM users u
     WHERE u.is_active AND u.id IS DISTINCT FROM ${kromeId}::int
       AND (u.is_admin
            OR u.id IN (${ukol.assignee_id ?? null}::int, ${ukol.author_id ?? null}::int, ${ukol.created_by ?? null}::int)
            OR EXISTS (SELECT 1 FROM tasks d WHERE d.parent_id = ${ukol.id} AND d.assignee_id = u.id)
            OR EXISTS (SELECT 1 FROM task_zpravy z WHERE z.task_id = ${ukol.id} AND z.user_id = u.id)
            OR EXISTS (SELECT 1 FROM task_zminky m WHERE m.task_id = ${ukol.id} AND m.user_id = u.id)
            OR EXISTS (SELECT 1 FROM user_podprojekty up
                        WHERE up.user_id = u.id AND up.project_item_id = ${ukol.project_item_id ?? null}))
     ORDER BY u.first_name, u.last_name, u.id
  `;
  return lide
    .filter(u => isAllowed(u, 'prace.ukoly'))
    .map(u => ({ id: u.id, jmeno: jmeno(u) }))
    .filter(u => u.jmeno);
}

/**
 * Lidé označení v textu: „@Jméno Příjmení“ z nabídky lideKOznaceni().
 * Delší jména se hledají dřív, ať „@Jan Novák“ nevyhraje nad „@Jan Nováková“.
 * Za jménem nesmí pokračovat písmeno ani číslice.
 */
export function najdiZminky(text, lide) {
  const t = String(text ?? '');
  const nalezeni = new Set();
  for (const c of [...lide].sort((a, b) => b.jmeno.length - a.jmeno.length)) {
    let od = 0;
    for (;;) {
      const i = t.indexOf('@' + c.jmeno, od);
      if (i < 0) break;
      const za = t.charAt(i + 1 + c.jmeno.length);
      if (!/[\p{L}\p{N}]/u.test(za)) { nalezeni.add(c.id); break; }
      od = i + 1;
    }
  }
  return lide.filter(c => nalezeni.has(c.id));
}

/**
 * Text zprávy jako HTML: escapovaný, zmínky v <span class="zminka">,
 * zalomení řádků zachová CSS (white-space: pre-wrap).
 */
export function zpravaHtml(text, jmena = []) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let html = esc(text);
  for (const j of [...new Set(jmena)].sort((a, b) => b.length - a.length)) {
    const vzor = esc('@' + j);
    html = html.split(vzor).join(`<span class="zminka">${vzor}</span>`);
  }
  return html;
}

/** Zprávy chatu od nejstarší, se jmény označených. */
export async function zpravyUkolu(sql, taskId) {
  return sql`
    SELECT z.id, z.text, z.created_at, z.user_id, u.first_name, u.last_name,
           COALESCE((SELECT array_agg(concat_ws(' ', mu.first_name, mu.last_name) ORDER BY mu.id)
                       FROM task_zminky m JOIN users mu ON mu.id = m.user_id
                      WHERE m.zprava_id = z.id), '{}') AS oznaceni
      FROM task_zpravy z LEFT JOIN users u ON u.id = z.user_id
     WHERE z.task_id = ${taskId}
     ORDER BY z.created_at, z.id
  `;
}
