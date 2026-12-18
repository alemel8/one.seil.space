// Nastavení e-shopu: klíče pro /api/eshop a tajemství pro podání balíku.
//
// Klíč se ukáže jednou přímo v odpovědi (ne v URL, kde by skončil v logu)
// a v databázi zůstane jen jeho SHA-256 otisk. Toneráčku se klíč pro
// /api/eshop nevydává – má vlastní API a účty v crm_contacts – a ani
// tajemství pro balíky: jede na SHOP_WEBHOOK_SECRET z prostředí. Starší
// klíče z api_keys a /api/v1 jsou od 26. 10. 2026 pryč – klíče se vydávají
// jen tady.
//
// Jede proti běžícímu serveru a testovací databázi; přihlášení obchází
// vložením session. Zakládá si vlastní e-shop a správce a po sobě je uklidí.
// Detail e-shopu má v adrese veřejné ID (src/verejne-adresy.js): server ho
// vrací v přesměrováních i v odkazech a formulářích, stará adresa s číselným
// id přesměruje (GET) nebo dál projde (POST).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/eshop-nastaveni.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { verejna } from './pomocnici/verejne.js';

const BASE   = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const SECRET = process.env.SESSION_SECRET || 'one-seil-space-secret-change-in-production-32chars';
const r = crypto.randomBytes(4).toString('hex');

function lokalniDatabaze() {
  const url = process.env.DATABASE_URL || '';
  const host = url ? new URL(url).hostname : '';
  if (!['127.0.0.1', 'localhost'].includes(host) && process.env.TEST_DB_ALLOW_REMOTE !== '1') {
    throw new Error(`Test zakládá e-shopy a klíče – DATABASE_URL musí mířit na 127.0.0.1/localhost, ne na "${host}"`);
  }
  return url;
}

let sql;
const uklid = { shops: [], users: [], sids: [] };
const ctx = {};

// Adresa detailu e-shopu s veřejným ID, stará adresa s číselným id a staré id
// v HTML (s hranicí za id, ať 12 nenajde i 123).
const adr = (shop, q = '') => `/nastaveni/eshopy/${shop.public_id}${q}`;
const stara = (shop, q = '') => `/nastaveni/eshopy/${shop.id}${q}`;
const stareId = (shop) => new RegExp(`/nastaveni/eshopy/${shop.id}(?![0-9A-Za-z])`);
const NEZNAME_VEREJNE_ID = '0123456789abcdef0123456789abcdef';

async function prihlas(userId) {
  const sid = 'test' + crypto.randomBytes(12).toString('hex');
  const sig = crypto.createHmac('sha256', SECRET).update(sid).digest('base64').replace(/=/g, '');
  uklid.sids.push(sid);
  await sql`
    INSERT INTO session (sid, sess, expire) VALUES (${sid},
      ${{ cookie: { originalMaxAge: 28800000, httpOnly: true, path: '/', sameSite: 'lax', secure: false }, userId }},
      ${new Date(Date.now() + 3600_000)})
  `;
  return `sessionId=${sid}.${sig}`;
}

const get  = (p) => fetch(BASE + p, { headers: { cookie: ctx.cookie }, redirect: 'manual' });
const post = (p, body = {}) => fetch(BASE + p, {
  method: 'POST', redirect: 'manual',
  headers: { cookie: ctx.cookie, 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(body),
});

before(async () => {
  sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
  const health = await fetch(BASE + '/health').catch(() => null);
  assert.ok(health?.ok, `server neběží na ${BASE}`);

  const [u] = await sql`
    INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
    VALUES (${`nast-${r}@example.invalid`}, 'x', 'Test', 'Správce', TRUE) RETURNING id`;
  uklid.users.push(u.id);
  ctx.userId = u.id;
  ctx.cookie = await prihlas(u.id);

  const [bezny] = await sql`
    INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
    VALUES (${`nast-bezny-${r}@example.invalid`}, 'x', 'Test', 'Běžný', FALSE) RETURNING id`;
  uklid.users.push(bezny.id);
  ctx.beznyCookie = await prihlas(bezny.id);

  const [shop] = await sql`
    INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
    VALUES (${`test-nast-${r}`}, ${`Dílna nastavení ${r}`}, 'https://example.invalid', TRUE,
            'Dílna test', 'noreply@example.invalid')
    RETURNING *`;
  uklid.shops.push(shop.id);
  ctx.shop = shop;
  [ctx.toneracek] = await sql`SELECT * FROM shops WHERE slug = 'toneracek'`;
  assert.ok(ctx.toneracek, 'migrace 030 zakládá e-shop toneracek');
  for (const s of [ctx.shop, ctx.toneracek]) {
    assert.match(s.public_id, /^[0-9a-f]{32}$/, 'e-shop má veřejné ID');
    assert.equal(await verejna(sql, stara(s)), adr(s));
  }
});

after(async () => {
  if (!sql) return;
  const shops = uklid.shops.length ? uklid.shops : [0];
  await sql`DELETE FROM api_keys WHERE shop_id = ANY(${shops})`;
  await sql`DELETE FROM shops WHERE id = ANY(${shops})`;
  if (uklid.sids.length)  await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
  if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
  await sql.end();
});

// ── Nastavení e-shopu ──────────────────────────────────────────

describe('nastavení: klíče pro /api/eshop a tajemství pro balíky', () => {
  test('klíč se ukáže jednou, v databázi je jen otisk a hned funguje', async () => {
    const res = await post(adr(ctx.shop, '/eshop-klic/vytvorit'), { label: 'test admin' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const html = await res.text();
    const klic = html.match(/<code[^>]*>([0-9a-f]{64})<\/code>/)?.[1];
    assert.ok(klic, 'nový klíč je v odpovědi');
    assert.doesNotMatch(html, stareId(ctx.shop), 'stránka s klíčem odkazuje na e-shop veřejným ID');
    const hash = crypto.createHash('sha256').update(klic).digest('hex');
    const [k] = await sql`SELECT * FROM eshop_api_keys WHERE shop_id = ${ctx.shop.id} AND key_hash = ${hash}`;
    assert.ok(k, 'otisk je uložený');
    assert.equal(k.label, 'test admin');
    assert.equal(k.created_by, ctx.userId);
    const vse = JSON.stringify(await sql`SELECT * FROM eshop_api_keys WHERE shop_id = ${ctx.shop.id}`);
    assert.ok(!vse.includes(klic), 'klíč sám v databázi není');

    const api = await fetch(`${BASE}/api/eshop/orders?email=x@example.invalid`, { headers: { authorization: `Bearer ${klic}` } });
    assert.equal(api.status, 200);

    const detail = await (await get(adr(ctx.shop, '?tab=napojeni'))).text();
    assert.ok(detail.includes(hash.slice(0, 8)), 'detail ukazuje otisk');
    assert.ok(!detail.includes(klic), 'detail klíč neukazuje');
    assert.ok(detail.includes(`action="${adr(ctx.shop, `/eshop-klic/${k.id}/zrusit`)}"`), 'zrušení klíče míří na veřejnou adresu');

    const zrus = await post(adr(ctx.shop, `/eshop-klic/${k.id}/zrusit`));
    assert.equal(zrus.status, 302);
    assert.equal(zrus.headers.get('location'), adr(ctx.shop, '?tab=napojeni&saved=1'), 'vrátí na záložku Napojení');
    const po = await fetch(`${BASE}/api/eshop/orders?email=x@example.invalid`, { headers: { authorization: `Bearer ${klic}` } });
    assert.equal(po.status, 401);
  });

  test('Toneráčku se vydá klíč jen pro katalog webu', async () => {
    const pred = (await sql`SELECT id FROM eshop_api_keys WHERE shop_id = ${ctx.toneracek.id}`).map((k) => k.id);
    const res = await post(adr(ctx.toneracek, '/eshop-klic/vytvorit'), { label: 'katalog test' });
    assert.equal(res.status, 200);
    const html = await res.text();
    const klic = html.match(/<code[^>]*>([0-9a-f]{64})<\/code>/)?.[1];
    try {
      assert.ok(klic, 'klíč se ukáže jednou');
      assert.ok(html.includes('jako <code>SEIL_ESHOP_API_KEY</code> (otevře jen katalog)'), 'kam klíč patří');

      const h = { authorization: `Bearer ${klic}` };
      for (const cesta of ['/api/eshop/orders?email=x@example.invalid', '/api/eshop/users?email=x@example.invalid',
        '/api/eshop/slevove-kody/ABC', '/api/eshop/katalog', '/api/eshop/sklad']) {
        const r = await fetch(BASE + cesta, { headers: h });
        assert.equal(r.status, 403, cesta);
        assert.equal((await r.json()).kod, 'jen-katalog', cesta);
      }
      const objednavka = await fetch(`${BASE}/api/eshop/orders`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: '{}' });
      assert.equal(objednavka.status, 403, 'objednávka přes /api/eshop neprojde');
      const sortiment = await fetch(`${BASE}/api/eshop/sortiment`, { headers: h });
      assert.ok(![401, 403].includes(sortiment.status), `katalog klíč pustí (${sortiment.status})`);

      const detail = await (await get(adr(ctx.toneracek, '?tab=napojeni'))).text();
      assert.ok(detail.includes('otevře <strong>jen katalog</strong>'), 'vysvětlení u klíčů');
      assert.ok(detail.includes(`action="${adr(ctx.toneracek, '/eshop-klic/vytvorit')}"`), 'formulář na klíč');
      assert.ok(!detail.includes(klic), 'detail klíč neukazuje');
      assert.ok(!detail.includes(adr(ctx.toneracek, '/webhook-secret')), 'bez formuláře na tajemství');
      assert.doesNotMatch(detail, stareId(ctx.toneracek), 'staré id e-shopu v odkazech není');
      assert.ok(detail.includes('proměnnou <code>SHOP_WEBHOOK_SECRET</code>'), 'vysvětlení, odkud Toneráček bere tajemství');
    } finally {
      await sql`DELETE FROM eshop_api_keys WHERE shop_id = ${ctx.toneracek.id} AND NOT (id = ANY(${pred}::int[]))`;
    }
  });

  test('Toneráčku nejde tajemství pro balíky vygenerovat, nastavit ani smazat', async () => {
    const vlastni = 'n'.repeat(40);
    for (const telo of [{ akce: 'vygenerovat' }, { akce: 'nastavit', webhook_secret: vlastni }, { akce: 'vymazat' }]) {
      const res = await post(adr(ctx.toneracek, '/webhook-secret'), telo);
      assert.equal(res.status, 302, telo.akce);
      assert.equal(res.headers.get('location'), adr(ctx.toneracek, '?tab=napojeni&error=webhook-secret-toneracek'));
    }
    // Ne „před = po“: test expedice si sloupec Toneráčku souběžně na chvíli
    // nastavuje, aby ověřil, že ho podání balíku ignoruje.
    const [po] = await sql`SELECT webhook_secret FROM shops WHERE id = ${ctx.toneracek.id}`;
    assert.notEqual(po.webhook_secret, vlastni, 'vlastní tajemství se neuložilo');
    assert.doesNotMatch(po.webhook_secret, /^[0-9a-f]{64}$/, 'vygenerované tajemství se neuložilo');

    const html = await (await get(adr(ctx.toneracek, '?tab=napojeni&error=webhook-secret-toneracek'))).text();
    assert.ok(html.includes('vlastní tajemství se mu tady nenastavuje'));
  });

  test('tajemství pro podání balíku: vygenerovat, odmítnout krátké, smazat', async () => {
    const bez = await (await get(adr(ctx.shop, '?tab=napojeni'))).text();
    assert.ok(bez.includes('Chybí tajemství – balíky se u převodu nepodají'), 'e-shop bez tajemství vidí varování');
    assert.ok(!bez.includes('Použít globální'), 'globální tajemství (Toneráčku) se jinému e-shopu nenabízí');
    assert.ok(bez.includes(`action="${adr(ctx.shop, '/webhook-secret')}"`), 'formulář tajemství míří na veřejnou adresu');

    const res = await post(adr(ctx.shop, '/webhook-secret'), { akce: 'vygenerovat' });
    assert.equal(res.status, 200);
    const secret = (await res.text()).match(/<code[^>]*>([0-9a-f]{64})<\/code>/)?.[1];
    assert.ok(secret);
    let [s] = await sql`SELECT webhook_secret FROM shops WHERE id = ${ctx.shop.id}`;
    assert.equal(s.webhook_secret, secret);

    const kratke = await post(adr(ctx.shop, '/webhook-secret'), { akce: 'nastavit', webhook_secret: 'kratke' });
    assert.equal(kratke.headers.get('location'), adr(ctx.shop, '?tab=napojeni&error=webhook-secret'));
    [s] = await sql`SELECT webhook_secret FROM shops WHERE id = ${ctx.shop.id}`;
    assert.equal(s.webhook_secret, secret, 'krátké tajemství se neuloží');

    const vlastni = 'v'.repeat(40);
    await post(adr(ctx.shop, '/webhook-secret'), { akce: 'nastavit', webhook_secret: vlastni });
    [s] = await sql`SELECT webhook_secret FROM shops WHERE id = ${ctx.shop.id}`;
    assert.equal(s.webhook_secret, vlastni);
    const detail = await (await get(adr(ctx.shop, '?tab=napojeni'))).text();
    assert.ok(!detail.includes(vlastni), 'tajemství se v administraci neukazuje');
    assert.ok(detail.includes(crypto.createHash('sha256').update(vlastni).digest('hex').slice(0, 8)), 'jen otisk');
    assert.ok(!detail.includes('Chybí tajemství'));

    await post(adr(ctx.shop, '/webhook-secret'), { akce: 'vymazat' });
    [s] = await sql`SELECT webhook_secret FROM shops WHERE id = ${ctx.shop.id}`;
    assert.equal(s.webhook_secret, '');
  });

  test('starší API klíče a /api/v1 jsou pryč – klíč se vydává jen v detailu e-shopu', async () => {
    // Vydání i deaktivace starého klíče už neexistují a nic nezaloží.
    assert.equal((await post('/nastaveni/eshopy/api-klic/vytvorit', { shop_id: String(ctx.shop.id) })).status, 404);
    assert.equal((await post('/nastaveni/eshopy/api-klic/1/deaktivovat')).status, 404);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM api_keys WHERE shop_id = ${ctx.shop.id}`;
    assert.equal(n, 0);

    // Ani platný starý klíč neotevře /api/v1 (dřív četlo a měnilo všechny kontakty v CRM).
    const stary = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO api_keys (key, shop_id, active) VALUES (${stary}, ${ctx.shop.id}, TRUE)`;
    for (const cesta of ['/api/v1/customers', '/api/v1/orders', '/api/docs']) {
      const res = await fetch(BASE + cesta, { headers: { 'x-api-key': stary }, redirect: 'manual' });
      assert.notEqual(res.status, 200, `${cesta} nesmí odpovědět 200`);
      assert.ok([302, 404].includes(res.status), `${cesta}: čekal jsem 404 nebo přesměrování na přihlášení, ne ${res.status}`);
    }

    // Přehled i detail nabízí jen nový způsob.
    const prehled = await (await get('/nastaveni/eshopy')).text();
    assert.ok(!prehled.includes('api-klic'), 'přehled bez starých klíčů');
    assert.ok(!prehled.includes('+ Nový klíč'));
    assert.ok(prehled.includes(`href="${adr(ctx.shop)}"`), 'přehled odkazuje na detail e-shopu veřejným ID');
    assert.doesNotMatch(prehled, stareId(ctx.shop), 'staré id e-shopu v přehledu není');
    const detail = await (await get(adr(ctx.shop, '?tab=napojeni'))).text();
    assert.ok(!detail.includes('api-klic') && !detail.includes('/api/v1'), 'detail bez starých klíčů');
    assert.ok(detail.includes(`action="${adr(ctx.shop, '/eshop-klic/vytvorit')}"`), 'detail vydává klíč pro /api/eshop');
  });
});

// ── Detail e-shopu po záložkách ────────────────────────────────

describe('detail e-shopu po záložkách', () => {
  const detail = async (q = '') => {
    const res = await get(adr(ctx.shop, q));
    assert.equal(res.status, 200, q);
    return res.text();
  };

  test('stará adresa přesměruje na veřejnou i s dotazem, nesprávce se ID nedozví, neznámé veřejné ID je 404', async () => {
    for (const q of ['', '?tab=napojeni', '?tab=zakladni&upravit=1']) {
      const res = await get(stara(ctx.shop, q));
      assert.equal(res.status, 302, q);
      assert.equal(res.headers.get('location'), adr(ctx.shop, q), q);
    }
    const bezny = await fetch(BASE + stara(ctx.shop), { headers: { cookie: ctx.beznyCookie }, redirect: 'manual' });
    assert.equal(bezny.status, 403, 'nesprávce dostane 403, ne přesměrování');
    assert.equal(bezny.headers.get('location'), null);
    assert.ok(!(await bezny.text()).includes(ctx.shop.public_id));

    assert.equal((await get(`/nastaveni/eshopy/${NEZNAME_VEREJNE_ID}`)).status, 404);
    assert.equal((await post(`/nastaveni/eshopy/${NEZNAME_VEREJNE_ID}/zakladni`, { name: 'x', active: '1' })).status, 404);
  });

  test('bez ?tab= i s neznámým klíčem se otevřou Základní informace', async () => {
    for (const q of ['', '?tab=nesmysl', '?tab=identita&tab=zakladni']) {
      const html = await detail(q);
      assert.ok(html.includes(`action="${adr(ctx.shop, '/zakladni')}"`), `${q}: formulář základních informací`);
      assert.ok(/class="tab active" aria-current="page">Základní informace</.test(html), `${q}: aktivní záložka`);
      assert.match(html, /<input[^>]*name="active"[^>]*checked/, `${q}: přepínač je předvyplněný stavem e-shopu`);
      assert.ok(!html.includes(`${adr(ctx.shop, '/identita')}"`), `${q}: identita je na jiné záložce`);
      assert.doesNotMatch(html, stareId(ctx.shop), `${q}: staré id e-shopu v odkazech není`);
    }
  });

  test('každá záložka ukazuje svůj obsah a vrací na sebe', async () => {
    const markery = {
      identita:     'name="email_from_name"',
      napojeni:     adr(ctx.shop, '/eshop-klic/vytvorit'),
      expedice:     'name="warehouse_email"',
      marketing:    'name="marketing_margin_pct"',
      healthchecky: 'id="modalAddCheck"',
    };
    for (const [tab, marker] of Object.entries(markery)) {
      const html = await detail(`?tab=${tab}`);
      assert.ok(html.includes(marker), `${tab} má svůj obsah`);
      assert.ok(html.includes('class="tab active" aria-current="page">'), `${tab} má aktivní záložku`);
      assert.ok(!html.includes(`action="${adr(ctx.shop, '/zakladni')}"`), `${tab} nemá formulář základních informací`);
      assert.doesNotMatch(html, stareId(ctx.shop), `${tab}: staré id e-shopu v odkazech není`);
    }
    const health = await detail('?tab=healthchecky');
    assert.ok(health.includes(`value="${adr(ctx.shop, '?tab=healthchecky')}"`), 'healthchecky se vrací na svou záložku');
  });

  test('režim úprav: tužka jen u záložek s formulářem, ?upravit=1 otevře pole, chyba cizího formuláře ne', async () => {
    let html = await detail('?tab=zakladni');
    assert.ok(html.includes('data-rezim="zobrazeni"'), 'výchozí je zobrazení');
    assert.ok(html.includes(`href="${adr(ctx.shop, '?tab=zakladni&amp;upravit=1')}" class="btn btn-outline btn-ikona upravit-otevrit"`), 'tužka vede bez JS na ?upravit=1');
    assert.ok(html.includes('form="formZakladni" class="btn btn-primary upravit-ulozit"'), 'Uložit míří na formulář záznamu');
    assert.ok(html.includes('id="formZakladni" class="upravitelne"'), 'formulář záznamu je označený');

    html = await detail('?tab=zakladni&upravit=1');
    assert.ok(html.includes('data-rezim="upravy"'), '?upravit=1 otevře úpravy i bez JavaScriptu');

    for (const tab of ['identita', 'expedice', 'marketing']) {
      assert.ok((await detail(`?tab=${tab}`)).includes('upravit-otevrit'), `${tab} má tužku`);
    }
    for (const q of ['?tab=napojeni&upravit=1', '?tab=healthchecky&upravit=1']) {
      html = await detail(q);
      assert.ok(html.includes('data-rezim="zobrazeni"') && !html.includes('upravit-otevrit') && !html.includes('upravit-ulozit'), `${q}: bez formuláře záznamu není tužka ani úpravy`);
    }

    // chyba formuláře platformy nesmí otevřít formulář marže – režim se bere jen z upravit=1
    html = await detail('?tab=marketing&error=marketing-platforma');
    assert.ok(html.includes('data-rezim="zobrazeni"'), 'chyba cizího formuláře úpravy neotevře');
  });

  test('Základní informace: název, URL a stav se uloží, slug zůstane', async () => {
    let res = await post(adr(ctx.shop, '/zakladni'), { name: `Nový název ${r}`, url: 'https://novy.example.invalid', slug: 'podvrzeny' });
    assert.equal(res.headers.get('location'), adr(ctx.shop, '?tab=zakladni&saved=1'));
    let [s] = await sql`SELECT name, url, active, slug FROM shops WHERE id = ${ctx.shop.id}`;
    assert.equal(s.name, `Nový název ${r}`);
    assert.equal(s.url, 'https://novy.example.invalid');
    assert.equal(s.active, false, 'bez pole active je e-shop vypnutý');
    assert.equal(s.slug, ctx.shop.slug, 'slug se podvrženým polem nemění');

    // Formulář otevřený před přechodem posílá na starou adresu: projde a vrátí na veřejnou.
    res = await post(stara(ctx.shop, '/zakladni'), { name: ctx.shop.name, url: ctx.shop.url, active: '1' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), adr(ctx.shop, '?tab=zakladni&saved=1'));
    [s] = await sql`SELECT name, url, active FROM shops WHERE id = ${ctx.shop.id}`;
    assert.deepEqual([s.name, s.url, s.active], [ctx.shop.name, ctx.shop.url, true]);

    res = await post(adr(ctx.shop, '/zakladni'), { name: '   ', active: '1' });
    assert.equal(res.headers.get('location'), adr(ctx.shop, '?tab=zakladni&error=zakladni-nazev&upravit=1'));
    for (const url of ['example.invalid', 'ftp://example.invalid', 'https://a b']) {
      res = await post(adr(ctx.shop, '/zakladni'), { name: 'x', url, active: '1' });
      assert.equal(res.headers.get('location'), adr(ctx.shop, '?tab=zakladni&error=zakladni-url&upravit=1'), url);
    }
    [s] = await sql`SELECT name, url, active FROM shops WHERE id = ${ctx.shop.id}`;
    assert.deepEqual([s.name, s.url, s.active], [ctx.shop.name, ctx.shop.url, true], 'neplatná data nic nezapsala');
  });

  test('chyby identity a expedice vrací otevřený formulář, neplatné hodnoty nic nezapíšou', async () => {
    const id = ctx.shop.id;
    const [pred] = await sql`SELECT email_from_address, color_primary, warehouse_email, warehouse_email_bcc FROM shops WHERE id = ${id}`;
    const pripady = [
      ['identita', { email_from_address: 'x@seil.cz' }, 'firemni-adresa'],
      ['identita', { email_from_address: 'x@example.invalid', color_primary: '#fff"><img src=x>' }, 'identita-barva'],
      ['identita', { email_from_address: 'x@example.invalid', color_on_primary_soft: 'modrá' }, 'identita-barva'],
      ['expedice', { warehouse_email: 'bez-zavinace' }, 'sklad-email'],
      ['expedice', { warehouse_email: 'a@example.invalid', warehouse_email_bcc: 'bez-zavinace' }, 'sklad-kopie'],
      ['expedice', { warehouse_email: 'a@example.invalid', warehouse_dispatch_since: '1.1.2026' }, 'sklad-datum'],
      ['expedice', { warehouse_email: 'a@example.invalid', warehouse_dispatch_since: '2026-02-30' }, 'sklad-datum'],
    ];
    for (const [zalozka, telo, kod] of pripady) {
      const res = await post(adr(ctx.shop, `/${zalozka}`), telo);
      assert.equal(res.headers.get('location'), adr(ctx.shop, `?tab=${zalozka}&error=${kod}&upravit=1`), kod);
    }
    const [po] = await sql`SELECT email_from_address, color_primary, warehouse_email, warehouse_email_bcc FROM shops WHERE id = ${id}`;
    assert.deepEqual(po, pred);
  });

  test('identita: potvrzení přijaté platby, okamžik zapnutí jen při přepnutí z vypnuto na zapnuto', async () => {
    const id = ctx.shop.id;
    const stav = async () => {
      const [s] = await sql`SELECT potvrzeni_platby, potvrzeni_platby_od FROM shops WHERE id = ${id}`;
      return [s.potvrzeni_platby, s.potvrzeni_platby_od?.toISOString() ?? null];
    };
    const identita = (extra) => post(adr(ctx.shop, '/identita'), {
      email_from_name: 'Dílna test', email_from_address: 'noreply@example.invalid', ...extra,
    });
    const DRIV = '2026-12-01T00:00:00.000Z';
    assert.deepEqual(await stav(), [false, null], 'nový e-shop má potvrzení vypnuté');

    const res = await identita({ ma_potvrzeni_platby: '1', potvrzeni_platby: '1' });
    assert.equal(res.headers.get('location'), adr(ctx.shop, '?tab=identita&saved=1'));
    const [zapnuto, od] = await stav();
    assert.equal(zapnuto, true);
    assert.ok(Math.abs(Date.now() - new Date(od).getTime()) < 60_000, `okamžik zapnutí je teď, ne ${od}`);
    assert.match(await (await get(adr(ctx.shop, '?tab=identita'))).text(), /Zapnuto od \d{1,2}\. \d{1,2}\. \d{4}: po spárování platby/);

    // Uložení se zapnutým přepínačem (změna jiného pole identity) okamžik neposune.
    await sql`UPDATE shops SET potvrzeni_platby_od = ${DRIV} WHERE id = ${id}`;
    await identita({ ma_potvrzeni_platby: '1', potvrzeni_platby: 'on', tagline: 'Jiný slogan' });
    assert.deepEqual(await stav(), [true, DRIV]);
    // Formulář otevřený před nasazením (bez skrytého pole) přepínač nechá, jak byl.
    await identita({});
    assert.deepEqual(await stav(), [true, DRIV]);
    // Vypnutí okamžik nechá, nové zapnutí ho posune.
    await identita({ ma_potvrzeni_platby: '1' });
    assert.deepEqual(await stav(), [false, DRIV]);
    await identita({ ma_potvrzeni_platby: '1', potvrzeni_platby: '1' });
    const [znovu, odZnovu] = await stav();
    assert.equal(znovu, true);
    assert.ok(Math.abs(Date.now() - new Date(odZnovu).getTime()) < 60_000, 'nové zapnutí platí od teď');

    await identita({ ma_potvrzeni_platby: '1' });
    assert.equal((await stav())[0], false);
  });

  test('URL s HTML znaky nebo cizím schématem neprojde ani při založení e-shopu', async () => {
    const slug = `url-${crypto.randomBytes(3).toString('hex')}`;
    for (const url of ['javascript:alert(1)', 'https://x.example.invalid/"<img>']) {
      const res = await post('/nastaveni/eshopy/vytvorit', { name: 'Zlá URL', slug, url });
      assert.equal(res.headers.get('location'), '/nastaveni/eshopy?error=url', url);
    }
    const res = await post(adr(ctx.shop, '/zakladni'), { name: ctx.shop.name, url: 'https://x.example.invalid/"<img>', active: '1' });
    assert.equal(res.headers.get('location'), adr(ctx.shop, '?tab=zakladni&error=zakladni-url&upravit=1'));
    assert.equal((await sql`SELECT 1 FROM shops WHERE slug = ${slug}`).length, 0);
  });

  test('Toneráček zůstane aktivní, i když formulář active nepošle', async () => {
    const [pred] = await sql`SELECT name, url, active FROM shops WHERE id = ${ctx.toneracek.id}`;
    const res = await post(adr(ctx.toneracek, '/zakladni'), { name: pred.name, url: pred.url });
    assert.equal(res.headers.get('location'), adr(ctx.toneracek, '?tab=zakladni&saved=1'));
    const [po] = await sql`SELECT active FROM shops WHERE id = ${ctx.toneracek.id}`;
    assert.equal(po.active, pred.active);
    const html = await (await get(adr(ctx.toneracek, '?tab=zakladni'))).text();
    assert.ok(/name="active"[^>]*disabled/.test(html), 'přepínač Toneráčku je zašedlý');
  });

  test('slug se vypisuje escapovaný a při založení se hlídá', async () => {
    const zly = await post('/nastaveni/eshopy/vytvorit', { name: 'Zlý', slug: 'x<img src=x onerror=1>' });
    assert.equal(zly.headers.get('location'), '/nastaveni/eshopy?error=missing');
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM shops WHERE slug LIKE 'x<%'`;
    assert.equal(n, 0, 'e-shop s neplatným slugem nevznikl');
    assert.ok((await (await get('/nastaveni/eshopy?error=missing')).text()).includes('slug smí mít jen malá písmena'));

    // Databáze slug nehlídá (starší řádky) – šablona ho musí escapovat sama.
    const [divny] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`x<b>${r}`}, 'Divný slug', '', TRUE) RETURNING id, public_id`;
    uklid.shops.push(divny.id);
    const html = await (await get(adr(divny))).text();
    assert.ok(html.includes(`x&lt;b&gt;${r}`), 'slug je escapovaný');
    assert.ok(!html.includes(`x<b>${r}`), 'surový slug v HTML není');
  });

  test('nesprávce základní informace neuloží', async () => {
    for (const zaklad of [adr(ctx.shop), stara(ctx.shop)]) {
      const res = await fetch(`${BASE}${zaklad}/zakladni`, {
        method: 'POST', redirect: 'manual',
        headers: { cookie: ctx.beznyCookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ name: 'x', active: '1' }),
      });
      assert.equal(res.status, 403, zaklad);
    }
    const [s] = await sql`SELECT name FROM shops WHERE id = ${ctx.shop.id}`;
    assert.notEqual(s.name, 'x');
  });
});
