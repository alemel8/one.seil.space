// Slevové kódy (migrace 074, src/slevove-kody.js, src/routes/obchod-slevy.js
// a GET /api/eshop/slevove-kody/:kod v src/routes/eshop-api.js): nejdřív
// funkce bez databáze, pak proti serveru práva stránky, založení
// (vygenerovaný i vlastní kód), ukončení, odpověď API podle platnosti
// a e-shopu klíče a počty použití z objednávek.
//
// Postavy: A správce s obchod.slevy, B správce bez něj (defaultDeny),
// K člen týmu s obchod.slevy (stránka není jen pro správce).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/slevove-kody.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import {
  MAX_MIN_ZBOZI, MAX_PROCENT, VZOR_KODU, dnesPraha, formularKodu, kodProApi, normalizujKod, stavKodu, vygenerujKod,
} from '../src/slevove-kody.js';
import { pridejDny } from '../src/prazsky-cas.js';

const C = '/obchod/slevove-kody';

describe('slevové kódy bez databáze', () => {
  test('normalizujKod: mezery, malá písmena a diakritika pryč, jinak prázdný', () => {
    assert.equal(normalizujKod(' vlněnka 5 '), 'VLNENKA5');
    assert.equal(normalizujKod('Zima-2027'), 'ZIMA-2027');
    for (const spatny of ['', 'abc', '-ABCD', 'ABCD-', 'AB_CD', 'AB/CD', 'A'.repeat(31), null, 5, ['VLNENKA5']]) {
      assert.equal(normalizujKod(spatny), '', String(spatny));
    }
  });

  test('vygenerujKod: 8 znaků bez snadno zaměnitelných', () => {
    const kody = new Set();
    for (let i = 0; i < 200; i++) {
      const k = vygenerujKod();
      assert.match(k, /^[A-HJKMNP-Z2-9]{8}$/);
      assert.match(k, VZOR_KODU);
      kody.add(k);
    }
    assert.ok(kody.size > 195, 'kódy se neopakují');
  });

  test('formularKodu', () => {
    const dnes = '2026-12-10';
    const ok = { procent: '5', platnost_do: '2027-01-31' };
    assert.deepEqual(formularKodu(ok, { dnes }), { procent: 5, platnostOd: dnes, platnostDo: '2027-01-31', minZbozi: 0, kod: '', poznamka: '' });
    assert.deepEqual(formularKodu({ ...ok, procent: ' 5 % ', kod: 'vlněnka5', poznamka: '  FB   leden ', platnost_od: '2026-12-20' }, { dnes }),
      { procent: 5, platnostOd: '2026-12-20', platnostDo: '2027-01-31', minZbozi: 0, kod: 'VLNENKA5', poznamka: 'FB leden' });
    for (const p of ['0', String(MAX_PROCENT + 1), '4,5', '', 'pět']) assert.deepEqual(formularKodu({ ...ok, procent: p }, { dnes }), { chyba: 'procent' }, p);
    for (const [od, doKdy] of [['', '2026-12-09'], ['', ''], ['', '2027-02-30'], ['2027-02-01', '2027-01-31'], ['', pridejDny(dnes, 732)], ['x', '2027-01-31']]) {
      assert.deepEqual(formularKodu({ ...ok, platnost_od: od, platnost_do: doKdy }, { dnes }), { chyba: 'platnost' }, `${od}–${doKdy}`);
    }
    assert.equal(formularKodu({ ...ok, platnost_do: dnes }, { dnes }).platnostDo, dnes, 'jen dnešek jde');
    assert.deepEqual(formularKodu({ ...ok, kod: 'ab' }, { dnes }), { chyba: 'kod' });
    assert.deepEqual(formularKodu({ ...ok, poznamka: 'x'.repeat(201) }, { dnes }), { chyba: 'poznamka' });
  });

  test('formularKodu: minimální cena zboží v celých Kč, prázdná = bez omezení', () => {
    const dnes = '2026-12-23';
    const ok = { procent: '5', platnost_od: '2026-12-24', platnost_do: '2027-01-08' };
    for (const [text, cekam] of [['500', 500], [' 1 000 Kč ', 1000], ['500 kč', 500], ['0', 0], ['', 0], [undefined, 0], [String(MAX_MIN_ZBOZI), MAX_MIN_ZBOZI]]) {
      assert.equal(formularKodu({ ...ok, min_zbozi: text }, { dnes }).minZbozi, cekam, String(text));
    }
    for (const spatny of ['-1', '499,50', '500.5', 'pět set', String(MAX_MIN_ZBOZI + 1), '12345678']) {
      assert.deepEqual(formularKodu({ ...ok, min_zbozi: spatny }, { dnes }), { chyba: 'min-zbozi' }, spatny);
    }
  });

  test('stavKodu', () => {
    const k = { platnost_od_text: '2026-12-10', platnost_do_text: '2027-01-31', ukonceno_at: null };
    assert.equal(stavKodu(k, '2026-12-10'), 'plati');
    assert.equal(stavKodu(k, '2027-01-31'), 'plati', 'poslední den včetně');
    assert.equal(stavKodu(k, '2027-02-01'), 'vyprsel');
    assert.equal(stavKodu(k, '2026-12-09'), 'budouci');
    assert.equal(stavKodu({ ...k, ukonceno_at: new Date() }, '2026-12-20'), 'ukoncen');
  });

  test('kodProApi: jen kód, procento, poslední den a minimální cena zboží', () => {
    assert.deepEqual(kodProApi({ id: 7, kod: 'VLNENKA5', procent: 5, platnost_od_text: '2026-12-10', platnost_do_text: '2027-01-31', min_zbozi_kc: 0 }),
      { slevovyKod: 'VLNENKA5', procent: 5, platnostDo: '2027-01-31', minZbozi: 0 });
    assert.deepEqual(kodProApi({ id: 8, kod: 'JEZISEK5', procent: 5, platnost_do_text: '2027-01-08', min_zbozi_kc: 500 }),
      { slevovyKod: 'JEZISEK5', procent: 5, platnostDo: '2027-01-08', minZbozi: 500 });
  });

  test('dnesPraha je pražský den, ne UTC', () => {
    assert.equal(dnesPraha(new Date('2026-12-31T23:30:00Z')), '2027-01-01');
    assert.equal(dnesPraha(new Date('2026-07-01T21:59:00Z')), '2026-07-01');
    assert.equal(dnesPraha(new Date('2026-07-01T22:00:00Z')), '2026-07-02');
  });
});

describe('Obchod → Slevové kódy a API proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const uklid = { users: [], sids: [], shops: [], orders: [] };
  const u = {};
  const f = {};
  let sql;

  const misto = (res) => new URL(res.headers.get('location') || '/', 'http://x');
  const chyba = (res) => misto(res).searchParams.get('error');
  const kody = (shopId) => sql`SELECT * FROM slevove_kody WHERE shop_id = ${shopId} ORDER BY id`;

  async function uzivatel(klic, { admin = false, povolit = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`sk-${klic}-${r}@example.invalid`}, 'x', 'Sk', ${`${klic} ${r}`}, ${admin}, TRUE)
      RETURNING id`;
    uklid.users.push(x.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, req: pozadavky(cookie) };
  }

  async function eshop(nazev) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret)
      VALUES (${`sk-${nazev}-${r}`}, ${`Slevy ${nazev} ${r}`}, 'https://slevy.example.invalid', TRUE, 'Slevy', 'noreply@example.invalid', '')
      RETURNING id, slug`;
    uklid.shops.push(s.id);
    const klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label) VALUES (${s.id}, ${crypto.createHash('sha256').update(klic).digest('hex')}, 'test')`;
    await sql`
      INSERT INTO invoice_number_series (name, prefix, format, current_number, start_number, padding, shop_id, entity_type, active)
      VALUES (${`Obj sk ${nazev} ${r}`}, '', 'YYMMXXXX', 0, 1, 4, ${s.id}, 'objednavka', TRUE)`;
    return { ...s, klic };
  }

  const api = (shop, cesta, { method = 'GET', body } = {}) => fetch(BASE + cesta, {
    method,
    headers: { authorization: `Bearer ${shop.klic}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (res) => ({ status: res.status, cache: res.headers.get('cache-control'), body: await res.json().catch(() => null) }));

  const objednavka = async (shop, { slevovyKod, sleva = 0, status } = {}) => {
    const res = await api(shop, '/api/eshop/orders', {
      method: 'POST',
      body: {
        customer: { firstName: 'Sleva', lastName: 'Test', email: `sk-${r}@example.invalid`, phone: '777000111' },
        shipping: { method: 'Zásilkovna, výdejní místo', pickupPointId: '1', pickupPointName: 'Test' },
        paymentMethod: 'cod',
        ...(status ? { status } : {}),
        items: [
          { sku: 'PRIZE-1', name: 'Příze', quantity: 2, price: 500 },
          ...(sleva ? [{ sku: 'SLEVA-REG', name: `Sleva s kódem ${slevovyKod} (5 %)`, quantity: 1, price: -sleva }] : []),
          { sku: 'DOPRAVA', name: 'Doprava (Zásilkovna, výdejní místo)', quantity: 1, price: 79 },
        ],
        totalPrice: 1000 - sleva + 79,
        ...(slevovyKod !== undefined ? { slevovyKod } : {}),
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    uklid.orders.push(res.body.orderId);
    return res.body.orderId;
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    u.A = await uzivatel('A', { admin: true, povolit: ['obchod.slevy'] });
    u.B = await uzivatel('B', { admin: true, povolit: ['obchod.nastaveni'] });
    u.K = await uzivatel('K', { povolit: ['obchod.slevy'] });
    f.a = await eshop('a');
    f.b = await eshop('b');
  });

  after(async () => {
    if (!sql) return;
    const orders = uklid.orders.length ? uklid.orders : [''];
    await sql`DELETE FROM slevove_kody_objednavky WHERE order_id = ANY(${orders})`;
    await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${orders})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${orders}) OR shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ${`sk-${r}@example.invalid`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('práva: s uloženým obchod.slevy i člen týmu, správce bez něj ne', async () => {
    assert.equal((await u.B.req.get(C)).status, 403);
    assert.equal((await u.B.req.post(C, { eshop: String(f.a.id), procent: '5', platnost_do: pridejDny(dnesPraha(), 30) })).status, 403);
    assert.equal((await kody(f.a.id)).length, 0, 'bez práva se nic nezapsalo');
    for (const x of [u.A, u.K]) {
      const res = await x.req.get(`${C}?eshop=${f.a.slug}`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /Slevové kódy/);
      assert.match(html, /data-novy-slevovy-kod/);
    }
  });

  test('založení: vygenerovaný a vlastní kód, obsazený a chybný formulář', async () => {
    const doKdy = pridejDny(dnesPraha(), 52);
    const res = await u.K.req.post(C, { eshop: String(f.a.id), procent: '5', platnost_do: doKdy, poznamka: 'Facebook' });
    const kam = misto(res);
    assert.equal(kam.searchParams.get('saved'), 'vytvoren');
    const [k] = await kody(f.a.id);
    assert.match(k.kod, /^[A-HJKMNP-Z2-9]{8}$/);
    assert.equal(kam.searchParams.get('kod'), k.kod);
    assert.deepEqual([k.procent, k.poznamka, k.created_by], [5, 'Facebook', u.K.id]);
    assert.match(await (await u.K.req.get(kam.pathname + kam.search)).text(), new RegExp(`data-novy-kod="${k.kod}"`));

    assert.equal(misto(await u.A.req.post(C, { eshop: String(f.a.id), procent: '10', platnost_do: doKdy, kod: 'zima 10' })).searchParams.get('kod'), 'ZIMA10');
    assert.equal(chyba(await u.A.req.post(C, { eshop: String(f.a.id), procent: '7', platnost_do: doKdy, kod: 'Zima10' })), 'kod-obsazen');
    assert.equal(misto(await u.A.req.post(C, { eshop: String(f.b.id), procent: '7', platnost_do: doKdy, kod: 'ZIMA10' })).searchParams.get('saved'), 'vytvoren', 'jiný e-shop smí mít týž kód');
    assert.equal(chyba(await u.A.req.post(C, { eshop: String(f.a.id), procent: '60', platnost_do: doKdy })), 'procent');
    assert.equal(chyba(await u.A.req.post(C, { eshop: String(f.a.id), procent: '5', platnost_do: pridejDny(dnesPraha(), -1) })), 'platnost');
    assert.equal(chyba(await u.A.req.post(C, { eshop: 'x', procent: '5', platnost_do: doKdy })), 'eshop');
    assert.equal(chyba(await u.A.req.post(C, { eshop: String(f.a.id), procent: '5', platnost_do: doKdy, min_zbozi: '-5' })), 'min-zbozi');
    assert.equal((await kody(f.a.id)).length, 2);

    const html = await (await u.A.req.get(`${C}?eshop=${f.a.slug}`)).text();
    assert.match(html, /data-kod="ZIMA10" data-stav="plati"/);
    assert.doesNotMatch(html, new RegExp(`Slevy b ${r}.*data-kod`), 'jen kódy vybraného e-shopu');
    assert.match(html, /id="min_zbozi" name="min_zbozi"/);
    assert.doesNotMatch(html, /data-min-zbozi/, 'kód bez minima žádné „od … Kč“ nemá');
  });

  test('minimální cena zboží: uloží se, stránka ji ukáže a API ji vrátí', async () => {
    const res = await u.A.req.post(C, { eshop: String(f.b.id), procent: '5', platnost_do: pridejDny(dnesPraha(), 16), kod: 'jezisek5', min_zbozi: '500' });
    assert.equal(misto(res).searchParams.get('kod'), 'JEZISEK5');
    const [k] = await sql`SELECT min_zbozi_kc FROM slevove_kody WHERE shop_id = ${f.b.id} AND kod = 'JEZISEK5'`;
    assert.equal(k.min_zbozi_kc, 500);
    assert.match(await (await u.A.req.get(`${C}?eshop=${f.b.slug}`)).text(), /data-min-zbozi="500">od 500 Kč/);
    const api5 = await api(f.b, '/api/eshop/slevove-kody/JEZISEK5');
    assert.equal(api5.status, 200);
    assert.equal(api5.body.minZbozi, 500);
  });

  test('API: platný kód jen v e-shopu klíče a jen v době platnosti', async () => {
    const ok = await api(f.a, '/api/eshop/slevove-kody/zima%2010');
    assert.equal(ok.status, 200);
    assert.match(ok.cache, /no-store/);
    const [z] = await sql`SELECT to_char(platnost_do, 'YYYY-MM-DD') AS d FROM slevove_kody WHERE shop_id = ${f.a.id} AND kod = 'ZIMA10'`;
    assert.deepEqual(ok.body, { slevovyKod: 'ZIMA10', procent: 10, platnostDo: z.d, minZbozi: 0 });

    const neplati = { error: 'Slevový kód neplatí', kod: 'kod-neplatny' };
    for (const kod of ['NEZNAMY1', 'ab', '%20']) assert.deepEqual((await api(f.a, `/api/eshop/slevove-kody/${kod}`)).body, neplati, kod);
    assert.equal((await api(f.b, '/api/eshop/slevove-kody/ZIMA10')).body.procent, 7, 'e-shop B vidí svůj kód, ne kód A');
    const [gen] = await sql`SELECT kod FROM slevove_kody WHERE shop_id = ${f.a.id} AND kod <> 'ZIMA10'`;
    assert.equal((await api(f.b, `/api/eshop/slevove-kody/${gen.kod}`)).status, 404, 'kód jiného e-shopu neplatí');
    assert.equal((await fetch(`${BASE}/api/eshop/slevove-kody/ZIMA10`)).status, 401, 'bez klíče nic');

    const dnes = dnesPraha();
    await sql`INSERT INTO slevove_kody (shop_id, kod, procent, platnost_od, platnost_do) VALUES
      (${f.a.id}, 'VCERA', 5, ${pridejDny(dnes, -10)}::date, ${pridejDny(dnes, -1)}::date),
      (${f.a.id}, 'ZITRA', 5, ${pridejDny(dnes, 1)}::date, ${pridejDny(dnes, 9)}::date),
      (${f.a.id}, 'DNESKONCI', 5, ${pridejDny(dnes, -3)}::date, ${dnes}::date)`;
    assert.equal((await api(f.a, '/api/eshop/slevove-kody/VCERA')).status, 404, 'vypršelý');
    assert.equal((await api(f.a, '/api/eshop/slevove-kody/ZITRA')).status, 404, 'teprve bude platit');
    assert.equal((await api(f.a, '/api/eshop/slevove-kody/DNESKONCI')).status, 200, 'poslední den ještě platí');
  });

  test('ukončení: API kód odmítne, ukončit podruhé ani v cizím e-shopu nejde', async () => {
    const [k] = await sql`SELECT id FROM slevove_kody WHERE shop_id = ${f.a.id} AND kod = 'DNESKONCI'`;
    assert.equal(chyba(await u.A.req.post(`${C}/${k.id}/ukoncit`, { eshop: String(f.b.id) })), 'kod-nenalezen', 'jiný e-shop');
    assert.equal(misto(await u.A.req.post(`${C}/${k.id}/ukoncit`, { eshop: String(f.a.id) })).searchParams.get('saved'), 'ukoncen');
    const [po] = await sql`SELECT ukonceno_at, ukoncil FROM slevove_kody WHERE id = ${k.id}`;
    assert.ok(po.ukonceno_at);
    assert.equal(po.ukoncil, u.A.id);
    assert.equal((await api(f.a, '/api/eshop/slevove-kody/DNESKONCI')).status, 404);
    assert.equal(chyba(await u.A.req.post(`${C}/${k.id}/ukoncit`, { eshop: String(f.a.id) })), 'kod-nenalezen', 'podruhé');
    assert.match(await (await u.A.req.get(`${C}?eshop=${f.a.slug}`)).text(), /data-kod="DNESKONCI" data-stav="ukoncen"/);
  });

  test('objednávky s kódem: zapíše se použití, počty bez storna a nezaplacené karty', async () => {
    const o1 = await objednavka(f.a, { slevovyKod: 'zima10', sleva: 100 });
    await objednavka(f.a, { slevovyKod: 'ZIMA10', sleva: 100 });
    const storno = await objednavka(f.a, { slevovyKod: 'ZIMA10', sleva: 100 });
    await sql`UPDATE shop_orders SET status = 'Stornována' WHERE id = ${storno}`;
    await objednavka(f.a, { slevovyKod: 'ZIMA10', sleva: 100, status: 'Čeká na platbu' });
    const bez = await objednavka(f.a);
    const neznamy = await objednavka(f.a, { slevovyKod: 'NEZNAMY1' });
    const cizi = await objednavka(f.b, { slevovyKod: (await sql`SELECT kod FROM slevove_kody WHERE shop_id = ${f.a.id} AND kod NOT IN ('ZIMA10','VCERA','ZITRA','DNESKONCI')`)[0].kod });

    const pouziti = await sql`SELECT order_id FROM slevove_kody_objednavky WHERE order_id = ANY(${[bez, neznamy, cizi]})`;
    assert.equal(pouziti.length, 0, 'bez kódu, s neznámým a s kódem cizího e-shopu se nic nezapíše');
    const [z1] = await sql`SELECT k.kod FROM slevove_kody_objednavky ko JOIN slevove_kody k ON k.id = ko.slevovy_kod_id WHERE ko.order_id = ${o1}`;
    assert.equal(z1.kod, 'ZIMA10');
    const [obj] = await sql`SELECT total_price FROM shop_orders WHERE id = ${o1}`;
    assert.equal(Number(obj.total_price), 979, 'objednávka beze změny');

    const html = await (await u.A.req.get(`${C}?eshop=${f.a.slug}`)).text();
    const radek = html.slice(html.indexOf('data-kod="ZIMA10"'));
    const bunky = [...radek.slice(0, radek.indexOf('</tr>')).matchAll(/<td class="num[^"]*">([^<]*)<\/td>/g)].map((m) => m[1].replace(/\s/g, ' ').trim());
    assert.deepEqual(bunky, ['10 %', '2', '200 Kč', '1 958 Kč'], 'dvě započtené objednávky, sleva a tržba');
  });
});
