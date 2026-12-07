// Převzetí poptávek Dílny Vlněnky z Airtable do Účetnictví → Poptávky → Přijaté poptávky.
//
// Jádro bez sítě: záznamy dodá `zdroj` (v ostrém běhu Airtable REST API ze
// scripts/import-poptavky-airtable.js, v testu vymyšlené záznamy). Zápis jde
// přes zalozPoptavku() jako u API e-shopu, jen s airtable_id místo externiId:
// opakovaný běh nic nezdvojí, převzatá poptávka nepushuje a nechá si datum
// přijetí, stav i lhůtu uchování z Airtable. Přílohy se ukládají beze změny.
//
// Záznam se převezme celý, nebo vůbec: když se příloha nestáhne nebo nemá
// podporovaný typ, poptávka nevznikne a další běh to zkusí znovu (už
// založená by se při dalším běhu přeskočila i bez přílohy).
//
// Výpis nese jen identifikátory, stavy a počty, nikdy jméno, e-mail ani
// telefon zákazníka; údaje zkontroluje majitel v One SEIL.
//
// zdroj: {
//   poptavky()          záznamy tabulky Poptávky (async iterable)
//   polozky()           záznamy tabulky Položky nabídky (async iterable)
//   jmenaPletarek(ids)  Map ID pletařky → jméno
//   skuVariant(ids)     Map ID varianty → SKU
//   stahni(priloha, recordId)  Buffer přílohy (propadlý odkaz si obnoví)
// }

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { mapujPoptavku, odkazyKDohledani } from './airtable-map.js';
import { MEDIA_DIR } from './attachments.js';
import {
  LIMITY, nastaveniPoptavek, normalizujPoptavku, pridejMesice, radek, text, typSouboru, zalozPoptavku,
} from './poptavky.js';
import { jenDatum, prazskeDatum } from './prazsky-cas.js';

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

async function vsechny(iterable) {
  const vysledek = [];
  for await (const x of iterable) vysledek.push(x);
  return vysledek;
}

/** Záznamy z Airtable převedené mapováním, od nejstarší (čísla POP podle data přijetí). */
export async function nactiPoptavky(zdroj) {
  const poptavky = await vsechny(zdroj.poptavky());
  const polozky = await vsechny(zdroj.polozky());
  const k = odkazyKDohledani(poptavky, polozky);
  const pletarky = k.pletarky.length ? await zdroj.jmenaPletarek(k.pletarky) : new Map();
  const skuVariant = k.varianty.length ? await zdroj.skuVariant(k.varianty) : new Map();
  return poptavky
    .map(rec => mapujPoptavku(rec, { polozky, pletarky, skuVariant }))
    .sort((a, b) => String(a.prijatoAt ?? '').localeCompare(String(b.prijatoAt ?? '')) || a.airtableId.localeCompare(b.airtableId));
}

/**
 * Výsledek mapování na data pro zalozPoptavku(): stejné čištění a limity
 * jako poptávka z API e-shopu (mírný režim). Vrací { data, upozorneni, chyba }.
 */
export function dataPoptavky(m, shopId) {
  const { data, upozorneni, chyby } = normalizujPoptavku(m.vstup, { mirne: true });
  return {
    data: {
      ...data, shopId, zdroj: 'eshop', airtableId: m.airtableId,
      prijatoAt: m.prijatoAt, stav: m.stav, smazatPo: m.smazatPo,
      zhotovitel: radek(m.zhotovitel).slice(0, LIMITY.jmeno),
      nabidkaPlatiDo: m.nabidkaPlatiDo,
      poznamkaObsluhy: text(m.poznamkaObsluhy).slice(0, LIMITY.zprava),
      udalost: `Poptávka převzata z Airtable (${m.airtableId})`,
    },
    upozorneni: [...m.upozorneni, ...upozorneni],
    chyba: chyby.kontakt ? 'nemá e-mail ani telefon' : null,
  };
}

const popis = (m, data) => [
  m.airtableId, prazskeDatum(new Date(m.prijatoAt ?? Date.now())), m.stav,
  `${data.udaje.length} údajů`, `${data.polozky.length} řádků`, `${m.prilohy.length} příloh`,
].join(' | ');

/**
 * Nanečisto (ulozit: false) jen vypíše, co by vzniklo: nic nestáhne ani
 * nezapíše. S ulozit: true založí poptávky, které v One SEIL ještě nejsou.
 * Vrací { celkem, novych, preskoceno, chyb }.
 */
export async function importujPoptavky(sql, zdroj, { shopId, ulozit = false, vypis = console.log } = {}) {
  const mapovane = await nactiPoptavky(zdroj);
  const ids = mapovane.map(m => m.airtableId);
  const prevzate = new Map((ids.length
    ? await sql`SELECT airtable_id, cislo FROM poptavky WHERE airtable_id = ANY(${ids})`
    : []).map(r => [r.airtable_id, r.cislo]));
  const vysledek = { celkem: mapovane.length, novych: 0, preskoceno: 0, chyb: 0 };

  for (const m of mapovane) {
    if (prevzate.has(m.airtableId)) {
      vypis(`  = ${m.airtableId} už je v One SEIL jako ${prevzate.get(m.airtableId)}`);
      vysledek.preskoceno++;
      continue;
    }
    const { data, upozorneni, chyba } = dataPoptavky(m, shopId);
    if (chyba) {
      vypis(`  ! ${m.airtableId}: ${chyba}, nepřevezme se`);
      vysledek.chyb++;
      continue;
    }
    if (!ulozit) {
      vypis(`  + ${popis(m, data)}`);
      for (const u of upozorneni) vypis(`      ${u}`);
      vysledek.novych++;
      continue;
    }

    const prilohy = [];
    let vadna = null;
    for (const a of m.prilohy) {
      try {
        const buf = await zdroj.stahni(a, m.airtableId);
        const mime = typSouboru(buf);
        if (!mime) { vadna = `příloha ${a.airtableId} není JPEG, PNG, WebP ani PDF`; break; }
        prilohy.push({ buf, mime, originalName: a.filename, category: 'predloha', airtableId: a.airtableId, bezeZmeny: true });
      } catch (err) {
        vadna = `přílohu ${a.airtableId} se nepodařilo stáhnout (${err.message})`;
        break;
      }
    }
    if (vadna) {
      vypis(`  ! ${m.airtableId}: ${vadna}, nepřevezme se`);
      vysledek.chyb++;
      continue;
    }

    const p = await zalozPoptavku(sql, data, { prilohy, upozorneni });
    if (!p.nova) {
      vypis(`  = ${m.airtableId} mezitím založil jiný běh jako ${p.cislo}`);
      vysledek.preskoceno++;
      continue;
    }
    vypis(`  + ${p.cislo} ← ${popis(m, data)}`);
    for (const u of upozorneni) vypis(`      ${u}`);
    vysledek.novych++;
  }
  return vysledek;
}

/**
 * Porovná každou převzatou poptávku s Airtable: všechna převzatá pole, řádky
 * nabídky a přílohy (velikost a otisk souboru na disku proti čerstvě
 * staženému). Nic nezapisuje. Vrací { celkem, sedi: [airtable ID], lisi:
 * [{ airtableId, cislo, pole }], chybi: [airtable ID] }; v Airtable se smí
 * smazat jen to, co je v `sedi`.
 */
export async function overPoptavky(sql, zdroj, { shopId, vypis = console.log } = {}) {
  const mapovane = await nactiPoptavky(zdroj);
  const nastaveni = await nastaveniPoptavek(sql, shopId);
  const vysledek = { celkem: mapovane.length, sedi: [], lisi: [], chybi: [] };

  for (const m of mapovane) {
    const [p] = await sql`SELECT * FROM poptavky WHERE airtable_id = ${m.airtableId}`;
    if (!p) {
      vypis(`  ✗ ${m.airtableId}: v One SEIL není`);
      vysledek.chybi.push(m.airtableId);
      continue;
    }
    const { data } = dataPoptavky(m, shopId);
    const rozdily = [];
    const porovnej = (pole, ocekavano, skutecne) => {
      if (!isDeepStrictEqual(ocekavano, skutecne)) rozdily.push(pole);
    };

    porovnej('e-shop', shopId, p.shop_id);
    porovnej('zdroj', 'eshop', p.zdroj);
    for (const [sloupec, klic] of [
      ['typ', 'typ'], ['nazev', 'nazev'], ['jmeno', 'jmeno'], ['email', 'email'], ['telefon', 'telefon'],
      ['firma', 'firma'], ['ico', 'ico'], ['jazyk', 'jazyk'], ['zprava', 'zprava'],
      ['zhotovitel', 'zhotovitel'], ['poznamka_obsluhy', 'poznamkaObsluhy'], ['stav', 'stav'],
    ]) porovnej(sloupec, data[klic] ?? '', p[sloupec]);
    porovnej('udaje', data.udaje, p.udaje);
    porovnej('prijato_at', new Date(data.prijatoAt).getTime(), new Date(p.prijato_at).getTime());
    porovnej('nabidka_plati_do', jenDatum(data.nabidkaPlatiDo), jenDatum(p.nabidka_plati_do));
    const smazatPo = data.smazatPo !== undefined
      ? jenDatum(data.smazatPo)
      : pridejMesice(prazskeDatum(new Date(data.prijatoAt)), nastaveni.uchovani_mesicu);
    porovnej('smazat_po', smazatPo, jenDatum(p.smazat_po));

    const radky = await sql`
      SELECT sku, nazev, pocet, cena_za_kus, poznamka FROM poptavky_polozky WHERE poptavka_id = ${p.id} ORDER BY poradi
    `;
    porovnej('radky', data.polozky.map(r => [r.sku, r.nazev, r.pocet, r.cenaZaKus, r.poznamka]),
      radky.map(r => [r.sku, r.nazev, r.pocet, r.cena_za_kus, r.poznamka]));

    const ulozene = await sql`
      SELECT path, original_name, size, sha256, airtable_id FROM attachments WHERE poptavka_id = ${p.id} AND airtable_id IS NOT NULL
    `;
    porovnej('pocet priloh', m.prilohy.length, ulozene.length);
    for (const a of m.prilohy) {
      const u = ulozene.find(x => x.airtable_id === a.airtableId);
      if (!u) { rozdily.push(`priloha ${a.airtableId}`); continue; }
      let shoda = false;
      try {
        const [vAirtable, naDisku] = await Promise.all([
          zdroj.stahni(a, m.airtableId),
          readFile(path.join(MEDIA_DIR, path.basename(u.path))),
        ]);
        shoda = sha(vAirtable) === sha(naDisku) && u.sha256 === sha(naDisku)
          && Number(u.size) === naDisku.length && u.original_name === radek(a.filename).slice(0, 255);
      } catch {
        shoda = false;
      }
      if (!shoda) rozdily.push(`priloha ${a.airtableId}`);
    }

    if (rozdily.length) {
      vypis(`  ✗ ${m.airtableId} = ${p.cislo}: liší se ${rozdily.join(', ')}`);
      vysledek.lisi.push({ airtableId: m.airtableId, cislo: p.cislo, pole: rozdily });
    } else {
      const velikosti = ulozene.map(u => `${Number(u.size).toLocaleString('cs-CZ')} B`).join(', ');
      vypis(`  ✓ ${m.airtableId} = ${p.cislo}: ${radky.length} řádků, ${ulozene.length} příloh${velikosti ? ` (${velikosti})` : ''}`);
      vysledek.sedi.push(m.airtableId);
    }
  }
  return vysledek;
}
