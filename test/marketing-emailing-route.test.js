// Marketing → Emailing (dřív Rozesílky): název záložky, stránka Publikum
// s nahráním CSV, nabídka segmentů podle e-shopu, náhled ve vzhledu
// Toneráčku a odhlášení přes API Toneráčku (/api/toneracek/odhlaseni,
// pole odmitaObchodniSdeleni u POST /api/toneracek/orders).
//
// Jede proti běžícímu serveru a testovací databázi bez RESEND_API_KEY,
// server musí mít TONERACEK_API_KEY stejný jako test (výchozí
// test-toneracek-key). Zakládá si e-shop, uživatele a kontakty, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> TONERACEK_API_KEY=<stejný jako server> \
//   node --test test/marketing-emailing-route.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { tokenAdresy } from '../src/rozesilky.js';

const r = crypto.randomBytes(4).toString('hex');
const KLIC_TONERACKU = process.env.TONERACEK_API_KEY || 'test-toneracek-key';
const ZAKLAD = '/marketing/rozesilky';
let sql;
const ctx = { sids: [], users: [], shops: [], emaily: [] };

const text = async (res) => ({ status: res.status, body: await res.text(), location: res.headers.get('location') });

async function api(method, path, body, klic = KLIC_TONERACKU) {
  const headers = { authorization: `Bearer ${klic}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await res.text();
  let data;
  try { data = JSON.parse(t); } catch { data = t; }
  return { status: res.status, body: data, headers: res.headers };
}

/** Nahrání CSV jako formulář multipart (pole před souborem jako v prohlížeči). */
function nahraj(cookie, shopSlug, zdroj, csv) {
  const form = new FormData();
  form.append('eshop', shopSlug);
  form.append('zdroj', zdroj);
  form.append('soubor', new Blob([csv], { type: 'text/csv' }), 'kontakty.csv');
  return fetch(`${BASE}${ZAKLAD}/publikum/nahrat`, { method: 'POST', headers: { cookie }, body: form, redirect: 'manual' });
}

describe('Emailing proti serveru', { skip: PRESKOCIT }, () => {
  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to, support_email, odhlaseni_na_webu)
      VALUES (${`eml-${r}`}, ${`Emailing ${r}`}, 'https://emailing.example.invalid', TRUE,
              'Emailing test', 'noreply@example.invalid', 'info@example.invalid', 'info@example.invalid', TRUE)
      RETURNING id, slug`;
    ctx.shops.push(s.id);
    ctx.shop = s;
    const [ton] = await sql`SELECT id, slug FROM shops WHERE slug = 'toneracek'`;
    ctx.ton = ton;
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`eml-admin-${r}@example.invalid`}, 'x', 'Test', 'Emailing', TRUE, TRUE) RETURNING id`;
    ctx.users.push(u.id);
    const { sid, cookie } = await prihlas(sql, u.id);
    ctx.sids.push(sid);
    ctx.cookie = cookie;
    ctx.http = pozadavky(cookie);
  });

  after(async () => {
    if (!sql) return;
    if (ctx.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${ctx.sids})`;
    if (ctx.emaily.length) {
      await sql`DELETE FROM rozesilky_adresy WHERE email = ANY(${ctx.emaily})`;
      await sql`DELETE FROM accounting_invoices WHERE order_id IN (SELECT id FROM shop_orders WHERE LOWER(email) = ANY(${ctx.emaily}))`;
      await sql`DELETE FROM shop_order_items WHERE order_id IN (SELECT id FROM shop_orders WHERE LOWER(email) = ANY(${ctx.emaily}))`;
      await sql`DELETE FROM shop_orders WHERE LOWER(email) = ANY(${ctx.emaily})`;
      await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${ctx.emaily})`;
    }
    if (ctx.shops.length) {
      await sql`DELETE FROM rozesilky WHERE shop_id = ANY(${ctx.shops})`;
      await sql`DELETE FROM rozesilky_adresy WHERE shop_id = ANY(${ctx.shops})`;
      await sql`DELETE FROM shops WHERE id = ANY(${ctx.shops})`;
    }
    if (ctx.users.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${ctx.users})`;
      await sql`DELETE FROM users WHERE id = ANY(${ctx.users})`;
    }
    await sql.end();
  });

  test('záložka se jmenuje Emailing, adresa zůstala', async () => {
    const res = await text(await ctx.http.get(`${ZAKLAD}?eshop=${ctx.shop.slug}`));
    assert.equal(res.status, 200);
    assert.match(res.body, /<h1>[\s\S]*?\/ Emailing<\/h1>/);
    assert.match(res.body, /href="\/marketing\/rozesilky"[^>]*>[\s\S]{0,80}Emailing/, 'položka menu');
    assert.match(res.body, /Segmenty a nahrání/);
  });

  test('nabídka segmentů bez pletařek u e-shopu, který žádné nemá', async () => {
    const res = await text(await ctx.http.get(`${ZAKLAD}?eshop=${ctx.shop.slug}`));
    assert.match(res.body, /<option value="zakaznici">Všichni zákazníci<\/option>/);
    assert.match(res.body, /<option value="souhlas">Se souhlasem s novinkami<\/option>/);
    assert.doesNotMatch(res.body, /value="pletarky"/);
    const vytvor = await ctx.http.post(`${ZAKLAD}/vytvorit`, { eshop: ctx.shop.slug, segment: 'pletarky' });
    assert.equal(vytvor.status, 302);
    const [x] = await sql`SELECT segment FROM rozesilky WHERE shop_id = ${ctx.shop.id} ORDER BY id DESC LIMIT 1`;
    assert.equal(x.segment, 'zakaznici', 'nedostupný segment se nahradí prvním dostupným');
  });

  test('publikum: nahrání CSV, přehled, chyby a smazání nahrání', async () => {
    const jana = `jana-${r}@example.invalid`;
    const odhlasena = `odhlasena-${r}@example.invalid`;
    const odberatel = `odberatel-${r}@example.invalid`;
    ctx.emaily.push(jana, odhlasena, odberatel);
    const csv = `email;jmeno;objednavek;posledni_objednavka;souhlas;odhlaseno\n${jana};Jana <b>;2;30.7.2023;;\n${odhlasena};X;1;;;2021-07-06\n${odberatel};Y;0;;2018-05-29;\nnesmysl;Z;1;;;\n`;
    const res = await nahraj(ctx.cookie, ctx.shop.slug, 'Starý obchod <2023>', csv);
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /nahrano=2&odhlaseno=1&preskoceno=1/);

    const stranka = await text(await ctx.http.get(res.headers.get('location')));
    assert.equal(stranka.status, 200);
    assert.match(stranka.body, /Nahrání „Starý obchod &lt;2023&gt;“: zapsáno 2 kontaktů, 1 odhlášených adres/);
    assert.doesNotMatch(stranka.body, /<2023>/, 'popisek escapovaný');
    assert.match(stranka.body, /Všichni zákazníci/);
    assert.match(stranka.body, /Se souhlasem s novinkami/);
    const [o] = await sql`SELECT zdroj FROM rozesilky_adresy WHERE shop_id = ${ctx.shop.id} AND email = ${odhlasena}`;
    assert.equal(o.zdroj, 'import');

    assert.match((await nahraj(ctx.cookie, ctx.shop.slug, '', csv)).headers.get('location'), /error=zdroj/);
    assert.match((await nahraj(ctx.cookie, ctx.shop.slug, 'X', 'jmeno\nJana')).headers.get('location'), /error=sloupec-email/);
    assert.match((await nahraj(ctx.cookie, ctx.shop.slug, 'X', 'email\nnesmysl')).headers.get('location'), /error=prazdny/);

    const smaz = await ctx.http.post(`${ZAKLAD}/publikum/smazat`, { eshop: ctx.shop.slug, zdroj: 'Starý obchod <2023>' });
    assert.equal(smaz.status, 302);
    assert.match(smaz.headers.get('location'), /smazano=2/);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM emailing_kontakty WHERE shop_id = ${ctx.shop.id}`;
    assert.equal(n, 0);
  });

  test('e-shop bez stránky pro odhlášení: varování, rozeslat ani zapnout nejde, přepínač v Nastavení', async () => {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to, support_email)
      VALUES (${`eml-bez-${r}`}, ${`Bez odhlášení ${r}`}, 'https://bez.example.invalid', TRUE,
              'Emailing test', 'noreply@example.invalid', 'info@example.invalid', 'info@example.invalid')
      RETURNING id, slug, odhlaseni_na_webu`;
    ctx.shops.push(s.id);
    assert.equal(s.odhlaseni_na_webu, false, 'nový e-shop je bez stránky pro odhlášení');

    const seznam = await text(await ctx.http.get(`${ZAKLAD}?eshop=${s.slug}`));
    assert.match(seznam.body, /nemá stránku pro odhlášení/);
    assert.doesNotMatch((await text(await ctx.http.get(`${ZAKLAD}?eshop=${ctx.shop.slug}`))).body, /nemá stránku pro odhlášení/);

    const zapnout = await ctx.http.post(`${ZAKLAD}/po-objednavce`, { eshop: s.slug, dni: '30', zapnuto: '1', predmet: 'P', nadpis: 'N', text: 'T' });
    assert.match(zapnout.headers.get('location'), /error=bez-odhlaseni/);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM automaticke_emaily WHERE shop_id = ${s.id} AND zapnuto`;
    assert.equal(n, 0);

    const vytvor = await ctx.http.post(`${ZAKLAD}/vytvorit`, { eshop: s.slug, segment: 'zakaznici' });
    const detail = await text(await ctx.http.get(vytvor.headers.get('location')));
    assert.match(detail.body, /nemá stránku pro odhlášení/);

    // Nastavení → Eshopy → Identita e-mailů: přepínač se uloží a odškrtnutí ho vypne.
    const identita = (extra) => ctx.http.post(`/nastaveni/eshopy/${s.id}/identita`, {
      email_from_name: 'Emailing test', email_from_address: 'noreply@example.invalid', ...extra,
    });
    await identita({ odhlaseni_na_webu: '1' });
    assert.equal((await sql`SELECT odhlaseni_na_webu FROM shops WHERE id = ${s.id}`)[0].odhlaseni_na_webu, true);
    await identita({});
    assert.equal((await sql`SELECT odhlaseni_na_webu FROM shops WHERE id = ${s.id}`)[0].odhlaseni_na_webu, false);
    await sql`DELETE FROM automaticke_emaily WHERE shop_id = ${s.id}`;
  });

  test('náhled Toneráčku je ve vzhledu Toneráčku', async () => {
    const res = await fetch(`${BASE}${ZAKLAD}/nahled`, {
      method: 'POST', headers: { cookie: ctx.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ eshop: 'toneracek', druh: 'rozesilka', segment: 'zakaznici', predmet: 'P', nadpis: 'Nadpis', text: '[[Vybrat|https://toneracek.cz/]]' }),
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /linear-gradient\(135deg,#0e7490,#0891b2,#06b6d4\)/);
    assert.match(html, /font-family:Inter/);
    assert.match(html, /nakupovali na toneracek\.cz/);

    const po = await text(await ctx.http.get(`${ZAKLAD}/po-objednavce?eshop=toneracek`));
    assert.equal(po.status, 200);
    assert.match(po.body, /Nedochází vám už náplň\?/, 'výchozí text Toneráčku');
    assert.match(po.body, /background:#f1f5f9;/, 'okolí náhledu v barvě podkladu Toneráčku');
  });

  test('API Toneráčku: stav a odhlášení tokenem, bez klíče 401, cizí token 404', async () => {
    const email = `ton-odhl-${r}@example.invalid`;
    ctx.emaily.push(email);
    const token = await tokenAdresy(sql, ctx.ton.id, email);
    const cizi = await tokenAdresy(sql, ctx.shop.id, `cizi-${r}@example.invalid`);
    ctx.emaily.push(`cizi-${r}@example.invalid`);

    assert.equal((await api('GET', `/api/toneracek/odhlaseni/${token}`, undefined, 'spatny-klic')).status, 401);
    const stav = await api('GET', `/api/toneracek/odhlaseni/${token}`);
    assert.equal(stav.status, 200);
    assert.deepEqual(stav.body, { email: `t***@example.invalid`, odhlaseno: false });
    assert.equal(stav.headers.get('cache-control'), 'private, no-store');
    assert.equal((await api('GET', `/api/toneracek/odhlaseni/${cizi}`)).status, 404, 'token jiného e-shopu neplatí');
    assert.equal((await api('POST', '/api/toneracek/odhlaseni', {})).status, 400);

    const odhl = await api('POST', '/api/toneracek/odhlaseni', { token });
    assert.equal(odhl.status, 200);
    assert.deepEqual(odhl.body, { ok: true, email: `t***@example.invalid`, uzOdhlaseno: false });
    assert.equal((await api('POST', '/api/toneracek/odhlaseni', { token })).body.uzOdhlaseno, true);
    const [x] = await sql`SELECT zdroj, odhlaseno_at FROM rozesilky_adresy WHERE shop_id = ${ctx.ton.id} AND email = ${email}`;
    assert.equal(x.zdroj, 'odkaz');
    assert.ok(x.odhlaseno_at);
  });

  test('API Toneráčku: odmitaObchodniSdeleni u objednávky odhlásí adresu', async () => {
    const odmita = `ton-odmita-${r}@example.invalid`;
    const souhlasi = `ton-souhlasi-${r}@example.invalid`;
    ctx.emaily.push(odmita, souhlasi);
    const objednavka = (email, extra = {}) => ({
      customer: { firstName: 'Jana', lastName: 'Testová', email, phone: '777000111', city: 'Praha' },
      shipping: { method: 'Zásilkovna', pickupPointId: '1234', pickupPointName: 'Z-BOX Praha 7' },
      paymentMethod: 'cod',
      items: [{ sku: 'T-TEST-1', supplierCode: '', name: 'Toner test', quantity: 1, price: 399 }],
      totalPrice: 399,
      ...extra,
    });
    for (const [email, extra] of [[odmita.toUpperCase(), { odmitaObchodniSdeleni: true }], [souhlasi, { odmitaObchodniSdeleni: 'true' }]]) {
      const res = await api('POST', '/api/toneracek/orders', objednavka(email, extra));
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const radky = await sql`SELECT email, zdroj FROM rozesilky_adresy WHERE shop_id = ${ctx.ton.id} AND email = ANY(${[odmita, souhlasi]}) AND odhlaseno_at IS NOT NULL`;
    assert.deepEqual(radky.map((x) => [x.email, x.zdroj]), [[odmita, 'pokladna']], 'jen boolean true odhlásí');
  });
});
