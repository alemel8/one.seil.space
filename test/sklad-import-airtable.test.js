// Převod skladových karet z Airtable (src/sklad-import-airtable.js): plán
// z ukázkových záznamů bez databáze, pak porovnání a zápis proti lokální
// testovací databázi (převzetí existující karty, konflikty, idempotence,
// vyřešení problému „neznámé SKU“).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/sklad-import-airtable.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT } from './pomocnici/server.js';
import { AIRTABLE, planDilna, planToneracek, porovnej, zapis } from '../src/sklad-import-airtable.js';

const D = AIRTABLE.dilna;
const T = AIRTABLE.toneracek;

/** Záznam Airtable tak, jak ho vrací REST API s returnFieldsByFieldId. */
const zaznam = (id, pole, mapa, createdTime = '2026-11-01T00:00:00.000Z') =>
  ({ id, createdTime, fields: Object.fromEntries(Object.entries(pole).map(([k, v]) => [mapa[k], v])) });

const varianta = (id, pole) => zaznam(id, pole, D.varianty.pole);
const produktDilny = (id, pole) => zaznam(id, pole, D.produkty.pole);
const produktTon = (id, pole, cas) => zaznam(id, pole, T.produkty.pole, cas);
const multipack = (id, pole) => zaznam(id, pole, T.multipacky.pole);

describe('plán převodu z Airtable', () => {
  test('Dílna: karta na variantu, název produkt – varianta, inventura ze Skladem', () => {
    const plan = planDilna({
      produkty: [produktDilny('recP1', { nazev: 'Lofoty' }), produktDilny('recP2', { nazev: 'Ukázka', ukazka: true })],
      varianty: [
        varianta('recV1', { sku: 'vh-lofoty7817 ', produkt: ['recP1'], nazev: '7817', web: true, kodDodavatele: ' LOFOTY7817 ', skladem: 4 }),
        varianta('recV2', { sku: 'VH-2.5KRUH60', produkt: ['recP1'], nazev: '2,5 mm', kodDodavatele: '2,5KRUH60', skladem: 0 }),
        varianta('recV3', { sku: 'VH-LOFOTY7817', produkt: ['recP1'], nazev: 'zdvojené' }),
        varianta('recV4', { sku: '', produkt: ['recP1'], nazev: 'bez SKU' }),
        varianta('recV5', { sku: 'DV-00001', produkt: ['recP2'], nazev: 'x' }),
        varianta('recV6', { sku: 'DV-00002', produkt: ['recP1'], nazev: 'y', ukazka: true }),
        varianta('recV7', { sku: 'DR-BAS-HA-2.5', produkt: [], nazev: '' }),
      ],
    });
    assert.deepEqual(plan.skupiny.map((s) => [s.kod, s.nazev, s.kodDodavatele, s.aktivni, s.skus]), [
      ['VH-LOFOTY7817', 'Lofoty – 7817', 'LOFOTY7817', true, ['VH-LOFOTY7817']],
      ['VH-2.5KRUH60', 'Lofoty – 2,5 mm', '2,5KRUH60', false, ['VH-2.5KRUH60']],
      ['DR-BAS-HA-2.5', 'DR-BAS-HA-2.5', '', false, ['DR-BAS-HA-2.5']],
    ]);
    assert.deepEqual(plan.inventura, [{ kod: 'VH-LOFOTY7817', pocet: 4 }]);
    assert.deepEqual(plan.vynechano.map((v) => v.duvod).sort(),
      ['SKU je v Airtable víckrát', 'bez SKU', 'ukázková data', 'ukázková data']);
  });

  test('Dílna: balíčky jen na vyžádání a jen s pevnými položkami', () => {
    const data = {
      produkty: [produktDilny('recP1', { nazev: 'Příze' })],
      varianty: [
        varianta('recV1', { sku: 'DV-00001', produkt: ['recP1'], nazev: 'A' }),
        varianta('recV2', { sku: 'DV-00002', produkt: ['recP1'], nazev: 'B' }),
      ],
      balicky: [
        zaznam('recB1', { sku: 'DV-B0001', nazev: 'Pevný', web: true }, D.balicky.pole),
        zaznam('recB2', { sku: 'DV-B0002', nazev: 'S výběrem' }, D.balicky.pole),
      ],
      polozkyBalicku: [
        zaznam('recI1', { balicek: ['recB1'], varianta: ['recV1'], mnozstvi: 3 }, D.polozkyBalicku.pole),
        zaznam('recI2', { balicek: ['recB1'], varianta: ['recV2'] }, D.polozkyBalicku.pole),
        zaznam('recI3', { balicek: ['recB2'], varianta: ['recV1'], mnozstvi: 1 }, D.polozkyBalicku.pole),
        zaznam('recI4', { balicek: ['recB2'], produkt: ['recP1'], mnozstvi: 2 }, D.polozkyBalicku.pole),
      ],
    };
    const bez = planDilna(data);
    assert.deepEqual(bez.slozene, []);
    assert.deepEqual(bez.balicky.map((b) => [b.sku, b.vyber, b.slozky]), [
      ['DV-B0001', false, [{ kod: 'DV-00001', pocet: 3 }, { kod: 'DV-00002', pocet: 1 }]],
      ['DV-B0002', true, [{ kod: 'DV-00001', pocet: 1 }]],
    ]);
    const s = planDilna(data, { balickyNaVazby: true });
    assert.deepEqual(s.slozene, [{ sku: 'DV-B0001', nazev: 'Pevný', slozky: [{ kod: 'DV-00001', pocet: 3 }, { kod: 'DV-00002', pocet: 1 }] }]);
    assert.ok(s.vynechano.some((v) => v.sku === 'DV-B0002' && /výběrem/.test(v.duvod)));
  });

  test('Toneráček: karta na kód dodavatele, multipack na karty náplní, kupony pryč', () => {
    const plan = planToneracek({
      dodavatele: [zaznam('recD1', { id: '20290' }, T.dodavatele.pole)],
      produkty: [
        produktTon('recA', { sku: 'T0796LM', nazev: 'Epson T0796 LM\nstarší', kodDodavatele: '20094', web: false }, '2023-01-01T00:00:00Z'),
        produktTon('recB', { sku: 'T0806LM', nazev: 'Epson T0806 LM', kodDodavatele: '20094', web: true }, '2024-01-01T00:00:00Z'),
        produktTon('recC', { sku: 'C05142', nazev: 'Epson T3473XL M', kodDodavatele: '', dodavatel: ['recD1'], web: true }),
        produktTon('recE', { sku: 'T99999', nazev: 'Bez kódu', web: false }),
        produktTon('recK', { sku: 'Coupon004', nazev: 'Kupon', web: false }),
      ],
      multipacky: [
        multipack('recM1', { sku: 'MC0527', nazev: 'Multipack', produkty: ['recB', 'recC'] }),
        multipack('recM2', { sku: 'MC0999', nazev: 'S kuponem', produkty: ['recB', 'recK'] }),
        multipack('recM3', { sku: 'MC0998', nazev: 'Prázdný', produkty: [] }),
      ],
    });
    assert.deepEqual(plan.skupiny.map((s) => [s.kod, s.nazev, s.kodDodavatele, s.aktivni, s.skus]), [
      ['T0806LM', 'Epson T0806 LM', '20094', true, ['T0806LM', 'T0796LM']],
      ['C05142', 'Epson T3473XL M', '20290', true, ['C05142']],
      ['T99999', 'Bez kódu', '', false, ['T99999']],
    ], 'viditelný produkt dává kartě kód; kód dodavatele i z odkazu na Dodavatele');
    assert.deepEqual(plan.slozene, [{ sku: 'MC0527', nazev: 'Multipack', slozky: [{ kod: 'T0806LM', pocet: 1 }, { kod: 'C05142', pocet: 1 }] }]);
    assert.deepEqual(plan.vynechano.map((v) => [v.sku, v.duvod]), [
      ['COUPON004', 'kupon, ne zboží'],
      ['MC0999', 'multipack: náplň bez karty'],
      ['MC0998', 'multipack bez náplní'],
    ]);
    assert.deepEqual(plan.inventura, [], 'stav skladu v Airtable je sklad dodavatele');
  });
});

describe('převod proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const R = r.toUpperCase();
  let sql;
  const shopy = [];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    for (const k of ['a', 'b']) {
      const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`sia-${k}-${r}`}, ${`Import ${k} ${r}`}, 'https://sia.example.invalid', TRUE) RETURNING id`;
      shopy.push(s.id);
    }
  });

  after(async () => {
    if (!sql) return;
    const karty = (await sql`SELECT id FROM sklad_polozky WHERE kod LIKE ${`SIA${R}%`}`).map((x) => x.id);
    await sql`DELETE FROM obchod_problemy WHERE shop_id = ANY(${shopy})`;
    await sql`DELETE FROM sklad_vazby WHERE shop_id = ANY(${shopy}) OR sklad_polozka_id = ANY(${karty})`;
    await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${shopy})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${karty})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopy})`;
    await sql.end();
  });

  test('nové karty a vazby, druhé spuštění nic nepřidá, existující karta se převezme', async () => {
    const [A, B] = shopy;
    const K = (x) => `SIA${R}-${x}`;
    // Karta založená dřív ručně (bez kódu dodavatele) pro SKU 2. položky a cizí karta jiného e-shopu.
    await sql`INSERT INTO shop_sklad (shop_id) VALUES (${A}), (${B})`;
    const [rucni] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${K('T2')}, 'Ručně') RETURNING id`;
    const [cizi] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${K('T4')}, 'Cizí') RETURNING id`;
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${B}, ${K('T4')}, ${cizi.id})`;
    await sql`INSERT INTO obchod_problemy (druh, predmet, text, shop_id) VALUES ('neznamy-sku', ${`sku:${A}:${K('T1')}`}, 'neznámé SKU', ${A})`;

    const plan = {
      skupiny: [
        { kod: K('T1'), nazev: 'Toner 1', kodDodavatele: '111', aktivni: true, skus: [K('T1'), K('T1B')], zdroj: 'recT1' },
        { kod: K('T2X'), nazev: 'Toner 2', kodDodavatele: '222', aktivni: true, skus: [K('T2X'), K('T2')], zdroj: 'recT2' },
        { kod: K('T4'), nazev: 'Toner 4', kodDodavatele: '', aktivni: false, skus: [K('T4')], zdroj: 'recT4' },
      ],
      slozene: [{ sku: K('MC1'), nazev: 'Multipack', slozky: [{ kod: K('T1'), pocet: 1 }, { kod: K('T2X'), pocet: 2 }] }],
    };

    const prvni = await sql.begin(async (tx) => {
      const rozdil = await porovnej(tx, A, plan);
      return { rozdil, zapsano: await zapis(tx, A, rozdil, { poznamka: 'Test' }) };
    });
    assert.deepEqual(prvni.rozdil.noveKarty.map((k) => k.kod), [K('T1')]);
    assert.deepEqual(prvni.rozdil.doplnitKod, [{ id: rucni.id, kod: K('T2'), kodDodavatele: '222' }], 'ruční karta se převzala a doplní se jí kód');
    assert.deepEqual(prvni.rozdil.konflikty.map((k) => k.druh), ['karta jiného e-shopu']);
    assert.deepEqual(prvni.zapsano, { karet: 1, doplnenoKodu: 1, vazeb: 6 });

    const vazby = await sql`
      SELECT v.sku, p.kod, v.pocet FROM sklad_vazby v JOIN sklad_polozky p ON p.id = v.sklad_polozka_id
       WHERE v.shop_id = ${A} ORDER BY v.sku, p.kod`;
    assert.deepEqual(vazby.map((v) => [v.sku, v.kod, v.pocet]), [
      [K('MC1'), K('T1'), 1], [K('MC1'), K('T2'), 2],
      [K('T1'), K('T1'), 1], [K('T1B'), K('T1'), 1],
      [K('T2'), K('T2'), 1], [K('T2X'), K('T2'), 1],
    ]);
    const [nova] = await sql`SELECT nazev, kod_dodavatele, aktivni, poznamka FROM sklad_polozky WHERE kod = ${K('T1')}`;
    assert.deepEqual({ ...nova }, { nazev: 'Toner 1', kod_dodavatele: '111', aktivni: true, poznamka: 'Test (recT1)' });
    const [problem] = await sql`SELECT vyresen_at, jak_vyreseno FROM obchod_problemy WHERE shop_id = ${A} AND predmet = ${`sku:${A}:${K('T1')}`}`;
    assert.ok(problem.vyresen_at && problem.jak_vyreseno === 'rucne', 'neznámé SKU je vyřešené');

    // Druhé spuštění: nic nového, jen týž konflikt.
    const druhy = await sql.begin((tx) => porovnej(tx, A, plan));
    assert.deepEqual([druhy.noveKarty.length, druhy.doplnitKod.length, druhy.noveVazby.length, druhy.kartyBezeZmeny, druhy.vazbyBezeZmeny, druhy.slozenychBezeZmeny],
      [0, 0, 0, 2, 4, 1]);
    assert.equal(druhy.konflikty.length, 1);

    // SKU svázané jinak (ručně přidaná vazba na jinou kartu) je konflikt, ne přepis.
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${A}, ${K('T1B')}, ${rucni.id})`;
    const treti = await sql.begin((tx) => porovnej(tx, A, plan));
    assert.deepEqual(treti.konflikty.map((k) => k.druh).sort(), ['karta jiného e-shopu', 'složka v konfliktu', 'víc karet']);
  });
});
