// Migrace 109 (podmínky spolupráce pletařek) poběží při startu nad živou
// databází, zatímco ještě chvíli běží starý kontejner. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a hned za ním jediná stávající
//    tabulka, pletařky. Rozjeté smazání profilu se s migrací nezablokuje
//    navzájem (naživo dvěma spojeními);
//  - jeden sloupec s výchozí hodnotou a dvě nové tabulky, žádný zápis dat.
//    Starý INSERT pletařky projde a profily zůstanou, jak byly;
//  - souhlas jen ucet nebo email, archiv jen čtyři druhy, totéž znění smí mít
//    pletařka vícekrát;
//  - souhlasy mizí s profilem, archiv ne;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradou tabulky pletařek: skutečnou by jinak do konce
// testu zamkla souběžným testovacím souborům. Že skutečné tabulky vypadají
// stejně, hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-109.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyEshop, pokus, podobaTabulky, nazivo,
} from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/109_pletarky_podminky.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const r = `m109${Date.now().toString(36)}`;

test('pořadí příkazů: lock_timeout, sloupec pletařek, souhlasy, archiv, indexy, popisy', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /.test(p)) return 'lock_timeout';
    if (p === 'ALTER TABLE pletarky ADD COLUMN IF NOT EXISTS platce_dph BOOLEAN NOT NULL DEFAULT FALSE') return 'sloupec';
    if (/^CREATE TABLE IF NOT EXISTS pletarky_podminky \(/.test(p)) return 'souhlasy';
    if (/^CREATE TABLE IF NOT EXISTS pletarky_archiv \(/.test(p)) return 'archiv';
    if (/^CREATE INDEX IF NOT EXISTS pletarky_(podminky|archiv)_\w+ ON pletarky_\1 \(/.test(p)) return 'index';
    if (/^COMMENT ON COLUMN pletarky(_podminky|_archiv)?\.\w+ IS '/.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  const poradi = PRIKAZY.map(druh).filter((d, i, vse) => i === 0 || d !== vse[i - 1]);
  assert.deepEqual(poradi, ['lock_timeout', 'sloupec', 'souhlasy', 'archiv', 'index', 'popis']);
});

test('dvě nové tabulky, žádný zápis dat, jediná stávající tabulka jsou pletařky', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['pletarky_podminky', 'pletarky_archiv']);
  // Archiv na nic neukazuje, souhlasy jen na profil (zapsal schválně bez klíče).
  assert.deepEqual(PRIKAZY.flatMap(odkazy), ['pletarky']);
  for (const p of PRIKAZY) {
    const bezCizichKlicu = p.replace(/ON DELETE CASCADE/g, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER COLUMN|LOCK TABLE/i, p.slice(0, 100));
    assert.doesNotMatch(p, /ALTER TABLE (?!pletarky ADD COLUMN)/, p.slice(0, 100));
  }
});

const SCHEMA = `${r}s`;
/** Náhrada tabulky, na kterou migrace sahá: dvě pletařky z doby před ní. */
const NAHRADY = `
  CREATE TABLE pletarky (id TEXT PRIMARY KEY, stav TEXT NOT NULL DEFAULT 'spolupracuje', ico TEXT NOT NULL DEFAULT '', smazat_po DATE NOT NULL);
  INSERT INTO pletarky (id, ico, smazat_po) VALUES ('p', '27082440', '2028-12-07'), ('r', '', '2028-12-11');
`;

/** Vlastní schéma s náhradou; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
}

const pletarky = async (tx) => (await tx`SELECT id, stav, ico, smazat_po::text AS smazat_po, platce_dph FROM pletarky ORDER BY id`).map((x) => ({ ...x }));

test('databáze: profily zůstanou, jak byly, a starý INSERT projde; nikdo není plátce', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`INSERT INTO pletarky (id, smazat_po) VALUES ('s', '2028-12-28')`;
    assert.deepEqual(await pletarky(tx), [
      { id: 'p', stav: 'spolupracuje', ico: '27082440', smazat_po: '2028-12-07', platce_dph: false },
      { id: 'r', stav: 'spolupracuje', ico: '', smazat_po: '2028-12-11', platce_dph: false },
      { id: 's', stav: 'spolupracuje', ico: '', smazat_po: '2028-12-28', platce_dph: false },
    ]);
    assert.equal(await pokus(tx, (sp) => sp`UPDATE pletarky SET platce_dph = NULL WHERE id = 'p'`), '23502');
  });
});

test('databáze: sloupce a výchozí hodnoty souhlasu i archivu', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const sloupce = async (tabulka) => (await podobaTabulky(tx, tabulka)).sloupce.map((s) => [s.column_name, s.data_type, s.is_nullable === 'YES']);
    assert.deepEqual(await sloupce('pletarky_podminky'), [
      ['id', 'bigint', false], ['public_id', 'text', false], ['pletarka_id', 'text', false], ['verze', 'date', false],
      ['potvrzeno_at', 'timestamp with time zone', false], ['zdroj', 'text', false], ['zapsal', 'integer', true],
      ['vlastnictvi', 'boolean', false], ['prohlaseni', 'boolean', false], ['ico', 'text', false], ['jmeno', 'text', false],
      ['email', 'text', false], ['created_at', 'timestamp with time zone', false],
    ]);
    assert.deepEqual(await sloupce('pletarky_archiv'), [
      ['id', 'bigint', false], ['public_id', 'text', false], ['druh', 'text', false], ['shop_id', 'integer', false],
      ['pletarka_id', 'text', false], ['contact_id', 'text', true], ['jmeno', 'text', false], ['email', 'text', false],
      ['ico', 'text', false], ['poptavka_cislo', 'text', false], ['kdy', 'timestamp with time zone', false],
      ['data', 'jsonb', false], ['uchovat_do', 'date', false], ['created_at', 'timestamp with time zone', false],
    ]);

    const [s] = await tx`INSERT INTO pletarky_podminky (pletarka_id, verze, zdroj, vlastnictvi) VALUES ('p', '2026-12-28', 'ucet', TRUE) RETURNING *`;
    assert.match(s.public_id, /^[0-9a-f]{32}$/);
    assert.ok(s.potvrzeno_at instanceof Date && s.created_at instanceof Date);
    assert.deepEqual([s.zapsal, s.prohlaseni, s.ico, s.jmeno, s.email], [null, false, '', '', '']);
    const [a] = await tx`
      INSERT INTO pletarky_archiv (druh, shop_id, pletarka_id, kdy, uchovat_do) VALUES ('smlouva', 1, 'uz-neni', NOW(), '2036-12-31') RETURNING *`;
    assert.match(a.public_id, /^[0-9a-f]{32}$/);
    assert.deepEqual([a.contact_id, a.jmeno, a.email, a.ico, a.poptavka_cislo, a.data], [null, '', '', '', '', {}]);
  });
});

test('databáze: skutečné tabulky jsou stejné, jaké migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const stav = async () => ({
      souhlasy: await podobaTabulky(tx, 'pletarky_podminky'),
      archiv: await podobaTabulky(tx, 'pletarky_archiv'),
      pletarky: await tx`
        SELECT column_name, data_type, is_nullable, column_default, col_description('pletarky'::regclass, ordinal_position::int) AS popis
          FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'pletarky'
           AND column_name = 'platce_dph'`.then((x) => ({ ...x[0] })),
      lhuta: (await tx`SELECT col_description('pletarky'::regclass, attnum) AS popis FROM pg_attribute
                        WHERE attrelid = 'pletarky'::regclass AND attname = 'smazat_po'`)[0].popis,
    });
    const skutecne = await stav();
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), skutecne);
    assert.deepEqual(skutecne.souhlasy.indexy, [
      ['pletarky_podminky_pkey', 'CREATE UNIQUE INDEX pletarky_podminky_pkey ON pletarky_podminky USING btree (id)'],
      ['pletarky_podminky_pletarka_idx', 'CREATE INDEX pletarky_podminky_pletarka_idx ON pletarky_podminky USING btree (pletarka_id, potvrzeno_at DESC, id DESC)'],
      ['pletarky_podminky_public_id_key', 'CREATE UNIQUE INDEX pletarky_podminky_public_id_key ON pletarky_podminky USING btree (public_id)'],
    ]);
    assert.deepEqual(skutecne.archiv.indexy.map(([jmeno]) => jmeno),
      ['pletarky_archiv_pkey', 'pletarky_archiv_poptavka_idx', 'pletarky_archiv_public_id_key', 'pletarky_archiv_uchovat_idx']);
    assert.match(skutecne.lhuta, /^Lhůta uchování: registrace \+ 2 roky\. .*souhlas, výběr a dokončení zakázky posunou/);
    assert.doesNotMatch(skutecne.lhuta, /neposouvá/, 'starý popis sloupce už neplatí');
  });
});

/** Pletařka skutečného e-shopu, vše jen v transakci testu. */
async function skutecnaPletarka(tx, pripona) {
  const shopId = await novyEshop(tx, `${r}${pripona}`);
  const kontakt = `${r}${pripona}`;
  await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt}, ${`${kontakt}@pletarky-test.cz`})`;
  await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shopId}, TRUE)`;
  const id = `${kontakt}p`;
  await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${id}, ${kontakt}, ${shopId}, '2028-12-27', 'obsluha')`;
  return { id, shopId };
}

test('databáze: povinná pole, zdroj a druh jen z nabídky, totéž znění jde odsouhlasit znovu', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const p = await skutecnaPletarka(tx, 'b');
    const souhlas = (sloupce) => pokus(tx, (sp) => sp`INSERT INTO pletarky_podminky ${sp({
      pletarka_id: p.id, verze: '2026-12-28', zdroj: 'ucet', vlastnictvi: true, ...sloupce,
    })}`);
    assert.equal(await souhlas({}), 'projde');
    assert.equal(await souhlas({ prohlaseni: true }), 'projde', 'prohlášení se opakuje se stejným zněním');
    assert.equal(await souhlas({ zdroj: 'email', zapsal: 999_999_999 }), 'projde', 'zapsal nemá cizí klíč');
    assert.equal(await souhlas({ zdroj: 'telefon' }), '23514', 'jiný zdroj');
    assert.equal(await souhlas({ verze: null }), '23502', 'bez znění');
    assert.equal(await souhlas({ vlastnictvi: null }), '23502', 'bez políčka o vlastnictví');
    assert.equal(await souhlas({ pletarka_id: `${r}neni` }), '23503', 'jen existující pletařka');

    const archiv = (sloupce) => pokus(tx, (sp) => sp`INSERT INTO pletarky_archiv ${sp({
      druh: 'smlouva', shop_id: p.shopId, pletarka_id: 'uz-neni', kdy: new Date(), uchovat_do: '2036-12-31', ...sloupce,
    })}`);
    for (const druh of ['souhlas', 'smlouva', 'nabidka', 'odmitnuti']) assert.equal(await archiv({ druh }), 'projde', druh);
    assert.equal(await archiv({ druh: 'zprava' }), '23514', 'jiný druh');
    assert.equal(await archiv({ uchovat_do: null }), '23502', 'bez lhůty');
    assert.equal(await archiv({ kdy: null }), '23502', 'bez dne');
  });
});

test('databáze: smazaný profil vezme souhlasy s sebou, archiv zůstane', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const p = await skutecnaPletarka(tx, 'd');
    await tx`INSERT INTO pletarky_podminky (pletarka_id, verze, zdroj, vlastnictvi) VALUES (${p.id}, '2026-12-28', 'ucet', TRUE)`;
    await tx`INSERT INTO pletarky_archiv (druh, shop_id, pletarka_id, contact_id, kdy, uchovat_do)
             VALUES ('souhlas', ${p.shopId}, ${p.id}, ${`${r}d`}, NOW(), '2036-12-31')`;
    await tx`DELETE FROM pletarky WHERE id = ${p.id}`;
    await tx`DELETE FROM crm_contacts WHERE id = ${`${r}d`}`;
    assert.equal((await tx`SELECT 1 FROM pletarky_podminky WHERE pletarka_id = ${p.id}`).length, 0);
    assert.equal((await tx`SELECT 1 FROM pletarky_archiv WHERE pletarka_id = ${p.id}`).length, 1);
  });
});

test('databáze: druhé spuštění nic nezmění', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`UPDATE pletarky SET platce_dph = TRUE WHERE id = 'p'`;
    await tx`INSERT INTO pletarky_podminky (pletarka_id, verze, zdroj, vlastnictvi, prohlaseni) VALUES ('r', '2026-12-28', 'ucet', TRUE, TRUE)`;
    await tx`INSERT INTO pletarky_archiv (druh, shop_id, pletarka_id, kdy, uchovat_do) VALUES ('nabidka', 1, 'x', NOW(), '2031-12-31')`;
    const stav = async () => ({
      pletarky: await pletarky(tx),
      souhlasy: [...await tx`SELECT * FROM pletarky_podminky`].map((x) => ({ ...x })), podobaSouhlasu: await podobaTabulky(tx, 'pletarky_podminky'),
      archiv: [...await tx`SELECT * FROM pletarky_archiv`].map((x) => ({ ...x })), podobaArchivu: await podobaTabulky(tx, 'pletarky_archiv'),
    });
    const pred = await stav();
    assert.deepEqual([pred.souhlasy.length, pred.archiv.length], [1, 1]);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});

test('databáze: rozjeté smazání profilu migraci pustí a neuvázne s ní', volbyDb, () => nazivo({
  schema: `${r}z`, obsah: OBSAH,
  // Oslovení je jen kvůli pořadí zápisů ve smazatPletarku(): profil, oslovení, znovu profil.
  nahrady: `${NAHRADY} CREATE TABLE poptavky_pletarky (id BIGSERIAL PRIMARY KEY, zprava TEXT NOT NULL DEFAULT 'x', pletarka_id TEXT NOT NULL REFERENCES pletarky(id) ON DELETE CASCADE);
    INSERT INTO poptavky_pletarky (pletarka_id) VALUES ('p');`,
}, async ({ sprava, aplikace, spustit, ceka }) => {
  let migrace;
  await aplikace.begin(async (tx) => {
    await tx`SELECT id FROM pletarky WHERE id = 'p' FOR UPDATE`;
    migrace = spustit();
    assert.ok(await ceka(), 'migrace počká na smazání');
    await tx`UPDATE poptavky_pletarky SET zprava = '' WHERE pletarka_id = 'p'`;
    await tx`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = 'p'`;
  });
  await migrace;
  assert.deepEqual((await pletarky(sprava)).map((p) => [p.id, p.stav, p.platce_dph]), [['p', 'nespolupracuje', false], ['r', 'spolupracuje', false]]);
}));
