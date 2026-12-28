// Migrace 106 (dotazy pletařek k zakázkám) poběží při startu nad živou
// databází, zatímco ještě chvíli běží starý kontejner. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a pořadí příkazů: nastavení
//    poptávek, zámek poptávek, oslovení, nová tabulka. Tabulky bere v pořadí
//    aplikace, jinak hrozí deadlock s odpovědí nebo výběrem;
//  - jen přidává dva sloupce a jednu tabulku, data nezapisuje a do tabulky
//    poptávek nepřidává nic;
//  - sloupce, výchozí hodnoty a CHECKy dotazu, kaskády (poptávka, oslovení,
//    profil), prázdná vazba po smazání uživatele a společného upřesnění;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradami tabulek, na které sahá: uživatele, poptávky
// a oslovení by jinak do konce testu zamkla souběžným testovacím souborům.
// Že skutečnou tabulku založila stejně, hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-106.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyEshop, novyUzivatel, pokus,
} from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/106_pletarky_otazky.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const r = `m106${Date.now().toString(36)}`;

test('pořadí příkazů: lock_timeout, nastavení, zámek poptávek, oslovení, tabulka, indexy, popisy', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /.test(p)) return 'lock_timeout';
    if (p === "ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS pletarky_odkaz TEXT NOT NULL DEFAULT ''") return 'odkaz';
    if (p === 'LOCK TABLE poptavky IN SHARE ROW EXCLUSIVE MODE') return 'zamek';
    if (p === 'ALTER TABLE poptavky_pletarky ADD COLUMN IF NOT EXISTS otazky_videno_at TIMESTAMPTZ') return 'videno';
    if (/^CREATE TABLE IF NOT EXISTS poptavky_otazky \(/.test(p)) return 'otazky';
    if (/^CREATE INDEX IF NOT EXISTS \w+ ON poptavky_otazky \(/.test(p)) return 'index';
    if (/^COMMENT ON COLUMN (shop_poptavky|poptavky_pletarky|poptavky_otazky)\.\w+ IS '/.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  const poradi = PRIKAZY.map(druh).filter((d, i, vse) => i === 0 || d !== vse[i - 1]);
  assert.deepEqual(poradi, ['lock_timeout', 'odkaz', 'zamek', 'videno', 'otazky', 'index', 'popis']);
});

test('jedna nová tabulka, žádný zápis dat ani zmínka o tabulkách objednávek', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['poptavky_otazky']);
  const tabulka = PRIKAZY.find((p) => /^CREATE TABLE/.test(p));
  assert.deepEqual(odkazy(tabulka), ['poptavky', 'poptavky_pletarky', 'users', 'users', 'users', 'poptavky_otazky']);
  assert.equal((tabulka.match(/REFERENCES users\(id\) ON DELETE SET NULL/g) || []).length, 3, 'smazání uživatele dotaz nezablokuje');
  for (const p of PRIKAZY) {
    const bezCizichKlicu = p.replace(/ON DELETE (CASCADE|SET NULL)/g, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER COLUMN|SET DEFAULT/i, p.slice(0, 100));
    assert.doesNotMatch(p, /^ALTER TABLE poptavky\b/, 'do tabulky poptávek nepřibude sloupec');
  }
  assert.doesNotMatch(OBSAH, /\b(shops|shop_orders)\b/i);
});

const SCHEMA = `${r}s`;

/** Vlastní schéma s náhradami tabulek z migrace; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`
    CREATE SCHEMA ${SCHEMA};
    SET LOCAL search_path TO ${SCHEMA};
    CREATE TABLE users (id SERIAL PRIMARY KEY);
    CREATE TABLE shop_poptavky (shop_id INTEGER PRIMARY KEY);
    CREATE TABLE poptavky (id TEXT PRIMARY KEY);
    CREATE TABLE poptavky_pletarky (id BIGSERIAL PRIMARY KEY, poptavka_id TEXT NOT NULL REFERENCES poptavky(id) ON DELETE CASCADE);
    INSERT INTO shop_poptavky (shop_id) VALUES (1);
    INSERT INTO poptavky (id) VALUES ('q');
    INSERT INTO poptavky_pletarky (poptavka_id) VALUES ('q');
  `);
}

/** Podoba tabulky dotazů v tom schématu, které je zrovna první: sloupce, omezení, indexy a popisy. */
async function podoba(tx) {
  const radky = (vysledek) => vysledek.map((x) => ({ ...x }));
  return {
    sloupce: radky(await tx`
      SELECT column_name, data_type, is_nullable, column_default, is_identity FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'poptavky_otazky' ORDER BY ordinal_position`),
    omezeni: radky(await tx`
      SELECT conname, pg_get_constraintdef(oid) AS definice FROM pg_constraint
       WHERE conrelid = 'poptavky_otazky'::regclass AND contype <> 'n' ORDER BY conname`),
    indexy: (await tx`
      SELECT indexname, indexdef, schemaname FROM pg_indexes
       WHERE schemaname = current_schema() AND tablename = 'poptavky_otazky' ORDER BY indexname`)
      .map((x) => [x.indexname, x.indexdef.replace(` ON ${x.schemaname}.`, ' ON ')]),
    popisy: radky(await tx`
      SELECT objsubid, description FROM pg_description
       WHERE objoid = 'poptavky_otazky'::regclass AND classoid = 'pg_class'::regclass ORDER BY objsubid`),
  };
}

/** Poptávka e-shopu a pletařka s oslovením, vše jen v transakci testu. */
async function zaklad(tx, pripona) {
  const shopId = await novyEshop(tx, `${r}${pripona}`);
  const kontakt = `${r}${pripona}`;
  await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt}, ${`${kontakt}@pletarky-test.cz`})`;
  await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shopId}, TRUE)`;
  const pletarka = `${kontakt}p`;
  await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${pletarka}, ${kontakt}, ${shopId}, '2028-12-27', 'obsluha')`;
  const poptavka = `${kontakt}q`;
  await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${poptavka}, ${`T${poptavka}`}, ${shopId})`;
  const [o] = await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id) VALUES (${poptavka}, ${pletarka}) RETURNING id, otazky_videno_at`;
  assert.equal(o.otazky_videno_at, null, 'nové oslovení ještě nic nevidělo');
  return { shopId, pletarka, poptavka, osloveni: o.id };
}

const vloz = (sp, sloupce) => sp`INSERT INTO poptavky_otazky ${sp(sloupce)} RETURNING *`;

test('databáze: sloupce a výchozí hodnoty, stávající oslovení a nastavení beze změny', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const { sloupce } = await podoba(tx);
    assert.deepEqual(sloupce.map((s) => [s.column_name, s.data_type, s.is_nullable === 'YES']), [
      ['id', 'bigint', false], ['public_id', 'text', false], ['poptavka_id', 'text', false], ['osloveni_id', 'bigint', true],
      ['externi_id', 'text', true], ['text', 'text', false], ['z_uctu', 'boolean', false], ['zapsal', 'integer', true],
      ['polozena_at', 'timestamp with time zone', false], ['zakaznikovi_text', 'text', false],
      ['zakaznikovi_at', 'timestamp with time zone', true], ['zakaznikovi_poslal', 'integer', true], ['odpoved', 'text', false],
      ['odpoved_at', 'timestamp with time zone', true], ['odpovedel', 'integer', true], ['spolecna_id', 'bigint', true],
    ]);
    const [odkaz] = await tx`
      SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'shop_poptavky' AND column_name = 'pletarky_odkaz'`;
    assert.deepEqual({ ...odkaz }, { data_type: 'text', is_nullable: 'NO', column_default: "''::text" });
    assert.deepEqual([...await tx`SELECT * FROM shop_poptavky`], [{ shop_id: 1, pletarky_odkaz: '' }]);
    const [osloveni] = await tx`SELECT * FROM poptavky_pletarky`;
    assert.deepEqual({ ...osloveni }, { id: osloveni.id, poptavka_id: 'q', otazky_videno_at: null });

    const [t] = await vloz(tx, { poptavka_id: 'q', osloveni_id: osloveni.id, text: 'Jaký výstřih?' });
    assert.match(t.public_id, /^[0-9a-f]{32}$/);
    assert.ok(t.polozena_at instanceof Date);
    const { id, public_id: verejne, polozena_at: kdy, ...zbytek } = t;
    assert.deepEqual(zbytek, {
      poptavka_id: 'q', osloveni_id: osloveni.id, externi_id: null, text: 'Jaký výstřih?', z_uctu: false, zapsal: null,
      zakaznikovi_text: '', zakaznikovi_at: null, zakaznikovi_poslal: null, odpoved: '', odpoved_at: null, odpovedel: null, spolecna_id: null,
    });
    assert.ok(id && verejne && kdy);
  });
});

test('databáze: skutečná tabulka je stejná, jakou migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const skutecna = await podoba(tx);
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await podoba(tx), skutecna);
    assert.deepEqual(skutecna.indexy.map(([jmeno]) => jmeno), [
      'poptavky_otazky_odeslani_key', 'poptavky_otazky_pkey', 'poptavky_otazky_poptavka_idx', 'poptavky_otazky_public_id_key',
      'poptavky_otazky_spolecna_idx',
    ]);
  });
});

test('databáze: meze hodnot a jedno ID odeslání na oslovení', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const a = await zaklad(tx, 'b');
    const b = await zaklad(tx, 'c');
    const dotaz = (sloupce, z = a) => pokus(tx, (sp) => vloz(sp, { poptavka_id: z.poptavka, osloveni_id: z.osloveni, text: 'Dotaz', ...sloupce }));
    const ted = new Date();
    assert.equal(await dotaz({ text: '' }), '23514', 'prázdný dotaz');
    assert.equal(await dotaz({ odpoved: 'Ano' }), '23514', 'odpověď bez času');
    assert.equal(await dotaz({ odpoved_at: ted }), '23514', 'čas bez odpovědi');
    assert.equal(await dotaz({ odpoved: 'Ano', odpoved_at: ted }), 'projde');
    assert.equal(await dotaz({ zakaznikovi_text: 'Jaký?' }), '23514', 'text zákazníkovi bez času');
    assert.equal(await dotaz({ zakaznikovi_at: ted }), '23514', 'čas bez textu zákazníkovi');
    assert.equal(await dotaz({ zakaznikovi_text: 'Jaký?', zakaznikovi_at: ted }), 'projde');
    assert.equal(await dotaz({ osloveni_id: null }), '23514', 'společné upřesnění jen s odpovědí');
    assert.equal(await dotaz({ osloveni_id: null, odpoved: 'Ano', odpoved_at: ted }), 'projde');
    assert.equal(await dotaz({ osloveni_id: 999_999_999 }), '23503', 'jen existující oslovení');
    assert.equal(await dotaz({ poptavka_id: `${r}neni` }), '23503', 'jen existující poptávka');

    assert.equal(await dotaz({ externi_id: 'odeslani-1' }), 'projde');
    assert.equal(await dotaz({ externi_id: 'odeslani-1' }), '23505', 'druhé odeslání téhož');
    assert.equal(await dotaz({ externi_id: 'odeslani-1' }, b), 'projde', 'u jiného oslovení je ID volné');
    assert.equal(await dotaz({}), 'projde', 'dotaz bez ID odeslání jde zapsat opakovaně');
  });
});

test('databáze: kaskáda s oslovením, profilem i poptávkou, společné upřesnění zůstane; vazby se vyprázdní', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const z = await zaklad(tx, 'd');
    const obsluha = await novyUzivatel(tx, `${r}@pletarky-test.cz`);
    const ted = new Date();
    const [spolecne] = await vloz(tx, { poptavka_id: z.poptavka, osloveni_id: null, text: 'Upřesnění', odpoved: 'Ano', odpoved_at: ted, odpovedel: obsluha });
    const [dotaz] = await vloz(tx, {
      poptavka_id: z.poptavka, osloveni_id: z.osloveni, text: 'Dotaz', odpoved: 'Ano', odpoved_at: ted, odpovedel: obsluha,
      zapsal: obsluha, zakaznikovi_text: 'Jaký?', zakaznikovi_at: ted, zakaznikovi_poslal: obsluha, spolecna_id: spolecne.id,
    });

    await tx`DELETE FROM users WHERE id = ${obsluha}`;
    const [bezLidi] = await tx`SELECT zapsal, odpovedel, zakaznikovi_poslal, odpoved, zakaznikovi_text FROM poptavky_otazky WHERE id = ${dotaz.id}`;
    assert.deepEqual({ ...bezLidi }, { zapsal: null, odpovedel: null, zakaznikovi_poslal: null, odpoved: 'Ano', zakaznikovi_text: 'Jaký?' });

    // Vyprázdnění vazby při smazání upřesnění; zpátky a dál s oběma řádky.
    await tx.savepoint(async (sp) => {
      await sp`DELETE FROM poptavky_otazky WHERE id = ${spolecne.id}`;
      assert.equal((await sp`SELECT spolecna_id FROM poptavky_otazky WHERE id = ${dotaz.id}`)[0].spolecna_id, null);
      throw new Error('zpět');
    }).catch((e) => { if (e.message !== 'zpět') throw e; });

    const zbyva = async () => (await tx`SELECT id FROM poptavky_otazky WHERE poptavka_id = ${z.poptavka} ORDER BY id`).map((x) => x.id);
    assert.deepEqual(await zbyva(), [spolecne.id, dotaz.id]);
    // Zrušená registrace: profil → oslovení → dotaz; upřesnění pro ostatní zůstane.
    await tx`DELETE FROM pletarky WHERE id = ${z.pletarka}`;
    assert.deepEqual(await zbyva(), [spolecne.id]);
    await tx`DELETE FROM poptavky WHERE id = ${z.poptavka}`;
    assert.deepEqual(await zbyva(), []);
  });
});

test('databáze: druhé spuštění nic nezmění', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`UPDATE shop_poptavky SET pletarky_odkaz = 'https://www.pletarky-test.cz/zakazky'`;
    const [{ id }] = await tx`UPDATE poptavky_pletarky SET otazky_videno_at = NOW() RETURNING id`;
    await vloz(tx, { poptavka_id: 'q', osloveni_id: id, text: 'Dotaz', externi_id: 'odeslani-2' });
    const stav = async () => ({
      ...await podoba(tx),
      radky: [...await tx`SELECT * FROM poptavky_otazky`, ...await tx`SELECT * FROM poptavky_pletarky`, ...await tx`SELECT * FROM shop_poptavky`]
        .map((x) => ({ ...x })),
    });
    const pred = await stav();
    assert.equal(pred.radky.length, 3);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});
