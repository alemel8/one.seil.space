/**
 * Převod skladových karet z Airtable (Dílna Vlněnka, Toneráček).
 * Logika: src/sklad-import-airtable.js. Spouští se ručně, opakovaně bez
 * zdvojení (karty i vazby se jen doplní).
 *
 *   DATABASE_URL=postgres://… node scripts/import-skladove-karty-airtable.js \
 *     --token-soubor=.claude/navrh-katalogu/airtable-token [--eshop=dilna|toneracek|vse] \
 *     [--inventura-soubor=cesta.txt] [--balicky] [--vypis=cesta.json] \
 *     [--zapsat --cil=<název databáze>]
 *
 * Bez --zapsat jen vypíše plán a porovnání s databází (transakce jen pro
 * čtení). Zápis chce --cil se jménem databáze, do které se má psát: chrání
 * před omylem v DATABASE_URL. Skript nenačítá .env (tam je produkce).
 * Zápis proběhne jen bez konfliktu; s ním se vrátí a nezapíše nic.
 *
 * Token: Airtable Personal Access Token jen pro čtení (data.records:read)
 * na obě základny. Z --token-soubor, nebo z AIRTABLE_API_KEY. Nikam se
 * nevypisuje.
 *
 * --inventura-soubor  zapíše seznam „kód;počet“ z pole Skladem (jen Dílna)
 *                     pro Sklad → Inventura → Načíst počty ze seznamu.
 * --balicky           převede i balíčky Dílny s pevnými položkami na vazby
 *                     (jen když web posílá v objednávce SKU balíčku, ne kusy).
 * --vypis             celý plán a porovnání do JSON souboru (kontrola).
 * --vynechat=A,B      SKU se známou chybou v Airtable se nepřevedou (zůstanou
 *                     bez vazby; po opravě v Airtable je doplní nové spuštění).
 */

import fs from 'node:fs';
import process from 'node:process';
import postgres from 'postgres';
import { zaznamy } from './lib/airtable.js';
import { AIRTABLE, planDilna, planToneracek, porovnej, zapis, prodanaBezKarty } from '../src/sklad-import-airtable.js';
import { limityTransakce } from '../src/katalog.js';

const argumenty = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
  if (!m) throw new Error(`Neznámý argument: ${a}`);
  return [m[1], m[2] ?? true];
}));
const ZNAME = new Set(['token-soubor', 'eshop', 'inventura-soubor', 'balicky', 'vypis', 'zapsat', 'cil', 'vynechat']);
for (const k of Object.keys(argumenty)) if (!ZNAME.has(k)) throw new Error(`Neznámý přepínač --${k}`);

const ZAPSAT = argumenty.zapsat === true;
const ESHOPY = argumenty.eshop && argumenty.eshop !== 'vse' ? [argumenty.eshop] : ['dilna', 'toneracek'];
for (const e of ESHOPY) if (!AIRTABLE[e]) throw new Error(`--eshop: dilna, toneracek nebo vse (ne ${e})`);

if (argumenty['token-soubor']) {
  const token = fs.readFileSync(argumenty['token-soubor'], 'utf8').trim();
  if (!/^pat[A-Za-z0-9.]{20,}$/.test(token)) throw new Error('Soubor s tokenem neobsahuje Personal Access Token Airtable (pat…).');
  process.env.AIRTABLE_API_KEY = token;
}
if (!process.env.AIRTABLE_API_KEY) throw new Error('Chybí token: --token-soubor=… nebo AIRTABLE_API_KEY.');
if (!process.env.DATABASE_URL) throw new Error('Chybí DATABASE_URL (skript .env nenačítá).');

const VYNECHAT = new Set(String(argumenty.vynechat === true ? '' : argumenty.vynechat ?? '')
  .split(',').map((x) => x.trim().toUpperCase()).filter(Boolean));

/** Bez SKU z --vynechat: složené pryč celé, u karty jen to SKU (karta bez SKU pryč). */
function bezVynechanych(plan) {
  if (!VYNECHAT.size) return plan;
  const vynechano = [...plan.vynechano];
  const slozene = plan.slozene.filter((z) => !VYNECHAT.has(z.sku) || !vynechano.push({ sku: z.sku, nazev: z.nazev, duvod: 'vynecháno na příkaz (--vynechat)' }));
  const skupiny = plan.skupiny.map((x) => {
    const skus = x.skus.filter((sku) => !VYNECHAT.has(sku) || !vynechano.push({ sku, nazev: x.nazev, duvod: 'vynecháno na příkaz (--vynechat)' }));
    return { ...x, skus };
  }).filter((x) => x.skus.length);
  return { ...plan, skupiny, slozene, vynechano };
}

async function vse(base, tabulka, pole) {
  const out = [];
  for await (const r of zaznamy(base, tabulka, { fieldIds: Object.values(pole) })) out.push(r);
  return out;
}

async function stahni(eshop) {
  const A = AIRTABLE[eshop];
  if (eshop === 'dilna') {
    const [varianty, produkty, balicky, polozkyBalicku] = [
      await vse(A.base, A.varianty.tabulka, A.varianty.pole),
      await vse(A.base, A.produkty.tabulka, A.produkty.pole),
      await vse(A.base, A.balicky.tabulka, A.balicky.pole),
      await vse(A.base, A.polozkyBalicku.tabulka, A.polozkyBalicku.pole),
    ];
    console.log(`  Airtable: ${varianty.length} variant, ${produkty.length} produktů, ${balicky.length} balíčků, ${polozkyBalicku.length} položek balíčků`);
    return planDilna({ varianty, produkty, balicky, polozkyBalicku }, { balickyNaVazby: argumenty.balicky === true });
  }
  const [produkty, multipacky, dodavatele] = [
    await vse(A.base, A.produkty.tabulka, A.produkty.pole),
    await vse(A.base, A.multipacky.tabulka, A.multipacky.pole),
    await vse(A.base, A.dodavatele.tabulka, A.dodavatele.pole),
  ];
  console.log(`  Airtable: ${produkty.length} produktů, ${multipacky.length} multipacků, ${dodavatele.length} položek dodavatele`);
  return planToneracek({ produkty, multipacky, dodavatele });
}

const souhrnVynechanych = (vynechano) => {
  const podle = new Map();
  for (const v of vynechano) podle.set(v.duvod, (podle.get(v.duvod) ?? 0) + 1);
  return [...podle].map(([d, n]) => `${n}× ${d}`).join(', ') || 'nic';
};

// Bez --zapsat je jen pro čtení celé spojení, ne jen transakce porovnání.
const db = postgres(process.env.DATABASE_URL, {
  max: 1, onnotice: () => {}, connection: ZAPSAT ? {} : { default_transaction_read_only: 'on' },
});
try {
  const [{ databaze, server }] = await db`SELECT current_database() AS databaze, inet_server_port() AS server`;
  console.log(`Databáze: ${databaze} (port ${server ?? 'socket'})${ZAPSAT ? ' – ZÁPIS' : ' – jen čtení'}`);
  if (ZAPSAT && argumenty.cil !== databaze) throw new Error(`Zápis chce --cil=${databaze} (zadáno: ${argumenty.cil ?? 'nic'}).`);

  const vypis = {};
  for (const eshop of ESHOPY) {
    const A = AIRTABLE[eshop];
    console.log(`\n== ${A.nazev}`);
    const [shop] = await db`SELECT id FROM shops WHERE slug = ${A.slug}`;
    if (!shop) throw new Error(`E-shop ${A.slug} v databázi není.`);
    const plan = bezVynechanych(await stahni(eshop));
    const vazebSlozenych = plan.slozene.reduce((a, z) => a + z.slozky.length, 0);
    console.log(`  Plán: ${plan.skupiny.length} karet, ${plan.skupiny.reduce((a, s) => a + s.skus.length, 0)} SKU, ${plan.slozene.length} složených SKU (${vazebSlozenych} vazeb)`);
    console.log(`  Vynecháno: ${souhrnVynechanych(plan.vynechano)}`);
    if (plan.balicky.length) {
      const pevne = plan.balicky.filter((b) => !b.vyber && !b.chyba).length;
      console.log(`  Balíčky: ${plan.balicky.length} (${pevne} jen s pevnými položkami, ${plan.balicky.length - pevne} s výběrem odstínu nebo chybou)`);
    }

    const vysledek = await db.begin(async (tx) => {
      if (!ZAPSAT) await tx`SET TRANSACTION READ ONLY`;
      await limityTransakce(tx);
      // Nikdo mezitím nezaloží kartu ani vazbu; čtení (dorovnání, objednávky) běží dál.
      if (ZAPSAT) await tx`LOCK TABLE sklad_polozky, sklad_vazby IN SHARE ROW EXCLUSIVE MODE`;
      const r = await porovnej(tx, shop.id, plan);
      // Zápis jen bez konfliktu: jinak se vrátí celá transakce a nezapíše se nic.
      if (ZAPSAT && r.konflikty.length) {
        for (const k of r.konflikty.slice(0, 20)) console.log(`    – ${k.text}`);
        throw new Error(`${A.nazev}: ${r.konflikty.length} konfliktů, nic se nezapsalo (transakce vrácena).`);
      }
      const zapsano = ZAPSAT ? await zapis(tx, shop.id, r, { poznamka: `Převzato z Airtable (${A.nazev}) ${new Date().toISOString().slice(0, 10)}` }) : null;
      return { r, zapsano, prodana: await prodanaBezKarty(tx, shop.id, plan) };
    });
    const { r, zapsano, prodana } = vysledek;
    console.log(`  Porovnání: nových karet ${r.noveKarty.length}, převzatých beze změny ${r.kartyBezeZmeny}, doplnit kód dodavatele ${r.doplnitKod.length}`);
    console.log(`             nových vazeb ${r.noveVazby.length}, vazeb beze změny ${r.vazbyBezeZmeny}, složených beze změny ${r.slozenychBezeZmeny}`);
    console.log(`  Konflikty: ${r.konflikty.length}${r.konflikty.length ? ' (nezapíšou se)' : ''}`);
    for (const k of r.konflikty.slice(0, 20)) console.log(`    – ${k.text}`);
    if (r.konflikty.length > 20) console.log(`    … a dalších ${r.konflikty.length - 20}`);
    for (const u of r.upozorneni.slice(0, 10)) console.log(`  ! ${u}`);
    if (r.upozorneni.length > 10) console.log(`  ! … a dalších ${r.upozorneni.length - 10} upozornění`);
    if (zapsano) console.log(`  ZAPSÁNO: karet ${zapsano.karet}, doplněno kódů ${zapsano.doplnenoKodu}, vazeb ${zapsano.vazeb}`);
    console.log(`  Prodaná SKU v objednávkách: ${prodana.prodanych}, z toho bez karty i po převodu ${prodana.bezKarty.length}`
      + (prodana.bezKarty.length ? ` (${prodana.bezKarty.slice(0, 10).map((x) => x.sku).join(', ')}${prodana.bezKarty.length > 10 ? ', …' : ''})` : ''));
    if (plan.balicky.length) {
      console.log(`  SKU balíčků v objednávkách: ${prodana.balickyVObjednavkach.length ? prodana.balickyVObjednavkach.map((x) => `${x.sku} ${x.radku}×`).join(', ') : 'žádné'}`);
    }

    if (plan.inventura.length) {
      const kusu = plan.inventura.reduce((a, x) => a + x.pocet, 0);
      console.log(`  Skladem v Airtable: ${plan.inventura.length} karet, ${kusu} ks`);
      if (argumenty['inventura-soubor']) {
        fs.writeFileSync(argumenty['inventura-soubor'], plan.inventura.map((x) => `${x.kod};${x.pocet}`).join('\n') + '\n');
        console.log(`  Seznam pro inventuru: ${argumenty['inventura-soubor']}`);
      }
    }
    vypis[eshop] = { plan, porovnani: r, zapsano, prodana };
  }
  if (argumenty.vypis) {
    fs.writeFileSync(argumenty.vypis, JSON.stringify(vypis, null, 2));
    console.log(`\nCelý výpis: ${argumenty.vypis}`);
  }
} finally {
  await db.end();
}
