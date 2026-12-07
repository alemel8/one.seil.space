/**
 * Převzetí poptávek Dílny Vlněnky z Airtable do Účetnictví → Poptávky → Přijaté poptávky.
 *
 * KDE: v produkčním kontejneru, ne lokálně přes tunel. Přílohy musí přistát
 * na persistent volume /app/data, jinak by poptávka v One SEIL měla
 * přílohu, která nejde otevřít.
 *
 * TOKEN: jednorázový Personal Access Token jen pro čtení (data.records:read)
 * a jen pro základnu Dílny (appvGZ7FkCrmJXYvg). Do příkazové řádky ho
 * nepište (zůstal by v historii shellu), předejte ho z proměnné:
 *
 *   read -rs AIRTABLE_API_KEY && export AIRTABLE_API_KEY
 *   docker exec -e AIRTABLE_API_KEY <kontejner> node scripts/import-poptavky-airtable.js
 *   docker exec -e AIRTABLE_API_KEY <kontejner> node scripts/import-poptavky-airtable.js --ulozit
 *   docker exec -e AIRTABLE_API_KEY <kontejner> node scripts/import-poptavky-airtable.js --overit
 *
 * Přepínače:
 *   (žádný)          nanečisto: vypíše, co by vzniklo, nic nestáhne ani nezapíše
 *   --ulozit         založí poptávky, které v One SEIL ještě nejsou (přílohy beze změny)
 *   --overit         nic nezapisuje: porovná převzaté s Airtable a vypíše, co lze
 *                    v Airtable smazat (smazat až po kontrole a se souhlasem majitele)
 *   --eshop=<slug>   e-shop poptávek (výchozí dilnavlnenka)
 *
 * Opakovaný běh nic nezdvojí (airtable_id), převzatá poptávka nepushuje.
 * Výpis nese jen identifikátory, stavy a počty, ne údaje zákazníků.
 * Postup přechodu Dílny: docs/moduly.md, sekce Přijaté poptávky.
 */

import './lib/load-env.js';
import postgres from 'postgres';
import { hodnotyPodleId, jeNastaveno, stahniPrilohu, zaznamy } from './lib/airtable.js';
import { POLE, POPTAVKY_DILNY } from '../src/airtable-map.js';
import { importujPoptavky, overPoptavky } from '../src/poptavky-import.js';

const ULOZIT = process.argv.includes('--ulozit');
const OVERIT = process.argv.includes('--overit');
const ESHOP = (process.argv.find(a => a.startsWith('--eshop=')) || '--eshop=dilnavlnenka').slice(8);
const B = POPTAVKY_DILNY.baze;

if (ULOZIT && OVERIT) {
  console.error('Buď --ulozit, nebo --overit; ověřuje se až po uložení.');
  process.exit(2);
}
if (!jeNastaveno()) {
  console.error('Chybí AIRTABLE_API_KEY (jednorázový token jen pro čtení základny Dílny, viz hlavička skriptu).');
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.error('Chybí DATABASE_URL. Skript patří do produkčního kontejneru.');
  process.exit(2);
}

const sql = postgres(process.env.DATABASE_URL, {
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 2,
  onnotice: () => {},
});

const zdroj = {
  poptavky: () => zaznamy(B, POPTAVKY_DILNY.poptavky),
  polozky: () => zaznamy(B, POPTAVKY_DILNY.polozky),
  jmenaPletarek: (ids) => hodnotyPodleId(B, POPTAVKY_DILNY.pletarky, ids, POLE.pletarka.jmeno),
  skuVariant: (ids) => hodnotyPodleId(B, POPTAVKY_DILNY.varianty, ids, POLE.varianta.sku),
  stahni: (priloha, recordId) => stahniPrilohu(priloha, {
    baseId: B, tableId: POPTAVKY_DILNY.poptavky, recordId, fieldId: POLE.poptavka.predloha,
  }),
};

let kod = 0;
try {
  const [shop] = await sql`SELECT id, name FROM shops WHERE slug = ${ESHOP}`;
  if (!shop) throw new Error(`E-shop se zkratkou „${ESHOP}“ v One SEIL není.`);

  if (OVERIT) {
    console.log(`Ověření poptávek z Airtable proti One SEIL (e-shop ${shop.name})`);
    const v = await overPoptavky(sql, zdroj, { shopId: shop.id });
    console.log(`\nV Airtable ${v.celkem}, sedí ${v.sedi.length}, liší se ${v.lisi.length}, chybí ${v.chybi.length}.`);
    if (v.sedi.length) {
      console.log(`Po kontrole v One SEIL a se souhlasem majitele lze v Airtable smazat (${v.sedi.length}):`);
      for (const id of v.sedi) console.log(`  ${id}`);
    }
    if (v.lisi.length || v.chybi.length) kod = 1;
  } else {
    console.log(`${ULOZIT ? 'Převzetí' : 'Nanečisto (nic se nezapíše)'}: poptávky z Airtable do e-shopu ${shop.name}`);
    const v = await importujPoptavky(sql, zdroj, { shopId: shop.id, ulozit: ULOZIT });
    console.log(`\nV Airtable ${v.celkem}, ${ULOZIT ? 'založeno' : 'k založení'} ${v.novych}, už převzato ${v.preskoceno}, chyb ${v.chyb}.`);
    if (!ULOZIT && v.novych) console.log('Zapsat: znovu s --ulozit, potom zkontrolovat s --overit.');
    if (ULOZIT && v.novych) console.log('Teď: --overit a kontrola převzatých poptávek v One SEIL.');
    if (v.chyb) kod = 1;
  }
} catch (err) {
  console.error(`Chyba: ${err.message}`);
  kod = 1;
} finally {
  await sql.end();
}
process.exit(kod);
