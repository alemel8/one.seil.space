// Migrace 111 (zakázka pletařky od dohody po předání) poběží při startu nad
// živou databází, zatímco ještě chvíli běží starý kontejner. Hlídá se:
//
//  - lock_timeout nejvýš 2 s od prvního příkazu a hned za ním jediná stávající
//    tabulka, oslovení. Rozjetá odpověď pletařky se s migrací nezablokuje
//    navzájem (naživo dvěma spojeními);
//  - stávající oslovení i starý INSERT zůstanou, jak byly. Jediný zápis je
//    potvrdit_samo = FALSE u vybraných, jejichž zákazník už zaplatil nebo už
//    se u nich vyrábí, a jen při prvním spuštění;
//  - zpráva jen tří druhů, na oslovení, druh a klíč jediná, mizí s oslovením;
//  - druhé spuštění nic nezmění.
//
// Databázová část jede v transakci, která se na konci vrátí. Migrace se pouští
// ve vlastním schématu s náhradami tabulek: oslovení by jinak do konce testu
// zamkla souběžným testovacím souborům. Že skutečné tabulky vypadají stejně,
// hlídá porovnání obou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-111.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, novyEshop, pokus, podobaTabulky, nazivo,
} from './pomocnici/migrace-obchod.js';
import { VYROBNI_STAVY } from '../src/poptavky.js';

const OBSAH = readFileSync(new URL('../migrations/111_poptavky_pletarky_dohoda.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const r = `m111${Date.now().toString(36)}`;
const SLOUPCE = {
  podminky_verze: ['date', true, null], plati_do: ['date', true, null], potvrzeni: ['jsonb', true, null],
  potvrzeno_at: ['timestamp with time zone', true, null], zmeny: ['jsonb', false, "'[]'::jsonb"], zivnost: ['jsonb', true, null],
  prize_prijata_dne: ['date', true, null], upleteno_at: ['timestamp with time zone', true, null],
  doplnit_text: ['text', false, "''::text"], doplnit_at: ['timestamp with time zone', true, null],
  zasilka_cislo: ['text', false, "''::text"], predano_at: ['timestamp with time zone', true, null],
  doruceno_at: ['timestamp with time zone', true, null], duvod_zruseni: ['text', false, "''::text"],
  prize_zpet_at: ['timestamp with time zone', true, null], potvrdit_samo: ['boolean', false, 'true'],
};

test('pořadí příkazů: lock_timeout, sloupce oslovení, rozjeté zakázky, zprávy, popisy', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
  const druh = (p) => {
    if (/^SET LOCAL lock_timeout /.test(p)) return 'lock_timeout';
    if (/^ALTER TABLE poptavky_pletarky (ADD COLUMN IF NOT EXISTS [^,]+(, )?)+$/.test(p)) return 'sloupce';
    if (/^DO \$\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM pg_attribute .*'poptavky_pletarky'::regclass .*\) THEN ALTER TABLE poptavky_pletarky ADD COLUMN potvrdit_samo BOOLEAN NOT NULL DEFAULT TRUE; UPDATE poptavky_pletarky o SET potvrdit_samo = FALSE FROM /.test(p)) return 'rozjete';
    if (/^CREATE TABLE IF NOT EXISTS pletarky_zpravy \(/.test(p)) return 'zpravy';
    if (/^COMMENT ON COLUMN (poptavky_pletarky|pletarky_zpravy)\.\w+ IS '/.test(p)) return 'popis';
    return `?${p.slice(0, 60)}`;
  };
  const poradi = PRIKAZY.map(druh).filter((d, i, vse) => i === 0 || d !== vse[i - 1]);
  assert.deepEqual(poradi, ['lock_timeout', 'sloupce', 'rozjete', 'zpravy', 'popis']);
});

test('jedna nová tabulka, jediný zápis dat je potvrdit_samo u oslovení', () => {
  assert.deepEqual(noveTabulky(PRIKAZY), ['pletarky_zpravy']);
  assert.deepEqual(PRIKAZY.flatMap(odkazy), ['poptavky_pletarky']);
  for (const p of PRIKAZY) {
    const zbytek = p.replace(/ON DELETE CASCADE/g, '').replace(/UPDATE poptavky_pletarky o SET potvrdit_samo = FALSE/, '');
    assert.doesNotMatch(zbytek, /\b(INSERT|UPDATE|DELETE|TRUNCATE|RENAME|DROP)\b|ALTER COLUMN|LOCK TABLE/i, p.slice(0, 100));
    assert.doesNotMatch(p, /ALTER TABLE (?!poptavky_pletarky\b)/, p.slice(0, 100));
  }
});

test('výrobní stavy v doplnění jsou tytéž jako v kódu', () => {
  const [, seznam] = OBSAH.match(/q\.stav IN \(([^)]+)\)/);
  assert.deepEqual(seznam.split(',').map((s) => s.trim().replace(/'/g, '')), [...VYROBNI_STAVY]);
});

const SCHEMA = `${r}s`;
/** Náhrady tabulek, které migrace mění a čte. */
const NAHRADY = `
  CREATE TABLE poptavky (id TEXT PRIMARY KEY, stav TEXT NOT NULL);
  CREATE TABLE nabidky (id SERIAL PRIMARY KEY, poptavka_id TEXT NOT NULL, stav TEXT NOT NULL, zaplaceno_at TIMESTAMPTZ);
  CREATE TABLE poptavky_pletarky (id BIGSERIAL PRIMARY KEY, poptavka_id TEXT NOT NULL REFERENCES poptavky(id) ON DELETE CASCADE,
    stav TEXT NOT NULL DEFAULT 'odeslano', cena_prace NUMERIC(10,2));
`;

/** Zakázky z doby před migrací: [poptávka, její stav, stav nabídky, zaplaceno, stav oslovení, čeká se potvrdit_samo]. */
const ZAKAZKY = [
  ['zaplacena', 'objednana', 'schvalena', true, 'vybrana', false],
  ['prize', 'prize_odeslana', null, false, 'vybrana', false],
  ['poslat', 'poslat_zakaznikovi', 'schvalena', false, 'vybrana', false],
  ['odeslana', 'odeslana_zakaznikovi', 'schvalena', true, 'vybrana', false],
  ['ceka-na-platbu', 'objednana', 'schvalena', false, 'vybrana', true],
  ['bez-nabidky', 'domlouva_se', null, false, 'vybrana', true],
  // Zaplaceno_at bez schválené nabídky nic neznamená (jiná nabídka téže poptávky).
  ['jina-nabidka', 'nabidka_odeslana', 'odmitnuta', true, 'vybrana', true],
  ['nevybrana', 'objednana', 'schvalena', true, 'nevybrana', true],
  ['zrusena', 'prize_odeslana', 'schvalena', true, 'zrusena', true],
];

/** Vlastní schéma s náhradami a zakázkami; dál se v transakci pracuje v něm. */
async function vlastniSchema(tx) {
  await tx.unsafe(`CREATE SCHEMA ${SCHEMA}; SET LOCAL search_path TO ${SCHEMA}; ${NAHRADY}`);
  for (const [id, stav, nabidka, zaplaceno, osloveni] of ZAKAZKY) {
    await tx`INSERT INTO poptavky (id, stav) VALUES (${id}, ${stav})`;
    if (nabidka) await tx`INSERT INTO nabidky (poptavka_id, stav, zaplaceno_at) VALUES (${id}, ${nabidka}, ${zaplaceno ? new Date() : null})`;
    await tx`INSERT INTO poptavky_pletarky (poptavka_id, stav, cena_prace) VALUES (${id}, ${osloveni}, 800)`;
  }
}

const samo = async (tx) => Object.fromEntries((await tx`SELECT poptavka_id, potvrdit_samo FROM poptavky_pletarky ORDER BY id`)
  .map((x) => [x.poptavka_id, x.potvrdit_samo]));
const CEKANE = Object.fromEntries(ZAKAZKY.map((z) => [z[0], z[5]]));

test('databáze: rozjetým zakázkám se samo potvrzení nepošle, ostatním ano', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await samo(tx), CEKANE);
  });
});

test('databáze: sloupce a výchozí hodnoty; stávající oslovení i starý INSERT beze změny', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    const { sloupce } = await podobaTabulky(tx, 'poptavky_pletarky');
    assert.deepEqual(Object.fromEntries(sloupce.slice(4).map((s) => [s.column_name, [s.data_type, s.is_nullable === 'YES', s.column_default]])), SLOUPCE);

    await tx`INSERT INTO poptavky_pletarky (poptavka_id) VALUES ('bez-nabidky')`;
    for (const o of await tx`SELECT * FROM poptavky_pletarky`) {
      const { id, poptavka_id: poptavka, stav, cena_prace: cena, potvrdit_samo: s, ...nove } = o;
      const z = ZAKAZKY.find(([p, , , , st]) => p === poptavka && st === stav);
      assert.deepEqual([stav, cena], z ? [z[4], '800.00'] : ['odeslano', null], `${poptavka} (${id})`);
      assert.equal(typeof s, 'boolean');
      assert.deepEqual(nove, {
        podminky_verze: null, plati_do: null, potvrzeni: null, potvrzeno_at: null, zmeny: [], zivnost: null, prize_prijata_dne: null,
        upleteno_at: null, doplnit_text: '', doplnit_at: null, zasilka_cislo: '', predano_at: null, doruceno_at: null,
        duvod_zruseni: '', prize_zpet_at: null,
      });
    }
  });
});

test('databáze: skutečné tabulky jsou stejné, jaké migrace zakládá', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const stav = async () => {
      const o = await podobaTabulky(tx, 'poptavky_pletarky');
      return {
        zpravy: await podobaTabulky(tx, 'pletarky_zpravy'),
        sloupce: o.sloupce.filter((s) => s.column_name in SLOUPCE),
        popisy: o.popisy.filter((p) => p.attname in SLOUPCE),
      };
    };
    const skutecne = await stav();
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), skutecne);
    assert.equal(skutecne.sloupce.length, Object.keys(SLOUPCE).length);
    assert.equal(skutecne.popisy.length, Object.keys(SLOUPCE).length, 'popis má každý nový sloupec');
    assert.deepEqual(skutecne.zpravy.indexy.map(([jmeno]) => jmeno),
      ['pletarky_zpravy_osloveni_id_druh_klic_key', 'pletarky_zpravy_pkey', 'pletarky_zpravy_public_id_key']);
  });
});

/** Oslovení pletařky skutečného e-shopu, vše jen v transakci testu. */
async function osloveni(tx, pripona) {
  const shopId = await novyEshop(tx, `${r}${pripona}`);
  const kontakt = `${r}${pripona}`;
  await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt}, ${`${kontakt}@pletarky-test.cz`})`;
  await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shopId}, TRUE)`;
  await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${`${kontakt}p`}, ${kontakt}, ${shopId}, '2028-12-27', 'obsluha')`;
  await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${`${kontakt}q`}, ${`T${kontakt}`}, ${shopId})`;
  const [o] = await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id) VALUES (${`${kontakt}q`}, ${`${kontakt}p`}) RETURNING id`;
  return o.id;
}

test('databáze: zpráva má tři druhy, obsah a na oslovení, druh a klíč je jediná', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const id = await osloveni(tx, 'b');
    const zprava = (sloupce) => pokus(tx, (sp) => sp`INSERT INTO pletarky_zpravy ${sp({ osloveni_id: id, druh: 'potvrzeni', data: sp.json({}), ...sloupce })}`);
    assert.equal(await zprava({}), 'projde');
    assert.equal(await zprava({}), '23505', 'totéž potvrzení podruhé');
    assert.equal(await zprava({ klic: '2' }), 'projde', 'poslané znovu má jiný klíč');
    assert.equal(await zprava({ druh: 'zbyva', klic: 'souhlas' }), 'projde');
    assert.equal(await zprava({ druh: 'kod', klic: 'Z1234567890' }), 'projde');
    assert.equal(await zprava({ druh: 'jiny' }), '23514', 'jiný druh');
    assert.equal(await zprava({ klic: '3', data: null }), '23502', 'bez obsahu');
    assert.equal(await zprava({ osloveni_id: 999_999_999 }), '23503', 'jen existující oslovení');

    const [z] = await tx`SELECT * FROM pletarky_zpravy WHERE osloveni_id = ${id} AND druh = 'kod'`;
    assert.match(z.public_id, /^[0-9a-f]{32}$/);
    assert.deepEqual([z.data, z.pokus_at, z.pokusu, z.chyba, z.odeslano_at], [{}, null, 0, '', null]);

    await tx`DELETE FROM poptavky_pletarky WHERE id = ${id}`;
    assert.equal((await tx`SELECT 1 FROM pletarky_zpravy WHERE osloveni_id = ${id}`).length, 0, 'zmizí s oslovením');
  });
});

test('databáze: druhé spuštění nic nezmění, ani u zakázky zaplacené mezitím', volbyDb, async () => {
  await vTransakci(async (tx) => {
    await vlastniSchema(tx);
    await tx.unsafe(OBSAH);
    // Zákazník zaplatil až po nasazení: potvrzení odejde samo i po dalším startu.
    await tx`UPDATE nabidky SET zaplaceno_at = NOW() WHERE poptavka_id = 'ceka-na-platbu'`;
    await tx`UPDATE poptavky_pletarky SET potvrzeni = '{"cena":800}', potvrzeno_at = NOW(), zmeny = '[{"cena":900}]' WHERE poptavka_id = 'zaplacena'`;
    await tx`INSERT INTO pletarky_zpravy (osloveni_id, druh, data) SELECT id, 'potvrzeni', '{"cena":800}' FROM poptavky_pletarky WHERE poptavka_id = 'zaplacena'`;
    const stav = async () => ({
      osloveni: (await tx`SELECT * FROM poptavky_pletarky ORDER BY id`).map((x) => ({ ...x })),
      zpravy: (await tx`SELECT * FROM pletarky_zpravy`).map((x) => ({ ...x })),
      podoby: [await podobaTabulky(tx, 'poptavky_pletarky'), await podobaTabulky(tx, 'pletarky_zpravy')],
    });
    const pred = await stav();
    assert.equal(pred.zpravy.length, 1);
    await tx.unsafe(OBSAH);
    assert.deepEqual(await stav(), pred);
    assert.deepEqual(await samo(tx), CEKANE);
  });
});

test('databáze: rozjetá odpověď pletařky migraci pustí a neuvázne s ní', volbyDb, () => nazivo({
  schema: `${r}z`, obsah: OBSAH,
  nahrady: `${NAHRADY} INSERT INTO poptavky (id, stav) VALUES ('q', 'domlouva_se'); INSERT INTO poptavky_pletarky (poptavka_id) VALUES ('q');`,
}, async ({ sprava, aplikace, spustit, ceka }) => {
  let migrace;
  // Odpověď i výběr zamknou poptávku, potom oslovení a nakonec do obou zapisují.
  await aplikace.begin(async (tx) => {
    await tx`SELECT id FROM poptavky WHERE id = 'q' FOR NO KEY UPDATE`;
    await tx`SELECT id FROM poptavky_pletarky WHERE poptavka_id = 'q' FOR UPDATE`;
    migrace = spustit();
    assert.ok(await ceka(), 'migrace počká na odpověď');
    await tx`UPDATE poptavky_pletarky SET stav = 'nabidla', cena_prace = 800 WHERE poptavka_id = 'q'`;
    await tx`UPDATE poptavky SET stav = 'domlouva_se' WHERE id = 'q'`;
  });
  await migrace;
  assert.deepEqual((await sprava`SELECT stav, cena_prace, potvrdit_samo FROM poptavky_pletarky`).map((x) => ({ ...x })),
    [{ stav: 'nabidla', cena_prace: '800.00', potvrdit_samo: true }]);
}));

test('databáze: odpověď, která přišla během migrace, počká a projde', volbyDb, () => nazivo({
  schema: `${r}y`, obsah: OBSAH,
  nahrady: `${NAHRADY} INSERT INTO poptavky (id, stav) VALUES ('q', 'domlouva_se'); INSERT INTO poptavky_pletarky (poptavka_id) VALUES ('q');`,
}, async ({ sprava, aplikace }) => {
  // Migrace drží oslovení a teprve potom čte poptávky: zámek poptávky jí v tom nebrání.
  let odpoved;
  let cekalo = false;
  await sprava.begin(async (m) => {
    await m.unsafe(PRIKAZY.slice(0, 2).join('; '));
    odpoved = aplikace.begin(async (tx) => {
      await tx`SELECT id FROM poptavky WHERE id = 'q' FOR NO KEY UPDATE`;
      await tx`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE poptavka_id = 'q'`;
    });
    odpoved.catch(() => {});
    const [{ pid }] = await m`SELECT pg_backend_pid() AS pid`;
    for (let i = 0; i < 40 && !cekalo; i++) {
      await new Promise((res) => setTimeout(res, 25));
      cekalo = (await m`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`)[0].n > 0;
    }
    await m.unsafe(OBSAH);
  });
  assert.ok(cekalo, 'odpověď čekala na migraci');
  await odpoved;
  assert.equal((await sprava`SELECT stav FROM poptavky_pletarky`)[0].stav, 'nabidla');
}));
