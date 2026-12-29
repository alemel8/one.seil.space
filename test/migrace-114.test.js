// Migrace 114 (údaje k výplatě a odměny pletařkám) poběží při startu nad živou
// databází, zatímco ještě chvíli běží starý kontejner. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a jediná stávající tabulka,
//    pletařky. Na rozjeté smazání profilu migrace počká a nezablokuje se s ním,
//    rozesílání, které profil jen drží, ji nezdrží (naživo dvěma spojeními);
//  - dvě nové tabulky a řada čísel, žádný zápis dat, starý INSERT pletařky projde;
//  - jedna platná odměna na zakázku, jedinečné číslo dokladů, které vystavuje
//    systém, a jeden doklad jedné odměně; doklad z doby před Peněženkou smí
//    nést víc zakázek;
//  - údaje k výplatě mizí s profilem, odměna ne, číslo pletařky se nevydá znovu;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradou tabulky pletařek: skutečnou by jinak do konce
// testu zamkla souběžným testovacím souborům. Že skutečné tabulky vypadají
// stejně, hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-114.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyEshop, pokus, podobaTabulky, nazivo,
} from './pomocnici/migrace-obchod.js';

const OBSAH = readFileSync(new URL('../migrations/114_pletarky_vyplatni_udaje.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const r = `m114${Date.now().toString(36)}`;

test('pořadí příkazů: lock_timeout, údaje, řada, odměny, indexy, popisy', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /.test(p)) return 'lock_timeout';
    if (/^CREATE TABLE IF NOT EXISTS pletarky_vyplatni_udaje \( pletarka_id TEXT PRIMARY KEY REFERENCES pletarky\(id\) ON DELETE CASCADE,/.test(p)) return 'udaje';
    if (p === 'CREATE SEQUENCE IF NOT EXISTS pletarky_rada_seq') return 'rada';
    if (/^CREATE TABLE IF NOT EXISTS pletarky_odmeny \(/.test(p)) return 'odmeny';
    if (/^CREATE (UNIQUE )?INDEX IF NOT EXISTS pletarky_odmeny_\w+ ON pletarky_odmeny \(/.test(p)) return 'index';
    if (/^COMMENT ON (SEQUENCE pletarky_rada_seq|COLUMN pletarky_(vyplatni_udaje|odmeny)\.\w+) IS '/.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  const poradi = PRIKAZY.map(druh).filter((d, i, vse) => i === 0 || d !== vse[i - 1]);
  assert.deepEqual(poradi, ['lock_timeout', 'udaje', 'rada', 'odmeny', 'index', 'popis']);
});

test('dvě nové tabulky, žádný zápis dat, jediná stávající tabulka jsou pletařky', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['pletarky_vyplatni_udaje', 'pletarky_odmeny']);
  // Odměna přežije profil i poptávku, proto na nic neukazuje cizím klíčem.
  assert.deepEqual(PRIKAZY.flatMap(odkazy), ['pletarky']);
  for (const p of PRIKAZY) {
    const bezCizichKlicu = p.replace(/ON DELETE CASCADE/g, '');
    assert.doesNotMatch(bezCizichKlicu, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER (TABLE|COLUMN)|LOCK TABLE/i, p.slice(0, 100));
  }
});

const SCHEMA = `${r}s`;
/** Náhrada tabulky, na kterou migrace sahá: dvě pletařky z doby před ní. */
const NAHRADY = `
  CREATE TABLE pletarky (id TEXT PRIMARY KEY, stav TEXT NOT NULL DEFAULT 'spolupracuje', ico TEXT NOT NULL DEFAULT '');
  INSERT INTO pletarky (id, ico) VALUES ('p', '27082440'), ('r', '');
`;

/** Vlastní schéma s náhradou; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
}

const pletarky = async (tx) => (await tx`SELECT * FROM pletarky ORDER BY id`).map((x) => ({ ...x }));
/** Nejmenší odměna, jakou databáze vezme; `sloupce` přepíšou, co test potřebuje. */
const odmena = (sloupce = {}) => ({
  shop_id: 1, contact_id: 'k', pletarka_id: 'p', osloveni_id: 1, poptavka_id: 'q', stav: 'schvalena', druh: 'doklad', castka: 800, k_vyplate: 800, ...sloupce,
});

test('databáze: profily zůstanou, jak byly, a starý INSERT projde', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`INSERT INTO pletarky (id) VALUES ('s')`;
    assert.deepEqual(await pletarky(tx), [
      { id: 'p', stav: 'spolupracuje', ico: '27082440' }, { id: 'r', stav: 'spolupracuje', ico: '' }, { id: 's', stav: 'spolupracuje', ico: '' },
    ]);
    for (const tabulka of ['pletarky_vyplatni_udaje', 'pletarky_odmeny']) {
      assert.equal((await tx`SELECT COUNT(*)::int AS n FROM ${tx(tabulka)}`)[0].n, 0, tabulka);
    }
  });
});

test('databáze: sloupce a výchozí hodnoty údajů i odměny', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const sloupce = async (tabulka) => (await podobaTabulky(tx, tabulka)).sloupce.map((s) => [s.column_name, s.data_type, s.is_nullable === 'YES']);
    const cas = 'timestamp with time zone';
    assert.deepEqual(await sloupce('pletarky_vyplatni_udaje'), [
      ['pletarka_id', 'text', false], ['jmeno', 'text', false], ['ulice', 'text', false], ['mesto', 'text', false], ['psc', 'text', false],
      ['narozeni', 'date', true], ['ucet', 'text', false], ['iban', 'text', false], ['vyuctovani_at', cas, true],
      ['vyuctovani_zneni', 'text', false], ['vyuctovani_zruseno_at', cas, true], ['ucet_zmenen_at', cas, true], ['rada', 'integer', true],
      ['zmeneno_at', cas, false],
    ]);
    assert.deepEqual(await sloupce('pletarky_odmeny'), [
      ['id', 'bigint', false], ['public_id', 'text', false], ['shop_id', 'integer', false], ['contact_id', 'text', false],
      ['pletarka_id', 'text', false], ['osloveni_id', 'bigint', false], ['poptavka_id', 'text', false], ['poptavka_cislo', 'text', false],
      ['nazev', 'text', false], ['stav', 'text', false], ['druh', 'text', true], ['cislo', 'text', true], ['vs', 'text', false],
      ['castka', 'numeric', false], ['k_vyplate', 'numeric', false], ['duvod', 'text', false], ['predmet', 'text', false],
      ['predano', 'date', true], ['vystaveno', 'date', true], ['splatnost', 'date', true], ['prijemce', 'jsonb', false],
      ['receipt_id', 'integer', true], ['invoice_id', 'text', true], ['vyplaceno_dne', 'date', true], ['vyplaceno_duvod', 'text', false],
      ['nesouhlas_text', 'text', false], ['nesouhlas_at', cas, true], ['schvalil', 'integer', true], ['schvaleno_at', cas, true],
      ['zrusil', 'integer', true], ['zruseno_at', cas, true], ['duvod_zruseni', 'text', false], ['odeslano_at', cas, true],
      ['pokus_at', cas, true], ['pokusu', 'smallint', false], ['chyba', 'text', false], ['created_at', cas, false],
    ]);

    const [u] = await tx`INSERT INTO pletarky_vyplatni_udaje (pletarka_id) VALUES ('p') RETURNING *`;
    assert.ok(u.zmeneno_at instanceof Date);
    assert.deepEqual({ ...u, zmeneno_at: null }, {
      pletarka_id: 'p', jmeno: '', ulice: '', mesto: '', psc: '', narozeni: null, ucet: '', iban: '', vyuctovani_at: null,
      vyuctovani_zneni: '', vyuctovani_zruseno_at: null, ucet_zmenen_at: null, rada: null, zmeneno_at: null,
    });
    const [o] = await tx`INSERT INTO pletarky_odmeny ${tx(odmena({ castka: '800.00', k_vyplate: '968.01' }))} RETURNING *`;
    assert.match(o.public_id, /^[0-9a-f]{32}$/);
    assert.ok(o.created_at instanceof Date);
    assert.deepEqual([o.castka, o.k_vyplate], ['800.00', '968.01'], 'haléře zůstanou');
    assert.deepEqual([o.poptavka_cislo, o.nazev, o.vs, o.duvod, o.predmet, o.vyplaceno_duvod, o.nesouhlas_text, o.duvod_zruseni, o.chyba], Array(9).fill(''));
    assert.deepEqual([o.prijemce, o.pokusu, o.cislo, o.receipt_id, o.invoice_id, o.vyplaceno_dne, o.nesouhlas_at, o.pokus_at], [{}, 0, null, null, null, null, null, null]);
  });
});

test('databáze: skutečné tabulky jsou stejné, jaké migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const stav = async () => {
      const odmeny = await podobaTabulky(tx, 'pletarky_odmeny');
      // Klíče na účtenku a fakturu přidávají až migrace 115 a 116.
      return { udaje: await podobaTabulky(tx, 'pletarky_vyplatni_udaje'), odmeny: { ...odmeny, omezeni: odmeny.omezeni.filter((o) => !/_(receipt|invoice)_fkey$/.test(o.conname)) } };
    };
    const skutecne = await stav();
    const [rada] = await tx`SELECT data_type::text, start_value, increment_by, cycle FROM pg_sequences WHERE schemaname = current_schema() AND sequencename = 'pletarky_rada_seq'`;
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), skutecne);
    assert.deepEqual({ ...rada }, { data_type: 'bigint', start_value: '1', increment_by: '1', cycle: false });
    assert.deepEqual(skutecne.odmeny.indexy, [
      ['pletarky_odmeny_cislo_idx', "CREATE UNIQUE INDEX pletarky_odmeny_cislo_idx ON pletarky_odmeny USING btree (cislo) WHERE (druh = ANY (ARRAY['doklad'::text, 'vyuctovani'::text]))"],
      ['pletarky_odmeny_contact_idx', 'CREATE INDEX pletarky_odmeny_contact_idx ON pletarky_odmeny USING btree (contact_id, shop_id)'],
      ['pletarky_odmeny_faktura_idx', 'CREATE INDEX pletarky_odmeny_faktura_idx ON pletarky_odmeny USING btree (invoice_id) WHERE (invoice_id IS NOT NULL)'],
      ['pletarky_odmeny_invoice_idx', "CREATE UNIQUE INDEX pletarky_odmeny_invoice_idx ON pletarky_odmeny USING btree (invoice_id) WHERE ((invoice_id IS NOT NULL) AND (stav <> 'storno'::text) AND (druh <> 'drive'::text))"],
      ['pletarky_odmeny_osloveni_idx', "CREATE UNIQUE INDEX pletarky_odmeny_osloveni_idx ON pletarky_odmeny USING btree (osloveni_id) WHERE (stav <> 'storno'::text)"],
      ['pletarky_odmeny_pkey', 'CREATE UNIQUE INDEX pletarky_odmeny_pkey ON pletarky_odmeny USING btree (id)'],
      ['pletarky_odmeny_poptavka_idx', 'CREATE INDEX pletarky_odmeny_poptavka_idx ON pletarky_odmeny USING btree (poptavka_id)'],
      ['pletarky_odmeny_public_id_key', 'CREATE UNIQUE INDEX pletarky_odmeny_public_id_key ON pletarky_odmeny USING btree (public_id)'],
      ['pletarky_odmeny_receipt_idx', "CREATE UNIQUE INDEX pletarky_odmeny_receipt_idx ON pletarky_odmeny USING btree (receipt_id) WHERE ((receipt_id IS NOT NULL) AND (stav <> 'storno'::text) AND (druh <> 'drive'::text))"],
      ['pletarky_odmeny_uctenka_idx', 'CREATE INDEX pletarky_odmeny_uctenka_idx ON pletarky_odmeny USING btree (receipt_id) WHERE (receipt_id IS NOT NULL)'],
    ]);
    assert.deepEqual(skutecne.udaje.omezeni.map((o) => o.conname),
      ['pletarky_vyplatni_udaje_pkey', 'pletarky_vyplatni_udaje_pletarka_id_fkey', 'pletarky_vyplatni_udaje_rada_key']);
  });
});

test('databáze: povinná pole, stav a druh jen z nabídky, částka nejmíň nula, schválená má druh', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    let zakazka = 0;
    const vloz = (sloupce) => pokus(tx, (sp) => sp`INSERT INTO pletarky_odmeny ${sp(odmena({ osloveni_id: ++zakazka, ...sloupce }))}`);
    for (const druh of ['doklad', 'vyuctovani', 'faktura', 'drive']) assert.equal(await vloz({ druh }), 'projde', druh);
    assert.equal(await vloz({ stav: 'neni', druh: null, castka: 0, k_vyplate: 0 }), 'projde', 'bez odměny druh nemá');
    assert.equal(await vloz({ stav: 'schvalena', druh: null }), '23514', 'schválená bez druhu');
    assert.equal(await vloz({ stav: 'storno', druh: null }), 'projde', 'zrušený řádek bez odměny');
    assert.equal(await vloz({ stav: 'vyplacena' }), '23514', 'zaplaceno se čte z platby, stav to není');
    assert.equal(await vloz({ druh: 'hotove' }), '23514', 'jiný druh');
    assert.equal(await vloz({ castka: -1 }), '23514', 'záporná částka');
    assert.equal(await vloz({ k_vyplate: -1 }), '23514', 'záporná částka k výplatě');
    for (const sloupec of ['shop_id', 'contact_id', 'pletarka_id', 'osloveni_id', 'poptavka_id', 'stav', 'castka', 'k_vyplate', 'prijemce']) {
      assert.equal(await vloz({ [sloupec]: null }), '23502', sloupec);
    }
    const udaje = (sloupce) => pokus(tx, (sp) => sp`INSERT INTO pletarky_vyplatni_udaje ${sp(sloupce)}`);
    assert.equal(await udaje({ pletarka_id: 'p', rada: 1 }), 'projde');
    assert.equal(await udaje({ pletarka_id: 'p' }), '23505', 'jeden řádek na profil');
    assert.equal(await udaje({ pletarka_id: 'r', rada: 1 }), '23505', 'číslo pletařky je jedinečné');
    assert.equal(await udaje({ pletarka_id: 'neni' }), '23503', 'jen existující pletařka');
  });
});

test('databáze: jedna platná odměna na zakázku, zrušená uvolní místo nové', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const vloz = (sloupce) => pokus(tx, (sp) => sp`INSERT INTO pletarky_odmeny ${sp(odmena(sloupce))}`);
    assert.equal(await vloz({ cislo: 'OD27-0001' }), 'projde');
    assert.equal(await vloz({ cislo: 'OD27-0002' }), '23505', 'druhá schválená');
    assert.equal(await vloz({ stav: 'neni', druh: null }), '23505', 'bez odměny vedle schválené');
    await tx`UPDATE pletarky_odmeny SET stav = 'storno' WHERE osloveni_id = 1`;
    assert.equal(await vloz({ cislo: 'OD27-0002' }), 'projde', 'po zrušení nová');
    assert.equal(await pokus(tx, (sp) => sp`UPDATE pletarky_odmeny SET stav = 'schvalena' WHERE cislo = 'OD27-0001'`), '23505', 'zrušená už obživnout nejde');
  });
});

test('databáze: číslo našeho dokladu je jedinečné i po zrušení, číslo cizí faktury ne', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    let zakazka = 0;
    const vloz = (sloupce) => pokus(tx, (sp) => sp`INSERT INTO pletarky_odmeny ${sp(odmena({ osloveni_id: ++zakazka, ...sloupce }))}`);
    assert.equal(await vloz({ cislo: 'OD27-0001', stav: 'storno' }), 'projde');
    assert.equal(await vloz({ cislo: 'OD27-0001' }), '23505', 'číslo zrušeného dokladu se nevydá znovu');
    assert.equal(await vloz({ cislo: 'OD27-0001', druh: 'vyuctovani' }), '23505');
    // Vlastní faktury číslují pletařky samy a doklad z doby před Peněženkou smí nést víc zakázek.
    for (const druh of ['faktura', 'drive']) {
      assert.equal(await vloz({ cislo: '2027001', druh }), 'projde', druh);
      assert.equal(await vloz({ cislo: '2027001', druh }), 'projde', `${druh} podruhé`);
    }
  });
});

test('databáze: jeden doklad patří jedné odměně, jen ten z doby před Peněženkou smí víc zakázkám', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    let zakazka = 0;
    const vloz = (sloupce) => pokus(tx, (sp) => sp`INSERT INTO pletarky_odmeny ${sp(odmena({ osloveni_id: ++zakazka, ...sloupce }))}`);
    for (const [druh, vazba] of [['doklad', { receipt_id: 5 }], ['faktura', { invoice_id: 'f5' }]]) {
      const [sloupec] = Object.keys(vazba);
      assert.equal(await vloz({ druh, ...vazba }), 'projde');
      assert.equal(await vloz({ druh, ...vazba }), '23505', `${sloupec} u druhé odměny`);
      await tx`UPDATE pletarky_odmeny SET stav = 'storno' WHERE ${tx(sloupec)} IS NOT NULL`;
      assert.equal(await vloz({ druh, ...vazba }), 'projde', `${sloupec} po zrušení`);
      const drive = { [sloupec]: sloupec === 'receipt_id' ? 6 : 'f6' };
      assert.equal(await vloz({ druh: 'drive', ...drive }), 'projde');
      assert.equal(await vloz({ druh: 'drive', ...drive }), 'projde', `${sloupec}: jeden starý doklad na dvě zakázky`);
    }
    assert.equal(await vloz({}), 'projde');
    assert.equal(await vloz({}), 'projde', 'prázdná vazba se nepočítá');
  });
});

test('databáze: s profilem zmizí údaje k výplatě, odměna zůstane a číslo pletařky se nevydá znovu', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const rada = async (id) => (await tx`INSERT INTO pletarky_vyplatni_udaje (pletarka_id, rada) VALUES (${id}, nextval('pletarky_rada_seq')) RETURNING rada`)[0].rada;
    assert.equal(await rada('p'), 1);
    await tx`INSERT INTO pletarky_odmeny ${tx(odmena({ cislo: '2027-001-001', druh: 'vyuctovani' }))}`;
    await tx`DELETE FROM pletarky WHERE id = 'p'`;
    assert.equal((await tx`SELECT 1 FROM pletarky_vyplatni_udaje WHERE pletarka_id = 'p'`).length, 0);
    assert.deepEqual([...await tx`SELECT pletarka_id, cislo FROM pletarky_odmeny`].map((x) => ({ ...x })), [{ pletarka_id: 'p', cislo: '2027-001-001' }]);
    await tx`INSERT INTO pletarky (id) VALUES ('p2')`;
    assert.equal(await rada('p2'), 2, 'kdo se zaregistruje podruhé, dostane nové číslo');
  });
});

test('databáze: odměna zůstane i bez skutečného kontaktu, poptávky a oslovení', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const shopId = await novyEshop(tx, `${r}d`);
    const id = `${r}d`;
    await tx`INSERT INTO crm_contacts (id, email) VALUES (${id}, ${`${id}@pletarky-test.cz`})`;
    await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${id}, ${shopId}, TRUE)`;
    await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${`${id}p`}, ${id}, ${shopId}, '2028-12-27', 'obsluha')`;
    await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${`${id}q`}, ${`T${id}`}, ${shopId})`;
    const [o] = await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id) VALUES (${`${id}q`}, ${`${id}p`}) RETURNING id`;
    await tx`INSERT INTO pletarky_vyplatni_udaje (pletarka_id, jmeno) VALUES (${`${id}p`}, 'Marie Pletařová')`;
    await tx`INSERT INTO pletarky_odmeny ${tx(odmena({ shop_id: shopId, contact_id: id, pletarka_id: `${id}p`, osloveni_id: o.id, poptavka_id: `${id}q` }))}`;
    await tx`DELETE FROM pletarky WHERE id = ${`${id}p`}`;
    await tx`DELETE FROM poptavky WHERE id = ${`${id}q`}`;
    await tx`DELETE FROM crm_contacts WHERE id = ${id}`;
    assert.equal((await tx`SELECT 1 FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${`${id}p`}`).length, 0);
    assert.equal((await tx`SELECT 1 FROM pletarky_odmeny WHERE contact_id = ${id}`).length, 1);
  });
});

test('databáze: druhé spuštění nic nezmění', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    await tx`INSERT INTO pletarky_vyplatni_udaje (pletarka_id, jmeno, ucet, rada) VALUES ('p', 'Marie Pletařová', '19-2000145399/0800', nextval('pletarky_rada_seq'))`;
    await tx`INSERT INTO pletarky_odmeny ${tx(odmena({ cislo: '2027-001-001', druh: 'vyuctovani' }))}`;
    const stav = async () => ({
      pletarky: await pletarky(tx),
      udaje: [...await tx`SELECT * FROM pletarky_vyplatni_udaje`].map((x) => ({ ...x })), podobaUdaju: await podobaTabulky(tx, 'pletarky_vyplatni_udaje'),
      odmeny: [...await tx`SELECT * FROM pletarky_odmeny`].map((x) => ({ ...x })), podobaOdmen: await podobaTabulky(tx, 'pletarky_odmeny'),
      rada: (await tx`SELECT last_value, is_called FROM pletarky_rada_seq`).map((x) => ({ ...x })),
    });
    const pred = await stav();
    assert.deepEqual([pred.udaje.length, pred.odmeny.length, pred.rada[0].last_value], [1, 1, '1']);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
  });
});

test('databáze: na rozjeté smazání profilu migrace počká a neuvázne s ním', volbyDb, () => nazivo({
  schema: `${r}z`, obsah: OBSAH, nahrady: NAHRADY,
}, async ({ sprava, aplikace, spustit, ceka }) => {
  let migrace;
  await aplikace.begin(async (tx) => {
    await tx`SELECT id FROM pletarky WHERE id = 'p' FOR UPDATE`;
    await tx`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = 'p'`;
    migrace = spustit();
    assert.ok(await ceka(), 'migrace počká na smazání');
    await tx`DELETE FROM pletarky WHERE id = 'p'`;
  });
  await migrace;
  assert.deepEqual((await pletarky(sprava)).map((p) => p.id), ['r']);
  assert.equal((await sprava`SELECT COUNT(*)::int AS n FROM pletarky_odmeny`)[0].n, 0, 'migrace doběhla');
}));

test('databáze: rozesílání, které drží profil během odesílání e-mailu, migraci nezdrží', volbyDb, () => nazivo({
  schema: `${r}y`, obsah: OBSAH, nahrady: NAHRADY,
}, async ({ sprava, aplikace, spustit }) => {
  await aplikace.begin(async (tx) => {
    await tx`SELECT id FROM pletarky WHERE id = 'p' FOR SHARE`;
    await spustit();
    assert.equal((await tx`SELECT stav FROM pletarky WHERE id = 'p'`)[0].stav, 'spolupracuje');
  });
  assert.equal((await sprava`SELECT COUNT(*)::int AS n FROM pletarky_vyplatni_udaje`)[0].n, 0, 'migrace doběhla');
}));
