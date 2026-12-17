#!/usr/bin/env node
/**
 * Import nákupních cen a skladu TOP do sortimentu Toneráčku v One SEIL
 * (src/sortiment-top.js; denně ho dělá server, src/sortiment-top-denne.js).
 *
 *   DATABASE_URL=… node scripts/import-top.js [--konfigurace=top-db.json]
 *     [--zapsat --cil=<název databáze>] [--ceny] [--vyradit] [--vypis=cesta.json]
 *
 * Bez --zapsat jen vypíše plán proti sortimentu (spojení jen pro čtení):
 * kolik produktů se spárovalo, které nemají kód v TOP, kódy TOP bez
 * produktu, změny nákupních cen a skladu a co se přepočítá.
 *
 *   --konfigurace  soubor { server, port, uzivatel, databaze?, heslo_soubor }
 *                  (heslo v samostatném souboru vedle); jinak proměnné
 *                  TOP_DB_HOST, TOP_DB_PORT, TOP_DB_USER, TOP_DB_PASSWORD,
 *                  TOP_DB_NAME. Databáze TOP pouští jen IP z whitelistu.
 *   --ceny         zapíše i skok nákupní ceny o víc než 50 %
 *   --vyradit      povolí, že cenu ztratí víc než max(20, 5 %) produktů
 *
 * Skript nenačítá .env (tam je produkce).
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import postgres from 'postgres';
import { ChybaImportu } from '../src/sortiment-import-airtable.js';
import { PRIRAZKA_TONERACEK, ciste } from '../src/sortiment-vypocty.js';
import { dniOdZmeny, nactiTop, nastaveniTop, planSPrepoctem, sortimentToneracku, textImportu, zapisTop } from '../src/sortiment-top.js';

const argumenty = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
  if (!m) throw new Error(`Neznámý argument: ${a}`);
  return [m[1], m[2] ?? true];
}));
const ZNAME = new Set(['konfigurace', 'zapsat', 'cil', 'ceny', 'vyradit', 'vypis', 'eshop']);
for (const k of Object.keys(argumenty)) if (!ZNAME.has(k)) throw new Error(`Neznámý přepínač --${k}`);
const ZAPSAT = argumenty.zapsat === true;
const VOLBY = { cenyJdou: argumenty.ceny === true, vyraditJde: argumenty.vyradit === true };
const ESHOP = typeof argumenty.eshop === 'string' ? argumenty.eshop : 'toneracek';
if (!process.env.DATABASE_URL) throw new Error('Chybí DATABASE_URL (skript .env nenačítá).');

function prostrediTop() {
  if (typeof argumenty.konfigurace !== 'string') return process.env;
  const k = JSON.parse(fs.readFileSync(argumenty.konfigurace, 'utf8'));
  const heslo = fs.readFileSync(path.resolve(path.dirname(argumenty.konfigurace), k.heslo_soubor), 'utf8').trim();
  return { TOP_DB_HOST: k.server, TOP_DB_PORT: String(k.port ?? ''), TOP_DB_USER: k.uzivatel, TOP_DB_PASSWORD: heslo, TOP_DB_NAME: process.env.TOP_DB_NAME ?? '' };
}

const ukaz = (v) => (v === undefined || v === null ? '∅' : JSON.stringify(v));

function vypisPlan(plan, tabulky) {
  const sku = new Map(Object.values(tabulky).flat().map((z) => [z.id, z.pole.sku ?? z.pole.name ?? z.id]));
  const cenaPred = new Map((tabulky.produkty ?? []).map((z) => [z.id, z.pole.price]));
  console.log(`Produkty: spárováno ${plan.sparovano}, bez kódu ${plan.bezKodu}, kód mimo zásoby TOP ${plan.mimo.length}`);
  if (plan.mimo.length) console.log(`  mimo TOP (cena a sklad 0): ${plan.mimo.slice(0, 40).map((x) => `${x.sku} (${x.kod})`).join(', ')}${plan.mimo.length > 40 ? ', …' : ''}`);
  console.log(`Kódy TOP bez produktu: ${plan.kodyBezProduktu.length}${plan.kodyBezProduktu.length ? `: ${plan.kodyBezProduktu.slice(0, 30).join(', ')}${plan.kodyBezProduktu.length > 30 ? ', …' : ''}` : ''}`);
  console.log(`Změna nákupní ceny ${plan.zmenCeny}, skladu ${plan.zmenSkladu}, ztratí cenu ${plan.doNuly.length}`);
  const ceny = plan.zaznamy.filter((z) => z.zmeny.some((x) => x.pole === 'costPrice'));
  for (const z of ceny.slice(0, 40)) {
    const c = z.zmeny.find((x) => x.pole === 'costPrice');
    const p = z.zmeny.find((x) => x.pole === 'price');
    const rucni = !p && Number(cenaPred.get(z.id) ?? 0) !== ciste(Number(c.bude[0]) * PRIRAZKA_TONERACEK);
    console.log(`  ~ ${sku.get(z.id)}: nákup ${ukaz(c.bylo)} → ${ukaz(c.bude)}${p ? `, prodej ${ukaz(p.bylo)} → ${ukaz(p.bude)}` : rucni ? `, ruční prodejní cena ${ukaz(cenaPred.get(z.id))} zůstává` : ''}`);
  }
  if (ceny.length > 40) console.log(`  ~ … a dalších ${ceny.length - 40}`);
  for (const x of plan.velkeCeny) console.log(`  ! skok ceny ${x.sku} (${x.kod}): ${x.bylo} → ${x.bude}${x.zapsano ? '' : ' – nezapíše se bez --ceny'}`);
  const souhrn = {};
  for (const z of plan.zaznamy) for (const x of z.zmeny) souhrn[`${z.tabulka}.${x.pole}`] = (souhrn[`${z.tabulka}.${x.pole}`] ?? 0) + 1;
  if (Object.keys(souhrn).length) console.log(`Změněná pole: ${Object.entries(souhrn).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}×`).join(', ')}`);
  console.log(`\nZáznamů k zápisu ${plan.zaznamy.length} (z toho přepočtených navázaných ${plan.zaznamy.filter((z) => !z.primo).length}).`);
  for (const u of plan.upozorneni) console.log(`  ! ${u}`);
  for (const b of plan.blokujici) console.log(`  ✗ ${b}`);
}

const db = postgres(process.env.DATABASE_URL, {
  max: 1, onnotice: () => {}, connection: ZAPSAT ? {} : { default_transaction_read_only: 'on' },
});
try {
  const [{ databaze }] = await db`SELECT current_database() AS databaze`;
  console.log(`Databáze: ${databaze}${ZAPSAT ? ' – ZÁPIS' : ' – jen čtení'}`);
  if (ZAPSAT && argumenty.cil !== databaze) throw new Error(`Zápis chce --cil=${databaze} (zadáno: ${argumenty.cil ?? 'nic'}).`);
  const [shop] = await db`
    SELECT s.id, e.zdroj, e.verze FROM shops s JOIN sortiment_eshopu e ON e.shop_id = s.id
     WHERE s.slug = ${ESHOP} AND e.schema_webu = 'toneracek'`;
  if (!shop) throw new Error(`E-shop ${ESHOP} sortiment Toneráčku v One SEIL nevede.`);
  console.log(`Sortiment: verze ${shop.verze}, zdroj ${shop.zdroj}`);

  const top = await nactiTop(nastaveniTop(prostrediTop()));
  const dni = dniOdZmeny(top.posledniZmena);
  console.log(`TOP: ${top.databaze}, zásob s cenou SEIL ve skladu TOPKA ${top.polozky.size}, poslední uložení ${top.posledniZmena?.toISOString() ?? '?'}${dni ? ` (před ${dni} dny)` : ''}\n`);

  let plan;
  let tabulky;
  if (ZAPSAT) {
    plan = await db.begin((tx) => zapisTop(tx, shop.id, top, VOLBY));
    tabulky = await sortimentToneracku(db, shop.id);
  } else {
    tabulky = await db.begin(async (tx) => { await tx`SET TRANSACTION READ ONLY`; return sortimentToneracku(tx, shop.id); });
    plan = planSPrepoctem(tabulky, top, VOLBY);
  }
  vypisPlan(plan, tabulky);
  console.log(ZAPSAT ? `\nZapsáno a ověřeno: ${textImportu(plan)}.` : '\nBez --zapsat se nic nezapsalo.');
  if (argumenty.vypis) {
    fs.writeFileSync(argumenty.vypis, JSON.stringify({
      databazeTop: top.databaze, sparovano: plan.sparovano, mimo: plan.mimo, kodyBezProduktu: plan.kodyBezProduktu,
      doNuly: plan.doNuly, velkeCeny: plan.velkeCeny, blokujici: plan.blokujici, upozorneni: plan.upozorneni,
      zaznamy: plan.zaznamy.map((z) => ({ id: z.id, tabulka: z.tabulka, zmeny: z.zmeny })),
    }, null, 2));
    console.log(`Výpis: ${argumenty.vypis}`);
  }
  if (plan.blokujici.length) process.exitCode = 1;
} catch (err) {
  if (err instanceof ChybaImportu) { console.error(`\n${err.message}`); process.exitCode = 1; } else throw err;
} finally {
  await db.end();
}
