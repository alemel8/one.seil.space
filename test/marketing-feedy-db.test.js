// Kontrola produktových feedů (src/marketing/feedy.js) proti testovací
// databázi. Feedy servíruje lokální HTTP server v tomhle procesu, Merchant
// Center je podstrčená funkce – nic nejde ven.
//
// Hlídá: ruční běh stáhne zapnuté feedy, uloží snímek s nálezy, doplní
// prodávané zboží a stav z Merchant Center a zapíše čísla k feedu;
// nepovedený feed (404, blokace Cloudflarem, poškozené XML) nechá předchozí
// snímek a běh skončí chybou s trvalostí podle druhu; pokles položek,
// staré generování a nové zamítnuté položky pošlou upozornění jednou za
// den; automat běží až po šesté, jednou za den a po trvalé chybě hlásí;
// rozběhnutá kontrola druhou odmítne; nastavení hlídá adresu.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/marketing-feedy-db.test.js

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import { prazskyCas } from '../src/prazsky-cas.js';

const DATABASE_URL = process.env.DATABASE_URL || '';
const r = crypto.randomBytes(4).toString('hex');
const log = { info() {}, warn() {}, error() {}, debug() {} };
const bezCekani = async () => {};

// feedy.js (přes alerty.js a healthcheck-worker.js) otevírá databázi při importu.
let F, UDALOST_FEED;
let sql;
let server;
let adresa;
const ctx = {};

/** Co server vrací na které cestě: { status, telo, hlavicky }. */
const odpovedi = new Map();

const rss = (polozky) => `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel><title>Test</title>
${polozky.map(p => `<item><g:id>${p.sku}</g:id><g:title>${p.nazev ?? `Produkt ${p.sku}`}</g:title><g:description>Popis</g:description>
<g:link>https://e.invalid/${p.sku}</g:link><g:image_link>${p.obrazek ?? `https://e.invalid/${p.sku}.jpg`}</g:image_link>
<g:availability>in_stock</g:availability><g:price>${p.cena ?? 100}.00 CZK</g:price><g:identifier_exists>no</g:identifier_exists>
<g:product_type>Tonery &gt; HP</g:product_type></item>`).join('\n')}
</channel></rss>`;

const shopXml = (polozky) => `<?xml version="1.0" encoding="utf-8"?><SHOP>
${polozky.map(p => `<SHOPITEM><ITEM_ID>${p.sku}</ITEM_ID><PRODUCTNAME>Produkt ${p.sku}</PRODUCTNAME><DESCRIPTION>Popis</DESCRIPTION>
<URL>https://e.invalid/${p.sku}</URL><IMGURL>https://e.invalid/${p.sku}.jpg</IMGURL><PRICE_VAT>${p.cena ?? 100}</PRICE_VAT><DELIVERY_DATE>0</DELIVERY_DATE></SHOPITEM>`).join('\n')}
</SHOP>`;

const skus = (n, od = 1) => Array.from({ length: n }, (_, i) => ({ sku: `T${String(od + i).padStart(3, '0')}` }));

function nastav(cesta, telo, { status = 200, hlavicky = {} } = {}) {
  odpovedi.set(cesta, { status, telo, hlavicky: { 'content-type': 'application/xml; charset=utf-8', ...hlavicky } });
}

/** Falešný googleJson: products.list Merchant Center po stránkách. */
function falesnyMerchant(produkty, { chyba = null } = {}) {
  const volani = [];
  const impl = async (url, { params } = {}) => {
    volani.push({ url, params });
    if (chyba) throw chyba;
    if (!params?.pageToken) return { products: produkty.slice(0, 2), nextPageToken: produkty.length > 2 ? 'dalsi' : undefined };
    return { products: produkty.slice(2) };
  };
  impl.volani = volani;
  return impl;
}

/** Ráno po šesté pražského času dnešního dne (automat běží až od HODINA_KONTROLY). */
function dnesV(hodina) {
  const dnes = prazskyCas().datum;
  // Praha je UTC+1 v zimě, UTC+2 v létě – stačí najít okamžik se správnou pražskou hodinou.
  for (const posun of [1, 2]) {
    const d = new Date(`${dnes}T${String(hodina - posun).padStart(2, '0')}:30:00Z`);
    if (prazskyCas(d).hodina === hodina && prazskyCas(d).datum === dnes) return d;
  }
  throw new Error('nelze sestavit čas');
}

describe('kontrola feedů proti databázi', { skip: !DATABASE_URL && 'bez DATABASE_URL' }, () => {
  before(async () => {
    const host = new URL(DATABASE_URL).hostname;
    assert.ok(['127.0.0.1', 'localhost'].includes(host), 'jen lokální databáze');
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON ||= '{"test":true}';
    sql = postgres(DATABASE_URL, { max: 3, onnotice: () => {} });
    F = await import('../src/marketing/feedy.js');
    ({ UDALOST_FEED } = await import('../src/marketing/alerty.js'));

    server = http.createServer((req, res) => {
      const o = odpovedi.get(req.url.split('?')[0]);
      if (!o) { res.writeHead(404); res.end('nenalezeno'); return; }
      res.writeHead(o.status, o.hlavicky);
      res.end(o.telo);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    adresa = `http://127.0.0.1:${server.address().port}`;

    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`feedy-${r}@example.invalid`}, 'x', 'Test', 'Feedy', TRUE) RETURNING id`;
    ctx.userId = u.id;
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-feedy-${r}`}, ${`Feedy test ${r}`}, ${`${adresa}/`}, TRUE, 'Test', 'noreply@example.invalid')
      RETURNING id, slug, name, url`;
    ctx.shop = shop;
  });

  after(async () => {
    if (!sql) return;
    if (ctx.shop) {
      await sql`DELETE FROM notification_log WHERE event_type = ${UDALOST_FEED} AND SPLIT_PART(event_key, ':', 1) IN (
        SELECT id::text FROM marketing_feedy WHERE shop_id = ${ctx.shop.id})`;
      await sql`DELETE FROM shop_order_items WHERE order_id IN (SELECT id FROM shop_orders WHERE shop_id = ${ctx.shop.id})`;
      await sql`DELETE FROM shop_orders WHERE shop_id = ${ctx.shop.id}`;
      await sql`DELETE FROM marketing_sources WHERE shop_id = ${ctx.shop.id}`;
      await sql`DELETE FROM shops WHERE id = ${ctx.shop.id}`;
    }
    if (ctx.userId) await sql`DELETE FROM users WHERE id = ${ctx.userId}`;
    await new Promise(resolve => server?.close(resolve));
    await sql.end();
  });

  beforeEach(async () => {
    odpovedi.clear();
    await sql`DELETE FROM marketing_feed_behy WHERE shop_id = ${ctx.shop.id}`;
  });

  const upozorneni = async (druh) => sql`
    SELECT event_key, message FROM notification_log
    WHERE event_type = ${UDALOST_FEED} AND SPLIT_PART(event_key, ':', 3) = ${druh}
      AND SPLIT_PART(event_key, ':', 1) IN (SELECT id::text FROM marketing_feedy WHERE shop_id = ${ctx.shop.id})`;

  test('nastavení: adresa podle konvence, vlastní adresa, odmítnutí nesmyslu', async () => {
    const g = await F.ulozFeed(sql, { shopId: ctx.shop.id, kanal: 'google', active: '1', url: '' });
    assert.equal(g.active, true);
    assert.equal(F.adresaFeedu(g, ctx.shop), `${adresa}/api/feed/google`, 'lomítko na konci adresy e-shopu nevadí');
    const vlastni = await F.ulozFeed(sql, { shopId: ctx.shop.id, kanal: 'zbozi', active: '', url: ' https://jinde.invalid/zbozi.xml ' });
    assert.equal(vlastni.active, false);
    assert.equal(F.adresaFeedu(vlastni, ctx.shop), 'https://jinde.invalid/zbozi.xml');
    for (const spatna of ['ftp://x.invalid/feed', 'nesmysl', 'https://jmeno:heslo@x.invalid/f', `https://x.invalid/${'a'.repeat(600)}`]) {
      await assert.rejects(F.ulozFeed(sql, { shopId: ctx.shop.id, kanal: 'heureka', active: '1', url: spatna }), (e) => e.kod === 'feed-url', spatna);
    }
    await assert.rejects(F.ulozFeed(sql, { shopId: ctx.shop.id, kanal: 'tiktok', active: '1', url: '' }), (e) => e.kod === 'feed-kanal');
    const vsechny = await F.nactiFeedy(sql, ctx.shop);
    assert.deepEqual(vsechny.map(f => f.kanal), ['google', 'meta', 'heureka', 'zbozi']);
    assert.equal(vsechny.find(f => f.kanal === 'meta').feed, null);
    await sql`DELETE FROM marketing_feedy WHERE shop_id = ${ctx.shop.id}`;
  });

  test('ruční běh: snímek s nálezy, prodávané zboží, Merchant Center a čísla u feedu', async () => {
    await F.ulozFeed(sql, { shopId: ctx.shop.id, kanal: 'google', active: '1', url: '' });
    await F.ulozFeed(sql, { shopId: ctx.shop.id, kanal: 'heureka', active: '1', url: '' });
    await F.ulozFeed(sql, { shopId: ctx.shop.id, kanal: 'meta', active: '', url: '' });  // vypnutý se nestahuje
    await sql`INSERT INTO marketing_sources (shop_id, platform, active, external_id) VALUES (${ctx.shop.id}, 'merchant', TRUE, '123-456')`;
    nastav('/api/feed/google', rss([...skus(20), { sku: 'BEZOBR', obrazek: '' }]), { hlavicky: { 'x-feed-age': '620' } });
    nastav('/api/feed/heureka', shopXml([...skus(20).map(p => (p.sku === 'T001' ? { ...p, cena: 90 } : p))]));
    // Objednávka s položkou, která ve feedech není, a pseudo-položkou dopravy.
    const orderId = `o${r}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, total_price, email) VALUES (${orderId}, ${ctx.shop.id}, ${`N${r}`}, 'Přijata', 500, 'z@example.invalid')`;
    await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES
      (${orderId}, 'ZMIZELY', 'Zmizelý toner', 2, 200), (${orderId}, 'DOPRAVA', 'Doprava', 1, 79), (${orderId}, 'T002', 'Toner 2', 1, 100)`;

    const merchant = falesnyMerchant([
      { offerId: 't003', productStatus: { destinationStatuses: [{ disapprovedCountries: ['CZ'] }], itemLevelIssues: [{ severity: 'DISAPPROVED', description: 'Chybí GTIN', attribute: 'gtin' }] } },
      { offerId: 'T004', productStatus: {} },
      { offerId: 'T005', productStatus: { itemLevelIssues: [{ severity: 'DEMOTED', description: 'Malý obrázek' }] } },
    ]);
    const beh = await F.spustKontroluRucne({ sql, log, shop: ctx.shop, userId: ctx.userId, googleJsonImpl: merchant, sleep: bezCekani });
    assert.equal(beh.status, 'hotovo', beh.error);
    assert.equal(beh.kind, 'rucni');
    assert.equal(merchant.volani.length, 2, 'dvě stránky products.list');
    assert.match(merchant.volani[0].url, /\/products\/v1\/accounts\/123456\/products$/);

    const feedy = await sql`SELECT * FROM marketing_feedy WHERE shop_id = ${ctx.shop.id} ORDER BY kanal`;
    const g = feedy.find(f => f.kanal === 'google');
    assert.equal(g.polozek, 21);
    assert.equal(g.stari_s, 620);
    assert.equal(g.last_error, '');
    assert.ok(g.last_ok_at && g.velikost > 0);
    assert.equal(g.merchant_zamitnuto, 1);
    assert.equal(g.merchant_omezeno, 1);
    assert.equal(g.chyb, 2, 'bez obrázku + zamítnuto');
    assert.equal(feedy.find(f => f.kanal === 'meta').last_run_at, null, 'vypnutý feed se nestahuje');

    const polozky = await sql`SELECT kanal, sku, ve_feedu, problemy, zavaznost, detail, merchant_stav, kategorie, cena::float8 AS cena FROM marketing_feed_polozky WHERE shop_id = ${ctx.shop.id}`;
    const najdi = (kanal, sku) => polozky.find(p => p.kanal === kanal && p.sku === sku);
    assert.deepEqual(najdi('google', 'BEZOBR').problemy, ['bez_obrazku']);
    assert.deepEqual(najdi('google', 'T003').problemy, ['merchant_zamitnuto']);
    assert.equal(najdi('google', 'T003').merchant_stav, 'zamitnuto');
    assert.equal(najdi('google', 'T001').kategorie, 'Tonery > HP');
    assert.deepEqual(najdi('heureka', 'T001').problemy, ['cena_rozdil']);
    assert.deepEqual(najdi('heureka', 'T001').detail, { referencniCena: 100, referencniKanal: 'google' });
    assert.equal(najdi('heureka', 'T001').cena, 90);
    const zmizely = najdi('google', 'ZMIZELY');
    assert.equal(zmizely.ve_feedu, false);
    assert.deepEqual(zmizely.problemy, ['chybi']);
    assert.equal(zmizely.detail.prodano.kusu, 2);
    assert.equal(polozky.some(p => p.sku === 'DOPRAVA'), false);
    assert.equal(najdi('google', 'T002').detail.prodano.objednavek, 1);

    const [b] = await sql`SELECT souhrn FROM marketing_feed_behy WHERE id = ${beh.id}`;
    assert.equal(b.souhrn.kanaly.google.polozek, 21);
    assert.equal(b.souhrn.kanaly.heureka.stav, 'ok');
    assert.equal(b.souhrn.merchant.polozek, 3);

    // Výpis pro stránku: filtr, počty nálezů.
    const pocty = await F.poctyNalezu(sql, ctx.shop.id);
    assert.equal(pocty.chybi, 2, 'chybí v obou zapnutých feedech');
    assert.equal(await F.pocetPolozek(sql, { shopId: ctx.shop.id, zavaznost: 2 }), 2);
    assert.equal(await F.pocetPolozek(sql, { shopId: ctx.shop.id, kanal: 'heureka', zavaznost: 1 }), 2, 'cena + zmizelý');
    assert.equal(await F.pocetPolozek(sql, { shopId: ctx.shop.id, nalez: 'cena_rozdil', zavaznost: 0 }), 1);
    assert.equal(await F.pocetPolozek(sql, { shopId: ctx.shop.id, zavaznost: 0, hledat: 'zmizel' }), 2);
    assert.equal(await F.pocetPolozek(sql, { shopId: ctx.shop.id, zavaznost: 0, hledat: '100%' }), 0, 'zástupné znaky se escapují');
    const prvni = await F.polozkyFeedu(sql, { shopId: ctx.shop.id, zavaznost: 1 }, { limit: 1 });
    assert.equal(prvni[0].zavaznost, 2, 'nejzávažnější první');
    assert.equal((await upozorneni('pokles')).length, 0, 'první stažení nemá s čím srovnat');
  });

  test('druhý běh: pokles položek, staré generování a přibylé zamítnuté pošlou upozornění jednou', async () => {
    nastav('/api/feed/google', rss(skus(10)), { hlavicky: { 'x-feed-age': String(30 * 3600) } });
    nastav('/api/feed/heureka', shopXml(skus(20)));
    const zamitnute = skus(8).map(p => ({ offerId: p.sku, productStatus: { destinationStatuses: [{ disapprovedCountries: ['CZ'] }] } }));
    const beh = await F.spustKontroluRucne({ sql, log, shop: ctx.shop, googleJsonImpl: falesnyMerchant(zamitnute), sleep: bezCekani });
    assert.equal(beh.status, 'hotovo');
    assert.equal((await upozorneni('pokles')).length, 1);
    assert.match((await upozorneni('pokles'))[0].message, /10 položek, při minulé kontrole 21/);
    assert.equal((await upozorneni('stary')).length, 1);
    assert.equal((await upozorneni('zamitnute')).length, 1);
    // Další běh téhož dne už stejné upozornění nepošle.
    nastav('/api/feed/google', rss(skus(5)), { hlavicky: { 'x-feed-age': String(30 * 3600) } });
    await F.spustKontroluRucne({ sql, log, shop: ctx.shop, googleJsonImpl: falesnyMerchant(zamitnute), sleep: bezCekani });
    assert.equal((await upozorneni('pokles')).length, 1);
  });

  test('nepovedené feedy: 404 trvalá, Cloudflare trvalá, poškozené XML přechodná; snímek zůstane', async () => {
    const pred = await sql`SELECT COUNT(*)::int AS n FROM marketing_feed_polozky p JOIN marketing_feedy f ON f.id = p.feed_id WHERE f.shop_id = ${ctx.shop.id} AND f.kanal = 'heureka'`;
    nastav('/api/feed/google', rss(skus(5)));
    // heureka bez odpovědi = 404
    const beh = await F.spustKontroluRucne({ sql, log, shop: ctx.shop, googleJsonImpl: falesnyMerchant([]), sleep: bezCekani });
    assert.equal(beh.status, 'chyba');
    assert.equal(beh.permanent, true);
    assert.match(beh.error, /heureka: .*HTTP 404 – feed na téhle adrese není/);
    const po = await sql`SELECT COUNT(*)::int AS n FROM marketing_feed_polozky p JOIN marketing_feedy f ON f.id = p.feed_id WHERE f.shop_id = ${ctx.shop.id} AND f.kanal = 'heureka'`;
    assert.equal(po[0].n, pred[0].n, 'předchozí snímek Heureky zůstal');
    const [h] = await sql`SELECT last_error, polozek FROM marketing_feedy WHERE shop_id = ${ctx.shop.id} AND kanal = 'heureka'`;
    assert.match(h.last_error, /404/);
    assert.equal(h.polozek, 20, 'čísla z posledního úspěchu');
    const [g] = await sql`SELECT polozek, last_error FROM marketing_feedy WHERE shop_id = ${ctx.shop.id} AND kanal = 'google'`;
    assert.equal(g.polozek, 5, 'přečtený feed se uložil i tak');
    assert.equal((await upozorneni('chyba')).length, 0, 'ruční běh výsledek ukáže na stránce, upozornění neposílá');

    nastav('/api/feed/heureka', '<html>challenge</html>', { status: 403, hlavicky: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' } });
    const cf = await F.spustKontroluRucne({ sql, log, shop: ctx.shop, googleJsonImpl: falesnyMerchant([]), sleep: bezCekani });
    assert.equal(cf.permanent, true);
    assert.match(cf.error, /Cloudflare stažení zablokoval/);

    nastav('/api/feed/heureka', '<SHOP><SHOPITEM><ITEM_ID>1</ITEM_ID></SHOP>');
    const xml = await F.spustKontroluRucne({ sql, log, shop: ctx.shop, googleJsonImpl: falesnyMerchant([]), sleep: bezCekani });
    assert.equal(xml.permanent, false);
    assert.match(xml.error, /Neplatné XML/);

    nastav('/api/feed/heureka', '<SHOP></SHOP>');
    const prazdny = await F.spustKontroluRucne({ sql, log, shop: ctx.shop, googleJsonImpl: falesnyMerchant([]), sleep: bezCekani });
    assert.match(prazdny.error, /nemá žádnou položku/);

    nastav('/api/feed/heureka', 'chyba serveru', { status: 503 });
    const pet = await F.spustKontroluRucne({ sql, log, shop: ctx.shop, googleJsonImpl: falesnyMerchant([]), sleep: bezCekani });
    assert.equal(pet.permanent, false);
    assert.match(pet.error, /HTTP 503/);
  });

  test('chyba Merchant Center běh neshodí', async () => {
    nastav('/api/feed/google', rss(skus(5)));
    nastav('/api/feed/heureka', shopXml(skus(5)));
    await sql`UPDATE marketing_feedy SET merchant_zamitnuto = 8 WHERE shop_id = ${ctx.shop.id} AND kanal = 'google'`;
    const chyba = Object.assign(new Error('Merchant: 403 bez oprávnění'), { permanent: true });
    const beh = await F.spustKontroluRucne({ sql, log, shop: ctx.shop, googleJsonImpl: falesnyMerchant([], { chyba }), sleep: bezCekani });
    assert.equal(beh.status, 'hotovo');
    assert.match(beh.souhrn.merchant.chyba, /403/);
    const [g] = await sql`SELECT merchant_zamitnuto FROM marketing_feedy WHERE shop_id = ${ctx.shop.id} AND kanal = 'google'`;
    assert.equal(g.merchant_zamitnuto, 8, 'bez nového stavu zůstane poslední známý');
  });

  test('rozběhnutá kontrola druhou odmítne', async () => {
    await sql`INSERT INTO marketing_feed_behy (shop_id, kind, run_date, status) VALUES (${ctx.shop.id}, 'rucni', CURRENT_DATE, 'probiha')`;
    await assert.rejects(F.spustKontroluRucne({ sql, log, shop: ctx.shop, sleep: bezCekani }), F.KontrolaBeziError);
  });

  test('automat: před šestou nic, potom jednou za den; trvalá chyba pošle upozornění', async () => {
    nastav('/api/feed/google', rss(skus(5)));
    // heureka 404 → trvalá chyba
    await F.tikFeedy(log, { sql, now: dnesV(5), googleJsonImpl: falesnyMerchant([]), sleep: bezCekani });
    assert.equal((await sql`SELECT * FROM marketing_feed_behy WHERE shop_id = ${ctx.shop.id}`).length, 0, 'před šestou nic');

    // Chyba se zapisuje skutečným časem databáze: proces „běží od hodiny před
    // testem“, takže chyba je novější než jeho start a trvalá se neopakuje.
    const procesBezi = new Date(Date.now() - 3600_000);
    await F.tikFeedy(log, { sql, now: dnesV(7), googleJsonImpl: falesnyMerchant([]), sleep: bezCekani, procesOd: procesBezi });
    const behy = await sql`SELECT * FROM marketing_feed_behy WHERE shop_id = ${ctx.shop.id}`;
    assert.equal(behy.length, 1);
    assert.equal(behy[0].kind, 'auto');
    assert.equal(behy[0].status, 'chyba');
    assert.equal(behy[0].permanent, true);
    const chyby = await upozorneni('chyba');
    assert.equal(chyby.length, 1);
    assert.match(chyby[0].message, /Heureka nejde stáhnout nebo přečíst \(trvalá chyba/);

    // Trvalá chyba se týž den neopakuje (dokud se proces nerestartuje).
    await F.tikFeedy(log, { sql, now: dnesV(9), googleJsonImpl: falesnyMerchant([]), sleep: bezCekani, procesOd: procesBezi });
    const znovu = await sql`SELECT attempt FROM marketing_feed_behy WHERE shop_id = ${ctx.shop.id}`;
    assert.equal(znovu.length, 1);
    assert.equal(znovu[0].attempt, 1);

    // Po opravě a restartu procesu dostane jeden pokus navíc a projde.
    nastav('/api/feed/heureka', shopXml(skus(5)));
    await F.tikFeedy(log, { sql, now: dnesV(10), googleJsonImpl: falesnyMerchant([]), sleep: bezCekani, procesOd: new Date(Date.now() + 60_000) });
    const [po] = await sql`SELECT status, attempt FROM marketing_feed_behy WHERE shop_id = ${ctx.shop.id}`;
    assert.equal(po.status, 'hotovo');
    assert.equal(po.attempt, 2);
  });

  test('e-shop bez zapnutého feedu automat přeskočí', async () => {
    await sql`UPDATE marketing_feedy SET active = FALSE WHERE shop_id = ${ctx.shop.id}`;
    await F.tikFeedy(log, { sql, now: dnesV(8), sleep: bezCekani });
    assert.equal((await sql`SELECT * FROM marketing_feed_behy WHERE shop_id = ${ctx.shop.id}`).length, 0);
    assert.equal(await F.pocetPolozek(sql, { shopId: ctx.shop.id, zavaznost: 0 }), 0, 'vypnutý feed se ve výpisu neukazuje');
    await sql`UPDATE marketing_feedy SET active = TRUE WHERE shop_id = ${ctx.shop.id} AND kanal IN ('google', 'heureka')`;
  });
});
