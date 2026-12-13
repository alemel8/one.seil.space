// GET /api/eshop/sortiment (src/routes/eshop-obchod-api.js, src/sortiment.js,
// migrace 075): surové tabulky sortimentu pro weby Dílny a Toneráčku.
// Hlídá:
//
//  - parametry dotazu (tabulka, sku bez ohledu na velikost písmen, id),
//    všechno ostatní 400 neplatna-data s názvem parametru;
//  - e-shop bez sortimentu a s vypnutým API → 404 nepodporovano
//    (bez klíče 401 hlídá test/eshop-obchod-api.test.js pro každou routu);
//  - tvar odpovědi: všechny tabulky schématu i prázdné, záznamy { id, pole }
//    v pořadí z Airtable;
//  - ETag a 304 pro celek i jednu tabulku, výsek podle SKU a ID bez cache;
//  - verze a data jsou z jednoho snímku (REPEATABLE READ).
//
// Serverová část jede proti běžícímu serveru a lokální databázi; zakládá si
// vlastní e-shopy a po sobě je smaže (sortiment jde kaskádou).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/sortiment-api.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { SCHEMATA, MAX_FILTRU, dotazSortimentu, etagSortimentu, sortimentProApi, tabulkaSchematu } from '../src/sortiment.js';
import { planImportu, zapisImport } from '../src/sortiment-import-airtable.js';

const D = SCHEMATA.dilna;
const r = crypto.randomBytes(4).toString('hex');
const rid = (znak, n = 0) => `rec${znak}${String(n).padStart(13, '0')}`;

describe('parametry dotazu', () => {
  test('bez parametrů celý sortiment, tabulka jen ze schématu', () => {
    assert.deepEqual(dotazSortimentu(D, {}), { tabulka: null, sku: [], id: [], bezObjednavky: null, filtr: false });
    assert.equal(dotazSortimentu(D, { tabulka: 'varianty' }).tabulka, 'varianty');
    assert.equal(dotazSortimentu(D, { tabulka: '' }).tabulka, null);
    for (const tabulka of ['tiskarny', 'Varianty', 'varianty ', ['varianty']]) {
      assert.deepEqual(dotazSortimentu(D, { tabulka }), { chyba: 'tabulka' }, String(tabulka));
    }
    assert.equal(dotazSortimentu(SCHEMATA.toneracek, { tabulka: 'tiskarny' }).tabulka, 'tiskarny');
  });

  test('sku: čárkami, velikost písmen a mezery okolo nerozhodují, bez duplicit', () => {
    const d = dotazSortimentu(D, { sku: ' vh-lofoty7817 ,VH-LOFOTY7817,dv-2.5_a' });
    assert.deepEqual(d, { tabulka: null, sku: ['VH-LOFOTY7817', 'DV-2.5_A'], id: [], bezObjednavky: null, filtr: true });
    for (const sku of ['', ',', 'VH 1', 'VH-1;DROP', '-VH', 'Ř-1', 'A'.repeat(41), ['A', 'B']]) {
      assert.deepEqual(dotazSortimentu(D, { sku }), { chyba: 'sku' }, JSON.stringify(sku));
    }
    const mnoho = Array.from({ length: MAX_FILTRU + 1 }, (_, i) => `S${i}`).join(',');
    assert.deepEqual(dotazSortimentu(D, { sku: mnoho }), { chyba: 'sku' }, `nejvýš ${MAX_FILTRU}`);
  });

  test('id: jen tvar rec…, ne spolu se sku', () => {
    assert.deepEqual(dotazSortimentu(D, { id: `${rid('A', 1)},${rid('A', 2)}` }).id, [rid('A', 1), rid('A', 2)]);
    for (const id of ['', 'recKRATKE', rid('A').toLowerCase().replace('rec', 'REC'), `${rid('A')};x`]) {
      assert.deepEqual(dotazSortimentu(D, { id }), { chyba: 'id' }, id);
    }
    assert.deepEqual(dotazSortimentu(D, { sku: 'A', id: rid('A') }), { chyba: 'sku' });
  });

  test('ETag: e-shop, verze, případně tabulka', () => {
    assert.equal(etagSortimentu(7, 12), '"s7-12"');
    assert.equal(etagSortimentu(7, 12, 'varianty'), '"s7-12-varianty"');
  });
});

describe('proti serveru', { skip: PRESKOCIT }, () => {
  let sql;
  const shopy = [];
  const ctx = {};

  async function call(klic, cesta, headers = {}) {
    const res = await fetch(BASE + cesta, { headers: { ...headers, authorization: `Bearer ${klic}` } });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body, headers: res.headers };
  }

  /** E-shop s aktivním klíčem; vrátí { id, klic }. */
  async function zalozEshop(nazev) {
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`test-sort-${nazev}-${r}`}, ${`Test sortiment ${nazev} ${r}`}, 'https://example.invalid', TRUE)
      RETURNING id`;
    shopy.push(shop.id);
    const klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label)
              VALUES (${shop.id}, ${crypto.createHash('sha256').update(klic).digest('hex')}, 'test')`;
    return { id: shop.id, klic };
  }

  /** Záznam REST API Airtable podle klíčů schématu Dílny. */
  function rec(tabulka, id, pole) {
    const t = tabulkaSchematu(D, tabulka);
    const fields = Object.fromEntries(Object.entries(pole).map(([k, v]) => [t.pole.find((p) => p.klic === k).airtable, v]));
    return { id, createdTime: '2026-11-01T08:00:00.000Z', fields };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    ctx.bez = await zalozEshop('bez');
    ctx.vyp = await zalozEshop('vyp');
    await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu) VALUES (${ctx.vyp.id}, 'dilna')`;
    ctx.ton = await zalozEshop('ton');
    await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu, api) VALUES (${ctx.ton.id}, 'toneracek', TRUE)`;

    // Dílna: dva produkty, tři varianty (Airtable je vrací v pořadí V3, V1, V2), balíček.
    ctx.dil = await zalozEshop('dil');
    const data = Object.fromEntries(D.tabulky.map((t) => [t.klic, []]));
    data.produkty = [rec('produkty', rid('P', 1), { nazev: 'Lofoty', zobrazeno: true }), rec('produkty', rid('P', 2), { nazev: 'Drops Alpaca' })];
    data.varianty = [
      rec('varianty', rid('V', 3), { sku: 'DR-ALP-100', produkt: [rid('P', 2)], skladem: 0 }),
      rec('varianty', rid('V', 1), { sku: 'VH-LOFOTY7817', produkt: [rid('P', 1)], skladem: 4, cena: 189 }),
      rec('varianty', rid('V', 2), { sku: 'vh-lofoty7818 ', produkt: [rid('P', 1)], skladem: 2 }),
    ];
    data.balicky = [rec('balicky', rid('B', 1), { nazev: 'Začínáme', sku: 'DV-B1' })];
    await sql.begin((tx) => zapisImport(tx, ctx.dil.id, 'dilna', planImportu(D, data)));
    await sql`UPDATE sortiment_eshopu SET api = TRUE WHERE shop_id = ${ctx.dil.id}`;
  });

  after(async () => {
    if (!sql) return;
    if (shopy.length) await sql`DELETE FROM shops WHERE id = ANY(${shopy})`;
    await sql.end();
  });

  test('e-shop bez sortimentu a s vypnutým API dostane 404 nepodporovano', async () => {
    for (const shop of [ctx.bez, ctx.vyp]) {
      const res = await call(shop.klic, '/api/eshop/sortiment');
      assert.equal(res.status, 404);
      assert.equal(res.body.kod, 'nepodporovano');
    }
  });

  test('celý sortiment: všechny tabulky schématu, záznamy v pořadí z Airtable', async () => {
    const res = await call(ctx.dil.klic, '/api/eshop/sortiment');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.headers.get('content-type'), /^application\/json; charset=utf-8/);
    assert.equal(res.headers.get('cache-control'), 'private, no-cache');
    const s = res.body;
    assert.deepEqual(Object.keys(s), ['verze', 'vygenerovano', 'schema', 'zdroj', 'sklad', 'tabulky']);
    assert.equal(s.sklad, 'zaznamy', 'do přepnutí uložený sklad z Airtable');
    assert.equal(s.verze, 2);
    assert.ok(!Number.isNaN(Date.parse(s.vygenerovano)));
    assert.deepEqual([s.schema, s.zdroj], ['dilna', 'airtable']);
    assert.deepEqual(Object.keys(s.tabulky), D.tabulky.map((t) => t.klic), 'všechny tabulky schématu v jeho pořadí');
    assert.deepEqual(s.tabulky.znacky, []);
    assert.deepEqual(s.tabulky.varianty.map((z) => z.id), [rid('V', 3), rid('V', 1), rid('V', 2)]);
    assert.deepEqual(s.tabulky.varianty[1], { id: rid('V', 1), pole: { sku: 'VH-LOFOTY7817', produkt: [rid('P', 1)], skladem: 4, cena: 189 } });
    assert.equal(res.headers.get('etag'), etagSortimentu(ctx.dil.id, 2));
  });

  test('Toneráček: tabulky jeho schématu, i prázdné', async () => {
    const res = await call(ctx.ton.klic, '/api/eshop/sortiment');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.tabulky, { produkty: [], multipacky: [], tiskarny: [] });
    assert.equal(res.body.schema, 'toneracek');
  });

  test('ETag: shodný If-None-Match dá 304 bez těla, nová verze 200; tabulka má vlastní ETag', async () => {
    const prvni = await call(ctx.dil.klic, '/api/eshop/sortiment');
    const etag = prvni.headers.get('etag');
    const znovu = await call(ctx.dil.klic, '/api/eshop/sortiment', { 'if-none-match': etag });
    assert.equal(znovu.status, 304);
    assert.equal(znovu.body, '');
    assert.equal(znovu.headers.get('etag'), etag);

    const tabulka = await call(ctx.dil.klic, '/api/eshop/sortiment?tabulka=varianty', { 'if-none-match': etag });
    assert.equal(tabulka.status, 200, 'ETag celku neplatí pro jednu tabulku');
    assert.deepEqual(Object.keys(tabulka.body.tabulky), ['varianty']);
    assert.equal(tabulka.body.tabulky.varianty.length, 3);
    const etagTabulky = tabulka.headers.get('etag');
    assert.equal(etagTabulky, etagSortimentu(ctx.dil.id, prvni.body.verze, 'varianty'));
    assert.equal((await call(ctx.dil.klic, '/api/eshop/sortiment?tabulka=varianty', { 'if-none-match': etagTabulky })).status, 304);

    await sql`UPDATE sortiment_eshopu SET verze = verze + 1 WHERE shop_id = ${ctx.dil.id}`;
    const nova = await call(ctx.dil.klic, '/api/eshop/sortiment', { 'if-none-match': etag });
    assert.equal(nova.status, 200);
    assert.equal(nova.body.verze, prvni.body.verze + 1);
    assert.notEqual(nova.headers.get('etag'), etag);
  });

  test('výsek podle SKU a ID: bez cache a bez ETagu, SKU bez ohledu na velikost písmen a mezery', async () => {
    const podleSku = await call(ctx.dil.klic, `/api/eshop/sortiment?sku=${encodeURIComponent('vh-lofoty7817, VH-LOFOTY7818,dv-b1,NENI-1')}`);
    assert.equal(podleSku.status, 200, JSON.stringify(podleSku.body));
    assert.equal(podleSku.headers.get('cache-control'), 'no-store');
    assert.equal(podleSku.headers.get('etag'), null);
    assert.deepEqual(podleSku.body.tabulky.varianty.map((z) => z.id), [rid('V', 1), rid('V', 2)], 'SKU uložené s mezerou a malými písmeny se najde');
    assert.deepEqual(podleSku.body.tabulky.balicky.map((z) => z.id), [rid('B', 1)]);
    assert.deepEqual(podleSku.body.tabulky.produkty, [], 'produkty SKU nemají');

    const jenVarianty = await call(ctx.dil.klic, '/api/eshop/sortiment?tabulka=varianty&sku=DV-B1');
    assert.deepEqual(jenVarianty.body.tabulky, { varianty: [] });

    const podleId = await call(ctx.dil.klic, `/api/eshop/sortiment?id=${rid('P', 2)},${rid('V', 3)},${rid('X', 9)}`);
    assert.equal(podleId.status, 200);
    assert.equal(podleId.headers.get('cache-control'), 'no-store');
    assert.deepEqual(podleId.body.tabulky.produkty, [{ id: rid('P', 2), pole: { nazev: 'Drops Alpaca' } }]);
    assert.deepEqual(podleId.body.tabulky.varianty.map((z) => z.id), [rid('V', 3)]);
  });

  test('neplatné parametry: 400 neplatna-data s názvem parametru', async () => {
    for (const [dotaz, pole] of [
      ['tabulka=tiskarny', 'tabulka'], ['sku=', 'sku'], ['sku=A%20B', 'sku'], ['sku=A&sku=B', 'sku'],
      ['id=recKRATKE', 'id'], [`sku=A&id=${rid('A')}`, 'sku'],
    ]) {
      const res = await call(ctx.dil.klic, `/api/eshop/sortiment?${dotaz}`);
      assert.equal(res.status, 400, dotaz);
      assert.deepEqual([res.body.kod, res.body.pole], ['neplatna-data', pole], dotaz);
    }
  });

  test('verze a data jsou z jednoho snímku: změna commitnutá během sestavení se neprojeví', async () => {
    const [{ verze }] = await sql`SELECT verze FROM sortiment_eshopu WHERE shop_id = ${ctx.dil.id}`;
    const pred = Number(verze);
    const druhe = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    const zmen = (skladem, o) => druhe.begin(async (t) => {
      await t`UPDATE sortiment_zaznamy SET pole = jsonb_set(pole, '{skladem}', ${skladem}::text::jsonb) WHERE shop_id = ${ctx.dil.id} AND id = ${rid('V', 1)}`;
      await t`UPDATE sortiment_eshopu SET verze = verze + ${o} WHERE shop_id = ${ctx.dil.id}`;
    });
    try {
      // Obal sql: po načtení nastavení (snímek je vzatý) jiné spojení změní sklad a verzi.
      // Fragmenty dotazu se nesmí spustit samy, proto se vrací původní dotaz.
      const obal = {
        begin: (rezim, telo) => sql.begin(rezim, (tx) => telo((casti, ...hodnoty) => {
          const dotaz = tx(casti, ...hodnoty);
          return /^\s*SELECT schema_webu/.test(casti[0]) ? dotaz.then(async (v) => { await zmen(7, 1); return v; }) : dotaz;
        })),
      };
      const behem = JSON.parse((await sortimentProApi(obal, ctx.dil.id, dotazSortimentu(D, {}))).text);
      assert.equal(behem.verze, pred, 'stará verze');
      assert.equal(behem.tabulky.varianty.find((z) => z.id === rid('V', 1)).pole.skladem, 4, 'stará data ke staré verzi');
      const potom = JSON.parse((await sortimentProApi(sql, ctx.dil.id, dotazSortimentu(D, {}))).text);
      assert.equal(potom.verze, pred + 1);
      assert.equal(potom.tabulky.varianty.find((z) => z.id === rid('V', 1)).pole.skladem, 7);
    } finally {
      await zmen(4, 0);
      await druhe.end();
    }
  });
});
