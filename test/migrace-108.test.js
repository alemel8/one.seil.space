// Migrace 108 (fotky prací pletařek) poběží při startu nad živou databází
// a zamkne přílohy i proti čtení. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a hned za ním přílohy:
//    pletarky_reference zamkne až klíč, kdy přílohy už drží. Rozjeté smazání
//    profilu se s migrací nezablokuje navzájem a rozjetou registraci migrace
//    nezdrží (naživo dvěma spojeními);
//  - přidává jen prázdný sloupec, klíč a index, data nezapisuje a výlučný
//    oblouk vlastníků (CHECK z migrace 068) nechá být;
//  - fotka nemůže patřit k práci jiné pletařky, smazaná práce vezme jen řádky
//    svých fotek;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradami tabulek (práce v něm založí migrace 107):
// přílohy by jinak do konce testu zamkla souběžným testovacím souborům. Že
// skutečná tabulka dostala totéž, hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-108.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyEshop, pokus,
} from './pomocnici/migrace-obchod.js';
import { lokalniDatabaze } from './pomocnici/server.js';

const nacti = (soubor) => readFileSync(new URL(`../migrations/${soubor}`, import.meta.url), 'utf8');
const OBSAH = nacti('108_pletarky_reference_fotky.sql');
const PRACE = nacti('107_pletarky_reference.sql');
const PRIKAZY = prikazySql(OBSAH);
const r = `m108${Date.now().toString(36)}`;

test('pořadí příkazů: lock_timeout, sloupec příloh, klíč, index, popis', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /.test(p)) return 'lock_timeout';
    if (p === 'ALTER TABLE attachments ADD COLUMN IF NOT EXISTS pletarka_reference_id BIGINT') return 'sloupec';
    if (/^DO \$\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM pg_constraint .*conrelid = 'attachments'::regclass\) THEN ALTER TABLE attachments ADD CONSTRAINT attachments_pletarka_reference_fkey FOREIGN KEY /.test(p)) return 'klic';
    if (/^CREATE INDEX IF NOT EXISTS attachments_pletarka_reference_idx ON attachments \(pletarka_reference_id, sort_order\) WHERE pletarka_reference_id IS NOT NULL$/.test(p)) return 'index';
    if (/^COMMENT ON COLUMN attachments\.pletarka_reference_id IS '/.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  assert.deepEqual(PRIKAZY.map(druh), ['lock_timeout', 'sloupec', 'klic', 'index', 'popis']);
});

test('jen přidává: žádná nová tabulka, zápis dat ani zásah do CHECKu vlastníků', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  assert.deepEqual(PRIKAZY.flatMap(odkazy), ['pletarky_reference']);
  for (const p of PRIKAZY) {
    const bezCizichKlicu = p.replace(/ON DELETE CASCADE/g, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER COLUMN|\bDEFAULT\b|NOT NULL DEFAULT/i, p.slice(0, 100));
    assert.doesNotMatch(p, /attachments_jeden_vlastnik|LOCK TABLE|ALTER TABLE (?!attachments\b)/, p.slice(0, 100));
  }
});

const SCHEMA = `${r}s`;
/** Náhrady tabulek, na které migrace sahá: dvě pletařky, jedna s ukázkou práce z registrace. */
const NAHRADY = `
  CREATE TABLE pletarky (id TEXT PRIMARY KEY);
  CREATE TABLE poptavky_pletarky (id BIGSERIAL PRIMARY KEY, pletarka_id TEXT NOT NULL REFERENCES pletarky(id) ON DELETE CASCADE);
  CREATE TABLE attachments (
    id SERIAL PRIMARY KEY, path TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
    poptavka_id TEXT, pletarka_id TEXT REFERENCES pletarky(id) ON DELETE CASCADE);
  INSERT INTO pletarky (id) VALUES ('p'), ('r');
  INSERT INTO attachments (path, pletarka_id) VALUES ('ukazka.png', 'p');
  INSERT INTO attachments (path, poptavka_id) VALUES ('predloha.png', 'q');
`;

/** Vlastní schéma s náhradami a tabulkou prací z migrace 107; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
  await tx.unsafe(PRACE);
}

/** Co migrace přidala přílohám v tom schématu, které je zrovna první. */
async function podoba(tx) {
  const radky = (vysledek) => vysledek.map((x) => ({ ...x }));
  return {
    sloupec: radky(await tx`
      SELECT data_type, is_nullable, column_default, col_description('attachments'::regclass, ordinal_position::int) AS popis
        FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'attachments' AND column_name = 'pletarka_reference_id'`),
    klic: radky(await tx`
      SELECT conname, convalidated, pg_get_constraintdef(oid) AS definice FROM pg_constraint
       WHERE conrelid = 'attachments'::regclass AND conname LIKE 'attachments_pletarka_reference%'`),
    index: (await tx`
      SELECT indexname, indexdef, schemaname FROM pg_indexes
       WHERE schemaname = current_schema() AND tablename = 'attachments' AND indexname LIKE 'attachments_pletarka_reference%'`)
      .map((x) => [x.indexname, x.indexdef.replace(` ON ${x.schemaname}.`, ' ON ')]),
  };
}

test('databáze: prázdný sloupec, platný složený klíč a index; stávající přílohy beze změny', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const { sloupec, klic, index } = await podoba(tx);
    assert.deepEqual(sloupec.map(({ popis, ...s }) => [s, popis?.startsWith('Práce pletařky, ke které fotka patří.')]),
      [[{ data_type: 'bigint', is_nullable: 'YES', column_default: null }, true]]);
    assert.deepEqual(klic, [{
      conname: 'attachments_pletarka_reference_fkey', convalidated: true,
      definice: 'FOREIGN KEY (pletarka_reference_id, pletarka_id) REFERENCES pletarky_reference(id, pletarka_id) ON DELETE CASCADE',
    }]);
    assert.deepEqual(index, [['attachments_pletarka_reference_idx',
      'CREATE INDEX attachments_pletarka_reference_idx ON attachments USING btree (pletarka_reference_id, sort_order) WHERE (pletarka_reference_id IS NOT NULL)']]);
    assert.deepEqual((await tx`SELECT path, poptavka_id, pletarka_id, pletarka_reference_id FROM attachments ORDER BY id`).map((x) => ({ ...x })), [
      { path: 'ukazka.png', poptavka_id: null, pletarka_id: 'p', pletarka_reference_id: null },
      { path: 'predloha.png', poptavka_id: 'q', pletarka_id: null, pletarka_reference_id: null },
    ]);
  });
});

test('databáze: skutečné přílohy mají totéž, co migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const skutecna = await podoba(tx);
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await podoba(tx), skutecna);
    assert.deepEqual([skutecna.sloupec.length, skutecna.klic.length, skutecna.index.length], [1, 1, 1]);
  });
});

test('databáze: druhé spuštění nic nezmění', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const [prace] = await tx`INSERT INTO pletarky_reference (pletarka_id, externi_id, nazev, druh) VALUES ('p', 'odeslani-1', 'Svetr', 'svetry') RETURNING id`;
    await tx`INSERT INTO attachments (path, pletarka_id, pletarka_reference_id) VALUES ('svetr.jpg', 'p', ${prace.id})`;
    const stav = async () => ({ ...await podoba(tx), radky: (await tx`SELECT * FROM attachments ORDER BY id`).map((x) => ({ ...x })) });
    const pred = await stav();
    assert.equal(pred.radky.length, 3);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});

/** Dvě pletařky e-shopu s jednou prací, vše jen v transakci testu. */
async function pletarkaSPraci(tx, pripona) {
  const shopId = await novyEshop(tx, `${r}${pripona}`);
  const kontakt = `${r}${pripona}`;
  await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt}, ${`${kontakt}@pletarky-test.cz`})`;
  await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shopId}, TRUE)`;
  const pletarka = `${kontakt}p`;
  await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${pletarka}, ${kontakt}, ${shopId}, '2028-12-27', 'obsluha')`;
  const [prace] = await tx`INSERT INTO pletarky_reference (pletarka_id, externi_id, nazev, druh) VALUES (${pletarka}, 'odeslani-1', 'Svetr', 'svetry') RETURNING id`;
  return { pletarka, prace: prace.id };
}

test('databáze: fotka jen k práci téže pletařky, vlastníkem zůstává pletařka', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const a = await pletarkaSPraci(tx, 'b');
    const b = await pletarkaSPraci(tx, 'c');
    const priloha = (radek) => pokus(tx, (sp) => sp`INSERT INTO attachments ${sp({ path: `${r}-${Math.random()}.jpg`, ...radek })}`);
    assert.equal(await priloha({ pletarka_id: a.pletarka, pletarka_reference_id: a.prace }), 'projde');
    assert.equal(await priloha({ pletarka_id: a.pletarka, pletarka_reference_id: b.prace }), '23503', 'práce jiné pletařky');
    assert.equal(await priloha({ pletarka_id: a.pletarka, pletarka_reference_id: 999_999_999 }), '23503', 'práce, která není');
    assert.equal(await priloha({ pletarka_id: a.pletarka }), 'projde', 'ukázka práce jako dosud');
    assert.equal(await priloha({ pletarka_reference_id: a.prace }), '23514', 'práce není vlastník (CHECK z migrace 068)');
  });
});

test('databáze: smazaná práce vezme jen svoje fotky, smazaný profil všechno', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const z = await pletarkaSPraci(tx, 'd');
    const [druha] = await tx`INSERT INTO pletarky_reference (pletarka_id, externi_id, nazev, druh) VALUES (${z.pletarka}, 'odeslani-2', 'Čepice', 'cepice') RETURNING id`;
    for (const [cesta, prace] of [['ukazka', null], ['a1', z.prace], ['a2', z.prace], ['b1', druha.id]]) {
      await tx`INSERT INTO attachments (path, pletarka_id, pletarka_reference_id) VALUES (${`${r}-${cesta}.jpg`}, ${z.pletarka}, ${prace})`;
    }
    const zbyva = async () => (await tx`SELECT path FROM attachments WHERE pletarka_id = ${z.pletarka} ORDER BY id`)
      .map((x) => x.path.slice(r.length + 1, -4));
    await tx`DELETE FROM pletarky_reference WHERE id = ${z.prace}`;
    assert.deepEqual(await zbyva(), ['ukazka', 'b1']);
    await tx`DELETE FROM pletarky WHERE id = ${z.pletarka}`;
    assert.deepEqual(await zbyva(), []);
  });
});

/** Aplikace a start serveru jako dvě spojení ve vlastním uloženém schématu před migrací 108; na konci ho smaže. */
async function dveSpojeni(pripona, telo) {
  const schema = `${r}${pripona}`;
  const spoj = () => postgres(lokalniDatabaze(), { max: 1, onnotice: () => {}, connection: { search_path: schema, lock_timeout: 10_000 } });
  const [sprava, aplikace, start] = [spoj(), spoj(), spoj()];
  try {
    await sprava.unsafe(`CREATE SCHEMA ${schema}; ${NAHRADY}`);
    await sprava.begin((m) => m.unsafe(PRACE));
    const [{ pid }] = await start`SELECT pg_backend_pid() AS pid`;
    const ceka = async () => {
      for (let i = 0; i < 40; i++) {
        const [x] = await sprava`SELECT cardinality(pg_blocking_pids(${pid})) AS n`;
        if (x.n > 0) return true;
        await new Promise((res) => setTimeout(res, 25));
      }
      return false;
    };
    await telo({ sprava, aplikace, ceka, spustit: () => start.begin((m) => m.unsafe(OBSAH)) });
    assert.equal((await podoba(sprava)).klic.length, 1, 'migrace doběhla');
  } finally {
    await sprava.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await Promise.all([sprava, aplikace, start].map((s) => s.end({ timeout: 5 })));
  }
}

test('databáze: rozjeté smazání profilu migraci pustí a neuvázne s ní', volbyDb, () => dveSpojeni('z', async ({ sprava, aplikace, ceka, spustit }) => {
  let migrace;
  // Přílohy si smazání přečte dřív, než kaskáda sáhne na práce: migrace čeká a sama nic nedrží.
  await aplikace.begin(async (tx) => {
    await tx`SELECT id FROM pletarky WHERE id = 'p' FOR UPDATE`;
    assert.equal((await tx`SELECT path FROM attachments WHERE pletarka_id = 'p'`).length, 1);
    migrace = spustit();
    migrace.catch(() => {});
    assert.ok(await ceka(), 'migrace počká na smazání');
    await tx`DELETE FROM pletarky WHERE id = 'p'`;
  });
  await migrace;
  assert.equal((await sprava`SELECT COUNT(*)::int AS n FROM attachments WHERE pletarka_id = 'p'`)[0].n, 0);
}));

test('databáze: rozjetá registrace s fotkou migraci nezdrží, pletařky nezamyká', volbyDb, () => dveSpojeni('y', async ({ sprava, aplikace, spustit }) => {
  // Pletařka už je zapsaná a fotka ještě ne: migrace doběhne celá, i když registrace pokračuje.
  await aplikace.begin(async (tx) => {
    await tx`INSERT INTO pletarky (id) VALUES ('nova')`;
    await spustit();
    await tx`INSERT INTO attachments (path, pletarka_id) VALUES ('nova.jpg', 'nova')`;
  });
  assert.equal((await sprava`SELECT COUNT(*)::int AS n FROM attachments WHERE pletarka_id = 'nova'`)[0].n, 1);
}));
