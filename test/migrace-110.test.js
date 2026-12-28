// Migrace 110 (nastavení práce pletařek) poběží při startu nad živou databází,
// zatímco ještě chvíli běží starý kontejner. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a jediná tabulka, nastavení
//    poptávek. Rozjeté založení poptávky se s migrací nezablokuje navzájem
//    (naživo dvěma spojeními);
//  - jen sloupce s výchozí hodnotou, žádný zápis dat. Starý INSERT nastavení
//    projde a stávající e-shopy zůstanou, jak byly;
//  - výchozí hodnoty v databázi a v kódu jsou stejné;
//  - přirážka 0 až 500 %, zakázek bez IČO 0 až 50;
//  - druhé spuštění nic nezmění a CHECK nezdvojí.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradou tabulky nastavení: skutečnou by jinak do
// konce testu zamkla souběžným testovacím souborům. Že skutečná tabulka
// dostala totéž, hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-110.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyEshop, pokus, podobaTabulky, nazivo,
} from './pomocnici/migrace-obchod.js';
import { VYCHOZI_NASTAVENI, nastaveniPoptavek } from '../src/poptavky.js';

const OBSAH = readFileSync(new URL('../migrations/110_poptavky_nastaveni_prace.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const r = `m110${Date.now().toString(36)}`;
const SLOUPCE = ['prirazka_prace', 'zakazek_bez_ico', 'podminky_odkaz', 'nabidka_priloha', 'stitek_v_emailu'];

test('pořadí příkazů: lock_timeout, pět sloupců nastavení, popisy', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => p.match(/^ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS (\w+) /)?.[1]
    ?? p.match(/^COMMENT ON COLUMN shop_poptavky\.(\w+) IS '/)?.[1].replace(/^/, 'popis ')
    ?? (/^SET LOCAL lock_timeout /.test(p) ? 'lock_timeout' : `?${p.slice(0, 60)}`);
  assert.deepEqual(PRIKAZY.map(druh), ['lock_timeout', ...SLOUPCE, ...SLOUPCE.map((s) => `popis ${s}`)]);
});

test('jen přidává: žádná nová tabulka, cizí klíč ani zápis dat', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  assert.deepEqual(PRIKAZY.flatMap(odkazy), []);
  for (const p of PRIKAZY) {
    assert.doesNotMatch(p, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER COLUMN|LOCK TABLE/i, p.slice(0, 100));
    if (/^ALTER TABLE/.test(p)) assert.match(p, / NOT NULL DEFAULT /, p.slice(0, 100));
  }
});

const SCHEMA = `${r}s`;
/** Náhrada tabulky, na kterou migrace sahá: Dílna s výrobními kroky a Toneráček. */
const NAHRADY = `
  CREATE TABLE shop_poptavky (shop_id INTEGER PRIMARY KEY, vyrobni_kroky BOOLEAN NOT NULL DEFAULT FALSE, pletarky_odkaz TEXT NOT NULL DEFAULT '');
  INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_odkaz) VALUES (1, TRUE, 'https://dilna.test/pletarky'), (2, FALSE, '');
`;

/** Vlastní schéma s náhradou; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
}

const nastaveni = async (tx) => (await tx`SELECT * FROM shop_poptavky ORDER BY shop_id`).map((x) => ({ ...x }));
const VYCHOZI = Object.fromEntries(SLOUPCE.map((s) => [s, VYCHOZI_NASTAVENI[s]]));

test('výchozí hodnoty znamenají dosavadní chování: bez přirážky, odkazů a s limitem dvou zakázek', () => {
  assert.deepEqual(VYCHOZI, { prirazka_prace: 0, zakazek_bez_ico: 2, podminky_odkaz: '', nabidka_priloha: '', stitek_v_emailu: true });
});

test('databáze: stávající e-shopy i starý INSERT dostanou výchozí hodnoty, zbytek beze změny', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (3, TRUE)`;
    assert.deepEqual(await nastaveni(tx), [
      { shop_id: 1, vyrobni_kroky: true, pletarky_odkaz: 'https://dilna.test/pletarky', ...VYCHOZI },
      { shop_id: 2, vyrobni_kroky: false, pletarky_odkaz: '', ...VYCHOZI },
      { shop_id: 3, vyrobni_kroky: true, pletarky_odkaz: '', ...VYCHOZI },
    ]);
  });
});

test('databáze: skutečná tabulka má totéž, co migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    // Jen to, co přidala: skutečná tabulka má i starší sloupce, omezení a popisy.
    const pridane = async () => {
      const t = await podobaTabulky(tx, 'shop_poptavky');
      return {
        sloupce: t.sloupce.filter((s) => SLOUPCE.includes(s.column_name)),
        omezeni: t.omezeni.filter((o) => SLOUPCE.some((s) => o.definice.includes(s))),
        popisy: t.popisy.filter((p) => SLOUPCE.includes(p.attname)),
      };
    };
    const skutecna = await pridane();
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await pridane(), skutecna);
    assert.deepEqual([skutecna.sloupce.length, skutecna.omezeni.length, skutecna.popisy.length], [5, 2, 5]);
  });
});

test('databáze: kód čte všech pět hodnot, u e-shopu bez řádku i se řádkem', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const shopId = await novyEshop(tx, `${r}a`);
    const cti = async () => Object.fromEntries(Object.entries(await nastaveniPoptavek(tx, shopId)).filter(([k]) => SLOUPCE.includes(k)));
    assert.deepEqual(await cti(), VYCHOZI, 'e-shop bez řádku');
    await tx`INSERT INTO shop_poptavky (shop_id) VALUES (${shopId})`;
    assert.deepEqual(await cti(), VYCHOZI, 'řádek s výchozími hodnotami');
    const jine = { prirazka_prace: 10, zakazek_bez_ico: 3, podminky_odkaz: 'https://dilna.test/podminky', nabidka_priloha: 'https://dilna.test/op.pdf', stitek_v_emailu: false };
    await tx`UPDATE shop_poptavky SET ${tx(jine)} WHERE shop_id = ${shopId}`;
    assert.deepEqual(await cti(), jine);
  });
});

test('databáze: přirážka jen 0 až 500 %, zakázek bez IČO jen 0 až 50, nic prázdné', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const shopId = await novyEshop(tx, `${r}b`);
    await tx`INSERT INTO shop_poptavky (shop_id) VALUES (${shopId})`;
    const nastav = (zmena) => pokus(tx, (sp) => sp`UPDATE shop_poptavky SET ${sp(zmena)} WHERE shop_id = ${shopId}`);
    for (const [sloupec, dobre, spatne] of [['prirazka_prace', [0, 500], [-1, 501]], ['zakazek_bez_ico', [0, 50], [-1, 51]]]) {
      for (const hodnota of dobre) assert.equal(await nastav({ [sloupec]: hodnota }), 'projde', `${sloupec} ${hodnota}`);
      for (const hodnota of spatne) assert.equal(await nastav({ [sloupec]: hodnota }), '23514', `${sloupec} ${hodnota}`);
    }
    for (const sloupec of SLOUPCE) assert.equal(await nastav({ [sloupec]: null }), '23502', sloupec);
  });
});

test('databáze: druhé spuštění nic nezmění a omezení nezdvojí', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`UPDATE shop_poptavky SET prirazka_prace = 10, zakazek_bez_ico = 3, podminky_odkaz = 'https://dilna.test/podminky', stitek_v_emailu = FALSE WHERE shop_id = 1`;
    const stav = async () => ({ radky: await nastaveni(tx), podoba: await podobaTabulky(tx, 'shop_poptavky') });
    const pred = await stav();
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});

test('databáze: rozjeté založení poptávky migraci pustí a neuvázne s ní', volbyDb, () => nazivo({
  schema: `${r}z`, obsah: OBSAH, nahrady: `${NAHRADY} CREATE TABLE poptavky (id TEXT PRIMARY KEY, shop_id INTEGER NOT NULL);`,
}, async ({ sprava, aplikace, spustit, ceka }) => {
  let migrace;
  // Založení nejdřív přečte nastavení e-shopu a potom zapisuje do poptávek.
  await aplikace.begin(async (tx) => {
    await tx`SELECT vyrobni_kroky FROM shop_poptavky WHERE shop_id = 1`;
    migrace = spustit();
    assert.ok(await ceka(), 'migrace počká na založení');
    await tx`INSERT INTO poptavky (id, shop_id) VALUES ('q', 1)`;
  });
  await migrace;
  assert.equal((await sprava`SELECT COUNT(*)::int AS n FROM poptavky`)[0].n, 1);
  assert.equal((await nastaveni(sprava))[0].zakazek_bez_ico, 2, 'migrace doběhla');
}));
