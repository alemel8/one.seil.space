// Přehledy sekcí Práce, Monitoring, CRM a Obchod (src/prehledy-sekci.js,
// src/routes/prehledy-sekci.js, views/pages/prehledy/).
//
// Tři části:
//   – čisté funkce (výběr stránky lišty, formáty pro šablony, data pro skript),
//     nepotřebují nic;
//   – čísla z vlastních dat v březnu 2017 (čas, úkoly, firmy a tržby), kde
//     jiné testy nic nemají: funkce dataXxx se volají přímo s databází;
//   – práva na běžícím serveru: kdo přehled otevře, které karty uvidí,
//     omezený na podprojekty přehled CRM ani Obchodu nedostane.
// Databázové části se bez DATABASE_URL přeskočí, serverová i bez TEST_BASE_URL.
// Přihlášení obchází vložením session. Po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=… node --test test/prehledy-sekci.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { isAllowed } from '../src/access.js';
import { vybranaStrana, formaty, dataProSkript, dataPrace, dataCrm, dataObchod, dataMonitoringSekce } from '../src/prehledy-sekci.js';

const BASE = process.env.TEST_BASE_URL || '';
const SECRET = process.env.SESSION_SECRET || 'one-seil-space-secret-change-in-production-32chars';
const DATABASE_URL = process.env.DATABASE_URL || '';
const r = crypto.randomBytes(4).toString('hex');

function lokalniDatabaze() {
  const host = DATABASE_URL ? new URL(DATABASE_URL).hostname : '';
  if (!['127.0.0.1', 'localhost'].includes(host) && process.env.TEST_DB_ALLOW_REMOTE !== '1') {
    throw new Error(`Test zakládá uživatele, úkoly a faktury – DATABASE_URL musí mířit na 127.0.0.1/localhost, ne na "${host}"`);
  }
  return DATABASE_URL;
}

// Uživatel jako v src/server.js: řádek users s maticí `access` a zkratkou can.
function uzivatel({ id = 0, is_admin = false, access = {}, jen_vybrane_eshopy = false } = {}) {
  const user = { id, is_admin, access, jen_vybrane_eshopy };
  user.can = klic => isAllowed(user, klic);
  return user;
}

// ════════════════════════════════════════════════════════════════
describe('čisté funkce', () => {
  test('stránka lišty: známá zůstane, neznámá i chybějící je první', () => {
    const strany = [{ id: 'cas' }, { id: 'ukoly' }];
    assert.equal(vybranaStrana(strany, 'ukoly'), 'ukoly');
    assert.equal(vybranaStrana(strany, 'nic'), 'cas');
    assert.equal(vybranaStrana(strany, undefined), 'cas');
    assert.equal(vybranaStrana(strany, ['ukoly']), 'cas', 'pole z ?strana=a&strana=b neprojde');
    assert.equal(vybranaStrana([], 'cas'), null);
  });

  test('formáty šablon', () => {
    assert.equal(formaty.cas(3725), '1:02 h');
    assert.equal(formaty.cas(null), '0:00 h');
    assert.equal(formaty.datum('2026-12-03'), '3. 12. 2026');
    assert.equal(formaty.datum(null), '–');
    assert.equal(formaty.podil(null), '–');
    assert.equal(formaty.kc(1234.6).replace(/\s/g, ' '), '1 235 Kč');
    assert.equal(formaty.barva('zisk'), '#14E6E6');
    assert.equal(formaty.barva('slate'), 'var(--slate)');
    assert.equal(formaty.barva('prijmy'), 'var(--g-prijmy)');
  });

  test('do skriptu jde jen období, KPI a grafy, ne tabulky se jmény', () => {
    const d = { obdobi: { od: 'a' }, predchozi: { od: 'b' }, krok: 'day', kroky: [1], kpi: { x: 1 }, grafy: { g: 1 }, tabulky: { t: [{ nazev: 'Firma' }] }, staty: {}, ukoly: {} };
    assert.deepEqual(Object.keys(dataProSkript(d)).sort(), ['grafy', 'kpi', 'krok', 'kroky', 'obdobi', 'predchozi']);
    assert.deepEqual(dataProSkript({}).kroky, []);
  });
});

// ════════════════════════════════════════════════════════════════
describe('čísla přehledů z vlastních dat (březen 2017)', { skip: !DATABASE_URL && 'bez DATABASE_URL' }, () => {
  let sql;
  const ctx = {};
  const brezen = { obdobi: 'vlastni', od: '2017-03-01', do: '2017-03-31' };
  const ted = new Date('2017-04-15T10:00:00Z');
  // Poledne v Praze: den záznamu nezávisí na časové zóně serveru.
  const den = (d) => `${d}T11:00:00Z`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { onnotice: () => {} });
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`sp-${r}@example.invalid`}, 'x', 'Test', 'Přehled', FALSE) RETURNING id`;
    ctx.userId = u.id;
    ctx.firma = `sp-f-${r}`;
    await sql`INSERT INTO crm_companies (id, name, city, created_at) VALUES (${ctx.firma}, ${`Přehled ${r}`}, 'Brno', ${den('2017-03-02')})`;
    ctx.ukol = `sp-u-${r}`;
    await sql`
      INSERT INTO tasks (id, code, summary, status, done_at, assignee_id, company_id, created_at)
      VALUES (${ctx.ukol}, ${`SP-${r}`}, 'Úkol přehledu', 'done', ${den('2017-03-20')}, ${ctx.userId}, ${ctx.firma}, ${den('2017-03-01')})`;
    // Březen: 2 h fakturovatelné se sazbou 1 000 Kč, 1 h bez sazby. Únor: 1,5 h.
    await sql`
      INSERT INTO time_entries (user_id, task_id, started_at, ended_at, billable, hourly_rate) VALUES
        (${ctx.userId}, ${ctx.ukol}, ${den('2017-03-06')}, ${new Date(Date.parse(den('2017-03-06')) + 2 * 3600e3)}, TRUE, 1000),
        (${ctx.userId}, NULL, ${den('2017-03-07')}, ${new Date(Date.parse(den('2017-03-07')) + 3600e3)}, FALSE, NULL),
        (${ctx.userId}, NULL, ${den('2017-02-10')}, ${new Date(Date.parse(den('2017-02-10')) + 1.5 * 3600e3)}, TRUE, NULL)`;
    await sql`
      INSERT INTO accounting_invoices (id, type, crm_company_id, total_amount, currency, issue_date, taxable_date, source) VALUES
        (${`sp-fa1-${r}`}, 'issued', ${ctx.firma}, 12100, 'CZK', '2017-03-10', '2017-03-10', 'rucne'),
        (${`sp-fa2-${r}`}, 'issued', ${ctx.firma}, 6050, 'CZK', '2017-02-10', '2017-02-10', 'rucne')`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM accounting_invoices WHERE id IN (${`sp-fa1-${r}`}, ${`sp-fa2-${r}`})`;
    await sql`DELETE FROM time_entries WHERE user_id = ${ctx.userId}`;
    await sql`DELETE FROM tasks WHERE id = ${ctx.ukol}`;
    await sql`DELETE FROM crm_companies WHERE id = ${ctx.firma}`;
    await sql`DELETE FROM users WHERE id = ${ctx.userId}`;
    await sql.end();
  });

  test('Práce: čas jen přihlášeného, srovnání s únorem, hodnota bez sazby s varováním', async () => {
    const d = await dataPrace(sql, uzivatel({ id: ctx.userId }), brezen, ted);
    assert.deepEqual(d.strany.map(s => s.id), ['cas', 'ukoly']);
    assert.equal(d.krok, 'day');
    assert.equal(d.kroky.length, 31);
    assert.equal(d.kpi.odpracovano.hodnota, 3 * 3600);
    assert.equal(d.kpi.odpracovano.predtim, 1.5 * 3600);
    assert.equal(d.kpi.odpracovano.rada.length, 31);
    assert.equal(d.kpi.fakturovatelne.hodnota, 2 * 3600);
    assert.equal(d.kpi.hodnota.hodnota, 2000);
    assert.equal(d.kpi.hodnota.varovani, true, 'jeden záznam bez sazby');
    assert.match(d.kpi.hodnota.popis, /Bez sazby 1 záznam/);
    const [fakt, ostatni] = d.grafy.cas.rady;
    assert.equal(fakt.data.reduce((a, b) => a + b, 0), 2 * 3600);
    assert.equal(ostatni.data.reduce((a, b) => a + b, 0), 3600);
    assert.equal(d.tabulky.kamCas[0].task_id, ctx.ukol, 'nejvíc času má úkol');
    assert.equal(d.tabulky.kamCas[0].podil, 66.7);
    assert.ok(d.kpi.hotoveUkoly.hodnota >= 1);
    assert.equal(d.tabulky.tym, undefined, 'tým jen správce');
  });

  test('Práce: bez Můj čas i Výkazů jen úkoly', async () => {
    const d = await dataPrace(sql, uzivatel({ id: ctx.userId, access: { 'prace.muj-cas': false, 'prace.vykazy': false } }), brezen, ted);
    assert.deepEqual(d.strany.map(s => s.id), ['ukoly']);
    assert.equal(d.kpi.odpracovano, undefined);
    assert.ok(!d.ukoly.prace.some(u => u.klic === 'zapomenute'));
  });

  test('CRM: tržby od firem jen s Vydanými fakturami', async () => {
    const s = await dataCrm(sql, uzivatel({ id: ctx.userId }), brezen, ted);
    assert.equal(s.vidi.trzby, true);
    assert.equal(s.kpi.trzby.hodnota, 12100);
    assert.equal(s.kpi.trzby.predtim, 6050);
    assert.ok(s.tabulky.zakaznici.some(z => z.id === ctx.firma && z.v === 12100));
    assert.ok(s.kpi.noveFirmy.hodnota >= 1);

    const bez = await dataCrm(sql, uzivatel({ id: ctx.userId, access: { 'ucetnictvi.vydane-faktury': false } }), brezen, ted);
    assert.equal(bez.kpi.trzby, undefined);
    assert.equal(bez.tabulky.zakaznici, undefined);
    assert.ok(Array.isArray(bez.tabulky.noveFirmy), 'místo zákazníků nejnovější firmy');

    const bezPletarek = await dataCrm(sql, uzivatel({ id: ctx.userId, access: { 'crm.pletarky': false } }), brezen, ted);
    assert.deepEqual(bezPletarek.strany.map(x => x.id), ['zakaznici']);
    assert.ok(!bezPletarek.grafy.zakaznici.rady.some(x => x.nazev === 'Pletařky'));
  });

  test('Obchod a Monitoring: stránky podle práv', async () => {
    const jenSlevy = await dataObchod(sql, uzivatel({ id: ctx.userId, access: { 'obchod.slevy': true } }), brezen, ted);
    assert.deepEqual(jenSlevy.strany.map(s => [s.id, s.nazev]), [['katalog', 'Slevové kódy']]);
    assert.equal(jenSlevy.kpi.naskladneno, undefined);
    const sklad = await dataObchod(sql, uzivatel({ id: ctx.userId, access: { 'obchod.sklad': true } }), brezen, ted);
    assert.deepEqual(sklad.strany.map(s => s.id), ['sklad']);
    assert.equal(typeof sklad.kpi.hodnotaSkladu.hodnota, 'number');

    const m = await dataMonitoringSekce(sql, uzivatel({ id: ctx.userId, access: { 'monitoring.vps': false } }), ted);
    assert.deepEqual(m.strany.map(s => s.id), ['domeny']);
  });
});

// ════════════════════════════════════════════════════════════════
describe('práva na běžícím serveru', { skip: (!DATABASE_URL || !BASE) && 'bez DATABASE_URL nebo TEST_BASE_URL' }, () => {
  let sql;
  const uklid = { users: [], sids: [] };
  const c = {};

  async function zaloz(nazev, { is_admin = false, access = {}, omezeny = false } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, jen_vybrane_eshopy)
      VALUES (${`sp-${nazev}-${r}@example.invalid`}, 'x', 'Test', ${nazev}, ${is_admin}, ${omezeny}) RETURNING id`;
    uklid.users.push(u.id);
    for (const [k, v] of Object.entries(access)) {
      await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${k}, ${v})`;
    }
    const sid = 'test' + crypto.randomBytes(12).toString('hex');
    const sig = crypto.createHmac('sha256', SECRET).update(sid).digest('base64').replace(/=/g, '');
    uklid.sids.push(sid);
    await sql`
      INSERT INTO session (sid, sess, expire) VALUES (${sid},
        ${{ cookie: { originalMaxAge: 28800000, httpOnly: true, path: '/', sameSite: 'lax', secure: false }, userId: u.id }},
        ${new Date(Date.now() + 3600_000)})`;
    return `sessionId=${sid}.${sig}`;
  }
  const get = (p, cookie) => fetch(BASE + p, { headers: { cookie }, redirect: 'manual' });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { onnotice: () => {} });
    c.spravce = await zaloz('spravce', { is_admin: true, access: { 'obchod.sklad': true, 'obchod.katalog': true, 'obchod.slevy': true } });
    c.bezCrm = await zaloz('bezcrm', { access: { 'crm.firmy': false, 'crm.kontakty': false, 'crm.pletarky': false } });
    c.bezFaktur = await zaloz('bezfaktur', { access: { 'ucetnictvi.vydane-faktury': false, 'monitoring.vps': false } });
    c.omezeny = await zaloz('omezeny', { omezeny: true, access: { 'obchod.katalog': true } });
  });

  after(async () => {
    if (!sql) return;
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid IN ${sql(uklid.sids)}`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id IN ${sql(uklid.users)}`;
    await sql.end();
  });

  test('správce otevře všechny čtyři přehledy, sekce v menu vedou na ně', async () => {
    for (const [cesta, strana] of [['/prace/prehled', 'cas'], ['/crm/prehled', 'zakaznici'], ['/obchod/prehled', 'sklad'], ['/monitoring/prehled', 'monitoring']]) {
      const res = await get(cesta, c.spravce);
      assert.equal(res.status, 200, cesta);
      const html = await res.text();
      assert.match(html, new RegExp(`id="domov"[^>]*data-strana="${strana}"`), cesta);
      assert.match(html, /<script type="application\/json" id="domovData">/, cesta);
      assert.match(html, new RegExp(`href="${cesta}"`), `${cesta}: odkaz v menu`);
    }
    const obchod = await get('/obchod', c.spravce);
    assert.equal(obchod.status, 302);
    assert.equal(new URL(obchod.headers.get('location'), BASE).pathname, '/obchod/prehled');
  });

  test('stránka lišty a období z adresy', async () => {
    const html = await (await get('/prace/prehled?strana=ukoly&obdobi=2026-11', c.spravce)).text();
    assert.match(html, /id="domov"[^>]*data-strana="ukoly"/);
    assert.match(html, /"obdobi":"2026-11"/);
    const neznama = await (await get('/prace/prehled?strana=%3Cx%3E', c.spravce)).text();
    assert.match(neznama, /id="domov"[^>]*data-strana="cas"/);
    assert.doesNotMatch(neznama, /<x>/);
  });

  test('monitoring: data serveru jen s Aktuálním stavem VPS', async () => {
    const res = await get('/monitoring/prehled/data?okno=72', c.spravce);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.okno, 72);
    assert.ok(Array.isArray(json.aplikace));
    assert.equal((await get('/monitoring/prehled/data', c.bezFaktur)).status, 403);
    const html = await (await get('/monitoring/prehled', c.bezFaktur)).text();
    assert.match(html, /id="domov"[^>]*data-strana="domeny"/, 'bez VPS jen domény');
    assert.doesNotMatch(html, /data-api-monitoring/);
  });

  test('bez další stránky sekce přehled neotevře, karty se řídí stránkami', async () => {
    assert.equal((await get('/crm/prehled', c.bezCrm)).status, 403);
    const prace = await (await get('/prace/prehled', c.bezCrm)).text();
    assert.doesNotMatch(prace, /href="\/crm\/prehled"/, 'CRM v menu není');

    const crm = await (await get('/crm/prehled', c.bezFaktur)).text();
    assert.doesNotMatch(crm, /data-kpi="trzby"/, 'tržby od firem jen s Vydanými fakturami');
    assert.match(crm, /data-kpi="noveFirmy"/);
  });

  test('omezený na podprojekty nevidí přehled CRM ani Obchodu', async () => {
    assert.equal((await get('/crm/prehled', c.omezeny)).status, 403);
    assert.equal((await get('/obchod/prehled', c.omezeny)).status, 403);
  });
});
