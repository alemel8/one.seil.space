#!/usr/bin/env node
/**
 * Archiv základen Airtable před jeho vypnutím (P6, rozhodnutí majitele
 * 10. 12. 2026). Jen čte. Pro každou základnu založí složku
 *
 *   <cíl>/<YYYY-MM-DD>/<název>__<appId>/
 *     schema.json                 tabulky, pole (ID, typ, volby), pohledy
 *     tabulky/<tabulka>__<tbl>.json  všechny záznamy, pole pod názvy
 *     tabulky/<tabulka>__<tbl>.csv   totéž pro Excel (středník, UTF-8 s BOM),
 *                                    vazby jako názvy propojených záznamů,
 *                                    přílohy jako cesty v archivu
 *     prilohy/<tabulka>/<rec>/<att>-<soubor>  stažené přílohy
 *     prehled.json, PREHLED.txt   počty, velikosti, chyby
 *
 *   node scripts/archiv-airtable.js --token-soubor=cesta --cil=adresář \
 *     [--baze=appA,appB] [--tabulky=tblA,tblB] [--bez-priloh]
 *
 * Bez --baze archivuje všechny základny, které token vidí; --tabulky jen
 * vybrané tabulky (s jedinou základnou, na zkoušku nebo doplnění). Token: Personal
 * Access Token s data.records:read a schema.bases:read na archivované
 * základny, jen ze souboru, nikam se nevypisuje. Skript nenačítá .env.
 * Archiv obsahuje osobní údaje (mzdy, pletařky, kontakty): složky se zakládají
 * jen pro vlastníka (umask 077) a do gitu nepatří.
 *
 * Co API Airtable nedá a v archivu není: komentáře u záznamů, historie změn,
 * automatizace, rozhraní (Interfaces) a nastavení pohledů (filtry, řazení).
 * Odkazy na přílohy platí jen pár hodin, proto se stahují hned po každé
 * stránce záznamů; propadlý odkaz si skript obnoví ze záznamu.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { schemaBaze, seznamBazi, stahniPrilohu, zaznamy } from './lib/airtable.js';
import { bezpecnyNazev, csvTabulky, nazevZaznamu, zaznamDoJson } from './lib/archiv-airtable.js';

const argumenty = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
  if (!m) throw new Error(`Neznámý argument: ${a}`);
  return [m[1], m[2] ?? true];
}));
const ZNAME = new Set(['token-soubor', 'cil', 'baze', 'tabulky', 'bez-priloh']);
for (const k of Object.keys(argumenty)) if (!ZNAME.has(k)) throw new Error(`Neznámý přepínač --${k}`);
if (typeof argumenty['token-soubor'] !== 'string') throw new Error('Chybí --token-soubor=cesta (token Airtable jen pro čtení).');
if (typeof argumenty.cil !== 'string') throw new Error('Chybí --cil=adresář archivu.');

const token = fs.readFileSync(argumenty['token-soubor'], 'utf8').trim();
if (!/^pat[A-Za-z0-9.]{20,}$/.test(token)) throw new Error('Soubor s tokenem neobsahuje Personal Access Token Airtable (pat…).');
process.env.AIRTABLE_API_KEY = token;

const BEZ_PRILOH = argumenty['bez-priloh'] === true;
const vybrane = typeof argumenty.baze === 'string' ? argumenty.baze.split(',').map((s) => s.trim()).filter(Boolean) : null;
for (const id of vybrane ?? []) if (!/^app[A-Za-z0-9]{14}$/.test(id)) throw new Error(`Neplatné ID základny: ${id}`);
const jenTabulky = typeof argumenty.tabulky === 'string' ? new Set(argumenty.tabulky.split(',').map((s) => s.trim()).filter(Boolean)) : null;
if (jenTabulky && vybrane?.length !== 1) throw new Error('--tabulky jen s jedinou základnou v --baze.');

process.umask(0o077);
const den = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(new Date());
const koren = path.resolve(argumenty.cil, den);
fs.mkdirSync(koren, { recursive: true });

const zapisJson = (soubor, data) => fs.writeFileSync(soubor, JSON.stringify(data, null, 2) + '\n');
const velikost = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1).replace('.', ',')} MB` : `${Math.ceil(b / 1024)} kB`);

async function archivujBazi(baze) {
  const slozka = path.join(koren, `${bezpecnyNazev(baze.name)}__${baze.id}`);
  if (fs.existsSync(slozka)) throw new Error(`Složka ${slozka} už existuje, archiv nepřepisuji.`);
  fs.mkdirSync(path.join(slozka, 'tabulky'), { recursive: true });

  const zacatek = Date.now();
  const vsechnyTabulky = await schemaBaze(baze.id);
  const tabulky = jenTabulky ? vsechnyTabulky.filter((t) => jenTabulky.has(t.id)) : vsechnyTabulky;
  if (jenTabulky && tabulky.length !== jenTabulky.size) throw new Error('Některá tabulka z --tabulky v základně není.');
  zapisJson(path.join(slozka, 'schema.json'), { baze: { id: baze.id, nazev: baze.name }, stazeno: new Date().toISOString(), tabulky: vsechnyTabulky });

  const chyby = [];
  const prehled = [];
  const podleTabulky = new Map();
  /** attId → relativní cesta v archivu */
  const cesty = new Map();
  let prilohBajtu = 0;

  for (const t of tabulky) {
    const nazevT = bezpecnyNazev(t.name, 40);
    const prilohove = (t.fields ?? []).filter((p) => p.type === 'multipleAttachments');
    const recs = [];
    let prilohOk = 0;
    let prilohChyb = 0;
    try {
      for await (const r of zaznamy(baze.id, t.id)) {
        recs.push(r);
        if (BEZ_PRILOH) continue;
        for (const p of prilohove) {
          for (const a of r.fields?.[p.id] ?? []) {
            if (!a?.id || !a.url) continue;
            const rel = path.join('prilohy', nazevT, r.id, `${a.id}-${bezpecnyNazev(a.filename, 80)}`);
            try {
              const buf = await stahniPrilohu(
                { url: a.url, mime: a.type ?? '', filename: a.filename ?? a.id, airtableId: a.id },
                { baseId: baze.id, tableId: t.id, recordId: r.id, fieldId: p.id },
              );
              fs.mkdirSync(path.join(slozka, path.dirname(rel)), { recursive: true });
              fs.writeFileSync(path.join(slozka, rel), buf);
              a.archiv = { cesta: rel, bajtu: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
              cesty.set(a.id, rel);
              prilohBajtu += buf.length;
              prilohOk++;
            } catch (err) {
              prilohChyb++;
              chyby.push(`${t.name} / ${r.id} / ${a.filename ?? a.id}: ${err.message}`);
            }
          }
        }
      }
    } catch (err) {
      chyby.push(`${t.name}: záznamy se nestáhly celé (${err.message})`);
    }
    podleTabulky.set(t.id, recs);
    prehled.push({ tabulka: t.name, id: t.id, zaznamu: recs.length, poli: (t.fields ?? []).length, priloh: prilohOk, prilohChyb });
    console.log(`  ${t.name}: ${recs.length} záznamů${prilohove.length && !BEZ_PRILOH ? `, příloh ${prilohOk}${prilohChyb ? ` (chyb ${prilohChyb})` : ''}` : ''}`);
  }

  // Vazby se v CSV překládají na názvy, proto CSV až po stažení všech tabulek.
  const nazvy = new Map(tabulky.map((t) => [t.id, new Map((podleTabulky.get(t.id) ?? []).map((r) => [r.id, nazevZaznamu(r, t)]))]));
  const kontext = {
    nazevZaznamu: (tbl, rec) => nazvy.get(tbl)?.get(rec),
    cestaPrilohy: (att) => cesty.get(att),
  };
  for (const t of tabulky) {
    const recs = podleTabulky.get(t.id) ?? [];
    const zaklad = path.join(slozka, 'tabulky', `${bezpecnyNazev(t.name, 40)}__${t.id}`);
    zapisJson(`${zaklad}.json`, { tabulka: { id: t.id, nazev: t.name }, zaznamu: recs.length, zaznamy: recs.map((r) => zaznamDoJson(r, t)) });
    fs.writeFileSync(`${zaklad}.csv`, csvTabulky(t, recs, kontext));
  }

  const souhrn = {
    baze: { id: baze.id, nazev: baze.name },
    stazeno: new Date().toISOString(),
    trvaniS: Math.round((Date.now() - zacatek) / 1000),
    tabulek: tabulky.length,
    zaznamu: prehled.reduce((s, p) => s + p.zaznamu, 0),
    priloh: prehled.reduce((s, p) => s + p.priloh, 0),
    prilohBajtu,
    bezPriloh: BEZ_PRILOH,
    jenTabulky: jenTabulky ? [...jenTabulky] : null,
    tabulky: prehled,
    chyby,
  };
  zapisJson(path.join(slozka, 'prehled.json'), souhrn);
  fs.writeFileSync(path.join(slozka, 'PREHLED.txt'), [
    `Archiv základny Airtable „${baze.name}“ (${baze.id}), staženo ${souhrn.stazeno}.`,
    `${souhrn.tabulek} tabulek${jenTabulky ? ` (jen vybrané, základna má ${vsechnyTabulky.length})` : ''}, ${souhrn.zaznamu} záznamů, ${BEZ_PRILOH ? 'přílohy nestaženy' : `${souhrn.priloh} příloh (${velikost(prilohBajtu)})`}.`,
    '',
    ...prehled.map((p) => `- ${p.tabulka}: ${p.zaznamu} záznamů, ${p.poli} polí${p.priloh || p.prilohChyb ? `, příloh ${p.priloh}${p.prilohChyb ? `, nestaženo ${p.prilohChyb}` : ''}` : ''}`),
    '',
    'tabulky/*.json: záznamy s poli pod názvy (ID polí, typy a volby v schema.json).',
    'tabulky/*.csv: pro Excel, vazby jako názvy propojených záznamů, přílohy jako cesty do prilohy/.',
    'Není v archivu (API Airtable je nedá): komentáře, historie změn, automatizace, rozhraní, nastavení pohledů.',
    ...(chyby.length ? ['', `CHYBY (${chyby.length}):`, ...chyby.map((c) => `- ${c}`)] : []),
    '',
  ].join('\n'));
  return souhrn;
}

const vsechny = await seznamBazi();
const baze = vybrane ? vybrane.map((id) => vsechny.find((b) => b.id === id) ?? { id, name: id }) : vsechny;
console.log(`Archiv Airtable do ${koren}: ${baze.length} základen${BEZ_PRILOH ? ', bez příloh' : ''}`);

let chybnych = 0;
for (const b of baze) {
  console.log(`\n== ${b.name} (${b.id})`);
  try {
    const s = await archivujBazi(b);
    console.log(`  hotovo: ${s.zaznamu} záznamů, ${s.priloh} příloh (${velikost(s.prilohBajtu)}), ${s.trvaniS} s${s.chyby.length ? `, CHYB ${s.chyby.length} (PREHLED.txt)` : ''}`);
    if (s.chyby.length) chybnych++;
  } catch (err) {
    chybnych++;
    console.log(`  NEPOVEDLO SE: ${err.message}`);
  }
}
console.log(chybnych ? `\n${chybnych} základen s chybou, viz PREHLED.txt.` : '\nVšechny základny archivované bez chyb.');
process.exitCode = chybnych ? 1 : 0;
