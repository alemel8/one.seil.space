// Sekce Marketing: přehled, ruční náklady, synchronizace a přístupová matice
// (src/routes/marketing.js, src/marketing/stranka.js, src/marketing/faktury.js).
//
// Čísla v přehledu se počítají z objednávek a nákladů konkrétního e-shopu –
// test si založí vlastní e-shop s objednávkami (zaplacená kartou s gclid,
// stornovaná, čekající na platbu bez atribuce), řádkem statistik Skliku
// a ručním nákladem Heureky a kontroluje tržby bez DPH, PNO, kanály a marži
// v datech přehledu (/api/marketing/prehled; stránka je jen rámec, čísla
// kreslí public/js/domov.js). Náklady z přijatých faktur hlídá samostatný
// blok v letech 2018 a 2019, kde jiná data nejsou (rozpočítání víc e-shopům,
// shoda částky, vznik e-shopu). Mazání ručního nákladu cizího
// e-shopu nesmí projít, nesprávce bez práva v matici dostane 403.
//
// Jede proti běžícímu serveru a testovací databázi; přihlášení obchází
// vložením session. Po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/marketing-route.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { prazskyCas, pridejDny } from '../src/prazsky-cas.js';
import { verejna } from './pomocnici/verejne.js';

const BASE   = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const SECRET = process.env.SESSION_SECRET || 'one-seil-space-secret-change-in-production-32chars';
const DATABASE_URL = process.env.DATABASE_URL || '';
const r = crypto.randomBytes(4).toString('hex');

function lokalniDatabaze() {
  const host = DATABASE_URL ? new URL(DATABASE_URL).hostname : '';
  if (!['127.0.0.1', 'localhost'].includes(host) && process.env.TEST_DB_ALLOW_REMOTE !== '1') {
    throw new Error(`Test zakládá e-shopy a objednávky – DATABASE_URL musí mířit na 127.0.0.1/localhost, ne na "${host}"`);
  }
  return DATABASE_URL;
}

let sql;
const uklid = { shops: [], users: [], sids: [], orders: [], faktury: [] };
const ctx = {};

async function prihlas(userId) {
  const sid = 'test' + crypto.randomBytes(12).toString('hex');
  const sig = crypto.createHmac('sha256', SECRET).update(sid).digest('base64').replace(/=/g, '');
  uklid.sids.push(sid);
  await sql`
    INSERT INTO session (sid, sess, expire) VALUES (${sid},
      ${{ cookie: { originalMaxAge: 28800000, httpOnly: true, path: '/', sameSite: 'lax', secure: false }, userId }},
      ${new Date(Date.now() + 3600_000)})`;
  return `sessionId=${sid}.${sig}`;
}

const get  = (p, cookie = ctx.cookie) => fetch(BASE + p, { headers: { cookie }, redirect: 'manual' });
// Čísla v HTML mají české oddělovače tisíců jako U+00A0 – pro porovnání se sjednotí na mezeru.
const text = async (res) => (await res.text()).replace(/\u00a0/g, ' ');
const post = (p, body = {}, cookie = ctx.cookie) => fetch(BASE + p, {
  method: 'POST', redirect: 'manual',
  headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(body),
});

async function zalozObjednavku(over) {
  const id = `mkt-${r}-${crypto.randomBytes(3).toString('hex')}`;
  uklid.orders.push(id);
  const o = {
    status: 'Přijata', payment_method: 'Bankovní převod', total_price: 0, created_at: ctx.uprostred,
    utm_source_last: '', utm_medium_last: '', click_id_kind_last: '', referrer_host_last: '', touch_last_at: null,
    ...over,
  };
  await sql`
    INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, total_price, created_at, email,
                             utm_source_last, utm_medium_last, click_id_kind_last, referrer_host_last, touch_last_at, attribution_consent)
    VALUES (${id}, ${ctx.shop.id}, ${id}, ${o.status}, ${o.payment_method}, ${o.total_price}, ${o.created_at}, ${`o-${r}@example.invalid`},
            ${o.utm_source_last}, ${o.utm_medium_last}, ${o.click_id_kind_last}, ${o.referrer_host_last}, ${o.touch_last_at}, ${o.touch_last_at ? 'marketing' : ''})`;
  for (const p of over.items ?? []) {
    await sql`
      INSERT INTO shop_order_items (order_id, sku, name, quantity, price, cost_price, cost_price_vat_included)
      VALUES (${id}, ${p.sku}, ${p.name}, ${p.quantity}, ${p.price}, ${p.cost_price ?? null}, ${p.cost_price == null ? null : false})`;
  }
  return id;
}

describe('sekce Marketing', { skip: !DATABASE_URL && 'bez DATABASE_URL' }, () => {
  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    const health = await fetch(BASE + '/health').catch(() => null);
    assert.ok(health?.ok, `server neběží na ${BASE}`);

    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`mkt-${r}@example.invalid`}, 'x', 'Test', 'Marketér', TRUE) RETURNING id`;
    uklid.users.push(u.id);
    ctx.userId = u.id;
    ctx.cookie = await prihlas(u.id);

    const [bezny] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`mkt-bezny-${r}@example.invalid`}, 'x', 'Test', 'Sklad', FALSE) RETURNING id`;
    uklid.users.push(bezny.id);
    ctx.beznyId = bezny.id;
    ctx.beznyCookie = await prihlas(bezny.id);

    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, marketing_margin_pct)
      VALUES (${`test-mkt-${r}`}, ${`Marketing test ${r}`}, 'https://example.invalid', TRUE,
              'Test', 'noreply@example.invalid', 0)
      RETURNING *`;
    uklid.shops.push(shop.id);
    ctx.shop = shop;

    // Období: posledních 10 dní včetně dneška; objednávky uprostřed, ať je
    // pražský den jistě v okně a test nezávisí na hodině spuštění.
    ctx.dnes = prazskyCas().datum;
    ctx.od = pridejDny(ctx.dnes, -10);
    ctx.uprostred = new Date(`${pridejDny(ctx.dnes, -5)}T10:00:00Z`);
    ctx.vcera = pridejDny(ctx.dnes, -1);

    ctx.o1 = await zalozObjednavku({
      status: 'Zaplaceno', payment_method: 'Platba kartou', total_price: 1210,
      utm_source_last: 'google', utm_medium_last: 'cpc', click_id_kind_last: 'gclid', touch_last_at: ctx.uprostred,
      items: [
        { sku: 'T-1', name: 'Toner', quantity: 1, price: 1165, cost_price: 500 },
        { sku: 'DOPRAVA', name: 'Doprava', quantity: 1, price: 45 },
      ],
    });
    ctx.o2 = await zalozObjednavku({ status: 'Stornována', total_price: 5000 });
    ctx.o3 = await zalozObjednavku({ status: 'Přijata', total_price: 605 });

    await sql`
      INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, cost, clicks, conversions, conversion_value)
      VALUES (${shop.id}, 'sklik', ${ctx.vcera}, '', '', 100, 40, 1, 1000)`;
    await sql`
      INSERT INTO marketing_manual_costs (shop_id, platform, date_from, date_to, amount, note, created_by)
      VALUES (${shop.id}, 'heureka', ${ctx.od}, ${ctx.dnes}, 62, 'kredit test', ${u.id})`;
  });

  after(async () => {
    if (!sql) return;
    if (uklid.faktury.length) await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.faktury})`;
    const shops = uklid.shops.length ? uklid.shops : [0];
    await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${shops})`;
    await sql`DELETE FROM marketing_daily_stats WHERE shop_id = ANY(${shops})`;
    await sql`DELETE FROM marketing_manual_costs WHERE shop_id = ANY(${shops})`;
    await sql`DELETE FROM marketing_sources WHERE shop_id = ANY(${shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shops})`;
    if (uklid.users.length) await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    if (uklid.sids.length)  await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  const cestaPrehledu = () => `/marketing?eshop=${encodeURIComponent(ctx.shop.slug)}&obdobi=vlastni&od=${ctx.od}&do=${ctx.dnes}`;

  test('nepřihlášený jde na přihlášení', async () => {
    const res = await fetch(BASE + '/marketing', { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/prihlasit');
  });

  const dotazEshopu = (od = ctx.od, do_ = ctx.dnes) => `eshop=${encodeURIComponent(ctx.shop.slug)}&obdobi=vlastni&od=${od}&do=${do_}`;
  const data = async (dotaz, cookie = ctx.cookie) => {
    const res = await get(`/api/marketing/prehled?${dotaz}`, cookie);
    assert.equal(res.status, 200);
    return res.json();
  };

  test('stránka je rámec s daty pro domov.js, e-shop v přepínači', async () => {
    const res = await get(cestaPrehledu());
    assert.equal(res.status, 200);
    const html = await text(res);
    assert.ok(html.includes(ctx.shop.name), 'přepínač nese e-shop');
    assert.ok(html.includes('id="domovData"'), 'data pro domov.js');
    assert.ok(html.includes('/static/js/domov.js'));
    assert.ok(html.includes('data-strana="vykon"'), 'výchozí stránka Výkon');
    assert.ok(!html.includes('/static/js/marketing.js'), 'starý skript je pryč');
  });

  test('přehled: tržby bez DPH bez storna, PNO z API i ručních nákladů a marže', async () => {
    const d = await data(dotazEshopu());
    assert.equal(d.eshop, ctx.shop.slug);
    const s = d.souhrn;
    // (1210 + 605) / 1,21 = 1 500 – stornovaná za 5 000 se nepočítá
    assert.equal(s.trzby, 1500, 'tržby bez DPH');
    assert.equal(s.objednavky, 2);
    // náklady 100 (Sklik z API) + 62 (Heureka ručně, celé období) = 162 → PNO 10,8 %
    assert.equal(s.naklady, 162);
    assert.equal(s.nakladyApi, 100);
    assert.equal(s.nakladyRucni, 62);
    assert.equal(s.pno, 10.8);
    // marže ze známé nákupní ceny: 1165/1,21 − 500 = 462,81 (DOPRAVA se přeskočí)
    assert.equal(s.marze, 462.81);
    // zaplaceno jen karta se stavem Zaplaceno: 1210/1,21 = 1 000
    assert.equal(s.zaplaceno, 1000);
    assert.equal(s.reklama.kliky, 40, 'kliky ze Skliku');

    const plat = Object.fromEntries(d.platformy.map(p => [p.platform, p]));
    assert.equal(plat.sklik?.api, 100, 'Sklik z API');
    assert.equal(plat.heureka?.rucni, 62, 'Heureka ručně');
    assert.equal(plat.heureka?.naklady, 62);
  });

  test('kanály: objednávky po skupinách a pokrytí atribuce, storno ne', async () => {
    const d = await data(dotazEshopu());
    const sk = Object.fromEntries(d.skupiny.map(x => [x.id, x]));
    assert.equal(sk.google_ads?.pocet, 1, 'Google Ads (gclid) jedna objednávka');
    assert.equal(sk.neznamy?.pocet, 1, 'objednávka bez atribuce');
    assert.equal(d.skupiny.reduce((a, x) => a + x.pocet, 0), 2, 'storno nepatří ani do kanálů');
    assert.equal(d.pokryti, 0.5, 'zdroj zná polovina objednávek');
  });

  test('GA4: kampaně, vstupní stránky a země; kampaně GA4 nejsou v tabulce kampaní placených platforem', async () => {
    const radek = (platform, druh, segment, metriky) => sql`
      INSERT INTO marketing_daily_stats ${sql({ shop_id: ctx.shop.id, platform, date: ctx.vcera, segment_kind: druh, segment, ...metriky })}`;
    await radek('ga4', '', '', { sessions: 200, total_users: 180, purchase: 2 });
    await radek('ga4', 'campaign', 'Campaign #1 · google / cpc', { sessions: 40, purchase: 1, purchase_revenue: 500 });
    await radek('ga4', 'campaign', 'katalog · facebook / cpc', { sessions: 60 });
    await radek('ga4', 'page', '/', { sessions: 120, purchase: 1 });
    await radek('ga4', 'page', '/produkty/T-1', { sessions: 30, purchase: 1 });
    await radek('ga4', 'country', 'CZ', { sessions: 190, purchase: 2 });
    await radek('ga4', 'country', '(not set)', { sessions: 10 });
    await radek('google_ads', 'campaign', 'Campaign #1', { cost: 50, clicks: 20 });
    try {
      const d = await data(dotazEshopu());
      assert.deepEqual(d.kampane.map(c => `${c.platform} ${c.nazev}`), ['google_ads Campaign #1'], 'jen placené platformy');
      assert.deepEqual(d.ga4.kampane, [
        // den bez měření zapojení (data před migrací 084): míra neznámá, ne nulová
        { nazev: 'katalog', zdroj: 'facebook / cpc', skupina: 'meta', navstevy: 60, nakupy: 0, trzby: 0, konverzniPomer: 0, zapojeni: null },
        { nazev: 'Campaign #1', zdroj: 'google / cpc', skupina: 'google_ads', navstevy: 40, nakupy: 1, trzby: 500, konverzniPomer: 2.5, zapojeni: null },
      ]);
      assert.deepEqual(d.ga4.stranky.map(s => [s.stranka, s.navstevy, s.nakupy]), [['/', 120, 1], ['/produkty/T-1', 30, 1]]);
      assert.deepEqual(d.ga4.zeme.map(z => [z.kod, z.nazev, z.navstevy]), [['CZ', 'Česko', 190], ['(not set)', 'Neurčeno', 10]]);
      assert.equal(d.souhrn.navstevy, 200, 'součet dne, rozpady se nepřičítají');
      const html = await text(await get(`${cestaPrehledu()}&strana=navstevnost`));
      for (const atribut of ['data-mk-ga-kampane', 'data-mk-ga-stranky', 'data-mk-ga-zeme']) assert.ok(html.includes(atribut), atribut);
    } finally {
      await sql`DELETE FROM marketing_daily_stats WHERE shop_id = ${ctx.shop.id} AND (platform = 'ga4' OR segment_kind = 'campaign')`;
    }
  });

  test('GA4: noví uživatelé, zapojení a zařízení jen ze dnů s měřením (migrace 084)', async () => {
    const predvcera = pridejDny(ctx.dnes, -2);
    const radek = (date, druh, segment, metriky) => sql`
      INSERT INTO marketing_daily_stats ${sql({ shop_id: ctx.shop.id, platform: 'ga4', date, segment_kind: druh, segment, ...metriky })}`;
    // předevčírem: synchronizace před migrací 084, nové sloupce zůstaly na nule
    await radek(predvcera, '', '', { sessions: 100, total_users: 90 });
    await radek(predvcera, 'channel', 'google / organic', { sessions: 50, total_users: 45 });
    await radek(predvcera, 'device', 'desktop', { sessions: 30, total_users: 28 });
    // včera: už s měřením
    await radek(ctx.vcera, '', '', { sessions: 200, total_users: 180, new_users: 90, engaged_sessions: 150, engagement_seconds: 24000 });
    await radek(ctx.vcera, 'channel', 'google / organic', { sessions: 120, total_users: 100, engaged_sessions: 100 });
    await radek(ctx.vcera, 'page', '/', { sessions: 90, engaged_sessions: 45 });
    await radek(ctx.vcera, 'device', 'mobile', { sessions: 120, total_users: 110, new_users: 60, engaged_sessions: 110, engagement_seconds: 22000, purchase: 1, purchase_revenue: 800 });
    await radek(ctx.vcera, 'device', 'desktop', { sessions: 80, total_users: 70, new_users: 30, engaged_sessions: 20, engagement_seconds: 2000 });
    // samé odskoky ve dni s měřením: zapojení opravdu nulové, ne neznámé
    await radek(ctx.vcera, 'device', 'tablet', { sessions: 10, total_users: 10 });
    try {
      const d = await data(dotazEshopu());
      const S = d.souhrn;
      assert.equal(S.navstevy, 300);
      assert.equal(S.uzivatele, 270);
      assert.equal(S.noviUzivatele, 90);
      assert.equal(S.podilNovych, 50, 'noví ze 180 uživatelů dne s měřením');
      assert.equal(S.zapojeneNavstevy, 150);
      assert.equal(S.zapojeni, 75, '150 ze 200 měřených návštěv, ne ze všech 300');
      assert.equal(S.prumernaDoba, 120);
      assert.equal(S.zapojeniPokryti, 66.67);
      const i = d.kroky.findIndex(k => k.klic === ctx.vcera);
      assert.equal(d.rady.zapojene[i], 150);
      assert.equal(d.rady.navstevyMereno[i], 200);
      assert.equal(d.rady.navstevyMereno[d.kroky.findIndex(k => k.klic === predvcera)], 0);
      assert.equal(d.pred.zapojeni, null, 'předchozí období bez dat');

      const organika = d.ga4.kanaly.find(k => k.kanal === 'organic');
      assert.equal(organika.navstevy, 170);
      assert.equal(organika.zapojeni, 83.33, '100 ze 120 návštěv dne s měřením');
      assert.deepEqual(d.ga4.stranky.map(st => [st.stranka, st.zapojeni]), [['/', 50]]);
      assert.deepEqual(d.ga4.zarizeni, [
        { kod: 'mobile', nazev: 'Mobil', navstevy: 120, uzivatele: 110, noviUzivatele: 60, zapojeni: 91.67, prumernaDoba: 183, nakupy: 1, trzby: 800, konverzniPomer: 0.83 },
        { kod: 'desktop', nazev: 'Počítač', navstevy: 110, uzivatele: 98, noviUzivatele: 30, zapojeni: 25, prumernaDoba: 25, nakupy: 0, trzby: 0, konverzniPomer: 0 },
        { kod: 'tablet', nazev: 'Tablet', navstevy: 10, uzivatele: 10, noviUzivatele: 0, zapojeni: 0, prumernaDoba: 0, nakupy: 0, trzby: 0, konverzniPomer: 0 },
      ]);
      const html = await text(await get(`${cestaPrehledu()}&strana=navstevnost`));
      for (const atribut of ['data-kpi="mk-ga-zapojeni"', 'data-mk-ga-zarizeni']) assert.ok(html.includes(atribut), atribut);
    } finally {
      await sql`DELETE FROM marketing_daily_stats WHERE shop_id = ${ctx.shop.id} AND platform = 'ga4'`;
    }
  });

  // Volání Googlu (chyba, mezipaměť, sloučení e-shopů) hlídá test/marketing-ted-na-webu.test.js;
  // tady jen adresa, aby testovací server nikdy nevolal skutečné GA4.
  test('Teď na webu: e-shop bez GA4 je šedá karta, ne chyba; karta je jen na Návštěvnosti', async () => {
    const res = await get(`/api/marketing/ted-na-webu?eshop=${encodeURIComponent(ctx.shop.slug)}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { ma: false, duvod: 'GA4 není u e-shopu napojené' });
    const html = await text(await get(`${cestaPrehledu()}&strana=navstevnost`));
    assert.ok(html.includes('data-mk-ted'), 'karta na Návštěvnosti');
    assert.ok(html.indexOf('data-mk-ted') < html.indexOf('data-kpi="mk-ga-navstevy"'), 'karta nahoře, nad dlaždicemi');
    assert.ok(!(await text(await get('/'))).includes('data-mk-ted'), 'domovská stránka kartu nemá');
  });

  test('stará záložka vede na nejbližší stránku, neznámá strana na Výkon', async () => {
    assert.ok((await text(await get(`${cestaPrehledu()}&tab=kanaly`))).includes('id="domov" data-strana="kampane"'));
    assert.ok((await text(await get(`${cestaPrehledu()}&tab=vyhledavani`))).includes('id="domov" data-strana="navstevnost"'));
    assert.ok((await text(await get(`${cestaPrehledu()}&strana=naklady`))).includes('id="domov" data-strana="naklady"'));
    assert.ok((await text(await get(`${cestaPrehledu()}&strana=nic`))).includes('id="domov" data-strana="vykon"'));
  });

  test('přehled bez dat: nuly a varování o nenapojených platformách', async () => {
    const d = await data(dotazEshopu('2020-01-01', '2020-01-31'));
    assert.equal(d.souhrn.objednavky, 0);
    assert.equal(d.souhrn.trzby, 0);
    assert.equal(d.souhrn.pno, null);
    assert.ok(d.varovani.some(v => v.typ === 'nenastaveno' && v.text.includes('Žádná platforma není napojená')));
  });

  test('neplatné vlastní období spadne na tento měsíc', async () => {
    const d = await data(`eshop=${encodeURIComponent(ctx.shop.slug)}&obdobi=vlastni&od=2026-13-01&do=x`);
    assert.equal(d.obdobi.obdobi, 'tento-mesic');
    assert.equal(d.obdobi.od, `${ctx.dnes.slice(0, 7)}-01`);
  });

  test('ruční náklad i data z API pro stejný den hlásí překryv', async () => {
    const [n] = await sql`
      INSERT INTO marketing_manual_costs (shop_id, platform, date_from, date_to, amount, note, created_by)
      VALUES (${ctx.shop.id}, 'sklik', ${ctx.vcera}, ${ctx.vcera}, 10, 'překryv test', ${ctx.userId}) RETURNING id`;
    try {
      const d = await data(dotazEshopu());
      const v = d.varovani.find(x => x.typ === 'prekryv');
      assert.ok(v, 'varování o překryvu');
      assert.equal(v.platform, 'sklik');
      assert.equal(v.eshop, ctx.shop.slug);
      assert.match(v.text, /^Sklik: ruční náklad i data z API pro 1 den .* – v součtu je obojí\.$/);
      assert.equal(d.souhrn.naklady, 172, 'v součtu je obojí');
    } finally {
      await sql`DELETE FROM marketing_manual_costs WHERE id = ${n.id}`;
    }
  });

  test('stránka i data bez práva na přehled: 403', async () => {
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.beznyId}, 'marketing.prehled', FALSE)`;
    try {
      assert.equal((await get('/api/marketing/prehled', ctx.beznyCookie)).status, 403);
      assert.equal((await get('/api/marketing/ted-na-webu', ctx.beznyCookie)).status, 403);
      assert.equal((await get('/marketing', ctx.beznyCookie)).status, 403);
    } finally {
      await sql`DELETE FROM user_access WHERE user_id = ${ctx.beznyId} AND access_key = 'marketing.prehled'`;
    }
  });

  describe('náklady z přijatých faktur', () => {
    // Rok 2019: test nesmí potkat faktury, statistiky ani ruční náklady jiných dat.
    const faktura = async (over) => {
      const id = `mkt-f-${r}-${crypto.randomBytes(3).toString('hex')}`;
      uklid.faktury.push(id);
      const f = { status: 'Nezaplacena', currency: 'CZK', supplier_ico: null, supplier_dic: '', vat_amount: 0, ...over };
      await sql`
        INSERT INTO accounting_invoices (id, type, number, status, supplier, supplier_ico, supplier_dic,
                                         issue_date, taxable_date, amount, vat_amount, total_amount, currency)
        VALUES (${id}, 'received', ${id}, ${f.status}, ${f.supplier}, ${f.supplier_ico}, ${f.supplier_dic},
                ${f.duzp}, ${f.duzp}, ${f.amount}, ${f.vat_amount}, ${f.amount + f.vat_amount}, ${f.currency})`;
      return id;
    };

    before(async () => {
      // Testovací e-shop funguje od roku 2019 (faktury z doby před vznikem
      // e-shopu mu nepatří), druhý e-shop až od prvních dat z API v květnu.
      await sql`UPDATE shops SET created_at = '2019-01-01 12:00+01' WHERE id = ${ctx.shop.id}`;
      ctx.fHeureka = await faktura({ supplier: 'Heureka Group a.s.', supplier_ico: '07822774', supplier_dic: 'CZ07822774', duzp: '2019-03-31', amount: 3100, vat_amount: 651 });
      ctx.fSeznam = await faktura({ supplier: 'Seznam.cz, a.s.', supplier_ico: '26168685', supplier_dic: 'CZ26168685', duzp: '2019-04-30', amount: 350, vat_amount: 73.5 });
      ctx.fCloud = await faktura({ supplier: 'Google Cloud EMEA Limited', supplier_dic: 'IE3668997OH', duzp: '2019-03-15', amount: 999 });
      ctx.fStorno = await faktura({ supplier: 'Heureka Group a.s.', supplier_ico: '07822774', duzp: '2019-03-20', amount: 777, status: 'Storno' });
      ctx.fBezKurzu = await faktura({ supplier: 'Google Ireland Limited', supplier_dic: 'IE6388047V', duzp: '2019-03-10', amount: 50, currency: 'XYZ' });
      // Sklik testovacího e-shopu má za duben náklad z API: faktura Seznamu je jen ke kontrole.
      await sql`
        INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, cost, clicks)
        VALUES (${ctx.shop.id}, 'sklik', '2019-04-10', '', '', 300, 30)`;

      // Google Ads používají dva testovací e-shopy: v květnu 100 a 300 Kč z API.
      const [druhy] = await sql`
        INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
        VALUES (${`test-mkt2-${r}`}, ${`Marketing test 2 ${r}`}, 'https://example.invalid', TRUE, 'Test', 'noreply@example.invalid')
        RETURNING *`;
      uklid.shops.push(druhy.id);
      ctx.shop2 = druhy;
      await sql`
        INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, cost, clicks)
        VALUES (${ctx.shop.id}, 'google_ads', '2019-05-10', '', '', 100, 10),
               (${druhy.id}, 'google_ads', '2019-05-12', '', '', 300, 30)`;
      ctx.fGoogle = await faktura({ supplier: 'Google Ireland Limited', supplier_dic: 'IE6388047V', duzp: '2019-05-31', amount: 1000 });

      // Červen: Google fakturuje každý účet zvlášť, faktura = náklad druhého e-shopu.
      await sql`
        INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, cost, clicks)
        VALUES (${ctx.shop.id}, 'google_ads', '2019-06-10', '', '', 50, 5),
               (${druhy.id}, 'google_ads', '2019-06-12', '', '', 2000, 200)`;
      ctx.fGoogleCerven = await faktura({ supplier: 'Google Ireland Limited', supplier_dic: 'IE6388047V', duzp: '2019-06-30', amount: 1990 });
      // Únor: druhý e-shop ještě nefungoval. Prosinec 2018: nefungoval žádný.
      ctx.fGoogleUnor = await faktura({ supplier: 'Google Ireland Limited', supplier_dic: 'IE6388047V', duzp: '2019-02-28', amount: 400 });
      ctx.fHeurekaDrive = await faktura({ supplier: 'Heureka Group a.s.', supplier_ico: '07822774', duzp: '2018-12-31', amount: 600 });
    });

    test('Heureka se počítá, Seznam s daty z API jen kontroluje, jiné a stornované faktury ne', async () => {
      const d = await data('obdobi=vlastni&od=2019-03-01&do=2019-04-30');
      const f = Object.fromEntries(d.faktury.polozky.map(x => [x.id, x]));

      assert.equal(f[ctx.fHeureka]?.stav, 'zapocteno');
      assert.equal(f[ctx.fHeureka].eshop, ctx.shop.slug, 'Heureku používá jen testovací e-shop (ruční náklad)');
      assert.equal(f[ctx.fHeureka].zaklad, 3100, 'základ bez DPH');
      assert.equal(f[ctx.fHeureka].vObdobi, 3100, 'celý měsíc DUZP v období');
      assert.equal(f[ctx.fHeureka].mesic, '2019-03');
      assert.equal(f[ctx.fHeureka].url, await verejna(sql, `/ucetnictvi/prijate-faktury/${ctx.fHeureka}`), 'odkaz na fakturu s veřejným ID');
      assert.match(f[ctx.fHeureka].url, /\/[0-9a-f]{32}$/);

      assert.equal(f[ctx.fSeznam]?.stav, 'api');
      assert.equal(f[ctx.fSeznam].vObdobi, 0, 'ke kontrole se nepočítá');

      assert.equal(f[ctx.fBezKurzu]?.stav, 'bez-kurzu');
      assert.ok(d.varovani.some(v => v.typ === 'bez-kurzu'), 'chybějící kurz je vidět');

      assert.ok(!f[ctx.fCloud], 'Google Cloud není reklama');
      assert.ok(!f[ctx.fStorno], 'storno se nepočítá');

      assert.equal(d.souhrn.nakladyFaktury, 3100);
      assert.equal(d.souhrn.naklady, 3400, '300 z API + 3 100 z faktury');
      assert.equal(d.faktury.zapocteno, 3100);
      assert.equal(d.faktury.kontrola, 350);
    });

    test('po měsících: fakturováno proti API a rozdíl', async () => {
      const d = await data('obdobi=vlastni&od=2019-03-01&do=2019-04-30');
      const duben = d.mesice.find(m => m.mesic === '2019-04' && m.platform === 'sklik');
      assert.deepEqual([duben?.api, duben?.faktury, duben?.rozdil], [300, 350, 50]);
      const brezen = d.mesice.find(m => m.mesic === '2019-03' && m.platform === 'heureka');
      assert.equal(brezen?.faktury, 3100);
      assert.equal(brezen.rozdil, null, 'bez API a ručního nákladu není s čím srovnat');
    });

    test('část měsíce: faktura se rozpočítá po dnech', async () => {
      const d = await data('obdobi=vlastni&od=2019-03-01&do=2019-03-10');
      const f = d.faktury.polozky.find(x => x.id === ctx.fHeureka);
      assert.equal(f.vObdobi, 1000, '3 100 / 31 dní × 10');
      assert.equal(d.souhrn.nakladyFaktury, 1000);
    });

    test('víc e-shopů: faktura se rozpočítá podle nákladů z API v měsíci', async () => {
      const KVETEN = 'obdobi=vlastni&od=2019-05-01&do=2019-05-31';
      const vse = (await data(KVETEN)).faktury.polozky.find(x => x.id === ctx.fGoogle);
      assert.equal(vse?.stav, 'api', 'měsíc má data z API, faktura je ke kontrole');
      assert.equal(vse.eshop, null);
      assert.equal(vse.rozpocet, 'mesic');
      assert.deepEqual(vse.podily, [{ eshop: ctx.shop.slug, podil: 0.25 }, { eshop: ctx.shop2.slug, podil: 0.75 }]);
      assert.equal(vse.zaklad, 1000, 've výběru všech e-shopů celá');

      for (const [eshop, podil, api] of [[ctx.shop, 0.25, 100], [ctx.shop2, 0.75, 300]]) {
        const d = await data(`eshop=${encodeURIComponent(eshop.slug)}&${KVETEN}`);
        const f = d.faktury.polozky.find(x => x.id === ctx.fGoogle);
        assert.deepEqual([f?.podil, f?.zaklad, f?.zakladCely], [podil, 1000 * podil, 1000], eshop.slug);
        assert.equal(d.faktury.kontrola, 1000 * podil);
        const radek = d.mesice.find(m => m.mesic === '2019-05' && m.platform === 'google_ads');
        assert.deepEqual([radek?.api, radek?.faktury, radek?.rozdil], [api, 1000 * podil, 1000 * podil - api], `${eshop.slug}: fakturováno proti API`);
        assert.equal(d.souhrn.nakladyFaktury, 0, 'kontrolní faktura se nepočítá');
      }
    });

    test('shoda částky: faktura patří celá e-shopu, jehož náklad z API odpovídá', async () => {
      const CERVEN = 'obdobi=vlastni&od=2019-06-01&do=2019-06-30';
      const vse = (await data(CERVEN)).faktury.polozky.find(x => x.id === ctx.fGoogleCerven);
      assert.equal(vse?.eshop, ctx.shop2.slug, '1 990 proti 2 000 z API je v toleranci 2 %');
      assert.equal(vse.rozpocet, 'castka');
      assert.deepEqual(vse.podily, [{ eshop: ctx.shop2.slug, podil: 1 }]);
      assert.equal(vse.stav, 'api');

      const druhy = await data(`eshop=${encodeURIComponent(ctx.shop2.slug)}&${CERVEN}`);
      assert.equal(druhy.faktury.polozky.find(x => x.id === ctx.fGoogleCerven)?.zaklad, 1990, 'celá');
      const prvni = await data(`eshop=${encodeURIComponent(ctx.shop.slug)}&${CERVEN}`);
      assert.ok(!prvni.faktury.polozky.some(x => x.id === ctx.fGoogleCerven), 'druhý e-shop fakturu nevidí');
    });

    test('vznik e-shopu: před ním faktura e-shopu nepatří', async () => {
      // Únor: Google používají oba e-shopy, fungoval jen první (založení).
      const unor = (await data('obdobi=vlastni&od=2019-02-01&do=2019-02-28')).faktury.polozky.find(x => x.id === ctx.fGoogleUnor);
      assert.equal(unor?.eshop, ctx.shop.slug);
      assert.equal(unor.rozpocet, null, 'jediný fungující e-shop, nic se nerozpočítává');
      assert.equal(unor.stav, 'zapocteno');

      // Prosinec 2018: nefungoval žádný, faktura je jen v součtu.
      const PROSINEC = 'obdobi=vlastni&od=2018-12-01&do=2018-12-31';
      const vse = await data(PROSINEC);
      const drive = vse.faktury.polozky.find(x => x.id === ctx.fHeurekaDrive);
      assert.equal(drive?.eshop, null);
      assert.deepEqual(drive.podily, []);
      assert.equal(drive.bezEshopu, 'pred-vznikem');
      assert.equal(drive.stav, 'zapocteno');
      assert.equal(vse.souhrn.nakladyFaktury, 600, 've výběru všech e-shopů se počítá');
      assert.equal(vse.faktury.nepriradene, 1);
      const jeden = await data(`eshop=${encodeURIComponent(ctx.shop.slug)}&${PROSINEC}`);
      assert.ok(!jeden.faktury.polozky.some(x => x.id === ctx.fHeurekaDrive), 'e-shop ji nevidí');
      assert.equal(jeden.souhrn.nakladyFaktury, 0);
    });
  });

  test('ruční náklady: založit, odmítnout špatné období, smazat jen vlastní e-shop', async () => {
    const seznam = await get(`/marketing/naklady?eshop=${encodeURIComponent(ctx.shop.slug)}`);
    assert.equal(seznam.status, 200);
    assert.ok((await seznam.text()).includes('kredit test'));

    let res = await post('/marketing/naklady/vytvorit', { eshop: ctx.shop.slug, platform: 'meta', date_from: ctx.od, date_to: ctx.dnes, amount: '250,5', note: 'test meta' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `/marketing/naklady?eshop=${encodeURIComponent(ctx.shop.slug)}&saved=1`);
    const [n] = await sql`SELECT * FROM marketing_manual_costs WHERE shop_id = ${ctx.shop.id} AND platform = 'meta'`;
    assert.ok(n, 'náklad uložený');
    assert.equal(Number(n.amount), 250.5);
    assert.equal(n.created_by, ctx.userId);

    res = await post('/marketing/naklady/vytvorit', { eshop: ctx.shop.slug, platform: 'meta', date_from: ctx.dnes, date_to: ctx.od, amount: '10' });
    assert.match(res.headers.get('location'), /error=obdobi/);
    res = await post('/marketing/naklady/vytvorit', { eshop: ctx.shop.slug, platform: 'meta', date_from: ctx.od, date_to: ctx.dnes, amount: '-5' });
    assert.match(res.headers.get('location'), /error=castka/);
    res = await post('/marketing/naklady/vytvorit', { eshop: ctx.shop.slug, platform: 'tiktok', date_from: ctx.od, date_to: ctx.dnes, amount: '5' });
    assert.match(res.headers.get('location'), /error=platforma/);

    // Smazání přes cizí e-shop (Toneráček) náklad nechá
    res = await post(`/marketing/naklady/${n.id}/smazat`, { eshop: 'toneracek' });
    assert.equal(res.status, 302);
    assert.ok((await sql`SELECT 1 FROM marketing_manual_costs WHERE id = ${n.id}`).length, 'cizí e-shop nesmaže');
    res = await post(`/marketing/naklady/${n.id}/smazat`, { eshop: ctx.shop.slug });
    assert.equal(res.status, 302);
    assert.equal((await sql`SELECT 1 FROM marketing_manual_costs WHERE id = ${n.id}`).length, 0, 'vlastní e-shop smaže');
  });

  test('synchronizace: stránka se vykreslí, ruční běh jen správce', async () => {
    const res = await get(`/marketing/sync?eshop=${encodeURIComponent(ctx.shop.slug)}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Napojené platformy'));
    assert.ok(html.includes('Poslední běhy'));

    const bezny = await post('/marketing/sync/spustit', { eshop: ctx.shop.slug, platform: 'vse' }, ctx.beznyCookie);
    assert.equal(bezny.status, 403);
    const admin = await post('/marketing/sync/spustit', { eshop: ctx.shop.slug, platform: 'vse' });
    assert.equal(admin.status, 302, 'správce dostane přesměrování (sync nasazený, nebo hlášku, že není)');
    assert.match(admin.headers.get('location'), /^\/marketing\/sync\?eshop=/);
  });

  test('přístupová matice: odebrané právo dá 403, bez záznamu vidí', async () => {
    assert.equal((await get('/marketing', ctx.beznyCookie)).status, 200);
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.beznyId}, 'marketing.prehled', FALSE)`;
    assert.equal((await get('/marketing', ctx.beznyCookie)).status, 403);
    assert.equal((await get('/marketing/naklady', ctx.beznyCookie)).status, 200, 'jiná položka sekce zůstává');
  });
});
