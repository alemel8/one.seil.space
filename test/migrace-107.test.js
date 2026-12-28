// Migrace 107 (práce pletařek) poběží při startu nad živou databází, zatímco
// ještě chvíli běží starý kontejner. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu, hned za ním zámek pletařek
//    EXCLUSIVE a teprve potom cizí klíče nové tabulky. Smazání vyřazené
//    pletařky, které už běží, se s migrací nezablokuje navzájem (naživo dvěma
//    spojeními), čtení pletařek běží dál;
//  - zakládá jedinou tabulku, stávající nemění a data nezapisuje;
//  - sloupce, výchozí hodnoty a meze: jedno ID odeslání na pletařku, jedna
//    práce na zakázku;
//  - práce mizí s profilem, se zakázkou jen vazba;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradami tabulek, na které sahá: pletařky a oslovení
// by jinak do konce testu zamkla souběžným testovacím souborům. Že skutečnou
// tabulku založila stejně, hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-107.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyEshop, pokus,
} from './pomocnici/migrace-obchod.js';
import { lokalniDatabaze } from './pomocnici/server.js';

const OBSAH = readFileSync(new URL('../migrations/107_pletarky_reference.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const r = `m107${Date.now().toString(36)}`;

test('pořadí příkazů: lock_timeout, zámek pletařek, tabulka, popisy', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /.test(p)) return 'lock_timeout';
    if (p === 'LOCK TABLE pletarky IN EXCLUSIVE MODE') return 'zamek';
    if (/^CREATE TABLE IF NOT EXISTS pletarky_reference \(/.test(p)) return 'prace';
    if (/^COMMENT ON COLUMN pletarky_reference\.\w+ IS '/.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  const poradi = PRIKAZY.map(druh).filter((d, i, vse) => i === 0 || d !== vse[i - 1]);
  assert.deepEqual(poradi, ['lock_timeout', 'zamek', 'prace', 'popis']);
});

test('jedna nová tabulka, žádný zápis dat; přílohy zamkne až migrace 108', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['pletarky_reference']);
  const tabulka = PRIKAZY.find((p) => /^CREATE TABLE/.test(p));
  assert.deepEqual(odkazy(tabulka), ['pletarky', 'poptavky_pletarky']);
  for (const p of PRIKAZY) {
    const bezCizichKlicu = p.replace(/ON DELETE (CASCADE|SET NULL)/g, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP|ALTER)\b/i, p.slice(0, 100));
    assert.doesNotMatch(p, /\b(attachments|shops|shop_orders|users)\b/i, p.slice(0, 100));
  }
});

const SCHEMA = `${r}s`;
/** Náhrady tabulek, na které migrace sahá: dvě pletařky, první s oslovením. */
const NAHRADY = `
  CREATE TABLE pletarky (id TEXT PRIMARY KEY, stav TEXT NOT NULL DEFAULT 'spolupracuje');
  CREATE TABLE poptavky_pletarky (
    id BIGSERIAL PRIMARY KEY, zprava TEXT NOT NULL DEFAULT '', pletarka_id TEXT NOT NULL REFERENCES pletarky(id) ON DELETE CASCADE);
  INSERT INTO pletarky (id) VALUES ('p'), ('r');
  INSERT INTO poptavky_pletarky (pletarka_id, zprava) VALUES ('p', 'Stihnu to.');
`;

/** Vlastní schéma s náhradami; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
}

/** Podoba tabulky prací v tom schématu, které je zrovna první: sloupce, omezení, indexy a popisy. */
async function podoba(tx) {
  const radky = (vysledek) => vysledek.map((x) => ({ ...x }));
  return {
    sloupce: radky(await tx`
      SELECT column_name, data_type, is_nullable, column_default, is_identity FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'pletarky_reference' ORDER BY ordinal_position`),
    omezeni: radky(await tx`
      SELECT conname, pg_get_constraintdef(oid) AS definice FROM pg_constraint
       WHERE conrelid = 'pletarky_reference'::regclass AND contype <> 'n' ORDER BY conname`),
    indexy: (await tx`
      SELECT indexname, indexdef, schemaname FROM pg_indexes
       WHERE schemaname = current_schema() AND tablename = 'pletarky_reference' ORDER BY indexname`)
      .map((x) => [x.indexname, x.indexdef.replace(` ON ${x.schemaname}.`, ' ON ')]),
    popisy: radky(await tx`
      SELECT objsubid, description FROM pg_description
       WHERE objoid = 'pletarky_reference'::regclass AND classoid = 'pg_class'::regclass ORDER BY objsubid`),
  };
}

/** Pletařka e-shopu s oslovením u poptávky, vše jen v transakci testu. */
async function zaklad(tx, pripona) {
  const shopId = await novyEshop(tx, `${r}${pripona}`);
  const kontakt = `${r}${pripona}`;
  await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt}, ${`${kontakt}@pletarky-test.cz`})`;
  await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shopId}, TRUE)`;
  const pletarka = `${kontakt}p`;
  await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${pletarka}, ${kontakt}, ${shopId}, '2028-12-27', 'obsluha')`;
  const poptavka = `${kontakt}q`;
  await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${poptavka}, ${`T${poptavka}`}, ${shopId})`;
  const [o] = await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id) VALUES (${poptavka}, ${pletarka}) RETURNING id`;
  return { pletarka, poptavka, osloveni: o.id };
}

const vloz = (sp, sloupce) => sp`INSERT INTO pletarky_reference ${sp(sloupce)} RETURNING *`;

test('databáze: sloupce a výchozí hodnoty, stávající řádky beze změny', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const { sloupce } = await podoba(tx);
    assert.deepEqual(sloupce.map((s) => [s.column_name, s.data_type, s.is_nullable === 'YES']), [
      ['id', 'bigint', false], ['public_id', 'text', false], ['pletarka_id', 'text', false], ['osloveni_id', 'bigint', true],
      ['externi_id', 'text', false], ['nazev', 'text', false], ['druh', 'text', false], ['rok', 'smallint', true],
      ['popis', 'text', false], ['created_at', 'timestamp with time zone', false], ['modified_at', 'timestamp with time zone', false],
    ]);
    assert.deepEqual([...await tx`SELECT * FROM pletarky ORDER BY id`], [{ id: 'p', stav: 'spolupracuje' }, { id: 'r', stav: 'spolupracuje' }]);
    const [osloveni] = await tx`SELECT * FROM poptavky_pletarky`;
    assert.deepEqual({ ...osloveni }, { id: osloveni.id, zprava: 'Stihnu to.', pletarka_id: 'p' });

    const [t] = await vloz(tx, { pletarka_id: 'p', externi_id: 'odeslani-1', nazev: 'Svetr se sedlem', druh: 'svetry' });
    assert.match(t.public_id, /^[0-9a-f]{32}$/);
    assert.ok(t.created_at instanceof Date && t.modified_at instanceof Date);
    const { id, public_id: _verejne, created_at: _vznik, modified_at: _zmena, ...zbytek } = t;
    assert.ok(id);
    assert.deepEqual(zbytek, {
      pletarka_id: 'p', osloveni_id: null, externi_id: 'odeslani-1', nazev: 'Svetr se sedlem', druh: 'svetry', rok: null, popis: '',
    });
  });
});

test('databáze: skutečná tabulka je stejná, jakou migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const skutecna = await podoba(tx);
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await podoba(tx), skutecna);
    assert.deepEqual(skutecna.indexy.map(([jmeno]) => jmeno), [
      'pletarky_reference_odeslani_key', 'pletarky_reference_osloveni_key', 'pletarky_reference_pkey',
      'pletarky_reference_pletarka_key', 'pletarky_reference_public_id_key',
    ]);
  });
});

test('databáze: povinná pole, jedno ID odeslání na pletařku, jedna práce na zakázku', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const a = await zaklad(tx, 'b');
    const b = await zaklad(tx, 'c');
    let poradi = 0;
    const prace = (sloupce, z = a) => pokus(tx, (sp) => vloz(sp, {
      pletarka_id: z.pletarka, externi_id: `odeslani-${poradi++}`, nazev: 'Čepice', druh: 'cepice', ...sloupce,
    }));
    assert.equal(await prace({}), 'projde');
    assert.equal(await prace({ nazev: '' }), '23514', 'prázdný název');
    assert.equal(await prace({ nazev: null }), '23502', 'bez názvu');
    assert.equal(await prace({ druh: null }), '23502', 'bez druhu');
    assert.equal(await prace({ externi_id: null }), '23502', 'bez ID odeslání');
    assert.equal(await prace({ pletarka_id: `${r}neni` }), '23503', 'jen existující pletařka');
    assert.equal(await prace({ osloveni_id: 999_999_999 }), '23503', 'jen existující zakázka');

    assert.equal(await prace({ externi_id: 'odeslani-a' }), 'projde');
    assert.equal(await prace({ externi_id: 'odeslani-a' }), '23505', 'druhé odeslání téhož');
    assert.equal(await prace({ externi_id: 'odeslani-a' }, b), 'projde', 'u jiné pletařky je ID volné');

    assert.equal(await prace({ osloveni_id: a.osloveni }), 'projde');
    assert.equal(await prace({ osloveni_id: a.osloveni }), '23505', 'druhá práce k téže zakázce');
    assert.equal(await prace({ osloveni_id: null }), 'projde', 'bez zakázky jde prací víc');
  });
});

test('databáze: smazaná zakázka práci jen odváže, smazaný profil ji vezme s sebou', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const z = await zaklad(tx, 'd');
    const [prace] = await vloz(tx, { pletarka_id: z.pletarka, osloveni_id: z.osloveni, externi_id: 'odeslani-1', nazev: 'Svetr', druh: 'svetry', rok: 2024 });
    const stav = async () => (await tx`SELECT id, osloveni_id, nazev, rok FROM pletarky_reference WHERE pletarka_id = ${z.pletarka}`).map((x) => ({ ...x }));
    assert.deepEqual(await stav(), [{ id: prace.id, osloveni_id: z.osloveni, nazev: 'Svetr', rok: 2024 }]);
    await tx`DELETE FROM poptavky WHERE id = ${z.poptavka}`;
    assert.deepEqual(await stav(), [{ id: prace.id, osloveni_id: null, nazev: 'Svetr', rok: 2024 }]);
    await tx`DELETE FROM pletarky WHERE id = ${z.pletarka}`;
    assert.deepEqual(await stav(), []);

    // Profil s prací, která je svázaná se zakázkou: kaskády jdou přes sebe.
    const y = await zaklad(tx, 'e');
    await vloz(tx, { pletarka_id: y.pletarka, osloveni_id: y.osloveni, externi_id: 'odeslani-1', nazev: 'Svetr', druh: 'svetry' });
    await tx`DELETE FROM pletarky WHERE id = ${y.pletarka}`;
    assert.equal((await tx`SELECT COUNT(*)::int AS n FROM pletarky_reference WHERE pletarka_id = ${y.pletarka}`)[0].n, 0);
  });
});

test('databáze: druhé spuštění nic nezmění', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await vloz(tx, { pletarka_id: 'p', externi_id: 'odeslani-2', nazev: 'Šála', druh: 'saly', popis: 'Merino' });
    const stav = async () => ({ ...await podoba(tx), radky: (await tx`SELECT * FROM pletarky_reference`).map((x) => ({ ...x })) });
    const pred = await stav();
    assert.equal(pred.radky.length, 1);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});

test('databáze: rozjeté smazání vyřazené pletařky migraci pustí a neuvázne s ní; čtení běží dál', volbyDb, async () => {
  const schema = `${r}z`;
  const spoj = () => postgres(lokalniDatabaze(), { max: 1, onnotice: () => {}, connection: { search_path: schema, lock_timeout: 10_000 } });
  const [sprava, smazani, start] = [spoj(), spoj(), spoj()];
  try {
    await sprava.unsafe(`CREATE SCHEMA ${schema}; ${NAHRADY}`);
    const [{ pid }] = await start`SELECT pg_backend_pid() AS pid`;
    const ceka = async () => {
      for (let i = 0; i < 40; i++) {
        const [x] = await sprava`SELECT cardinality(pg_blocking_pids(${pid})) AS n`;
        if (x.n > 0) return true;
        await new Promise((res) => setTimeout(res, 25));
      }
      return false;
    };
    let migrace;
    // Postup smazatPletarku() u záznamu, který zůstává: profil, oslovení, znovu profil.
    await smazani.begin(async (tx) => {
      await tx`SELECT id FROM pletarky WHERE id = 'p' FOR UPDATE`;
      await tx`UPDATE poptavky_pletarky SET zprava = '' WHERE pletarka_id = 'p'`;
      migrace = start.begin(async (m) => {
        await m.unsafe(OBSAH);
        assert.equal((await sprava`SELECT stav FROM pletarky WHERE id = 'p'`)[0].stav, 'nespolupracuje', 'čtení běží dál');
        await assert.rejects(sprava`SELECT id FROM pletarky FOR UPDATE NOWAIT`, (e) => e.code === '55P03', 'zápis počká');
      });
      migrace.catch(() => {});
      assert.ok(await ceka(), 'migrace počká na smazání');
      await tx`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = 'p'`;
    });
    await migrace;
    assert.equal((await sprava`SELECT to_regclass('pletarky_reference')::text AS t`)[0].t, 'pletarky_reference');
  } finally {
    await sprava.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await Promise.all([sprava, smazani, start].map((s) => s.end({ timeout: 5 })));
  }
});
