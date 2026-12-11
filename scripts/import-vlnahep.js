#!/usr/bin/env node
/**
 * Import feedu dodavatele Vlna-Hep do sortimentu Dílny v One SEIL
 * (P2 převodu katalogů). Logika je v src/sortiment-vlnahep.js, převzatá
 * z denního importu webu Dílny do Airtable.
 *
 *   DATABASE_URL=… node scripts/import-vlnahep.js (--url-soubor=cesta | --soubor=feed.xml)
 *     [--zapsat --cil=<název databáze>] [--strop=300] [--vyradit] [--ceny] [--vypis=cesta.json]
 *
 * Bez --zapsat jen vypíše plán proti sortimentu (spojení jen pro čtení). Do
 * přepnutí Dílny na One SEIL je sortiment zrcadlem Airtable, kam feed denně
 * ve 4:07 zapisuje web Dílny: plán má být prázdný, jinak se pravidla One SEIL
 * od webu liší (nebo se feed od rána změnil). Zápis jde jen po přepnutí.
 *
 *   --url-soubor  soubor s adresou feedu (je v ní přístupový token dodavatele:
 *                 nikam se nevypisuje, ani v chybě)
 *   --soubor      feed z uloženého souboru
 *   --vyradit     povolí, aby z feedu zmizelo víc než 5 % položek
 *   --ceny        povolí změnu nákupní ceny o víc než 50 %
 *   --strop       nejvýš tolik zápisů (výchozí 300, denní běh 3000)
 *   --slevy       místo importu odvodí partnerské slevy produktů z dnešních
 *                 nákupních cen a ceníku ve feedu a vypíše je; s --zapsat
 *                 vyplní ty, kde sedí všechny varianty a slevu ještě nikdo
 *                 nevyplnil (pole vede jen One SEIL, jde i do přepnutí)
 *
 * Skript nenačítá .env (tam je produkce).
 */

import fs from 'node:fs';
import process from 'node:process';
import postgres from 'postgres';
import { ChybaImportu } from '../src/sortiment-import-airtable.js';
import {
  PORADI_IMPORTU, nactiFeedXml, naplanujVlnaHep, odvodSlevy, pocetZapisu, sestavKatalogZFeedu, slevyKZapisu,
  sortimentPodleTabulekDilny, zapisSlevy, zapisVlnaHep,
} from '../src/sortiment-vlnahep.js';

const argumenty = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
  if (!m) throw new Error(`Neznámý argument: ${a}`);
  return [m[1], m[2] ?? true];
}));
const ZNAME = new Set(['url-soubor', 'soubor', 'zapsat', 'cil', 'strop', 'vyradit', 'ceny', 'vypis', 'slevy']);
for (const k of Object.keys(argumenty)) if (!ZNAME.has(k)) throw new Error(`Neznámý přepínač --${k}`);
const ZAPSAT = argumenty.zapsat === true;
const STROP = Number(argumenty.strop ?? 300);
if (!(Number.isInteger(STROP) && STROP > 0)) throw new Error('--strop musí být kladné celé číslo.');
const VOLBY = { vyraditJde: argumenty.vyradit === true, cenyJdou: argumenty.ceny === true };
if (!process.env.DATABASE_URL) throw new Error('Chybí DATABASE_URL (skript .env nenačítá).');
if (!argumenty['url-soubor'] === !argumenty.soubor) throw new Error('Zadejte právě jedno: --url-soubor=… nebo --soubor=….');

const ukaz = (v) => (v === undefined || v === null ? '∅' : JSON.stringify(v).slice(0, 80));

async function nactiXml() {
  if (argumenty.soubor) return fs.readFileSync(argumenty.soubor, 'utf8');
  const adresa = fs.readFileSync(argumenty['url-soubor'], 'utf8').trim();
  if (!/^https:\/\/\S+$/.test(adresa)) throw new ChybaImportu('Soubor s adresou feedu neobsahuje adresu https://….');
  const odpoved = await fetch(adresa, { signal: AbortSignal.timeout(120_000) }).catch(() => null);
  // V chybové hlášce není adresa: je v ní přístupový token dodavatele.
  if (!odpoved) throw new ChybaImportu('Feed se nepodařilo stáhnout (síť nebo časový limit).');
  if (!odpoved.ok) throw new ChybaImportu(`Feed odpověděl ${odpoved.status}.`);
  return odpoved.text();
}

function vypisPlan(plan) {
  for (const t of PORADI_IMPORTU) {
    const nove = plan.zalozit.filter((z) => z.tabulka === t);
    const upravy = plan.upravit.filter((z) => z.tabulka === t);
    if (!nove.length && !upravy.length) continue;
    console.log(`${t}: založit ${nove.length}, upravit ${upravy.length}`);
    for (const z of nove.slice(0, 40)) console.log(`  + ${z.klic}: ${ukaz(z.pole.nazev ?? z.pole.sku)}`);
    if (nove.length > 40) console.log(`  + … a dalších ${nove.length - 40}`);
    for (const z of upravy.slice(0, 60)) {
      console.log(`  ~ ${z.klic} (${z.id})`);
      for (const zmena of z.zmeny) console.log(`      ${zmena.pole}: ${ukaz(zmena.bylo)} → ${ukaz(zmena.bude)}`);
    }
    if (upravy.length > 60) console.log(`  ~ … a dalších ${upravy.length - 60}`);
  }
  for (const u of plan.upozorneni) console.log(`  ! ${u}`);
  if (plan.vyrazene.length) console.log(`Z feedu zmizelo ${plan.vyrazene.length} položek (sklad dodavatele na 0): ${plan.vyrazene.slice(0, 30).join(', ')}${plan.vyrazene.length > 30 ? ', …' : ''}`);
  const souhrn = {};
  for (const u of plan.upravit) for (const z of u.zmeny) souhrn[`${u.tabulka}.${z.pole}`] = (souhrn[`${u.tabulka}.${z.pole}`] ?? 0) + 1;
  if (Object.keys(souhrn).length) console.log(`Změněná pole: ${Object.entries(souhrn).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}×`).join(', ')}`);
  console.log(`\nZápisů ${pocetZapisu(plan)} (strop ${STROP}).`);
  for (const b of plan.blokujici) console.log(`  ✗ ${b}`);
}

async function rezimSlev(shop, katalog) {
  const slevy = await db.begin(async (tx) => {
    if (!ZAPSAT) await tx`SET TRANSACTION READ ONLY`;
    const vysledek = odvodSlevy(katalog, await sortimentPodleTabulekDilny(tx, shop.id));
    if (ZAPSAT) vysledek.zapsano = await zapisSlevy(tx, shop.id, vysledek);
    return vysledek;
  });
  const rozlozeni = {};
  for (const x of slevy) rozlozeni[x.sleva] = (rozlozeni[x.sleva] ?? 0) + 1;
  console.log(`Produktů s cenami ve feedu i v sortimentu: ${slevy.length}; slevy: ${Object.entries(rozlozeni).map(([k, n]) => `${k} % ${n}×`).join(', ')}`);
  for (const x of slevy) {
    const stav = x.stavajici !== undefined ? ` (vyplněno ${x.stavajici} %)` : '';
    console.log(`  ${x.nesedi.length ? '✗' : '✓'} ${x.nazev}: ${x.sleva} %${stav}, sedí ${x.sedi}/${x.variant}`);
    for (const n of x.nesedi.slice(0, 5)) console.log(`      ${n.kod}: nákup ${n.nakup}, ceník ${n.cenik}, po slevě ${n.poSleve}`);
    if (x.nesedi.length > 5) console.log(`      … a dalších ${x.nesedi.length - 5}`);
  }
  console.log(`\nK vyplnění: ${slevyKZapisu(slevy).length} produktů${ZAPSAT ? `, zapsáno ${slevy.zapsano}` : ' (bez --zapsat jen výpis)'}.`);
  if (argumenty.vypis) fs.writeFileSync(argumenty.vypis, JSON.stringify(slevy, null, 2));
}

async function rezimImportu(shop, katalog) {
  const plan = await db.begin(async (tx) => {
    if (!ZAPSAT) {
      await tx`SET TRANSACTION READ ONLY`;
      const [s] = await tx`SELECT zdroj, verze FROM sortiment_eshopu WHERE shop_id = ${shop.id}`;
      if (!s) throw new ChybaImportu('Dílna sortiment v One SEIL nevede (chybí import z Airtable).');
      console.log(`Sortiment: verze ${s.verze}, zdroj ${s.zdroj}${s.zdroj === 'airtable' ? ' (zrcadlo Airtable: plán má být prázdný)' : ''}\n`);
      return naplanujVlnaHep(katalog, await sortimentPodleTabulekDilny(tx, shop.id), VOLBY);
    }
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SET LOCAL statement_timeout = '60s'`;
    return zapisVlnaHep(tx, shop.id, katalog, { ...VOLBY, strop: STROP });
  });
  vypisPlan(plan);
  if (ZAPSAT) console.log('\nZapsáno a ověřeno.');
  else if (!plan.blokujici.length && pocetZapisu(plan) > STROP) console.log(`Plán je nad stropem ${STROP}.`);
  if (argumenty.vypis) {
    fs.writeFileSync(argumenty.vypis, JSON.stringify({
      zalozit: plan.zalozit, upravit: plan.upravit, vyrazene: plan.vyrazene, blokujici: plan.blokujici, upozorneni: plan.upozorneni,
    }, null, 2));
    console.log(`Výpis: ${argumenty.vypis}`);
  }
  if (plan.blokujici.length) process.exitCode = 1;
}

const db = postgres(process.env.DATABASE_URL, {
  max: 1, onnotice: () => {}, connection: ZAPSAT ? {} : { default_transaction_read_only: 'on' },
});
try {
  const [{ databaze }] = await db`SELECT current_database() AS databaze`;
  console.log(`Databáze: ${databaze}${ZAPSAT ? ' – ZÁPIS' : ' – jen čtení'}`);
  if (ZAPSAT && argumenty.cil !== databaze) throw new Error(`Zápis chce --cil=${databaze} (zadáno: ${argumenty.cil ?? 'nic'}).`);
  const [shop] = await db`SELECT id FROM shops WHERE slug = 'dilnavlnenka'`;
  if (!shop) throw new Error('E-shop dilnavlnenka v databázi není.');

  const polozky = nactiFeedXml(await nactiXml());
  if (!polozky.length) throw new ChybaImportu('Feed je prázdný.');
  const katalog = sestavKatalogZFeedu(polozky);
  console.log(`Feed: ${polozky.length} položek ve ${katalog.length} skupinách.\n`);

  if (argumenty.slevy) await rezimSlev(shop, katalog);
  else await rezimImportu(shop, katalog);
} catch (err) {
  if (err instanceof ChybaImportu) { console.error(`\n${err.message}`); process.exitCode = 1; } else throw err;
} finally {
  await db.end();
}
