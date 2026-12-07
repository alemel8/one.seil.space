/**
 * Převzetí registrovaných pletařek Dílny Vlněnky z Airtable do CRM → Pletařky
 * (src/pletarky-import.js, plán A6).
 *
 * KDE: jen v produkčním kontejneru One SEIL, nikdy z počítače přes tunel.
 * Ukázky práce musí přistát ve svazku médií serveru (MEDIA_DIR, /app/data),
 * jinak by profil v One SEIL měl přílohu, která nejde otevřít.
 *
 * TOKEN: jednorázový Personal Access Token jen pro čtení (data.records:read)
 * a jen pro základnu Dílny (appvGZ7FkCrmJXYvg). Do příkazové řádky ho
 * nepište (zůstal by v historii shellu), předejte ho z proměnné nebo ze
 * souboru bez výpisu:
 *
 *   read -rs AIRTABLE_API_KEY && export AIRTABLE_API_KEY
 *   docker exec -e AIRTABLE_API_KEY <kontejner> node scripts/import-pletarky-airtable.js
 *   docker exec -e AIRTABLE_API_KEY <kontejner> node scripts/import-pletarky-airtable.js --ulozit
 *   docker exec -e AIRTABLE_API_KEY <kontejner> node scripts/import-pletarky-airtable.js --overit
 *
 * Na produkci jen se souhlasem majitele. Po posledním --overit a smazání
 * záznamů v Airtable se token zruší.
 *
 * Přepínače:
 *   (žádný)          nanečisto: vypíše, co by vzniklo, nic nestáhne ani nezapíše
 *   --ulozit         založí profily (a chybějící účty bez hesla), které v One SEIL
 *                    ještě nejsou; ukázky práce beze změny, pozvánky neposílá
 *   --overit         nic nezapisuje: porovná převzaté profily s Airtable a vypíše,
 *                    co lze v Airtable smazat (smazat až po kontrole a se souhlasem
 *                    majitele); zvlášť záznamy, jejichž profil byl v One SEIL
 *                    smazán (návratový kód kvůli nim zůstává 0)
 *   --eshop=<slug>   e-shop pletařek (výchozí dilnavlnenka)
 *
 * Od prvního --ulozit se pletařky v Airtable needitují, změny jen v One SEIL:
 * další běh profil, který už existuje, přeskočí a úpravu by nepřevzal.
 * Převzatá ID záznamů zůstávají v pletarky_airtable, takže další běh
 * přeskočí i záznam, jehož profil byl v One SEIL smazán. Pozdější záznam se
 * stejným e-mailem jako smazaný profil --ulozit zapíše jako smazaný (výpis
 * ho vyjmenuje), profil z něj nevznikne ani po smazání starších záznamů.
 * Výpis nese jen ID záznamů a profilů, stavy a počty, ne jména, e-maily
 * ani telefony.
 */

import './lib/load-env.js';
import postgres from 'postgres';
import { jeNastaveno, stahniPrilohu, zaznamy } from './lib/airtable.js';
import { bezOsobnichUdaju, importujPletarky, overPletarky, zdrojAirtable } from '../src/pletarky-import.js';

const ULOZIT = process.argv.includes('--ulozit');
const OVERIT = process.argv.includes('--overit');
const ESHOP = (process.argv.find(a => a.startsWith('--eshop=')) || '--eshop=dilnavlnenka').slice(8);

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

const zdroj = zdrojAirtable({ zaznamy, stahniPrilohu });

let kod = 0;
try {
  const [shop] = await sql`SELECT id, name FROM shops WHERE slug = ${ESHOP}`;
  if (!shop) throw new Error(`E-shop se zkratkou „${ESHOP}“ v One SEIL není.`);

  if (OVERIT) {
    console.log(`Ověření pletařek z Airtable proti One SEIL (e-shop ${shop.name})`);
    const v = await overPletarky(sql, zdroj, { shopId: shop.id });
    const lisi = v.lisi.flatMap(x => x.airtableIds).length;
    console.log(`\nZáznamů v Airtable: ${v.celkem}; sedí ${v.sedi.length}, liší se ${lisi}, chybí ${v.chybi.length}, ` +
      `smazáno v One SEIL ${v.smazane.length}.`);
    if (v.sedi.length) {
      console.log(`Po kontrole v One SEIL a se souhlasem majitele lze v Airtable smazat (${v.sedi.length}):`);
      for (const id of v.sedi) console.log(`  ${id}`);
    }
    // Profil smazaný v One SEIL (odvolání souhlasu, obsluha) není chyba
    // převzetí: další běh ho znovu nezaloží, záznam v Airtable se po kontrole
    // majitelem smaže ručně jako ty, které sedí.
    if (v.smazane.length) {
      console.log(`Smazáno v One SEIL, v Airtable smazat po kontrole majitelem (${v.smazane.length}):`);
      for (const id of v.smazane) console.log(`  ${id}`);
    }
    if (v.lisi.length || v.chybi.length) kod = 1;
  } else {
    console.log(`${ULOZIT ? 'Převzetí' : 'Nanečisto (nic se nezapíše)'}: pletařky z Airtable do e-shopu ${shop.name}`);
    const v = await importujPletarky(sql, zdroj, { shopId: shop.id, ulozit: ULOZIT });
    console.log(`\nZáznamů v Airtable: ${v.zaznamu}, pletařek po sloučení: ${v.pletarek}; ` +
      `${ULOZIT ? 'založeno' : 'k založení'} ${v.novych}, už převzato ${v.preskoceno}, chyb ${v.chyb}.`);
    if (!ULOZIT && v.novych) console.log('Zapsat: znovu s --ulozit, potom zkontrolovat s --overit.');
    if (ULOZIT && v.novych) console.log('Teď: --overit a kontrola převzatých pletařek v CRM → Pletařky. Pozvánky k heslu posílá obsluha z detailu.');
    if (v.chyb) kod = 1;
  }
} catch (err) {
  console.error(`Chyba: ${bezOsobnichUdaju(err.message)}`);
  kod = 1;
} finally {
  await sql.end();
}
process.exit(kod);
