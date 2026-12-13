// Seznamy a přehled sekce Marketing: stránkování ručních nákladů a běhů syncu,
// návrat po smazání v řádku, stránky přehledu v liště, výběr e-shopu a odkazy
// podle práv. Čísla přehledu hlídá test/marketing-route.test.js. Nastavení
// e-shopu má v adrese veřejné ID (src/verejne-adresy.js), odkazy ho nesou.
//
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test test/seznam-marketing.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { overSeznam, odkazStrany } from './pomocnici/seznamy.js';
import { verejna } from './pomocnici/verejne.js';
import { vykresliStranku } from './pomocnici/render.js';
import { rozsahCesky } from '../src/marketing/obdobi.js';
import { strankovani } from '../src/strankovani.js';

const STRANY = ['vykon', 'kampane', 'navstevnost', 'naklady'];

const dekoduj = (a) => a.replace(/&amp;/g, '&');
const hrefy = (blok) => [...blok.matchAll(/href="([^"]*)"/g)].map(m => dekoduj(m[1]));
const parametry = (adresa) => new URL(adresa, 'http://x').searchParams;
const paticka = (html) => /<div class="strankovani"[^]*?<\/nav>/.exec(html)?.[0] ?? '';
const stranaPrehledu = (html) => /id="domov" data-strana="([^"]*)"/.exec(html)?.[1];
const vybraneTaby = (html) => [...html.matchAll(/aria-selected="true"[^>]*data-strana="([^"]+)"/g)].map(m => m[1]);
const viditelneStrany = (html) => [...html.matchAll(/<section class="domov-strana[^"]*" id="strana-([a-z]+)"[^>]*>/g)].filter(m => !/\shidden\b/.test(m[0])).map(m => m[1]);
const panelEshopu = (html) => /<div class="domov-panel" id="panelEshopu"[^]*?<\/div>\s*<\/div>/.exec(html)?.[0] ?? '';
const zaskrtnuteEshopy = (html) => [...panelEshopu(html).matchAll(/data-eshop="([^"]*)" aria-checked="true"/g)].map(m => m[1]);
const dataStranky = (html) => JSON.parse(/<script type="application\/json" id="domovData">([^]*?)<\/script>/.exec(html)?.[1] ?? 'null')?.marketing;

describe('Marketing bez aktivního e-shopu', () => {
  const spolecne = { eshopy: [], shop: null, vychoziEshop: 'toneracek', saved: false, error: null, dotaz: () => '' };

  test('přehled nespadne a lištu ani data neukazuje', async () => {
    const html = await vykresliStranku('marketing/prehled', {
      strana: 'vykon', presety: [],
      data: { marketing: { eshopy: [], eshop: null, obdobi: { obdobi: 'tento-mesic', od: '2026-11-01', do: '2026-11-30', nazev: 'Listopad 2026' } } },
    });
    assert.ok(html.includes('Žádný aktivní e-shop'));
    assert.ok(html.includes('Nastavení → Eshopy'), 'kdo smí, ví kde e-shop založit');
    assert.ok(!html.includes('id="domovData"'));
    assert.ok(!html.includes('domov-lista'));
  });

  test('ruční náklady nespadnou', async () => {
    const html = await vykresliStranku('marketing/naklady', {
      ...spolecne, naklady: [], strany: null, smazano: false, platformy: [], platformaPopis: {}, rozsahCesky, dnes: '2026-11-01',
    });
    assert.ok(html.includes('Žádný aktivní e-shop'));
    assert.ok(!html.includes('class="strankovani"'));
  });

  const stranaSync = (locals) => vykresliStranku('marketing/sync', {
    ...spolecne, zdroje: [], behy: [], strany: null, rozsahCesky, zadnyBeh: false, behSChybou: false,
    maGoogleSa: true, maSecretsKey: true, jeAdmin: false, ...locals,
  });

  test('synchronizace nespadne', async () => {
    const html = await stranaSync();
    assert.ok(html.includes('Žádný aktivní e-shop'));
    assert.ok(!html.includes('class="strankovani"'));
  });

  test('čas běhu je pražský i na serveru v UTC', async () => {
    const puvodni = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      const html = await stranaSync({
        shop: { id: 1, slug: 'toneracek', name: 'Toneráček' },
        strany: strankovani({ cesta: '/marketing/sync', query: {}, celkem: 1, naStranku: 50 }),
        behy: [{ started_at: new Date('2026-01-15T10:00:00Z'), platform: 'ga4', kind: 'auto', status: 'hotovo', from_date: new Date('2026-01-01T00:00:00Z'), to_date: new Date('2026-01-14T00:00:00Z'), rows_saved: 1234, attempt: 1, error: '' }],
      });
      assert.ok(html.replace(/\u00a0/g, ' ').includes('15. 1. 2026 11:00'), 'v zimě je Praha UTC+1');
      assert.ok(html.includes('1. 1. – 14. 1. 2026'), 'okno běhu česky');
    } finally {
      if (puvodni === undefined) delete process.env.TZ; else process.env.TZ = puvodni;
    }
  });
});

describe('seznamy a přehled Marketingu', { skip: PRESKOCIT }, () => {
  const r = Math.random().toString(36).slice(2, 9);
  // Víc než dřívější tiché stropy: 200 u nákladů, 50 u běhů.
  const POCET_NAKLADU = 205;
  const POCET_BEHU = 111;
  const POCET_MAZANI = 26;
  const OBDOBI = 'obdobi=vlastni&od=2026-01-01&do=2026-01-31';
  const sids = [];
  const uzivatele = [];
  const eshopy = [];
  let sql;
  let req;
  let bezny;
  let beznyId;
  let spravce;
  let shop;
  let shopMazani;
  let shopPrazdny;
  // Nastavení e-shopu `shop`: adresa s veřejným ID a staré (číselné) id v HTML.
  let nastaveniShopu;
  let stareNastaveni;
  let idsNakladu;
  let idsMazani;
  let behy;

  const zalozUzivatele = async (jmeno, jeAdmin) => {
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_active, is_admin)
      VALUES (${`${jmeno}-${r}@example.invalid`}, 'x', 'Test', ${jmeno}, TRUE, ${jeAdmin}) RETURNING id`;
    uzivatele.push(u.id);
    const { sid, cookie } = await prihlas(sql, u.id);
    sids.push(sid);
    return { id: u.id, req: pozadavky(cookie) };
  };

  const zalozEshop = async (pripona) => {
    const [s] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`mkt-${pripona}-${r}`}, ${`Marketing ${pripona} ${r}`}, 'https://example.invalid', TRUE, 'Test', 'noreply@example.invalid') RETURNING *`;
    eshopy.push(s.id);
    return s;
  };

  const zalozNaklady = async (shopId, pocet, datum = '2026-01-15') => {
    const radky = Array.from({ length: pocet }, (_, i) => ({
      shop_id: shopId, platform: 'heureka', date_from: datum, date_to: datum, amount: 100, note: `naklad-${r}-${i}`, created_by: spravce.id,
    }));
    return (await sql`INSERT INTO marketing_manual_costs ${sql(radky)} RETURNING id`).map(x => x.id);
  };

  const odeberPrava = async (userId, klice) => {
    for (const klic of klice) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${userId}, ${klic}, FALSE)`;
  };
  const vratPrava = (userId) => sql`DELETE FROM user_access WHERE user_id = ${userId}`;

  const nacti = async (klient, adresa) => {
    const res = await klient.get(adresa);
    assert.equal(res.status, 200, `${adresa} vrací ${res.status}`);
    return (await res.text()).replace(/ /g, ' ');
  };

  const prehled = (dalsi = '') => `/marketing?eshop=${shop.slug}&${OBDOBI}${dalsi}`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    spravce = await zalozUzivatele('spravce', true);
    req = spravce.req;
    ({ id: beznyId, req: bezny } = await zalozUzivatele('bezny', false));
    shop = await zalozEshop('seznam');
    shopMazani = await zalozEshop('mazani');
    shopPrazdny = await zalozEshop('prazdny');
    nastaveniShopu = await verejna(sql, `/nastaveni/eshopy/${shop.id}`);
    assert.match(nastaveniShopu, /^\/nastaveni\/eshopy\/[0-9a-f]{32}$/);
    stareNastaveni = new RegExp(`/nastaveni/eshopy/${shop.id}(?![0-9A-Za-z])`);

    // Shodný klíč řazení: pořadí mezi stranami drží jen id.
    idsNakladu = await zalozNaklady(shop.id, POCET_NAKLADU);
    idsMazani = await zalozNaklady(shopMazani.id, POCET_MAZANI);

    // Vypnutý zdroj: server má workery a aktivní zdroj by mu mohl přidat běh.
    const [zdroj] = await sql`INSERT INTO marketing_sources (shop_id, platform, active, external_id) VALUES (${shop.id}, 'ga4', FALSE, 'test') RETURNING id`;
    const cas = new Date('2026-01-15T10:00:00Z');
    const radky = Array.from({ length: POCET_BEHU }, (_, i) => ({
      source_id: zdroj.id, shop_id: shop.id, platform: 'ga4', kind: 'rucni', run_date: '2026-01-15', status: 'hotovo',
      error: `beh-${r}-${String(i).padStart(3, '0')}`, started_at: cas, finished_at: cas,
    }));
    behy = await sql`INSERT INTO marketing_sync_runs ${sql(radky)} RETURNING id, error`;

    // Řádky pro přehled (Návštěvnost); GA4 kanál ve tvaru, jak ho ukládá adaptér.
    const den = '2026-01-15';
    await sql`INSERT INTO marketing_daily_stats ${sql([
      { shop_id: shop.id, platform: 'ga4', date: den, sessions: 1000, purchase: 10, purchase_revenue: 5000 },
      { shop_id: shop.id, platform: 'ga4', date: den, segment_kind: 'channel', segment: 'google / organic', sessions: 1000, purchase: 10, purchase_revenue: 5000 },
      { shop_id: shop.id, platform: 'search_console', date: den, clicks: 500, impressions: 9000, position_sum: 27000 },
      { shop_id: shop.id, platform: 'merchant', date: den, clicks: 40, impressions: 800, approved_items: 100, disapproved_items: 2 },
      { shop_id: shop.id, platform: 'eshop', date: den, searches_no_result: 7, carts_abandoned: 3, carts_value: 900 },
      ...Array.from({ length: 12 }, (_, i) => ({
        shop_id: shop.id, platform: 'search_console', date: den, segment_kind: 'query', segment: `dotaz-${r}-${String(i).padStart(2, '0')}`,
        clicks: 100 - i, impressions: 1000, position_sum: 3000,
      })),
    ].map(x => ({ segment_kind: '', segment: '', sessions: 0, purchase: 0, purchase_revenue: 0, clicks: 0, impressions: 0, position_sum: 0, approved_items: 0, disapproved_items: 0, searches_no_result: 0, carts_abandoned: 0, carts_value: 0, ...x })))}`;
  });

  after(async () => {
    if (!sql) return;
    if (eshopy.length) await sql`DELETE FROM shops WHERE id = ANY(${eshopy})`;
    if (uzivatele.length) await sql`DELETE FROM user_access WHERE user_id = ANY(${uzivatele})`;
    if (sids.length) await sql`DELETE FROM session WHERE sid = ANY(${sids})`;
    if (uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    await sql.end();
  });

  // ── Ruční náklady ──────────────────────────────────────────

  const tokenNakladu = (id) => `/marketing/naklady/${id}/smazat`;

  test('ruční náklady: shodné date_from, každý řádek právě jednou, nad dřívějším limitem 200', () => overSeznam({
    req, adresa: `/marketing/naklady?eshop=${shop.slug}`, tokeny: idsNakladu.map(tokenNakladu), filtr: { eshop: shop.slug },
  }));

  test('ruční náklady: shodné datum řadí id sestupně, novější období je první', async () => {
    const nejnovejsi = [...idsNakladu].reverse().slice(0, 25);
    const html = await nacti(req, `/marketing/naklady?eshop=${shop.slug}`);
    const poradi = [...html.matchAll(/\/marketing\/naklady\/(\d+)\/smazat/g)].map(m => Number(m[1]));
    assert.deepEqual(poradi, nejnovejsi);

    const shopRazeni = await zalozEshop('razeni');
    const [starsi] = await zalozNaklady(shopRazeni.id, 1, '2026-01-01');
    const [novejsi] = await zalozNaklady(shopRazeni.id, 1, '2026-03-01');
    const obe = await nacti(req, `/marketing/naklady?eshop=${shopRazeni.slug}`);
    assert.ok(obe.indexOf(tokenNakladu(novejsi)) < obe.indexOf(tokenNakladu(starsi)));
  });

  test('ruční náklady: e-shop v odkazech je ten, na kterém seznam je, ne hodnota z adresy', async () => {
    for (const adresa of [`/marketing/naklady?eshop=${shop.slug.toUpperCase()}`, `/marketing/naklady?eshop=${shop.slug}&eshop=toneracek`]) {
      const html = await nacti(req, adresa);
      assert.equal(odkazStrany(html, 'next'), `/marketing/naklady?eshop=${shop.slug}&page=2`, adresa);
    }
  });

  test('ruční náklady: založení vrací na první stránku a podtitulek má správný tvar', async () => {
    const res = await req.post('/marketing/naklady/vytvorit', { eshop: shopPrazdny.slug, platform: 'meta', date_from: '2026-01-01', date_to: '2026-01-31', amount: '10' });
    assert.equal(res.headers.get('location'), `/marketing/naklady?eshop=${shopPrazdny.slug}&saved=1`);
    assert.ok((await nacti(req, res.headers.get('location'))).includes('· 1 náklad bez DPH'));
    await sql`DELETE FROM marketing_manual_costs WHERE shop_id = ${shopPrazdny.id}`;
    assert.ok((await nacti(req, `/marketing/naklady?eshop=${shop.slug}`)).includes(`· ${POCET_NAKLADU} nákladů bez DPH`));
  });

  test('smazání v řádku vrací na tutéž stránku, hláška se v odkazech nedrží', async () => {
    const adresa = `/marketing/naklady?eshop=${shopMazani.slug}&page=2`;
    const html = await nacti(req, adresa);
    assert.equal(dekoduj(/name="redirect_to" value="([^"]+)"/.exec(html)[1]), adresa);

    const id = Number(/\/marketing\/naklady\/(\d+)\/smazat/.exec(html)[1]);
    const res = await req.post(tokenNakladu(id), { eshop: shopMazani.slug, redirect_to: adresa });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${adresa}&smazano=1`);
    assert.equal((await sql`SELECT 1 FROM marketing_manual_costs WHERE id = ${id}`).length, 0, 'řádek je pryč');

    // Byl to jediný řádek druhé stránky: ta zanikla a server ukáže poslední platnou.
    const po = await nacti(req, res.headers.get('location'));
    assert.ok(po.includes('Náklad smazán'));
    assert.ok(po.includes('<strong>1–25</strong> z <strong>25</strong>'), 'poslední platná stránka, ne prázdná tabulka');
    assert.ok(!po.includes('Zatím žádný ruční náklad'));
    assert.ok(po.includes(`data-seznam="/marketing/naklady?eshop=${shopMazani.slug}"`), 'jednorázová hláška se do adresy seznamu nedostane');
    assert.equal(dekoduj(/name="redirect_to" value="([^"]+)"/.exec(po)[1]), `/marketing/naklady?eshop=${shopMazani.slug}`);
    idsMazani = idsMazani.filter(x => x !== id);
  });

  test('smazání bez návratové adresy a s cizí adresou vrací na seznam e-shopu', async () => {
    const vychozi = `/marketing/naklady?eshop=${shopMazani.slug}&smazano=1`;
    for (const cil of [undefined, 'https://evil.example/x', '//evil.example/x', '/\\evil.example']) {
      const id = idsMazani.pop();
      const res = await req.post(tokenNakladu(id), { eshop: shopMazani.slug, ...(cil ? { redirect_to: cil } : {}) });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), vychozi, String(cil));
    }
  });

  test('smazání z adresy bez dotazu dostane hlášku správným oddělovačem', async () => {
    const res = await req.post(tokenNakladu(idsMazani.pop()), { eshop: shopMazani.slug, redirect_to: '/marketing/naklady' });
    assert.equal(res.headers.get('location'), '/marketing/naklady?smazano=1');
  });

  test('co se nesmazalo, to se jako smazané nehlásí, a id mimo rozsah nespadne', async () => {
    const adresa = `/marketing/naklady?eshop=${shopMazani.slug}`;
    const cizi = idsNakladu[0];
    let res = await req.post(tokenNakladu(cizi), { eshop: shopMazani.slug, redirect_to: adresa });
    assert.equal(res.headers.get('location'), adresa, 'náklad jiného e-shopu');
    assert.equal((await sql`SELECT 1 FROM marketing_manual_costs WHERE id = ${cizi}`).length, 1, 'cizí e-shop nesmaže');
    for (const id of ['99999999999', '2147483648', 'abc', '-1', '0', '1e5']) {
      res = await req.post(`/marketing/naklady/${id}/smazat`, { eshop: shopMazani.slug, redirect_to: adresa });
      assert.equal(res.status, 302, id);
      assert.equal(res.headers.get('location'), adresa, id);
    }
  });

  // ── Běhy synchronizace ─────────────────────────────────────

  test('běhy: shodný started_at, 50 na stránku, každý řádek právě jednou, nad dřívějším limitem', () => overSeznam({
    req, adresa: `/marketing/sync?eshop=${shop.slug}`, tokeny: behy.map(b => b.error), naStranku: 50, filtr: { eshop: shop.slug },
  }));

  test('běhy: shodný čas řadí id sestupně, tabulka platforem je nad nimi na každé stránce', async () => {
    const html = await nacti(req, `/marketing/sync?eshop=${shop.slug}`);
    const poradi = behy.map(b => [html.indexOf(b.error), b.id]).filter(([i]) => i >= 0).sort((a, b) => a[0] - b[0]).map(([, id]) => id);
    assert.deepEqual(poradi, behy.map(b => b.id).sort((a, b) => b - a).slice(0, 50));

    for (const adresa of [`/marketing/sync?eshop=${shop.slug}`, `/marketing/sync?eshop=${shop.slug}&page=3`]) {
      const stranka = await nacti(req, adresa);
      assert.ok(stranka.includes('Napojené platformy'), adresa);
      assert.ok(stranka.indexOf('Napojené platformy') < stranka.indexOf('Poslední běhy'), adresa);
      assert.ok(stranka.includes('Google Analytics 4'), 'pevných osm řádků platforem se nestránkuje');
    }
  });

  test('běhy: novější started_at je první', async () => {
    const shopRazeni = await zalozEshop('behy');
    const [zdroj] = await sql`INSERT INTO marketing_sources (shop_id, platform, active, external_id) VALUES (${shopRazeni.id}, 'ga4', FALSE, 'test') RETURNING id`;
    const zaznam = (popis, cas) => ({ source_id: zdroj.id, shop_id: shopRazeni.id, platform: 'ga4', kind: 'rucni', run_date: '2026-01-15', status: 'hotovo', error: `${popis}-${r}`, started_at: new Date(cas) });
    await sql`INSERT INTO marketing_sync_runs ${sql([zaznam('novejsi', '2026-03-01T10:00:00Z'), zaznam('starsi', '2026-01-01T10:00:00Z')])}`;
    const html = await nacti(req, `/marketing/sync?eshop=${shopRazeni.slug}`);
    assert.ok(html.indexOf(`novejsi-${r}`) < html.indexOf(`starsi-${r}`));
  });

  test('běhy: velikost 25 odkazy drží, výchozí 50 se do adresy nepíše', async () => {
    const html = await nacti(req, `/marketing/sync?eshop=${shop.slug}&velikost=25`);
    assert.equal(behy.filter(b => html.includes(b.error)).length, 25);
    assert.equal(odkazStrany(html, 'next'), `/marketing/sync?eshop=${shop.slug}&velikost=25&page=2`);
    const vychozi = await nacti(req, `/marketing/sync?eshop=${shop.slug}`);
    assert.equal(odkazStrany(vychozi, 'next'), `/marketing/sync?eshop=${shop.slug}&page=2`);
  });

  test('hláška po Spustit teď se v odkazech stran nepřenáší', async () => {
    const html = await nacti(req, `/marketing/sync?eshop=${shop.slug}&saved=1&behu=2&chyb=1&error=sync-bezi&page=2`);
    assert.ok(html.includes('nepovedlo'), 'hláška je vidět');
    assert.ok(html.includes('právě probíhá'), 'hláška je vidět');
    const blok = paticka(html);
    assert.ok(blok, 'patička je na stránce');
    const adresy = [...hrefy(blok), dekoduj(/data-seznam="([^"]*)"/.exec(blok)[1])];
    assert.ok(adresy.length >= 3);
    for (const adresa of adresy) {
      const p = parametry(adresa);
      for (const k of ['saved', 'behu', 'chyb', 'error']) assert.ok(!p.has(k), `${adresa} nese ${k}`);
      assert.equal(p.get('eshop'), shop.slug);
    }
  });

  test('Spustit bez aktivní platformy řekne, že se nic nestáhlo', async () => {
    const res = await req.post('/marketing/sync/spustit', { eshop: shopPrazdny.slug, platform: 'vse' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `/marketing/sync?eshop=${shopPrazdny.slug}&saved=1&behu=0`);
    const html = await nacti(req, res.headers.get('location'));
    assert.ok(html.includes('Nic se nestáhlo'));
    assert.ok(!html.includes('Stažení proběhlo'));
  });

  test('běh bez chyby hlásí úspěch, běh s chybou ne', async () => {
    const ok = await nacti(req, `/marketing/sync?eshop=${shop.slug}&saved=1&behu=1`);
    assert.ok(ok.includes('Stažení proběhlo'));
    const chyba = await nacti(req, `/marketing/sync?eshop=${shop.slug}&saved=1&behu=2&chyb=1`);
    assert.ok(chyba.includes('nepovedlo'));
    assert.ok(!chyba.includes('Stažení proběhlo'));
  });

  test('detail e-shopu dál ukazuje jen posledních 5 běhů a odkaz na všechny', async () => {
    const stara = await req.get(`/nastaveni/eshopy/${shop.id}?tab=marketing`);
    assert.equal(stara.status, 302, 'stará adresa přesměruje');
    assert.equal(stara.headers.get('location'), `${nastaveniShopu}?tab=marketing`);
    const html = await nacti(req, `${nastaveniShopu}?tab=marketing`);
    const pet = behy.map(b => b.id).sort((a, b) => b - a).slice(0, 5);
    assert.deepEqual(behy.filter(b => html.includes(b.error)).map(b => b.id).sort((a, b) => b - a), pet);
    assert.ok(html.includes('Všechny běhy'));
  });

  test('prázdný e-shop: prázdné stavy bez patičky', async () => {
    const naklady = await nacti(req, `/marketing/naklady?eshop=${shopPrazdny.slug}&page=3`);
    assert.ok(naklady.includes('Zatím žádný ruční náklad'));
    assert.ok(!naklady.includes('class="strankovani"'));
    const sync = await nacti(req, `/marketing/sync?eshop=${shopPrazdny.slug}&page=3`);
    assert.ok(sync.includes('Zatím žádný běh'));
    assert.ok(!sync.includes('class="strankovani"'));
  });

  // ── Přehled: stránky, e-shop a odkazy ──────────────────────

  test('stránka přehledu: výchozí Výkon, z adresy platná, staré záložky na nejbližší', async () => {
    const pripady = [
      ['', 'vykon'], ['&strana=kampane', 'kampane'], ['&strana=navstevnost', 'navstevnost'], ['&strana=naklady', 'naklady'],
      ['&tab=prehled', 'vykon'], ['&tab=kanaly', 'kampane'], ['&tab=vyhledavani', 'navstevnost'],
      ['&strana=naklady&tab=kanaly', 'naklady'],
      // Opakovaný parametr: platí první, jako všude jinde.
      ['&tab=kanaly&tab=vyhledavani', 'kampane'],
    ];
    for (const [dalsi, cekam] of pripady) {
      const html = await nacti(req, prehled(dalsi));
      assert.equal(stranaPrehledu(html), cekam, dalsi);
      assert.deepEqual(vybraneTaby(html), [cekam], `${dalsi}: v liště je vybraná právě jedna`);
      assert.deepEqual(viditelneStrany(html), [cekam], `${dalsi}: ostatní stránky jsou skryté`);
    }
  });

  test('neznámá stránka nebo záložka ukáže Výkon, nic z prototypu', async () => {
    for (const dalsi of ['strana=xyz', 'strana=', 'strana=KAMPANE', 'strana=kampane&strana=naklady',
      'tab=xyz', 'tab=__proto__', 'tab=constructor', 'tab=toString', 'strana=__proto__']) {
      const html = await nacti(req, prehled(`&${dalsi}`));
      assert.equal(stranaPrehledu(html), 'vykon', dalsi);
      assert.deepEqual(vybraneTaby(html), ['vykon'], dalsi);
      assert.ok(!html.includes('[object'), dalsi);
    }
  });

  test('výběr e-shopu: zvolený je zaškrtnutý, bez výběru i s neznámým všechny', async () => {
    let html = await nacti(req, prehled());
    assert.deepEqual(zaskrtnuteEshopy(html), [shop.slug]);
    assert.ok(panelEshopu(html).includes(`data-eshop="${shopPrazdny.slug}" aria-checked="false"`), 'ostatní e-shopy jsou v nabídce');
    assert.match(html, new RegExp(`data-eshop-nazev>${shop.name}<`));
    assert.equal(dataStranky(html).eshop, shop.slug);

    html = await nacti(req, `/marketing?eshop=${shop.slug.toUpperCase()}&${OBDOBI}`);
    assert.deepEqual(zaskrtnuteEshopy(html), [shop.slug], 'velikost písmen nevadí');

    for (const adresa of [`/marketing?${OBDOBI}`, `/marketing?eshop=neexistuje-${r}&${OBDOBI}`, `/marketing?eshop=${shop.slug}&eshop=toneracek&${OBDOBI}`]) {
      html = await nacti(req, adresa);
      assert.deepEqual(zaskrtnuteEshopy(html), [''], `${adresa}: všechny e-shopy`);
      assert.match(html, /data-eshop-nazev>všechny</, adresa);
      assert.equal(dataStranky(html).eshop, null, adresa);
    }
  });

  test('odkazy na seznamy a napojení nesou zvolený e-shop, bez výběru vedou obecně', async () => {
    let html = await nacti(req, prehled());
    assert.ok(html.includes(`href="/marketing/naklady?eshop=${shop.slug}" data-s-eshopem="/marketing/naklady"`));
    assert.ok(html.includes(`href="/marketing/sync?eshop=${shop.slug}" data-s-eshopem="/marketing/sync"`));
    assert.ok(html.includes(`href="${nastaveniShopu}?tab=marketing" data-napojeni`), 'napojení vede na nastavení s veřejným ID');
    assert.doesNotMatch(html, stareNastaveni, 'staré id v odkazech není');

    html = await nacti(req, `/marketing?${OBDOBI}`);
    assert.ok(html.includes('href="/marketing/naklady" data-s-eshopem="/marketing/naklady"'));
    assert.ok(html.includes('href="/marketing/sync" data-s-eshopem="/marketing/sync"'));
    assert.ok(html.includes('href="/nastaveni/eshopy" data-napojeni'), 'napojení je vždy jednoho e-shopu');
    assert.ok(!html.includes('?tab=marketing'));
  });

  test('data přehledu: dotazy Search Console podle kliků, GA4 kanály a Merchant', async () => {
    const res = await req.get(`/api/marketing/prehled?eshop=${shop.slug}&${OBDOBI}`);
    assert.equal(res.status, 200);
    const d = await res.json();
    const dotazy = Array.from({ length: 12 }, (_, i) => `dotaz-${r}-${String(i).padStart(2, '0')}`);
    assert.deepEqual(d.organika.dotazy.map(x => x.dotaz), dotazy, 'všech dvanáct, nejvíc kliků první');
    assert.equal(d.organika.dotazy[0].kliky, 100);
    assert.equal(d.souhrn.organika.kliky, 500);
    assert.equal(d.souhrn.navstevy, 1000);
    assert.ok(d.ga4.kanaly.some(k => k.kanal === 'organic' && k.navstevy === 1000), 'google / organic z GA4');
    assert.equal(d.merchant.zamitnute, 2);
    assert.equal(d.upozorneni.bezVysledku, 7);
    assert.equal(d.upozorneni.kosiky, 3);
  });

  // ── Odkazy podle práv ──────────────────────────────────────

  const odkazNaklady = () => `href="/marketing/naklady?eshop=${shop.slug}"`;
  const odkazSync = () => `href="/marketing/sync?eshop=${shop.slug}"`;
  // Odkaz do nastavení e-shopu má veřejné ID; kde odkaz být nemá, nesmí tam být
  // ani se starým id (stareNastaveni).
  const odkazNastaveni = () => `href="${nastaveniShopu}?tab=marketing"`;

  test('správce vidí ruční náklady, synchronizaci, napojení i odkazy na faktury', async () => {
    const html = await nacti(req, prehled());
    for (const o of [odkazNaklady(), odkazSync(), odkazNastaveni()]) assert.ok(html.includes(o), o);
    assert.doesNotMatch(html, stareNastaveni, 'staré id v odkazech není');
    assert.ok(html.includes('Nastavení napojení'));
    assert.ok(html.includes('data-mk-faktury data-odkazy'), 'faktury v tabulce vedou na doklad');
  });

  test('nesprávce bez nastavení: napojení nevidí ani v sekci, ani u varování', async () => {
    const html = await nacti(bezny, prehled());
    assert.ok(html.includes(odkazNaklady()));
    assert.ok(html.includes(odkazSync()));
    assert.ok(!html.includes(odkazNastaveni()));
    assert.doesNotMatch(html, stareNastaveni);
    assert.ok(!html.includes('data-napojeni'));
    assert.ok(!html.includes('Nastavení napojení'));
  });

  test('odebrané právo schová odkaz, který by skončil na 403', async () => {
    try {
      await odeberPrava(beznyId, ['marketing.naklady']);
      let html = await nacti(bezny, prehled());
      assert.ok(!html.includes('/marketing/naklady'), 'ani v sekci Výkon, ani na stránce Náklady');
      assert.ok(html.includes(odkazSync()));
      assert.equal((await bezny.get(`/marketing/naklady?eshop=${shop.slug}`)).status, 403, 'strážce platí dál');

      await odeberPrava(beznyId, ['marketing.sync']);
      html = await nacti(bezny, prehled());
      assert.ok(!html.includes('/marketing/sync'), 'ani úkol Chyby napojení');
      assert.ok(html.includes('data-mk-ukol="chybyZdroju"'), 'úkol zůstává, jen nevede na sync');
    } finally {
      await vratPrava(beznyId);
    }
  });

  test('bez práva na přijaté faktury tabulka faktur neodkazuje', async () => {
    try {
      await odeberPrava(spravce.id, ['ucetnictvi.prijate-faktury']);
      const html = await nacti(req, prehled('&strana=naklady'));
      assert.ok(html.includes('data-mk-faktury>'));
      assert.ok(!html.includes('data-odkazy'));
    } finally {
      await vratPrava(spravce.id);
    }
  });

  test('správce s odebraným nastavením e-shopů odkaz nevidí', async () => {
    // S právem synchronizace do nastavení odkazuje (veřejné ID), bez něj ne.
    const syncSPravem = await nacti(req, `/marketing/sync?eshop=${shop.slug}`);
    assert.ok(syncSPravem.includes(odkazNastaveni()), 'synchronizace vede do nastavení s veřejným ID');
    assert.doesNotMatch(syncSPravem, stareNastaveni, 'staré id v odkazech není');
    try {
      await odeberPrava(spravce.id, ['nastaveni.eshopy']);
      const html = await nacti(req, prehled());
      assert.ok(!html.includes(odkazNastaveni()));
      assert.doesNotMatch(html, stareNastaveni);
      assert.ok(!html.includes('data-napojeni'));
      const sync = await nacti(req, `/marketing/sync?eshop=${shop.slug}`);
      assert.ok(!sync.includes(odkazNastaveni()));
      assert.doesNotMatch(sync, stareNastaveni);
      assert.ok(sync.includes('Nastavení → Eshopy (správce)'));
    } finally {
      await vratPrava(spravce.id);
    }
  });

  test('bez práva na přehled vede drobečková navigace jen textem', async () => {
    assert.match(await nacti(bezny, `/marketing/naklady?eshop=${shop.slug}`), /<h1><a href="\/marketing\?eshop=/);
    try {
      await odeberPrava(beznyId, ['marketing.prehled']);
      for (const [adresa, nadpis] of [[`/marketing/naklady?eshop=${shop.slug}`, 'Ruční náklady'], [`/marketing/sync?eshop=${shop.slug}`, 'Synchronizace']]) {
        const html = await nacti(bezny, adresa);
        assert.ok(!/<h1><a /.test(html), adresa);
        assert.match(html, new RegExp(`<h1><span[^>]*>Marketing</span> / ${nadpis}</h1>`), adresa);
      }
    } finally {
      await vratPrava(beznyId);
    }
  });
});
