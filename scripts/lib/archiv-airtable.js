// Převod záznamů Airtable do archivu (P6 vypnutí Airtable): názvy souborů,
// hodnoty polí pro CSV a CSV celé tabulky. Čisté funkce bez sítě a disku,
// používá je scripts/archiv-airtable.js.

/** Název souboru nebo složky: bez diakritiky, jen A–Z a–z 0–9 . _ -, nejvýš `max` znaků. */
export function bezpecnyNazev(text, max = 60) {
  const s = String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, max)
    .replace(/[-.]+$/g, '');
  return s || 'bez-nazvu';
}

/** Číslo pro český Excel: desetinná čárka, bez exponentu u běžných hodnot. */
function cislo(n) {
  return Number.isFinite(n) ? String(n).replace('.', ',') : '';
}

/** Text z jednoduché hodnoty nebo objektu, který Airtable vrací (spolupracovník, tlačítko, AI text…). */
function textObjektu(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return cislo(v);
  if (typeof v === 'boolean') return v ? 'ano' : '';
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v)) return v.map(textObjektu).filter(Boolean).join(', ');
  for (const k of ['name', 'email', 'text', 'label', 'value', 'filename', 'url']) {
    if (typeof v[k] === 'string' && v[k]) return v[k];
  }
  return JSON.stringify(v);
}

/**
 * Hodnota pole do buňky CSV.
 *  - vazba: názvy propojených záznamů (primární pole cílové tabulky), jinak ID,
 *  - příloha: cesty ke staženým souborům v archivu, jinak názvy souborů,
 *  - zaškrtávátko „ano“, čísla s desetinnou čárkou, ostatní text.
 *
 * `kontext`: { nazevZaznamu(tableId, recId) → text | undefined,
 *              cestaPrilohy(attId) → relativní cesta | undefined }
 */
export function hodnotaDoCsv(hodnota, pole, kontext = {}) {
  if (hodnota === null || hodnota === undefined) return '';
  switch (pole?.type) {
    case 'multipleRecordLinks': {
      const cil = pole.options?.linkedTableId;
      return (Array.isArray(hodnota) ? hodnota : [hodnota])
        .map((id) => (typeof id === 'string' ? kontext.nazevZaznamu?.(cil, id) || id : textObjektu(id)))
        .join(', ');
    }
    case 'multipleAttachments':
      return (Array.isArray(hodnota) ? hodnota : [hodnota])
        .map((a) => kontext.cestaPrilohy?.(a?.id) || a?.filename || '')
        .filter(Boolean)
        .join(' | ');
    case 'checkbox':
      return hodnota ? 'ano' : '';
    case 'number':
    case 'currency':
    case 'percent':
    case 'duration':
    case 'rating':
    case 'count':
    case 'autoNumber':
      return typeof hodnota === 'number' ? cislo(hodnota) : textObjektu(hodnota);
    default:
      return textObjektu(hodnota);
  }
}

/** Buňka CSV se středníkem: uvozovky, když obsahuje oddělovač, uvozovky, konec řádku nebo okrajové mezery. */
export function bunkaCsv(text) {
  const s = String(text ?? '');
  return /[;"\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Celá tabulka jako CSV pro český Excel (UTF-8 s BOM, středník). Sloupce:
 * ID záznamu, kdy byl založen, pak pole v pořadí schématu.
 */
export function csvTabulky(tabulka, zaznamy, kontext = {}) {
  const pole = tabulka.fields ?? [];
  const radky = [['ID záznamu (Airtable)', 'Založeno v Airtable', ...pole.map((p) => p.name)].map(bunkaCsv).join(';')];
  for (const z of zaznamy) {
    const bunky = [z.id, z.createdTime ?? '', ...pole.map((p) => hodnotaDoCsv(z.fields?.[p.id], p, kontext))];
    radky.push(bunky.map(bunkaCsv).join(';'));
  }
  return '﻿' + radky.join('\r\n') + '\r\n';
}

/**
 * Záznam do archivního JSON: pole pod názvy ze schématu (ID polí jsou
 * v schema.json). U příloh zůstane název, typ, velikost a místo v archivu;
 * odkazy Airtable (url, náhledy) za pár hodin propadnou, proto se vynechají.
 */
export function zaznamDoJson(z, tabulka) {
  const podleId = new Map((tabulka.fields ?? []).map((p) => [p.id, p]));
  const pole = {};
  for (const [id, v] of Object.entries(z.fields ?? {})) {
    const p = podleId.get(id);
    pole[p?.name ?? id] = p?.type === 'multipleAttachments' && Array.isArray(v)
      ? v.map(({ url: _u, thumbnails: _t, ...zbytek }) => zbytek)
      : v;
  }
  return { id: z.id, vytvoreno: z.createdTime ?? null, pole };
}

/** Text primárního pole záznamu (pro překlad vazeb v CSV). */
export function nazevZaznamu(z, tabulka) {
  return textObjektu(z.fields?.[tabulka.primaryFieldId]).slice(0, 200);
}
