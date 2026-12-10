// Stav kampaní pro návrh rozpočtu (etapa C): společný tvar `kampan()`,
// `fetchKampane()` adaptérů Google Ads, Sklik a Meta a uložení do
// marketing_kampane po úspěšném běhu synchronizace (sync.js).
//
// Adaptéry běží bez sítě (falešný fetch / googleJson). Databázová část
// (ulozKampane, obnovKampane, ruční běh) potřebuje DATABASE_URL s migrací
// 077 na 127.0.0.1; zakládá vlastní e-shop a na konci ho smaže (kaskáda).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/one_seil_test node --test test/marketing-kampane.test.js

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { kampan } from '../src/marketing/adapters/spolecne.js';
import * as googleAds from '../src/marketing/adapters/google_ads.js';
import * as sklik from '../src/marketing/adapters/sklik.js';
import * as meta from '../src/marketing/adapters/meta.js';
// sync.js otevírá databázi už při importu – načte se až v before() databázové části.
let OKNO_KAMPANI_DNI, obnovKampane, spustSyncRucne, ulozKampane;

const bezSpanku = async () => {};

const puvodniSa = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
before(() => {
  // isConfigured() jen kontroluje, že proměnná je; token se v testu nikdy nebere (googleJson je falešný).
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'one-seil@test-project.iam.gserviceaccount.com', private_key: 'test' });
});
after(() => {
  if (puvodniSa === undefined) delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  else process.env.GOOGLE_SERVICE_ACCOUNT_JSON = puvodniSa;
});

/** Falešný fetch: `odpovedi(url, poradi)` → { status, json }; zapisuje volané adresy. */
function falesnyFetch(odpovedi) {
  const volani = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    volani.push({ url: u, method: init.method ?? 'GET' });
    const o = odpovedi(u, volani.length);
    return new Response(JSON.stringify(o.json ?? {}), { status: o.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, volani };
}

describe('kampan(): společný tvar', () => {
  test('ID jako text, název jako segment statistik, rozpočet na haléře, ztráta 0–1', () => {
    assert.deepEqual(kampan({ platform: 'google_ads', id: 1600464120, nazev: ' Nakupy ', typ: 'SHOPPING', stav: 'aktivni', stavPlatformy: 'ENABLED', denniRozpocet: 300.004, ztrata: 0.0759 }), {
      platform: 'google_ads', kampan_id: '1600464120', nazev: 'Nakupy', typ: 'shopping', stav: 'aktivni', stav_platformy: 'ENABLED',
      denni_rozpocet: 300, sdileny_rozpocet: false, ztrata_rozpoctem: 0.0759,
    });
    const bezNazvu = kampan({ platform: 'sklik', id: '77', stav: 'neco' });
    assert.equal(bezNazvu.nazev, 'Kampaň 77', 'stejný náhradní název jako segment v parsuj()');
    assert.equal(bezNazvu.stav, 'jiny');
    assert.equal(bezNazvu.denni_rozpocet, null);
    assert.equal(bezNazvu.ztrata_rozpoctem, null);
    assert.equal(kampan({ platform: 'meta', id: '', stav: 'aktivni' }), null, 'bez ID nic');
    assert.equal(kampan({ platform: 'meta', id: '1', stav: 'aktivni', denniRozpocet: -5, ztrata: 7 }).denni_rozpocet, null, 'záporný rozpočet není rozpočet');
    assert.equal(kampan({ platform: 'meta', id: '1', stav: 'aktivni', ztrata: 7 }).ztrata_rozpoctem, 1, 'ztráta se ořízne do 0–1');
    assert.equal(kampan({ platform: 'meta', id: '1', stav: 'aktivni', sdileny: 'true' }).sdileny_rozpocet, false, 'sdílený jen při true');
  });
});

describe('google_ads: stav kampaní', () => {
  const ODPOVED = [{
    results: [
      { campaign: { id: '1600464120', name: 'Nakupy', status: 'ENABLED', advertisingChannelType: 'SHOPPING' },
        campaignBudget: { amountMicros: '300000000', period: 'DAILY', explicitlyShared: false },
        metrics: { searchBudgetLostImpressionShare: 0.07597645799892991 } },
      { campaign: { id: '1621648292', name: 'Canon', status: 'PAUSED', advertisingChannelType: 'SEARCH' },
        campaignBudget: { amountMicros: '200000000', period: 'DAILY' }, metrics: {} },
    ],
  }, {
    results: [
      { campaign: { id: '9', name: 'Sdílená', status: 'ENABLED', advertisingChannelType: 'SEARCH' },
        campaignBudget: { amountMicros: '150000000', period: 'DAILY', explicitlyShared: true } },
      { campaign: { id: '10', name: 'Na období', status: 'ENABLED', advertisingChannelType: 'PERFORMANCE_MAX' },
        campaignBudget: { amountMicros: '9000000000', period: 'CUSTOM_PERIOD' } },
    ],
  }];

  test('GAQL: stav, denní rozpočet, sdílení a ztráta rozpočtem za rozsah, bez odstraněných', () => {
    const q = googleAds.gaqlKampani('2026-11-12', '2026-12-09');
    for (const pole of ['campaign.id', 'campaign.name', 'campaign.status', 'campaign_budget.amount_micros', 'campaign_budget.period', 'campaign_budget.explicitly_shared', 'metrics.search_budget_lost_impression_share']) {
      assert.ok(q.includes(pole), pole);
    }
    assert.ok(!q.includes('SELECT segments.date'), 'bez dne v SELECT = jeden řádek na kampaň');
    assert.match(q, /FROM campaign WHERE segments\.date BETWEEN '2026-11-12' AND '2026-12-09' AND campaign\.status != 'REMOVED'$/);
  });

  test('parsujKampane: mikro-koruny → Kč, PAUSED → pozastavená, sdílený, jiné období bez denního rozpočtu', () => {
    const k = googleAds.parsujKampane(ODPOVED);
    assert.equal(k.length, 4);
    const [nakupy, canon, sdilena, obdobi] = k;
    assert.deepEqual(nakupy, {
      platform: 'google_ads', kampan_id: '1600464120', nazev: 'Nakupy', typ: 'shopping', stav: 'aktivni', stav_platformy: 'ENABLED',
      denni_rozpocet: 300, sdileny_rozpocet: false, ztrata_rozpoctem: 0.07597645799892991,
    });
    assert.equal(canon.stav, 'pozastavena');
    assert.equal(canon.denni_rozpocet, 200);
    assert.equal(canon.ztrata_rozpoctem, null, 'bez metriky null, ne 0');
    assert.equal(sdilena.sdileny_rozpocet, true);
    assert.equal(obdobi.denni_rozpocet, null, 'rozpočet na období není denní');
    assert.deepEqual(googleAds.parsujKampane(null), []);
  });

  test('fetchKampane: jeden searchStream s GAQL stavu', async () => {
    const volani = [];
    const googleJsonImpl = async (url, opts) => { volani.push({ url, ...opts }); return ODPOVED; };
    const k = await googleAds.fetchKampane({ source: { external_id: '882-718-1396' }, from: '2026-11-12', to: '2026-12-09', googleJsonImpl });
    assert.equal(volani.length, 1);
    assert.match(volani[0].url, /\/customers\/8827181396\/googleAds:searchStream$/);
    assert.equal(volani[0].body.query, googleAds.gaqlKampani('2026-11-12', '2026-12-09'));
    assert.equal(k.length, 4);
  });
});

describe('sklik: stav kampaní', () => {
  const KLIC = 'fenix-api-klic-TAJNY';
  beforeEach(() => sklik.vymazTokenySklik());

  const stranka = (items) => ({ items });
  const RADKY = [
    { id: 11, name: 'Fulltext – značky', type: 'fulltext', status: 'active', budget: { id: 5, dayBudget: 25000 }, exhaustedBudgetShare: 0.3 },
    { id: 12, name: 'Zboží – katalog', type: 'zbozi', status: 'active-exhausted_day_budget', budget: { id: 6, dayBudget: 40000 }, exhaustedBudgetShare: 50 },
    { id: 13, name: 'Obsahová – retargeting', type: 'context', status: 'suspend', budget: { id: 7, dayBudget: 10000 } },
  ];

  test('adresa: jen nesmazané, součet za rozsah (bez granularity), atributy stavu', () => {
    const u = new URL(sklik.urlStavuKampani('2026-11-12', '2026-12-09', { limit: 2, offset: 4 }));
    assert.equal(u.pathname, '/v1/sklik/campaigns/');
    assert.equal(u.searchParams.get('isDeleted'), 'false');
    assert.equal(u.searchParams.get('statisticsGranularity'), null, 'výchozí total = jeden řádek na kampaň');
    assert.deepEqual(u.searchParams.getAll('a'), ['id', 'name', 'type', 'status', 'budget.dayBudget', 'exhaustedBudgetShare']);
    assert.equal(u.searchParams.get('statisticsDateFrom'), '2026-11-12');
    assert.equal(u.searchParams.get('offset'), '4');
  });

  test('parsujKampane: haléře → Kč, platforma podle typu, active… aktivní, podíl nad 1 jako procenta', () => {
    const k = sklik.parsujKampane([stranka(RADKY)]);
    assert.deepEqual(k.map(x => [x.platform, x.kampan_id, x.stav, x.denni_rozpocet, x.ztrata_rozpoctem]), [
      ['sklik', '11', 'aktivni', 250, 0.3],
      ['zbozi', '12', 'aktivni', 400, 0.5],
      ['sklik', '13', 'pozastavena', 100, null],
    ]);
    assert.equal(k[1].stav_platformy, 'active-exhausted_day_budget');
    assert.equal(sklik.stavKampane('suspended'), 'pozastavena');
    assert.equal(sklik.stavKampane('deleted'), 'jiny');
  });

  test('fetchKampane: token, stránkování po kampaních, 401 jednou obnoví token', async () => {
    let kampaniVolani = 0;
    const f = falesnyFetch((url) => {
      const u = new URL(url);
      if (u.pathname === '/v1/user/token') return { json: { access_token: 'tok', expires_in: 3600 } };
      if (u.pathname === '/v1/sklik/campaigns/') {
        kampaniVolani += 1;
        if (kampaniVolani === 1) return { status: 401, json: { error: 'expired' } };
        return { json: u.searchParams.get('offset') === '0' ? stranka(RADKY.slice(0, 2)) : stranka(RADKY.slice(2)) };
      }
      return { status: 404, json: {} };
    });
    const k = await sklik.fetchKampane({ source: { external_id: '' }, from: '2026-11-12', to: '2026-12-09', tajemstvi: KLIC, fetchImpl: f.fetchImpl, sleep: bezSpanku, limit: 2 });
    assert.deepEqual(f.volani.map(v => new URL(v.url).pathname), ['/v1/user/token', '/v1/sklik/campaigns/', '/v1/user/token', '/v1/sklik/campaigns/', '/v1/sklik/campaigns/']);
    assert.equal(k.length, 3);
    assert.ok(f.volani.filter(v => v.url.includes('/campaigns/')).every(v => new URL(v.url).searchParams.get('isDeleted') === 'false'));
  });
});

describe('meta: stav kampaní', () => {
  const TOKEN = 'EAAB-system-user-token-TAJNY';
  const source = { external_id: 'act_123456789' };
  const KAMPANE = { data: [
    { id: '601', name: 'Prodej – CBO', effective_status: 'ACTIVE', daily_budget: '50000', objective: 'OUTCOME_SALES' },
    { id: '602', name: 'Katalog – DPA', effective_status: 'ACTIVE', objective: 'OUTCOME_SALES' },
    { id: '603', name: 'Jaro', effective_status: 'PAUSED', lifetime_budget: '300000' },
    { id: '604', name: 'Stará', effective_status: 'ARCHIVED', daily_budget: '10000' },
    { id: '605', name: 'V kontrole', effective_status: 'IN_PROCESS', daily_budget: '20000' },
  ] };
  const SESTAVY = { data: [
    { campaign_id: '602', effective_status: 'ACTIVE', daily_budget: '15000' },
    { campaign_id: '602', effective_status: 'ACTIVE', daily_budget: '5000' },
    { campaign_id: '602', effective_status: 'PAUSED', daily_budget: '99900' },
    { campaign_id: '603', effective_status: 'ACTIVE' },
  ] };

  test('parsujKampane: haléře → Kč, rozpočet ze sestav, archivované pryč, jiné stavy „jiný“', () => {
    const k = meta.parsujKampane(KAMPANE, SESTAVY);
    assert.deepEqual(k.map(x => [x.kampan_id, x.stav, x.denni_rozpocet]), [
      ['601', 'aktivni', 500],
      ['602', 'aktivni', 200],
      ['603', 'pozastavena', null],
      ['605', 'jiny', 200],
    ]);
    assert.equal(k[0].typ, 'outcome_sales');
    assert.equal(k[0].ztrata_rozpoctem, null, 'Meta ztrátu rozpočtem nehlásí');
    assert.deepEqual(meta.kampaneBezRozpoctu(KAMPANE).map(x => x.id), ['602', '603']);
  });

  test('fetchKampane: kampaně a sestavy jen když některá kampaň nemá vlastní denní rozpočet; paging.next', async () => {
    const f = falesnyFetch((url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/campaigns') && !u.searchParams.get('after')) return { json: { data: KAMPANE.data.slice(0, 2), paging: { next: `${url}&after=X` } } };
      if (u.pathname.endsWith('/campaigns')) return { json: { data: KAMPANE.data.slice(2) } };
      if (u.pathname.endsWith('/adsets')) return { json: SESTAVY };
      return { status: 404, json: {} };
    });
    const k = await meta.fetchKampane({ source, tajemstvi: TOKEN, fetchImpl: f.fetchImpl, sleep: bezSpanku });
    assert.deepEqual(f.volani.map(v => new URL(v.url).pathname), ['/v26.0/act_123456789/campaigns', '/v26.0/act_123456789/campaigns', '/v26.0/act_123456789/adsets']);
    assert.equal(new URL(f.volani[0].url).searchParams.get('fields'), meta.POLE_KAMPANI);
    assert.equal(k.length, 4);

    const jenCbo = falesnyFetch(() => ({ json: { data: [KAMPANE.data[0]] } }));
    await meta.fetchKampane({ source, tajemstvi: TOKEN, fetchImpl: jenCbo.fetchImpl, sleep: bezSpanku });
    assert.equal(jenCbo.volani.length, 1, 'všechny kampaně mají rozpočet → sestavy se nečtou');
  });
});

// ── Databáze ───────────────────────────────────────────────────

const DATABASE_URL = process.env.DATABASE_URL || '';
const tichyLog = { info() {}, warn() {}, error() {}, debug() {} };

describe('uložení stavu kampaní', { skip: !DATABASE_URL && 'bez DATABASE_URL' }, () => {
  let sql;
  let s;

  before(async () => {
    const host = new URL(DATABASE_URL).hostname;
    if (!['127.0.0.1', 'localhost'].includes(host)) throw new Error(`Test zapisuje do databáze – DATABASE_URL musí mířit na 127.0.0.1, ne na "${host}"`);
    sql = postgres(DATABASE_URL, { max: 2, onnotice: () => {} });
    ({ OKNO_KAMPANI_DNI, obnovKampane, spustSyncRucne, ulozKampane } = await import('../src/marketing/sync.js'));
    [s] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`kamp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`}, 'Kampaně test', 'https://kampane.example.invalid', TRUE, 'T', 'noreply@example.invalid')
      RETURNING id, slug, name, url`;
  });

  after(async () => {
    if (s) await sql`DELETE FROM shops WHERE id = ${s.id}`;
    await sql?.end();
  });

  test('ulozKampane: nahradí jen platformy adaptéru, cizí platformu a duplicitu ID ošetří', async () => {
    await sql`INSERT INTO marketing_kampane (shop_id, platform, kampan_id, nazev, stav) VALUES
      (${s.id}, 'sklik', 'stara', 'Stará', 'aktivni'), (${s.id}, 'meta', 'm1', 'Meta', 'aktivni')`;
    const k = (id, platform = 'sklik', nazev = id) => kampan({ platform, id, nazev, stav: 'aktivni', denniRozpocet: 100 });
    const pocet = await ulozKampane(sql, {
      shopId: s.id, platformy: ['sklik', 'zbozi'], od: '2026-11-12', do: '2026-12-09',
      kampane: [k('a'), k('b', 'zbozi'), k('a', 'sklik', 'A2'), k('x', 'google_ads'), null],
    });
    assert.equal(pocet, 2);
    const radky = await sql`SELECT platform, kampan_id, nazev, denni_rozpocet::float8 AS r, statistiky_od::text AS od FROM marketing_kampane WHERE shop_id = ${s.id} ORDER BY platform, kampan_id`;
    assert.deepEqual(radky.map(r => [r.platform, r.kampan_id, r.nazev]), [['meta', 'm1', 'Meta'], ['sklik', 'a', 'A2'], ['zbozi', 'b', 'b']],
      'stará kampaň Skliku zmizela, Meta zůstala, stejné ID → poslední, cizí platforma se nezapsala');
    assert.equal(radky[1].r, 100);
    assert.equal(radky[1].od, '2026-11-12');
    assert.equal(await ulozKampane(sql, { shopId: s.id, platformy: ['ga4'], od: '2026-11-12', do: '2026-12-09', kampane: [k('z', 'ga4')] }), 0, 'platforma bez kampaní nic nemaže ani nezapíše');
    await sql`DELETE FROM marketing_kampane WHERE shop_id = ${s.id}`;
  });

  test('obnovKampane: okno 28 dní do včerejška, selhání adaptéru jen do logu, bez fetchKampane nic', async () => {
    const zdroj = { id: 1, shop_id: s.id, platform: 'google_ads', slug: s.slug, shop_name: s.name, shop_url: s.url, secret_enc: null };
    let okno = null;
    const adapter = {
      zapisujePlatformy: ['google_ads'],
      fetchKampane: async ({ from, to }) => { okno = { from, to }; return [kampan({ platform: 'google_ads', id: '1', nazev: 'Nakupy', stav: 'aktivni', denniRozpocet: 300 })]; },
    };
    const now = new Date('2026-12-10T06:00:00Z');
    assert.equal(await obnovKampane(sql, tichyLog, { zdroj, adapter, now }), 1);
    assert.equal(OKNO_KAMPANI_DNI, 28);
    assert.deepEqual(okno, { from: '2026-11-12', to: '2026-12-09' });

    const varovani = [];
    const log = { ...tichyLog, warn: (o, m) => varovani.push(m) };
    const vadny = { zapisujePlatformy: ['google_ads'], fetchKampane: async () => { throw new Error('Google Ads 500'); } };
    assert.equal(await obnovKampane(sql, log, { zdroj, adapter: vadny, now }), null);
    assert.equal(varovani.length, 1);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM marketing_kampane WHERE shop_id = ${s.id}`;
    assert.equal(n, 1, 'při selhání zůstane předchozí stav');

    assert.equal(await obnovKampane(sql, log, { zdroj, adapter: { zapisujePlatformy: ['google_ads'] }, now }), null);
    await sql`DELETE FROM marketing_kampane WHERE shop_id = ${s.id}`;
  });

  test('ruční běh: po úspěšném stažení se uloží stav kampaní; když stav selže, běh je přesto hotový', async () => {
    await sql`INSERT INTO marketing_sources (shop_id, platform, active, external_id) VALUES (${s.id}, 'google_ads', TRUE, '8827181396')`;
    const adapter = (fetchKampane) => ({
      platform: 'google_ads', zapisujePlatformy: ['google_ads'], maxDniNaDotaz: 31, prepisDni: 30,
      async fetchDaily() { return []; },
      fetchKampane,
    });
    let [beh] = await spustSyncRucne({ sql, log: tichyLog, shopId: s.id, adaptery: { google_ads: adapter(async () => [
      kampan({ platform: 'google_ads', id: '1600464120', nazev: 'Nakupy', stav: 'aktivni', denniRozpocet: 300, ztrata: 0.076 }),
    ]) } });
    assert.equal(beh.status, 'hotovo');
    let [k] = await sql`SELECT nazev, denni_rozpocet::float8 AS r, ztrata_rozpoctem::float8 AS z FROM marketing_kampane WHERE shop_id = ${s.id}`;
    assert.deepEqual(k, { nazev: 'Nakupy', r: 300, z: 0.076 });

    [beh] = await spustSyncRucne({ sql, log: tichyLog, shopId: s.id, adaptery: { google_ads: adapter(async () => { throw new Error('timeout'); }) } });
    assert.equal(beh.status, 'hotovo', 'statistiky jsou uložené, stav kampaní je navíc');
    [k] = await sql`SELECT nazev FROM marketing_kampane WHERE shop_id = ${s.id}`;
    assert.equal(k.nazev, 'Nakupy', 'předchozí stav zůstal');
  });
});
