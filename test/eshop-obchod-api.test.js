// API katalogu a skladu pro e-shopy (src/routes/eshop-obchod-api.js,
// migrace 070 a 071). Hlídá:
//
//  - každá routa pluginu bez klíče, s neplatným a se zrušeným klíčem → 401
//    (seznam rout bere z onRoute, takže nová routa se otestuje sama);
//  - klíč Toneráčku na /api/eshop neplatí;
//  - e-shop bez katalogu nebo s vypnutým katalogem → 404 `nepodporovano`
//    (Dílna, Toneráček);
//  - GET /api/eshop/katalog: jen zveřejněné, tvar JSON, ETag a 304;
//  - verze a data katalogu jsou z jednoho snímku (REPEATABLE READ).
//
// Serverová část jede proti běžícímu serveru a lokální databázi; zakládá si
// vlastní e-shopy a po sobě je smaže (katalog jde kaskádou).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   TONERACEK_API_KEY=<tentýž jako u serveru> node --test test/eshop-obchod-api.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import Fastify from 'fastify';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { katalogProApi, etagKatalogu } from '../src/katalog.js';

const TONERACEK_KEY = process.env.TONERACEK_API_KEY || '';
const r = crypto.randomBytes(4).toString('hex');

/** Routy pluginu obchodu, jak je Fastify zaregistruje (bez HEAD, které přidá sám). */
async function routyPluginu() {
  const { default: plugin } = await import('../src/routes/eshop-obchod-api.js');
  const app = Fastify({ logger: false });
  const routy = [];
  app.addHook('onRoute', (o) => {
    for (const metoda of [].concat(o.method)) if (metoda !== 'HEAD') routy.push({ metoda, url: o.url });
  });
  await app.register(plugin);
  await app.ready();
  return { app, routy };
}

const sCestou = (url) => url.replace(/:(\w+)/g, (_, jmeno) => (jmeno === 'nazev' ? `${'0'.repeat(32)}-800.webp` : 'x'));

test('každá routa pluginu bez klíče vrátí 401 a nečte tělo', { skip: !process.env.DATABASE_URL && 'bez DATABASE_URL' }, async () => {
  const { app, routy } = await routyPluginu();
  try {
    assert.ok(routy.length >= 1, 'plugin nemá routy');
    for (const { metoda, url } of routy) {
      assert.match(url, /^\/api\/eshop\//, `routa pluginu mimo /api/eshop: ${url}`);
      const res = await app.inject({ method: metoda, url: sCestou(url), headers: { 'content-type': 'application/json' }, payload: metoda === 'GET' ? undefined : '{nevalidni' });
      assert.equal(res.statusCode, 401, `${metoda} ${url}`);
      assert.deepEqual(res.json(), { error: 'Unauthorized' });
    }
  } finally {
    await app.close();
  }
});

describe('proti serveru', { skip: PRESKOCIT }, () => {
  let sql;
  const uklid = { shops: [] };
  const ctx = {};

  async function call(klic, cesta, headers = {}) {
    const h = { ...headers };
    if (klic !== null) h.authorization = `Bearer ${klic}`;
    const res = await fetch(BASE + cesta, { headers: h });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body, headers: res.headers };
  }

  /** E-shop s aktivním klíčem; vrátí { id, klic }. */
  async function zalozEshop(nazev) {
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`test-${nazev}-${r}`}, ${`Test ${nazev} ${r}`}, 'https://example.invalid', TRUE)
      RETURNING id`;
    uklid.shops.push(shop.id);
    const klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label)
              VALUES (${shop.id}, ${crypto.createHash('sha256').update(klic).digest('hex')}, 'test')`;
    return { id: shop.id, klic };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    ctx.bez = await zalozEshop('bez');
    ctx.vyp = await zalozEshop('vyp');
    await sql`INSERT INTO shop_katalog (shop_id) VALUES (${ctx.vyp.id})`;

    // Osami: dvě kolekce (jedna skrytá), produkty zveřejněné, koncept, ve skryté kolekci a bez kolekce.
    ctx.osa = await zalozEshop('osa');
    const shop = ctx.osa.id;
    await sql`INSERT INTO shop_katalog (shop_id, aktivni, aktivni_od) VALUES (${shop}, TRUE, NOW())`;
    const [nature] = await sql`INSERT INTO katalog_kolekce (shop_id, slug, nazev, popis, poradi) VALUES (${shop}, 'nature', 'Nature', 'Dřevěné rukojeti', 1) RETURNING id`;
    const [skryta] = await sql`INSERT INTO katalog_kolekce (shop_id, slug, nazev, poradi, zverejneno) VALUES (${shop}, 'skryta', 'Skrytá', 2, FALSE) RETURNING id`;
    const produkt = async (sku, slug, sloupce) => (await sql`
      INSERT INTO katalog_produkty ${sql({ shop_id: shop, sku, slug, nazev: slug, ...sloupce })} RETURNING id`)[0].id;
    const zverejneny = { zverejneno: true, poprve_zverejneno_at: new Date() };
    ctx.aka = await produkt('OS-AKA', 'aka', { kolekce_id: nature.id, cena: 12990, kratky_popis: '5 nožů', popis: 'Odstavec 1\n\nOdstavec 2', poradi: 2, nazev: 'Aka', ...zverejneny });
    ctx.shiro = await produkt('OS-SHIRO', 'shiro', { kolekce_id: nature.id, cena: 11990, poradi: 1, ...zverejneny });
    await produkt('OS-KONCEPT', 'koncept', { kolekce_id: nature.id, cena: 9990 });
    await produkt('OS-SKRYTA', 'skryta', { kolekce_id: skryta.id, cena: 9990, ...zverejneny });
    await produkt('OS-SOLO', 'solo', { cena: 4990, ...zverejneny });
    await sql`INSERT INTO katalog_parametry (produkt_id, poradi, nazev, hodnota) VALUES (${ctx.aka}, 2, 'Rukojeť', 'Ořech'), (${ctx.aka}, 1, 'Tvrdost HRC', '60±2')`;
    await sql`INSERT INTO katalog_obsah (produkt_id, poradi, nazev, delka_cm, pocet) VALUES (${ctx.aka}, 1, 'Gyuto', 21, 1), (${ctx.aka}, 2, 'Petty', 13.5, 2)`;
    const [f] = await sql`
      INSERT INTO katalog_fotky (produkt_id, druh, popisek, zdroj_sha256, master, sirka, vyska)
      VALUES (${ctx.aka}, 'sada', 'Sada Aka', ${'a'.repeat(64)}, ${`${'b'.repeat(32)}.jpg`}, 2400, 1600) RETURNING id`;
    ctx.fotka = f.id;
    await sql`INSERT INTO katalog_fotky_soubory (fotka_id, nazev, sirka, vyska, typ, bajtu) VALUES
      (${f.id}, ${`${'c'.repeat(32)}-1200.jpg`}, 1200, 800, 'image/jpeg', 160233),
      (${f.id}, ${`${'d'.repeat(32)}-400.webp`}, 400, 267, 'image/webp', 18234)`;
    // Sklad vede jen Aka (vazba na kartu); vestSkladem ostatních je false.
    await sql`INSERT INTO shop_sklad (shop_id) VALUES (${shop})`;
    const [karta] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`OS-AKA-${r}`.toUpperCase()}, 'Aka') RETURNING id`;
    ctx.karta = karta.id;
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${shop}, 'OS-AKA', ${karta.id})`;
    // Zrušený klíč téhož e-shopu.
    ctx.zruseny = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label, active)
              VALUES (${shop}, ${crypto.createHash('sha256').update(ctx.zruseny).digest('hex')}, 'zrušený', FALSE)`;
  });

  after(async () => {
    if (!sql) return;
    if (uklid.shops.length) {
      await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    }
    if (ctx.karta) await sql`DELETE FROM sklad_polozky WHERE id = ${ctx.karta}`;
    await sql.end();
  });

  test('každá routa pluginu s neplatným a se zrušeným klíčem vrátí 401', async () => {
    const { app, routy } = await routyPluginu();
    await app.close();
    for (const { metoda, url } of routy) {
      for (const authorization of [`Bearer ${'0'.repeat(64)}`, `Bearer ${ctx.zruseny}`, ctx.osa.klic]) {
        const res = await fetch(BASE + sCestou(url), {
          method: metoda, headers: { authorization, 'content-type': 'application/json' }, body: metoda === 'GET' ? undefined : '{}',
        });
        assert.equal(res.status, 401, `${metoda} ${url} s ${authorization.slice(0, 12)}…`);
      }
    }
  });

  test('klíč Toneráčku na /api/eshop/katalog neplatí', { skip: !TONERACEK_KEY && 'chybí TONERACEK_API_KEY' }, async () => {
    const res = await call(TONERACEK_KEY, '/api/eshop/katalog');
    assert.equal(res.status, 401);
  });

  test('e-shop bez katalogu a s vypnutým katalogem dostane 404 nepodporovano', async () => {
    for (const shop of [ctx.bez, ctx.vyp]) {
      const res = await call(shop.klic, '/api/eshop/katalog');
      assert.equal(res.status, 404);
      assert.equal(res.body.kod, 'nepodporovano');
    }
  });

  test('katalog: jen zveřejněné produkty ve zveřejněných kolekcích, tvar odpovědi', async () => {
    const res = await call(ctx.osa.klic, '/api/eshop/katalog');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers.get('cache-control'), 'private, no-cache');
    const k = res.body;
    assert.equal(typeof k.verze, 'number');
    assert.ok(!Number.isNaN(Date.parse(k.vygenerovano)));
    assert.deepEqual(k.kolekce, [{ slug: 'nature', nazev: 'Nature', popis: 'Dřevěné rukojeti', poradi: 1 }]);
    assert.deepEqual(k.produkty.map((p) => p.sku), ['OS-SHIRO', 'OS-AKA', 'OS-SOLO'], 'pořadí: kolekce, pořadí produktu; bez konceptu a skryté kolekce');
    const aka = k.produkty.find((p) => p.sku === 'OS-AKA');
    assert.deepEqual(aka, {
      sku: 'OS-AKA', slug: 'aka', nazev: 'Aka', kolekce: 'nature', kratkyPopis: '5 nožů', popis: 'Odstavec 1\n\nOdstavec 2',
      cena: 12990, mena: 'CZK', dph: 21, maxKusu: 3, maxKusuObjednavky: 5, vestSkladem: true, poradi: 2,
      parametry: [{ nazev: 'Tvrdost HRC', hodnota: '60±2' }, { nazev: 'Rukojeť', hodnota: 'Ořech' }],
      obsah: [{ nazev: 'Gyuto', delkaCm: 21, pocet: 1 }, { nazev: 'Petty', delkaCm: 13.5, pocet: 2 }],
      fotky: [{
        id: ctx.fotka, druh: 'sada', popisek: 'Sada Aka', sirka: 2400, vyska: 1600,
        soubory: [
          { nazev: `${'d'.repeat(32)}-400.webp`, sirka: 400, vyska: 267, typ: 'image/webp', bajtu: 18234 },
          { nazev: `${'c'.repeat(32)}-1200.jpg`, sirka: 1200, vyska: 800, typ: 'image/jpeg', bajtu: 160233 },
        ],
      }],
    });
    const solo = k.produkty.find((p) => p.sku === 'OS-SOLO');
    assert.equal(solo.kolekce, null);
    assert.equal(solo.vestSkladem, false);
    assert.deepEqual([solo.parametry, solo.obsah, solo.fotky], [[], [], []]);
  });

  test('ETag: shodný If-None-Match dá 304 bez těla, nová verze 200', async () => {
    const prvni = await call(ctx.osa.klic, '/api/eshop/katalog');
    const etag = prvni.headers.get('etag');
    assert.equal(etag, etagKatalogu(ctx.osa.id, prvni.body.verze));
    const znovu = await call(ctx.osa.klic, '/api/eshop/katalog', { 'if-none-match': etag });
    assert.equal(znovu.status, 304);
    assert.equal(znovu.body, '');
    assert.equal(znovu.headers.get('etag'), etag);
    const slabe = await call(ctx.osa.klic, '/api/eshop/katalog', { 'if-none-match': `"jiny", W/${etag}` });
    assert.equal(slabe.status, 304, 'seznam i slabá podoba');

    await sql`UPDATE shop_katalog SET verze = verze + 1 WHERE shop_id = ${ctx.osa.id}`;
    const nova = await call(ctx.osa.klic, '/api/eshop/katalog', { 'if-none-match': etag });
    assert.equal(nova.status, 200);
    assert.equal(nova.body.verze, prvni.body.verze + 1);
    assert.notEqual(nova.headers.get('etag'), etag);
  });

  test('verze a data jsou z jednoho snímku: změna commitnutá během sestavení se neprojeví', async () => {
    const [{ verze: pred }] = await sql`SELECT verze FROM shop_katalog WHERE shop_id = ${ctx.osa.id}`;
    const druhe = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    try {
      // Obal sql: po dotazu na shop_katalog (snímek už je vzatý) jiné spojení změní cenu a verzi.
      const obal = {
        begin: (rezim, telo) => sql.begin(rezim, (tx) => {
          let dotazu = 0;
          const tx2 = async (casti, ...hodnoty) => {
            const vysledek = await tx(casti, ...hodnoty);
            if (++dotazu === 4) {
              await druhe.begin(async (t) => {
                await t`UPDATE katalog_produkty SET cena = 13990 WHERE id = ${ctx.aka}`;
                await t`UPDATE shop_katalog SET verze = verze + 1 WHERE shop_id = ${ctx.osa.id}`;
              });
            }
            return vysledek;
          };
          return telo(tx2);
        }),
      };
      const behem = await katalogProApi(obal, ctx.osa.id);
      assert.equal(behem.verze, Number(pred), 'stará verze');
      assert.equal(behem.produkty.find((p) => p.sku === 'OS-AKA').cena, 12990, 'stará cena ke staré verzi');
      const potom = await katalogProApi(sql, ctx.osa.id);
      assert.equal(potom.verze, Number(pred) + 1);
      assert.equal(potom.produkty.find((p) => p.sku === 'OS-AKA').cena, 13990);
    } finally {
      await sql`UPDATE katalog_produkty SET cena = 12990 WHERE id = ${ctx.aka}`;
      await druhe.end();
    }
  });
});
