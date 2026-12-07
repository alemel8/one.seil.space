// Migrace 066 poběží při startu nad živou databází, zatímco ještě chvíli
// běží starý kontejner s kódem etapy 1 pletařek. Hlídá se tu, co z ní dělá
// bezpečnou změnu, aby to pozdější úprava souboru nerozbila potichu:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a pořadí příkazů podle
//    plánu (sloupec přepínače, zámek poptávek, výměna CHECK, dvě nové
//    tabulky, indexy). Zámek poptávek stojí před výměnou CHECK, jinak hrozí
//    deadlock se starým kontejnerem (zapíše poptávku, pak historii);
//  - tabulky e-shopů a objednávek nezmiňuje vůbec a do tabulky poptávek
//    nepřidává sloupec (starý kontejner nic nového nečte);
//  - jediné DROP je výměna CHECK druhů historie a hned za ním stojí ADD se
//    všemi dosavadními druhy a „pletarky“ (osm druhů);
//  - data nezapisuje vůbec: žádné INSERT, UPDATE ani DO UPDATE.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-066.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

const OBSAH = readFileSync(new URL('../migrations/066_pletarky_poptavky.sql', import.meta.url), 'utf8');
const DRUHY = ['prijata', 'stav', 'nabidka', 'objednavka', 'kontakt', 'upozorneni', 'vyrizuje', 'pletarky'];
const STAVY_OSLOVENI = ['odeslano', 'chyba', 'nabidla', 'odmitla', 'vybrana', 'nevybrana', 'zrusena'];

/** Příkazy bez komentářů, každý na jednom řádku. */
function prikazy() {
  return OBSAH
    .split('\n').map((radek) => radek.replace(/--.*$/, '')).join('\n')
    .split(';').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** Části definice tabulky oddělené čárkou mimo závorky. */
function castiTabulky(prikaz) {
  const telo = prikaz.slice(prikaz.indexOf('(') + 1, prikaz.lastIndexOf(')'));
  const casti = [];
  let hloubka = 0;
  let zacatek = 0;
  for (let i = 0; i < telo.length; i++) {
    if (telo[i] === '(') hloubka++;
    else if (telo[i] === ')') hloubka--;
    else if (telo[i] === ',' && hloubka === 0) { casti.push(telo.slice(zacatek, i).trim()); zacatek = i + 1; }
  }
  casti.push(telo.slice(zacatek).trim());
  return casti;
}

test('lock_timeout nejvýš 2 s od prvního příkazu', () => {
  const [prvni] = prikazy();
  const shoda = prvni.match(/^SET LOCAL lock_timeout = '(\d+)\s*(ms|s)?'$/i);
  assert.ok(shoda, `první příkaz nastavuje lock_timeout, ne: ${prvni.slice(0, 80)}`);
  const ms = Number(shoda[1]) * ((shoda[2] || 'ms').toLowerCase() === 's' ? 1000 : 1);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
});

test('pořadí příkazů: přepínač, zámek poptávek, výměna CHECK, rozeslání, oslovení, indexy, popisy', () => {
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /i.test(p)) return 'lock_timeout';
    if (/^ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS pletarky_automaticky /i.test(p)) return 'prepinac';
    if (/^LOCK TABLE poptavky IN SHARE ROW EXCLUSIVE MODE$/i.test(p)) return 'zamek';
    if (/^ALTER TABLE poptavky_udalosti DROP CONSTRAINT/i.test(p)) return 'drop';
    if (/^ALTER TABLE poptavky_udalosti ADD CONSTRAINT/i.test(p)) return 'add';
    if (/^CREATE TABLE IF NOT EXISTS poptavky_rozeslani /i.test(p)) return 'rozeslani';
    if (/^CREATE TABLE IF NOT EXISTS poptavky_pletarky /i.test(p)) return 'osloveni';
    if (/^CREATE (UNIQUE )?INDEX /i.test(p)) return 'index';
    if (/^COMMENT ON COLUMN /i.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  // Opakované indexy a popisy se sloučí, zbytek musí jít přesně v tomhle pořadí.
  const poradi = prikazy().map(druh).filter((d, i, vse) => i === 0 || d !== vse[i - 1]);
  assert.deepEqual(poradi, ['lock_timeout', 'prepinac', 'zamek', 'drop', 'add', 'rozeslani', 'osloveni', 'index', 'popis']);
});

test('jen známé druhy příkazů, tabulky e-shopů a objednávek se nezmiňují, nic se nepřepisuje', () => {
  const povolene = [
    /^SET LOCAL lock_timeout /i,
    /^ALTER TABLE shop_poptavky ADD COLUMN IF NOT EXISTS pletarky_automaticky BOOLEAN NOT NULL DEFAULT FALSE$/i,
    /^LOCK TABLE poptavky IN SHARE ROW EXCLUSIVE MODE$/i,
    /^ALTER TABLE poptavky_udalosti DROP CONSTRAINT IF EXISTS poptavky_udalosti_druh_check$/i,
    /^ALTER TABLE poptavky_udalosti ADD CONSTRAINT poptavky_udalosti_druh_check CHECK \(/i,
    /^CREATE TABLE IF NOT EXISTS (poptavky_rozeslani|poptavky_pletarky) \(/i,
    /^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (poptavky_rozeslani|poptavky_pletarky) /i,
    /^COMMENT ON COLUMN (shop_poptavky|poptavky_rozeslani|poptavky_pletarky)\.\w+ IS /i,
  ];
  for (const p of prikazy()) {
    assert.ok(povolene.some((vzor) => vzor.test(p)), `nečekaný příkaz: ${p.slice(0, 100)}`);
    assert.doesNotMatch(p, /\b(shops|shop_orders)\b/i, 'tabulky e-shopů a objednávek čte každý požadavek Toneráčku');
    assert.doesNotMatch(p, /^ALTER TABLE poptavky\b/i, 'do tabulky poptávek nepřibude sloupec');
    // „ON DELETE CASCADE/SET NULL“ u cizích klíčů nových tabulek je v pořádku.
    const bezCizichKlicu = p.replace(/ON DELETE (CASCADE|SET NULL)/gi, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME)\b|ALTER COLUMN|SET DEFAULT|DO UPDATE/i,
      `nic nezapisuje, nemaže ani nepřepisuje: ${p.slice(0, 100)}`);
  }
  // Ani v komentářích: nikdo pak nemusí přemýšlet, jestli se o ně migrace opírá.
  assert.doesNotMatch(OBSAH, /\b(shops|shop_orders)\b/i);
  assert.doesNotMatch(OBSAH, /\bUPDATE\b/, 'ani zmínka o UPDATE');
});

test('jediné DROP je CHECK druhů historie a hned za ním ADD s osmi druhy', () => {
  const vse = prikazy();
  const dropy = vse.map((p, i) => [p, i]).filter(([p]) => /\bDROP\b/i.test(p));
  assert.equal(dropy.length, 1, `DROP: ${dropy.map(([p]) => p).join(' | ')}`);
  const [[, i]] = dropy;
  const add = vse[i + 1];
  assert.match(add, /^ALTER TABLE poptavky_udalosti ADD CONSTRAINT poptavky_udalosti_druh_check CHECK \(druh IN \(/i);
  const druhy = [...add.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(druhy, DRUHY, 'všechny dosavadní druhy (058, 061) a pletarky');
});

test('oslovení: stavy podle plánu, jeden řádek na poptávku a pletařku, nejvýš jedna vybraná', () => {
  const vse = prikazy();
  const tabulka = vse.find((p) => /^CREATE TABLE IF NOT EXISTS poptavky_pletarky \(/i.test(p));
  const casti = castiTabulky(tabulka);
  const sloupce = casti.filter((c) => !/^CONSTRAINT /i.test(c)).map((c) => c.split(' ')[0]);
  assert.deepEqual(sloupce, [
    'id', 'poptavka_id', 'pletarka_id', 'stav', 'cena_prace', 'termin', 'zprava', 'predloha_odeslana',
    'odeslano_at', 'odpoved_at', 'rozhodnuto_at', 'zapsal', 'chyba', 'created_at',
  ]);
  assert.ok(casti.includes('poptavka_id TEXT NOT NULL REFERENCES poptavky(id) ON DELETE CASCADE'));
  assert.ok(casti.includes('pletarka_id TEXT NOT NULL REFERENCES pletarky(id) ON DELETE CASCADE'));
  const stav = casti.find((c) => c.startsWith('stav '));
  assert.deepEqual([...stav.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).slice(1), STAVY_OSLOVENI, 'výchozí odeslano a sedm stavů');
  assert.ok(casti.includes('CONSTRAINT poptavky_pletarky_osloveni_key UNIQUE (poptavka_id, pletarka_id)'));
  assert.ok(vse.includes("CREATE UNIQUE INDEX IF NOT EXISTS poptavky_pletarky_vybrana_idx ON poptavky_pletarky (poptavka_id) WHERE stav = 'vybrana'"));

  const rozeslani = castiTabulky(vse.find((p) => /^CREATE TABLE IF NOT EXISTS poptavky_rozeslani \(/i.test(p)));
  assert.deepEqual(rozeslani, [
    'poptavka_id TEXT PRIMARY KEY REFERENCES poptavky(id) ON DELETE CASCADE',
    'rozeslat BOOLEAN NOT NULL DEFAULT FALSE',
    'predloha_pletarkam BOOLEAN NOT NULL DEFAULT FALSE',
    'rozeslano_at TIMESTAMPTZ',
    'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
  ]);
});

const DATABASE_URL = process.env.DATABASE_URL || '';
const volby = { skip: !DATABASE_URL && 'bez DATABASE_URL' };
const ZRUSIT = new Error('rollback');

async function vTransakci(telo) {
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(DATABASE_URL).hostname), 'jen lokální databáze');
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await sql.begin(async (tx) => { await telo(tx); throw ZRUSIT; });
  } catch (e) {
    if (e !== ZRUSIT) throw e;
  } finally {
    await sql.end();
  }
}

const r = `m66${Date.now().toString(36)}`;

/** Vloží řádek v savepointu; vrátí 'projde', nebo kód chyby Postgresu. */
async function pokus(tx, dotaz) {
  try {
    await tx.savepoint((sp) => dotaz(sp));
    return 'projde';
  } catch (e) {
    if (!e.code) throw e;
    return e.code;
  }
}

/** Poptávka a pletařka (s účtem e-shopu), vše jen v transakci testu. */
async function poptavkaAPletarka(tx, pripona) {
  const [shop] = await tx`INSERT INTO shops (slug, name, url, active) VALUES (${`${r}-${pripona}`}, ${`Test ${r} ${pripona}`}, '', FALSE) RETURNING id`;
  const contactId = `${r}${pripona}`;
  await tx`INSERT INTO crm_contacts (id, email) VALUES (${contactId}, ${`${r}${pripona}@pletarky-test.cz`})`;
  await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${contactId}, ${shop.id}, TRUE)`;
  const [p] = await tx`
    INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj)
    VALUES (${`${contactId}p`}, ${contactId}, ${shop.id}, '2028-12-07', 'obsluha') RETURNING id`;
  const poptavka = `${r}${pripona}q`;
  await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${poptavka}, ${`T${poptavka}`}, ${shop.id})`;
  return { shopId: shop.id, contactId, pletarka: p.id, poptavka };
}

test('jde spustit dvakrát, CHECK historie má osm druhů a jen jeden', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  await tx.unsafe(OBSAH);
  const kontroly = await tx`
    SELECT pg_get_constraintdef(c.oid) AS definice FROM pg_constraint c
     WHERE c.conrelid = 'poptavky_udalosti'::regclass AND c.contype = 'c'`;
  assert.equal(kontroly.length, 1, 'jediný CHECK, starý nezůstal vedle nového');
  for (const druh of DRUHY) assert.match(kontroly[0].definice, new RegExp(`'${druh}'`), druh);

  const { poptavka } = await poptavkaAPletarka(tx, 'a');
  for (const druh of DRUHY) await tx`INSERT INTO poptavky_udalosti (poptavka_id, druh) VALUES (${poptavka}, ${druh})`;
  assert.equal(await pokus(tx, (sp) => sp`INSERT INTO poptavky_udalosti (poptavka_id, druh) VALUES (${poptavka}, 'neznamy')`), '23514');

  const [sloupec] = await tx`
    SELECT data_type, is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'shop_poptavky' AND column_name = 'pletarky_automaticky'`;
  assert.deepEqual({ ...sloupec }, { data_type: 'boolean', is_nullable: 'NO', column_default: 'false' });
}));

test('oslovení: jeden řádek na pletařku, jedna vybraná, stavy z výčtu, kaskáda s poptávkou i pletařkou', volby, () => vTransakci(async (tx) => {
  await tx.unsafe(OBSAH);
  const a = await poptavkaAPletarka(tx, 'b');
  const b = await poptavkaAPletarka(tx, 'c');
  // Druhá pletařka téhož e-shopu pro tutéž poptávku.
  const druhaId = `${a.contactId}x`;
  await tx`INSERT INTO crm_contacts (id, email) VALUES (${druhaId}, ${`${druhaId}@pletarky-test.cz`})`;
  await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${druhaId}, ${a.shopId}, TRUE)`;
  await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${`${druhaId}p`}, ${druhaId}, ${a.shopId}, '2028-12-07', 'obsluha')`;
  const druha = `${druhaId}p`;

  const osloveni = (sp, poptavka, pletarka, sloupce = {}) => sp`
    INSERT INTO poptavky_pletarky ${sp({ poptavka_id: poptavka, pletarka_id: pletarka, ...sloupce })}`;
  assert.equal(await pokus(tx, (sp) => osloveni(sp, a.poptavka, a.pletarka)), 'projde');
  const [vychozi] = await tx`SELECT stav, predloha_odeslana, zprava, chyba, cena_prace, termin FROM poptavky_pletarky WHERE pletarka_id = ${a.pletarka}`;
  assert.deepEqual({ ...vychozi }, { stav: 'odeslano', predloha_odeslana: false, zprava: '', chyba: '', cena_prace: null, termin: null });
  assert.equal(await pokus(tx, (sp) => osloveni(sp, a.poptavka, a.pletarka)), '23505', 'druhé oslovení téže pletařky');
  assert.equal(await pokus(tx, (sp) => osloveni(sp, a.poptavka, druha, { stav: 'jiny' })), '23514', 'neznámý stav');
  assert.equal(await pokus(tx, (sp) => osloveni(sp, a.poptavka, druha, { cena_prace: 0 })), '23514', 'cena za práci jen kladná');
  assert.equal(await pokus(tx, (sp) => osloveni(sp, a.poptavka, druha, { stav: 'vybrana' })), 'projde');
  assert.equal(await pokus(tx, (sp) => sp`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE pletarka_id = ${a.pletarka}`), '23505', 'druhá vybraná');
  assert.equal(await pokus(tx, (sp) => osloveni(sp, b.poptavka, b.pletarka, { stav: 'vybrana' })), 'projde', 'vybraná jiné poptávky');
  assert.equal(await pokus(tx, (sp) => osloveni(sp, a.poptavka, `${r}neni`)), '23503', 'jen existující pletařka');

  await tx`INSERT INTO poptavky_rozeslani (poptavka_id) VALUES (${a.poptavka})`;
  const [rozeslani] = await tx`SELECT rozeslat, predloha_pletarkam, rozeslano_at FROM poptavky_rozeslani WHERE poptavka_id = ${a.poptavka}`;
  assert.deepEqual({ ...rozeslani }, { rozeslat: false, predloha_pletarkam: false, rozeslano_at: null });
  assert.equal(await pokus(tx, (sp) => sp`INSERT INTO poptavky_rozeslani (poptavka_id) VALUES (${a.poptavka})`), '23505', 'jeden řádek na poptávku');

  // Smazání poptávky vezme oslovení i příznaky, smazání profilu pletařky jen její oslovení.
  await tx`DELETE FROM pletarky WHERE id = ${druha}`;
  assert.equal((await tx`SELECT COUNT(*)::int AS n FROM poptavky_pletarky WHERE poptavka_id = ${a.poptavka}`)[0].n, 1);
  await tx`DELETE FROM poptavky WHERE id = ${a.poptavka}`;
  const pocty = (await tx`
    SELECT (SELECT COUNT(*) FROM poptavky_pletarky WHERE poptavka_id = ${a.poptavka})::int AS osloveni,
           (SELECT COUNT(*) FROM poptavky_rozeslani WHERE poptavka_id = ${a.poptavka})::int AS rozeslani,
           (SELECT COUNT(*) FROM poptavky_pletarky WHERE poptavka_id = ${b.poptavka})::int AS jina`)[0];
  assert.deepEqual({ ...pocty }, { osloveni: 0, rozeslani: 0, jina: 1 });
}));
