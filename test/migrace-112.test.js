// Migrace 112 (zboží na míru a termín dodání u nabídek) poběží při startu nad
// živou databází, zatímco ještě chvíli běží starý kontejner. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a hned za ním jediná stávající
//    tabulka, nabídky. Rozjeté schválení se s migrací nezablokuje navzájem
//    (naživo dvěma spojeními);
//  - stávající nabídky i starý INSERT zůstanou, jak byly. Jediný zápis je
//    na_miru = TRUE u schválených zakázek na míru, jiný e-shop se nezmění;
//  - doplnění jde po nasazení zopakovat: najde nabídku schválenou mezitím
//    a na hotové řádky už nesáhne;
//  - co udělá starý kontejner s připraveným SELECT * FROM nabidky;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradami tabulek: nabídky by jinak do konce testu
// zamkla souběžným testovacím souborům. Že skutečná tabulka dostala totéž,
// hlídá porovnání obou, shodu doplnění s kódem hlídá test/na-miru.test.js.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-112.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, podobaTabulky, nazivo,
} from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/112_nabidky_na_miru.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const DOPLNENI = PRIKAZY.find((p) => /^UPDATE /.test(p));
const r = `m112${Date.now().toString(36)}`;

test('pořadí příkazů: lock_timeout, dva sloupce, doplnění, popisy', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /.test(p)) return 'lock_timeout';
    if (/^ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS na_miru BOOLEAN NOT NULL DEFAULT FALSE$/.test(p)) return 'na_miru';
    if (/^ALTER TABLE nabidky ADD COLUMN IF NOT EXISTS dodani_do DATE$/.test(p)) return 'dodani_do';
    if (/^UPDATE nabidky n SET na_miru = TRUE FROM /.test(p)) return 'doplneni';
    if (/^COMMENT ON COLUMN nabidky\.\w+ IS '/.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  assert.deepEqual(PRIKAZY.map(druh), ['lock_timeout', 'na_miru', 'dodani_do', 'doplneni', 'popis', 'popis']);
});

test('jen přidává a doplní na_miru: žádná nová tabulka, klíč ani jiný zápis', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  assert.deepEqual(PRIKAZY.flatMap(odkazy), []);
  for (const p of PRIKAZY) {
    const zbytek = p.replace(/^UPDATE nabidky n SET na_miru = TRUE/, '');
    assert.doesNotMatch(zbytek, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER COLUMN|LOCK TABLE/i, p.slice(0, 100));
    assert.doesNotMatch(p, /ALTER TABLE (?!nabidky\b)/, p.slice(0, 100));
  }
});

const SCHEMA = `${r}s`;
/** Náhrady tabulek, které migrace mění a čte: Dílna (1) s výrobními kroky a Toneráček (2) bez nich. */
const NAHRADY = `
  CREATE TABLE shop_poptavky (shop_id INTEGER PRIMARY KEY, vyrobni_kroky BOOLEAN NOT NULL DEFAULT FALSE);
  CREATE TABLE poptavky (id TEXT PRIMARY KEY, shop_id INTEGER);
  CREATE TABLE poptavky_pletarky (id BIGSERIAL PRIMARY KEY, poptavka_id TEXT NOT NULL, stav TEXT NOT NULL DEFAULT 'odeslano');
  CREATE TABLE nabidky (id TEXT PRIMARY KEY, poptavka_id TEXT NOT NULL REFERENCES poptavky(id), stav TEXT NOT NULL DEFAULT 'rozpracovana');
  CREATE TABLE nabidky_polozky (id BIGSERIAL PRIMARY KEY, nabidka_id TEXT NOT NULL REFERENCES nabidky(id), sku TEXT NOT NULL DEFAULT '');
  INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (1, TRUE), (2, FALSE);
`;

/** Nabídky z doby před migrací: [id, e-shop, stav nabídky, stav oslovení, SKU řádků, čeká se na_miru]. */
const NABIDKY = [
  ['vybrana', 1, 'schvalena', 'vybrana', ['DROPS-1'], true],
  ['prace', 1, 'schvalena', null, ['DROPS-1', ' prace '], true],
  ['zbozi', 1, 'schvalena', 'nabidla', ['DROPS-1', 'DOPRAVA'], false],
  ['odeslana', 1, 'odeslana', 'vybrana', ['PRACE'], false],
  ['odmitnuta', 1, 'odmitnuta', 'vybrana', ['PRACE'], false],
  ['toneracek', 2, 'schvalena', null, ['PRACE'], false],
  // Poptávka SEILu a poptávka e-shopu, který nastavení nemá.
  ['bez-eshopu', null, 'schvalena', 'vybrana', ['PRACE'], false],
  ['bez-nastaveni', 3, 'schvalena', 'vybrana', ['PRACE'], false],
];

async function zapisNabidky(tx) {
  for (const [id, shopId, stav, osloveni, radky] of NABIDKY) {
    await tx`INSERT INTO poptavky (id, shop_id) VALUES (${id}, ${shopId})`;
    if (osloveni) await tx`INSERT INTO poptavky_pletarky (poptavka_id, stav) VALUES (${id}, ${osloveni})`;
    await tx`INSERT INTO nabidky (id, poptavka_id, stav) VALUES (${id}, ${id}, ${stav})`;
    for (const sku of radky) await tx`INSERT INTO nabidky_polozky (nabidka_id, sku) VALUES (${id}, ${sku})`;
  }
}

/** Vlastní schéma s náhradami a nabídkami; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
  await zapisNabidky(tx);
}

/** Nabídky i s umístěním řádku na disku: přepsaný řádek ho má jiné. */
const nabidky = async (tx) => (await tx`SELECT id, stav, na_miru, dodani_do, ctid::text AS misto FROM nabidky ORDER BY id`).map((x) => ({ ...x }));

test('databáze: na míru jsou jen schválené zakázky e-shopu s výrobními kroky, ostatní beze změny', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`INSERT INTO nabidky (id, poptavka_id) VALUES ('stara', 'zbozi')`;
    const cekane = [...NABIDKY.map(([id, , stav, , , naMiru]) => ({ id, stav, na_miru: naMiru, dodani_do: null })),
      { id: 'stara', stav: 'rozpracovana', na_miru: false, dodani_do: null }];
    assert.deepEqual((await nabidky(tx)).map(({ misto, ...n }) => n), cekane.sort((a, b) => (a.id < b.id ? -1 : 1)));
  });
});

test('databáze: skutečná tabulka má totéž, co migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const pridane = async () => {
      const t = await podobaTabulky(tx, 'nabidky');
      return { sloupce: t.sloupce.filter((s) => ['na_miru', 'dodani_do'].includes(s.column_name)), popisy: t.popisy.filter((p) => ['na_miru', 'dodani_do'].includes(p.attname)) };
    };
    const skutecna = await pridane();
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await pridane(), skutecna);
    assert.deepEqual(skutecna.sloupce.map((s) => [s.column_name, s.data_type, s.is_nullable, s.column_default]),
      [['na_miru', 'boolean', 'NO', 'false'], ['dodani_do', 'date', 'YES', null]]);
    assert.equal(skutecna.popisy.length, 2);
  });
});

test('databáze: doplnění po nasazení najde nabídku schválenou mezitím a hotové nechá být', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const pred = await nabidky(tx);
    // Starý kontejner schválil nabídku a na_miru nezná.
    await tx`UPDATE nabidky SET stav = 'schvalena' WHERE id = 'odeslana'`;
    await tx.unsafe(DOPLNENI);
    const po = await nabidky(tx);
    assert.equal(po.find((n) => n.id === 'odeslana').na_miru, true);
    assert.deepEqual(po.filter((n) => n.id !== 'odeslana'), pred.filter((n) => n.id !== 'odeslana'));
  });
});

test('databáze: druhé spuštění nic nezmění, ani řádek nepřepíše', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`UPDATE nabidky SET dodani_do = '2027-02-10' WHERE id = 'vybrana'`;
    const stav = async () => ({ radky: await nabidky(tx), podoba: await podobaTabulky(tx, 'nabidky') });
    const pred = await stav();
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});

test('databáze: připravený SELECT * starému kontejneru v transakci jednou spadne, potom projde', volbyDb, () => nazivo({
  schema: `${r}x`, obsah: OBSAH, nahrady: `${NAHRADY} INSERT INTO poptavky (id, shop_id) VALUES ('q', 1); INSERT INTO nabidky (id, poptavka_id) VALUES ('n', 'q');`,
}, async ({ aplikace, spustit }) => {
  const cti = (tx) => tx`SELECT * FROM nabidky WHERE poptavka_id = ${'q'} ORDER BY id FOR UPDATE`;
  const vTx = () => aplikace.begin(async (tx) => (await cti(tx)).length);
  assert.equal(await vTx(), 1);
  await spustit();
  await assert.rejects(vTx(), /cached plan must not change result type/);
  assert.equal(await vTx(), 1, 'druhé klepnutí projde');
}));

test('databáze: připravený SELECT * mimo transakci se zopakuje sám', volbyDb, () => nazivo({
  schema: `${r}y`, obsah: OBSAH, nahrady: `${NAHRADY} INSERT INTO poptavky (id, shop_id) VALUES ('q', 1); INSERT INTO nabidky (id, poptavka_id) VALUES ('n', 'q');`,
}, async ({ aplikace, spustit }) => {
  const cti = () => aplikace`SELECT * FROM nabidky WHERE poptavka_id = ${'q'} ORDER BY id`;
  assert.equal('na_miru' in (await cti())[0], false);
  await spustit();
  assert.equal((await cti())[0].na_miru, false);
}));

test('databáze: rozjeté schválení migraci pustí, neuvázne s ní a doplní se taky', volbyDb, () => nazivo({
  schema: `${r}z`, obsah: OBSAH, nahrady: `${NAHRADY}
    INSERT INTO poptavky (id, shop_id) VALUES ('q', 1); INSERT INTO nabidky (id, poptavka_id, stav) VALUES ('n', 'q', 'odeslana');
    INSERT INTO nabidky_polozky (nabidka_id, sku) VALUES ('n', 'PRACE'); INSERT INTO poptavky_pletarky (poptavka_id, stav) VALUES ('q', 'vybrana');`,
}, async ({ sprava, aplikace, spustit, ceka }) => {
  let migrace;
  // Schválení zamkne poptávku a její nabídky, sáhne na oslovení a nakonec do nabídky zapíše.
  await aplikace.begin(async (tx) => {
    await tx`SELECT id FROM poptavky WHERE id = 'q' FOR UPDATE`;
    await tx`SELECT id FROM nabidky WHERE poptavka_id = 'q' FOR UPDATE`;
    migrace = spustit();
    assert.ok(await ceka(), 'migrace počká na schválení');
    await tx`SELECT id FROM poptavky_pletarky WHERE poptavka_id = 'q' FOR SHARE`;
    await tx`UPDATE nabidky SET stav = 'schvalena' WHERE id = 'n'`;
  });
  await migrace;
  assert.deepEqual((await nabidky(sprava)).map((n) => [n.stav, n.na_miru]), [['schvalena', true]]);
}));
