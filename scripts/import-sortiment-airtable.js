#!/usr/bin/env node
/**
 * Import sortimentu e-shopu z Airtable do One SEIL (migrace 075, krok 2
 * vypnutí Airtable). Zrcadlí celé tabulky, které web čte: nové záznamy
 * založí, změněné přepíše, v Airtable smazané smaže. Opakovaný běh beze
 * změn nic nezapíše. Logika je v src/sortiment-import-airtable.js.
 *
 *   DATABASE_URL=… node scripts/import-sortiment-airtable.js \
 *     --eshop=dilna|toneracek --token-soubor=cesta [--vypis=cesta.json] \
 *     [--zapsat --cil=<název databáze>] [--povolit-mazani]
 *
 * Bez --zapsat jen vypíše porovnání s databází (spojení jen pro čtení).
 * Zápis chce --cil se jménem databáze, do které se má psát: chrání před
 * omylem v DATABASE_URL. Skript nenačítá .env (tam je produkce).
 *
 * Token: Personal Access Token Airtable jen pro čtení (data.records:read)
 * na základnu e-shopu; každý e-shop má vlastní. Nikam se nevypisuje.
 *
 * --povolit-mazani  pustí zápis, i když by smazal víc než 5 % záznamů
 *                   tabulky (aspoň 20), nebo když Airtable z tabulky
 *                   nevrátil nic. Jinak se nezapíše nic.
 * --vypis           porovnání do JSON souboru (nové, změněné, smazané, kontroly).
 */

import fs from 'node:fs';
import process from 'node:process';
import postgres from 'postgres';
import { zaznamy } from './lib/airtable.js';
import { schemaWebu } from '../src/sortiment.js';
import { ChybaImportu, duvodyZastaveni, planImportu, porovnej, souhrnZmen, zapisImport } from '../src/sortiment-import-airtable.js';

const argumenty = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
  if (!m) throw new Error(`Neznámý argument: ${a}`);
  return [m[1], m[2] ?? true];
}));
const ZNAME = new Set(['token-soubor', 'eshop', 'vypis', 'zapsat', 'cil', 'povolit-mazani']);
for (const k of Object.keys(argumenty)) if (!ZNAME.has(k)) throw new Error(`Neznámý přepínač --${k}`);

const SLUGY = { dilna: 'dilnavlnenka', toneracek: 'toneracek' };
const ESHOP = argumenty.eshop;
if (!SLUGY[ESHOP]) throw new Error('--eshop=dilna nebo --eshop=toneracek (každý e-shop má vlastní token)');
const ZAPSAT = argumenty.zapsat === true;
const POVOLIT_MAZANI = argumenty['povolit-mazani'] === true;

if (argumenty['token-soubor']) {
  const token = fs.readFileSync(argumenty['token-soubor'], 'utf8').trim();
  if (!/^pat[A-Za-z0-9.]{20,}$/.test(token)) throw new Error('Soubor s tokenem neobsahuje Personal Access Token Airtable (pat…).');
  process.env.AIRTABLE_API_KEY = token;
}
if (!process.env.AIRTABLE_API_KEY) throw new Error('Chybí token: --token-soubor=… nebo AIRTABLE_API_KEY.');
if (!process.env.DATABASE_URL) throw new Error('Chybí DATABASE_URL (skript .env nenačítá).');

const schema = schemaWebu(ESHOP);

async function stahni() {
  const podleTabulky = {};
  for (const t of schema.tabulky) {
    const recs = [];
    const pole = t.pole.map((p) => p.airtable).filter(Boolean);
    for await (const r of zaznamy(schema.airtable, t.airtable, { fieldIds: pole })) recs.push(r);
    podleTabulky[t.klic] = recs;
  }
  return podleTabulky;
}

// Bez --zapsat je jen pro čtení celé spojení, ne jen transakce porovnání.
const db = postgres(process.env.DATABASE_URL, {
  max: 1, onnotice: () => {}, connection: ZAPSAT ? {} : { default_transaction_read_only: 'on' },
});
try {
  const [{ databaze, server }] = await db`SELECT current_database() AS databaze, inet_server_port() AS server`;
  console.log(`Databáze: ${databaze} (port ${server ?? 'socket'})${ZAPSAT ? ' – ZÁPIS' : ' – jen čtení'}`);
  if (ZAPSAT && argumenty.cil !== databaze) throw new Error(`Zápis chce --cil=${databaze} (zadáno: ${argumenty.cil ?? 'nic'}).`);

  const [shop] = await db`SELECT id FROM shops WHERE slug = ${SLUGY[ESHOP]}`;
  if (!shop) throw new Error(`E-shop ${SLUGY[ESHOP]} v databázi není.`);
  console.log(`\n== ${schema.popis} (e-shop ${shop.id}, schéma ${schema.nazev})`);

  const zacatek = Date.now();
  const plan = planImportu(schema, await stahni());
  console.log(`  Airtable (${((Date.now() - zacatek) / 1000).toFixed(1)} s): ${Object.entries(plan.pocty).map(([t, n]) => `${t} ${n}`).join(', ')}`);

  const vysledek = await db.begin(async (tx) => {
    if (!ZAPSAT) {
      await tx`SET TRANSACTION READ ONLY`;
      const rozdil = await porovnej(tx, shop.id, plan);
      return { rozdil, duvody: duvodyZastaveni(plan, rozdil, { povolitMazani: POVOLIT_MAZANI }) };
    }
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SET LOCAL statement_timeout = '60s'`;
    const z = await zapisImport(tx, shop.id, schema.nazev, plan, { povolitMazani: POVOLIT_MAZANI });
    return { rozdil: z.rozdil, duvody: [], souhrn: z.souhrn };
  });
  const { rozdil, duvody } = vysledek;

  console.log(`  Porovnání: nových ${rozdil.nove.length}, změněných ${rozdil.zmenene.length}, smazaných ${rozdil.smazane.length}, beze změny ${rozdil.bezeZmeny}`);
  const zmenenaPole = souhrnZmen(rozdil.zmenene);
  if (zmenenaPole.length) console.log(`  Změněná pole: ${zmenenaPole.slice(0, 12).map(([k, n]) => `${k} ${n}×`).join(', ')}${zmenenaPole.length > 12 ? ', …' : ''}`);
  if (rozdil.smazane.length) console.log(`  Smaže se: ${rozdil.smazane.slice(0, 10).map((s) => `${s.tabulka}:${s.id}`).join(', ')}${rozdil.smazane.length > 10 ? ', …' : ''}`);

  const { duplicitniSku, chybejiciOdkazy } = plan.kontroly;
  console.log(`  Kontroly: duplicitní SKU ${duplicitniSku.length}, vazby na chybějící záznamy ${chybejiciOdkazy.length}`);
  for (const d of duplicitniSku.slice(0, 10)) console.log(`    – SKU ${d.sku}: ${d.zaznamy.join(', ')}`);
  for (const o of chybejiciOdkazy.slice(0, 10)) console.log(`    – ${o.pole} u ${o.id}: chybí ${o.chybi.slice(0, 3).join(', ')}${o.chybi.length > 3 ? ', …' : ''}`);
  if (duvody.length) console.log(`  ZÁPIS BY SE ZASTAVIL: ${duvody.join(' ')}`);
  if (vysledek.souhrn) console.log(`  ZAPSÁNO: nových ${vysledek.souhrn.nove}, změněných ${vysledek.souhrn.zmenene}, smazaných ${vysledek.souhrn.smazane}`);

  if (argumenty.vypis) {
    fs.writeFileSync(argumenty.vypis, JSON.stringify({
      eshop: ESHOP, pocty: plan.pocty, kontroly: plan.kontroly, duvody,
      nove: rozdil.nove.map((z) => `${z.tabulka}:${z.id}`),
      zmenene: rozdil.zmenene.map((z) => ({ id: z.zaznam.id, tabulka: z.zaznam.tabulka, pole: z.pole })),
      smazane: rozdil.smazane,
    }, null, 2));
    console.log(`\nVýpis: ${argumenty.vypis}`);
  }
} catch (err) {
  if (err instanceof ChybaImportu) { console.error(`\n${err.message}`); process.exitCode = 1; } else throw err;
} finally {
  await db.end();
}
