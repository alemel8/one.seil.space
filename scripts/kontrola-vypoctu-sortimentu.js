#!/usr/bin/env node
/**
 * Kontrola výpočtů sortimentu (src/sortiment-vypocty.js) proti hodnotám,
 * které spočítal Airtable a import je zrcadlí do One SEIL. Jen čte.
 * Před přepnutím zdroje musí výpočet One SEIL dávat totéž co Airtable.
 *
 *   DATABASE_URL=… node scripts/kontrola-vypoctu-sortimentu.js --eshop=toneracek [--vypis=cesta.json]
 *
 * Skript nenačítá .env (tam je produkce); spojení je jen pro čtení.
 */

import fs from 'node:fs';
import process from 'node:process';
import postgres from 'postgres';
import { schemaWebu } from '../src/sortiment.js';
import { porovnejVypocty, vypoctiToneracek } from '../src/sortiment-vypocty.js';

const argumenty = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
  if (!m) throw new Error(`Neznámý argument: ${a}`);
  return [m[1], m[2] ?? true];
}));
for (const k of Object.keys(argumenty)) if (!['eshop', 'vypis'].includes(k)) throw new Error(`Neznámý přepínač --${k}`);

const VYPOCTY = { toneracek: { slug: 'toneracek', vypocet: vypoctiToneracek } };
const ESHOP = VYPOCTY[argumenty.eshop];
if (!ESHOP) throw new Error('--eshop=toneracek (Dílna vzorce v Airtable nemá, ceny počítá import feedu)');
if (!process.env.DATABASE_URL) throw new Error('Chybí DATABASE_URL (skript .env nenačítá).');

const db = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {}, connection: { default_transaction_read_only: 'on' } });
try {
  const [shop] = await db`SELECT id FROM shops WHERE slug = ${ESHOP.slug}`;
  if (!shop) throw new Error(`E-shop ${ESHOP.slug} v databázi není.`);
  const [s] = await db`SELECT schema_webu, zdroj, verze, import_at FROM sortiment_eshopu WHERE shop_id = ${shop.id}`;
  if (!s) throw new Error('E-shop sortiment nevede (chybí řádek sortiment_eshopu).');
  const schema = schemaWebu(s.schema_webu);
  const radky = await db`SELECT id, tabulka, pole FROM sortiment_zaznamy WHERE shop_id = ${shop.id} ORDER BY tabulka, poradi, id`;
  const tabulky = Object.fromEntries(schema.tabulky.map((t) => [t.klic, []]));
  for (const r of radky) tabulky[r.tabulka]?.push({ id: r.id, pole: r.pole });
  console.log(`${schema.popis}: verze ${s.verze}, zdroj ${s.zdroj}, import ${s.import_at?.toISOString() ?? 'nikdy'}`);
  console.log(Object.entries(tabulky).map(([t, z]) => `${t} ${z.length}`).join(', '));

  const souhrn = porovnejVypocty(tabulky, ESHOP.vypocet(tabulky));
  let rozdilu = 0;
  for (const [pole, { shod, rozdilu: n, zamernych, priklady }] of Object.entries(souhrn)) {
    rozdilu += n;
    console.log(`  ${n ? '✗' : '✓'} ${pole}: shoda ${shod}${n ? `, rozdíl ${n}` : ''}${zamernych ? `, záměrná odchylka ${zamernych}` : ''}`);
    for (const p of priklady) {
      console.log(`      ${p.sku ?? p.id}: Airtable ${JSON.stringify(p.je)} × One SEIL ${JSON.stringify(p.vypocet)}${p.duvod ? `\n        (${p.duvod})` : ''}`);
    }
  }
  console.log(rozdilu ? `\nRozdílů celkem ${rozdilu}.` : '\nVýpočet One SEIL odpovídá Airtable.');
  if (argumenty.vypis) fs.writeFileSync(argumenty.vypis, JSON.stringify(porovnejVypocty(tabulky, ESHOP.vypocet(tabulky), { priklady: 1000 }), null, 2));
  process.exitCode = rozdilu ? 1 : 0;
} finally {
  await db.end();
}
