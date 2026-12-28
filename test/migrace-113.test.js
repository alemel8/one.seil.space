// Migrace 113 (fotky hotového kusu) poběží při startu nad živou databází
// a zamkne přílohy i proti čtení. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a hned za ním přílohy:
//    oslovení zamkne až klíč, kdy přílohy už drží. Rozjeté smazání profilu
//    a poptávky se s migrací nezablokuje navzájem a rozjetou odpověď migrace
//    nezdrží při čtení (naživo dvěma spojeními);
//  - přidává jen prázdný sloupec, klíč a index, data nezapisuje a výlučný
//    oblouk vlastníků (CHECK z migrace 068) nechá být: vlastník fotky je poptávka;
//  - když oslovení zmizí, fotka u poptávky zůstane bez vazby;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradami tabulek: přílohy by jinak do konce testu
// zamkla souběžným testovacím souborům. Že skutečná tabulka dostala totéž,
// hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-113.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyEshop, pokus, podobaTabulky, nazivo,
} from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/113_prilohy_osloveni.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const r = `m113${Date.now().toString(36)}`;

test('pořadí příkazů: lock_timeout, sloupec příloh, klíč, index, popis', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /.test(p)) return 'lock_timeout';
    if (p === 'ALTER TABLE attachments ADD COLUMN IF NOT EXISTS osloveni_id BIGINT') return 'sloupec';
    if (/^DO \$\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM pg_constraint .*conrelid = 'attachments'::regclass\) THEN ALTER TABLE attachments ADD CONSTRAINT attachments_osloveni_fkey FOREIGN KEY /.test(p)) return 'klic';
    if (/^CREATE INDEX IF NOT EXISTS attachments_osloveni_idx ON attachments \(osloveni_id, sort_order\) WHERE osloveni_id IS NOT NULL$/.test(p)) return 'index';
    if (/^COMMENT ON COLUMN attachments\.osloveni_id IS '/.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  assert.deepEqual(PRIKAZY.map(druh), ['lock_timeout', 'sloupec', 'klic', 'index', 'popis']);
});

test('jen přidává: žádná nová tabulka, zápis dat ani zásah do CHECKu vlastníků', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), []);
  assert.deepEqual(PRIKAZY.flatMap(odkazy), ['poptavky_pletarky']);
  for (const p of PRIKAZY) {
    const bezCizichKlicu = p.replace(/ON DELETE SET NULL/g, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER COLUMN|\bDEFAULT\b/i, p.slice(0, 100));
    assert.doesNotMatch(p, /attachments_jeden_vlastnik|LOCK TABLE|ALTER TABLE (?!attachments\b)/, p.slice(0, 100));
  }
});

const SCHEMA = `${r}s`;
/** Náhrady tabulek, na které migrace sahá: poptávka s předlohou a oslovenou pletařkou, která má ukázku práce. */
const NAHRADY = `
  CREATE TABLE pletarky (id TEXT PRIMARY KEY, stav TEXT NOT NULL DEFAULT 'spolupracuje');
  CREATE TABLE poptavky (id TEXT PRIMARY KEY);
  CREATE TABLE poptavky_pletarky (id BIGSERIAL PRIMARY KEY, stav TEXT NOT NULL DEFAULT 'odeslano',
    poptavka_id TEXT NOT NULL REFERENCES poptavky(id) ON DELETE CASCADE, pletarka_id TEXT NOT NULL REFERENCES pletarky(id) ON DELETE CASCADE);
  CREATE TABLE attachments (
    id SERIAL PRIMARY KEY, path TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
    poptavka_id TEXT REFERENCES poptavky(id) ON DELETE CASCADE, pletarka_id TEXT REFERENCES pletarky(id) ON DELETE CASCADE);
  INSERT INTO pletarky (id) VALUES ('p');
  INSERT INTO poptavky (id) VALUES ('q');
  INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id) VALUES ('q', 'p');
  INSERT INTO attachments (path, pletarka_id) VALUES ('ukazka.png', 'p');
  INSERT INTO attachments (path, poptavka_id) VALUES ('predloha.png', 'q');
`;

/** Vlastní schéma s náhradami; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
}

/** Co migrace přidala přílohám v tom schématu, které je zrovna první. */
async function podoba(tx) {
  const t = await podobaTabulky(tx, 'attachments');
  return {
    sloupec: t.sloupce.filter((s) => s.column_name === 'osloveni_id'),
    klic: t.omezeni.filter((o) => o.definice.includes('osloveni_id')),
    index: t.indexy.filter(([, definice]) => definice.includes('osloveni_id')),
    popis: t.popisy.filter((p) => p.attname === 'osloveni_id'),
  };
}

const prilohy = async (tx) => (await tx`SELECT path, poptavka_id, pletarka_id, osloveni_id FROM attachments ORDER BY id`).map((x) => ({ ...x }));

test('databáze: prázdný sloupec, platný klíč a index; stávající přílohy i starý INSERT beze změny', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const { sloupec, klic, index, popis } = await podoba(tx);
    assert.deepEqual(sloupec, [{ column_name: 'osloveni_id', data_type: 'bigint', is_nullable: 'YES', column_default: null, is_identity: 'NO' }]);
    assert.deepEqual(klic, [{ conname: 'attachments_osloveni_fkey', definice: 'FOREIGN KEY (osloveni_id) REFERENCES poptavky_pletarky(id) ON DELETE SET NULL' }]);
    assert.deepEqual(index, [['attachments_osloveni_idx',
      'CREATE INDEX attachments_osloveni_idx ON attachments USING btree (osloveni_id, sort_order) WHERE (osloveni_id IS NOT NULL)']]);
    assert.match(popis[0].description, /^Oslovení pletařky, ke kterému fotka hotového kusu patří\./);
    await tx`INSERT INTO attachments (path, poptavka_id) VALUES ('nova.png', 'q')`;
    assert.deepEqual(await prilohy(tx), [
      { path: 'ukazka.png', poptavka_id: null, pletarka_id: 'p', osloveni_id: null },
      { path: 'predloha.png', poptavka_id: 'q', pletarka_id: null, osloveni_id: null },
      { path: 'nova.png', poptavka_id: 'q', pletarka_id: null, osloveni_id: null },
    ]);
  });
});

test('databáze: skutečné přílohy mají totéž, co migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const skutecna = await podoba(tx);
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await podoba(tx), skutecna);
    assert.deepEqual([skutecna.sloupec.length, skutecna.klic.length, skutecna.index.length, skutecna.popis.length], [1, 1, 1, 1]);
  });
});

test('databáze: druhé spuštění nic nezmění', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`INSERT INTO attachments (path, poptavka_id, osloveni_id) SELECT 'kus.jpg', poptavka_id, id FROM poptavky_pletarky`;
    const stav = async () => ({ ...await podoba(tx), radky: await prilohy(tx) });
    const pred = await stav();
    assert.equal(pred.radky.length, 3);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});

/** Oslovení pletařky u poptávky skutečného e-shopu, vše jen v transakci testu. */
async function osloveni(tx, pripona) {
  const shopId = await novyEshop(tx, `${r}${pripona}`);
  const id = `${r}${pripona}`;
  await tx`INSERT INTO crm_contacts (id, email) VALUES (${id}, ${`${id}@pletarky-test.cz`})`;
  await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${id}, ${shopId}, TRUE)`;
  await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${`${id}p`}, ${id}, ${shopId}, '2028-12-27', 'obsluha')`;
  await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${`${id}q`}, ${`T${id}`}, ${shopId})`;
  const [o] = await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id) VALUES (${`${id}q`}, ${`${id}p`}) RETURNING id`;
  return { osloveni: o.id, poptavka: `${id}q`, pletarka: `${id}p` };
}

test('databáze: fotka patří poptávce a ukazuje na oslovení, které existuje', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const z = await osloveni(tx, 'b');
    const priloha = (radek) => pokus(tx, (sp) => sp`INSERT INTO attachments ${sp({ path: `${r}-${Math.random()}.jpg`, ...radek })}`);
    assert.equal(await priloha({ poptavka_id: z.poptavka, osloveni_id: z.osloveni }), 'projde');
    assert.equal(await priloha({ poptavka_id: z.poptavka, osloveni_id: 999_999_999 }), '23503', 'oslovení, které není');
    assert.equal(await priloha({ osloveni_id: z.osloveni }), '23514', 'oslovení není vlastník (CHECK z migrace 068)');
  });
});

test('databáze: zmizí-li oslovení s profilem, fotka u poptávky zůstane; s poptávkou zmizí', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const z = await osloveni(tx, 'd');
    await tx`INSERT INTO attachments (path, poptavka_id, osloveni_id) VALUES (${`${r}-kus.jpg`}, ${z.poptavka}, ${z.osloveni})`;
    const fotky = async () => (await tx`SELECT osloveni_id FROM attachments WHERE poptavka_id = ${z.poptavka}`).map((x) => x.osloveni_id);
    assert.deepEqual(await fotky(), [z.osloveni]);
    await tx`DELETE FROM pletarky WHERE id = ${z.pletarka}`;
    assert.deepEqual(await fotky(), [null]);
    await tx`DELETE FROM poptavky WHERE id = ${z.poptavka}`;
    assert.deepEqual(await fotky(), []);
  });
});

for (const [co, pripona, sloupec, smaz] of [
  ['profilu', 'z', 'pletarka_id', (tx) => tx`DELETE FROM pletarky WHERE id = 'p'`],
  ['poptávky', 'y', 'poptavka_id', (tx) => tx`DELETE FROM poptavky WHERE id = 'q'`],
]) {
  test(`databáze: rozjeté smazání ${co} migraci pustí a neuvázne s ní`, volbyDb, () => nazivo({
    schema: `${r}${pripona}`, obsah: OBSAH, nahrady: NAHRADY,
  }, async ({ sprava, aplikace, spustit, ceka }) => {
    let migrace;
    // Přílohy si smazání přečte dřív, než kaskáda sáhne na oslovení: migrace čeká a sama nic nedrží.
    await aplikace.begin(async (tx) => {
      assert.equal((await tx`SELECT path FROM attachments WHERE ${tx(sloupec)} IS NOT NULL`).length, 1);
      migrace = spustit();
      assert.ok(await ceka(), 'migrace počká na smazání');
      await smaz(tx);
    });
    await migrace;
    assert.equal((await sprava`SELECT COUNT(*)::int AS n FROM poptavky_pletarky`)[0].n, 0);
    assert.equal((await podoba(sprava)).klic.length, 1, 'migrace doběhla');
  }));
}

test('databáze: rozjetá odpověď migraci zdrží jen u klíče a neuvázne s ní', volbyDb, () => nazivo({
  schema: `${r}w`, obsah: OBSAH, nahrady: NAHRADY,
}, async ({ sprava, aplikace, spustit, ceka }) => {
  let migrace;
  // Odpověď do oslovení už zapsala a na přílohy potom nesahá. Migrace přílohy drží a na klíč počká.
  await aplikace.begin(async (tx) => {
    await tx`SELECT id FROM poptavky WHERE id = 'q' FOR NO KEY UPDATE`;
    await tx`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE poptavka_id = 'q'`;
    migrace = spustit();
    assert.ok(await ceka(), 'migrace počká na odpověď');
    await tx`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE poptavka_id = 'q'`;
  });
  await migrace;
  assert.equal((await sprava`SELECT stav FROM poptavky_pletarky`)[0].stav, 'vybrana');
  assert.equal((await podoba(sprava)).klic.length, 1, 'migrace doběhla');
}));
