// Stránka Marketing → Produkty a její export CSV (src/routes/marketing.js,
// src/marketing/produkty.js, views/pages/marketing/produkty.ejs).
//
// Jede proti běžícímu serveru a testovací databázi: založí e-shop s dvěma
// objednávkami, náklady Google Ads a Heureky po produktech a snímkem feedu.
// Hlídá součty a štítky na stránce, pohledy Kategorie a Skupiny, filtr,
// export CSV se stejným filtrem, období a odepření bez práva v matici.
// Po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/marketing-produkty-route.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { prazskyCas, pridejDny } from '../src/prazsky-cas.js';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

const r = crypto.randomBytes(4).toString('hex');
let sql;
const ctx = { sids: [] };
const DNES = prazskyCas().datum;
const VCERA = pridejDny(DNES, -1);
// Objednávky v poledne pražského dne (UTC 10:00), ať je den jistě v období.
const vPoledne = (den) => new Date(`${den}T10:00:00Z`);

describe('stránka Produkty proti serveru', { skip: PRESKOCIT }, () => {
  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [admin] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`produkty-admin-${r}@example.invalid`}, 'x', 'Správce', 'Produktů', TRUE, TRUE) RETURNING id`;
    const [bezny] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`produkty-bezny-${r}@example.invalid`}, 'x', 'Běžný', 'Uživatel', FALSE, TRUE) RETURNING id`;
    ctx.adminId = admin.id;
    ctx.beznyId = bezny.id;
    const [shop] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, marketing_margin_pct)
      VALUES (${`produkty-${r}`}, ${`Produkty ${r}`}, 'https://e.invalid', TRUE, 'Test', 'noreply@example.invalid', 30) RETURNING id, slug`;
    ctx.shop = shop;

    const objednavka = async (cislo, den, atribuce, polozky) => {
      const id = `pr-${r}-${cislo}`;
      await sql`
        INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, total_price, created_at, email,
                                 click_id_kind_last, touch_last_at, attribution_consent)
        VALUES (${id}, ${shop.id}, ${id}, 'Vyřízena', 'Dobírka', 1000, ${vPoledne(den)}, ${`o-${r}@example.invalid`},
                ${atribuce ? 'gclid' : ''}, ${atribuce ? vPoledne(den) : null}, ${atribuce ? 'marketing' : ''})`;
      for (const p of polozky) {
        await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price, cost_price, cost_price_vat_included)
          VALUES (${id}, ${p.sku}, ${p.name}, ${p.quantity}, ${p.price}, ${p.cost_price ?? null}, ${p.cost_price == null ? null : false})`;
      }
    };
    await objednavka(1, DNES, true, [
      { sku: 'T02007', name: 'Toner z objednávky', quantity: 2, price: 121, cost_price: 60 },
      { sku: 'DOPRAVA', name: 'Doprava', quantity: 1, price: 99 },
    ]);
    await objednavka(2, VCERA, false, [
      { sku: 'VH-1', name: 'Molise černá', quantity: 1, price: 121 },
      { sku: 'Z-1', name: 'Ztrátový <b>', quantity: 1, price: 121, cost_price: 90 },
    ]);

    const stat = (platform, segmentKind, segment, cost, clicks) => sql`
      INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, cost, clicks)
      VALUES (${shop.id}, ${platform}, ${DNES}, ${segmentKind}, ${segment}, ${cost}, ${clicks})`;
    await stat('google_ads', '', '', 400, 30);
    await stat('google_ads', 'product', 't02007', 50, 5);
    await stat('google_ads', 'product', 'x-999', 150, 10);
    await stat('google_ads', 'product', 'z-1', 30, 2);
    await stat('heureka', '', '', 27, 5);
    await stat('heureka', 'product', 'VH-1 Molise - Black', 20, 4);
    await stat('heureka', 'product', 'karta 5', 7, 1);
    // GA4: zobrazení na webu po SKU; VH-2 se prohlíží, ale neprodává.
    const web = (segment, zobrazeni, kosik) => sql`
      INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, view_item, add_to_cart)
      VALUES (${shop.id}, 'ga4', ${DNES}, 'product', ${segment}, ${zobrazeni}, ${kosik})`;
    await web('T02007', 50, 4);
    await web('VH-2', 40, 2);

    const [feed] = await sql`INSERT INTO marketing_feedy (shop_id, kanal) VALUES (${shop.id}, 'google') RETURNING id`;
    const polozka = (sku, nazev, kategorie, skupina, merchant = '') => sql`
      INSERT INTO marketing_feed_polozky (feed_id, shop_id, kanal, sku, nazev, kategorie, detail, merchant_stav)
      VALUES (${feed.id}, ${shop.id}, 'google', ${sku}, ${nazev}, ${kategorie}, ${sql.json(skupina ? { skupina } : {})}, ${merchant})`;
    await polozka('T02007', 'Toner HP', 'Tonery > HP', '');
    await polozka('VH-1', 'Molise - Black', 'Příze', 'molise');
    await polozka('VH-2', 'Molise - Beige', 'Příze', 'molise');
    await polozka('X-999', 'Zamítnutý toner', 'Tonery > HP', '', 'zamitnuto');

    const a = await prihlas(sql, admin.id);
    const b = await prihlas(sql, bezny.id);
    ctx.sids.push(a.sid, b.sid);
    ctx.admin = pozadavky(a.cookie);
    ctx.bezny = pozadavky(b.cookie);
  });

  after(async () => {
    if (!sql) return;
    if (ctx.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${ctx.sids})`;
    if (ctx.shop) {
      await sql`DELETE FROM shop_order_items WHERE order_id LIKE ${`pr-${r}-%`}`;
      await sql`DELETE FROM shop_orders WHERE shop_id = ${ctx.shop.id}`;
      await sql`DELETE FROM shops WHERE id = ${ctx.shop.id}`;
    }
    const uzivatele = [ctx.adminId, ctx.beznyId].filter(Boolean);
    if (uzivatele.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${uzivatele})`;
      await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    }
    await sql.end();
  });

  const adresa = (dalsi = '') => `/marketing/produkty?eshop=${ctx.shop.slug}&obdobi=30-dni${dalsi}`;

  test('produkty: souhrn, štítky, pokrytí nákladů a escapovaný název', async () => {
    const res = await ctx.admin.get(adresa());
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Marketing<\/a> \/ Produkty/);
    assert.ok(html.includes('Toner HP'), 'název ze snímku feedu');
    assert.ok(html.includes('Zamítnutý toner'));
    assert.ok(html.includes('Zamítnutý ve feedu') && html.includes('Utrácí bez prodeje') && html.includes('Ztrátový'));
    assert.ok(html.includes('Ztrátový &lt;b&gt;'), 'název z objednávky je escapovaný');
    assert.ok(!html.includes('Ztrátový <b>'));
    assert.ok(!html.includes('>DOPRAVA<'), 'doprava není produkt');
    assert.match(html, /po produktech 230 Kč z 400 Kč nákladů platformy/);
    assert.match(html, /bez kódu položky/);
    assert.ok(html.includes('href="/marketing/produkty/export.csv?'), 'odkaz na CSV');
    assert.ok(html.includes('Zobr. webu') && html.includes('Obj. / zobr.'), 'sloupce z GA4');
    assert.ok(html.includes('Prohlížený, neprodává'), 'štítek u VH-2 (40 zobrazení, žádná objednávka)');
    assert.ok(html.includes('badge-varovani'), 'štítek je varování');
    assert.match(html, /Zobrazení na webu<\/div>\s*<div class="kpi-value">90</, 'součet zobrazení');
    // Výchozí řazení podle nákladů: zamítnutý (150 Kč) před tonerem (50 Kč).
    assert.ok(html.indexOf('Zamítnutý toner') < html.indexOf('Toner HP'));
  });

  test('kategorie, skupiny a filtr podle štítku', async () => {
    const kategorie = await (await ctx.admin.get(adresa('&pohled=kategorie'))).text();
    assert.ok(kategorie.includes('Tonery &gt; HP') && kategorie.includes('Mimo feed') && kategorie.includes('Příze'));
    assert.match(kategorie, /class="tab active"[^>]*>Kategorie/);
    const skupiny = await (await ctx.admin.get(adresa('&pohled=skupiny'))).text();
    assert.match(skupiny, />Molise<\/span>/, 'název skupiny ze všech jejích položek ve feedu');
    assert.ok(skupiny.includes('Bez skupiny'));
    const ztratove = await (await ctx.admin.get(adresa('&stitek=ztratovy'))).text();
    assert.ok(ztratove.includes('Ztrátový &lt;b&gt;'));
    assert.ok(!ztratove.includes('Toner HP'));
    const nic = await (await ctx.admin.get(adresa('&hledat=neexistuje'))).text();
    assert.ok(nic.includes('Filtru nic neodpovídá'));
    const nesmysl = await ctx.admin.get(adresa('&pohled=__proto__&stitek=constructor&razeni=toString'));
    assert.equal(nesmysl.status, 200, 'neznámé hodnoty = výchozí');
  });

  test('období: bez parametru posledních 30 dní, vlastní rozsah jen na včerejšek vynechá dnešní objednávku', async () => {
    const vychozi = await (await ctx.admin.get(`/marketing/produkty?eshop=${ctx.shop.slug}`)).text();
    assert.match(vychozi, /<option value="30-dni" selected>/);
    assert.ok(vychozi.includes('Toner HP'));
    const html = await (await ctx.admin.get(`/marketing/produkty?eshop=${ctx.shop.slug}&obdobi=vlastni&od=${VCERA}&do=${VCERA}`)).text();
    assert.ok(html.includes('Molise - Black'));
    assert.ok(!html.includes('Toner HP'), 'objednávka i náklady jsou z dneška');
  });

  test('export CSV: stejný filtr a řazení, BOM, středníky, text bez vzorce', async () => {
    const res = await ctx.admin.get(`/marketing/produkty/export.csv?eshop=${ctx.shop.slug}&obdobi=30-dni&razeni=trzby`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    assert.match(res.headers.get('content-disposition'), new RegExp(`produkty-${ctx.shop.slug}-produkty-`));
    // text() BOM zahodí (TextDecoder), proto bajty.
    const bajty = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...bajty.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM pro Excel');
    const radky = bajty.subarray(3).toString('utf8').split('\n');
    assert.match(radky[0], /^"Kód";"Název";"Kategorie";"Skupina";"Kusy"/);
    assert.match(radky[0], /"Kliky";"Zobrazení na webu";"Do košíku";"Objednávky \/ zobrazení %";"Štítky"$/);
    assert.match(radky[1], /^"T02007";"Toner HP";"Tonery > HP";"";"2";"1";"200";"200";"80";"";"50";"50";"0";"25";"5";"50";"4";"2";""$/);
    assert.equal(radky.length, 1 + 5, 'i VH-2 jen z webu');
    const kategorie = await (await ctx.admin.get(`/marketing/produkty/export.csv?eshop=${ctx.shop.slug}&obdobi=30-dni&pohled=kategorie`)).text();
    assert.match(kategorie.split('\n')[0], /^"Kategorie";"Produktů";"Kusy"/);
  });

  test('bez práva v matici stránka ani export nejdou', async () => {
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.beznyId}, 'marketing.produkty', FALSE)
      ON CONFLICT (user_id, access_key) DO UPDATE SET allowed = FALSE`;
    const stranka = await ctx.bezny.get(adresa());
    assert.notEqual(stranka.status, 200);
    const csv = await ctx.bezny.get(`/marketing/produkty/export.csv?eshop=${ctx.shop.slug}`);
    assert.notEqual(csv.status, 200);
  });
});
