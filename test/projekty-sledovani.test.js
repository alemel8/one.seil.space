// Projekty, 2. kolo (migrace 055): ziskovost, smlouvy a SLA, domény a SSL,
// historie nasazení z Coolify a upozornění odpovědné osobě. První část jsou
// čisté funkce bez databáze, druhá jede proti lokální databázi a běžícímu
// serveru (bez DATABASE_URL se přeskočí).
//
//   node --test test/projekty-sledovani.test.js
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> COOLIFY_WEBHOOK_TOKEN=<stejný jako server> \
//   node --test test/projekty-sledovani.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { wapiAuth, hodinaPraha, polozky, seznamDomen, wapi, WapiChyba } from '../src/wedos.js';
import { stavSmlouvy, vypovedDo, pridejMesice, smlouvaZFormulare, milnik, prodlouzitSmlouvy, smlouvyKUpozorneni } from '../src/smlouvy.js';
import { stavDomeny, hostPodDomenou, nazevDomeny, certifikatServeru, synchronizovatDomeny, zkontrolovatSsl, domenyProjektu } from '../src/domeny.js';
import { platnyToken, zApi, zpracovatWebhook, nasazeniPodprojektu } from '../src/nasazeni.js';
import { najdiKontejner, sslAplikace, stavAplikace } from '../src/aplikace.js';
import { ziskovostProjektu, letos } from '../src/ziskovost.js';
import { upozornit, upozornitNaVypadek, denniUpozorneni, prijemceProjektu } from '../src/upozorneni.js';
import { matchAccessItem } from '../src/access.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { idZAdresy, verejna } from './pomocnici/verejne.js';

// ── WEDOS WAPI ───────────────────────────────────────────────────

test('WAPI: autorizace se pražskou hodinou s nulou, sha256 ze sha1 hesla', () => {
  const zima = new Date('2026-01-15T08:30:00Z'); // 9:30 v Praze
  const leto = new Date('2026-07-15T22:10:00Z'); // 0:10 v Praze druhý den
  assert.equal(hodinaPraha(zima), '09');
  assert.equal(hodinaPraha(leto), '00');
  const sha1 = crypto.createHash('sha1').update('heslo').digest('hex');
  assert.equal(wapiAuth('login@seil.cz', 'heslo', zima), crypto.createHash('sha256').update(`login@seil.cz${sha1}09`).digest('hex'));
});

test('WAPI: seznam domén z objektu s číselnými klíči, bez smazaných, duplicity s pozdější expirací', async () => {
  let telo;
  const fetchImpl = async (url, opts) => {
    telo = JSON.parse(new URLSearchParams(opts.body).get('request'));
    return { ok: true, json: async () => ({ response: { code: 1000, result: 'OK', data: { domain: {
      0: { name: 'Vlnenka.cz', status: 'active', expiration: '2026-12-20' },
      1: { name: 'stara.cz', status: 'deleted', expiration: '2020-01-01' },
      2: { name: 'vlnenka.cz', status: 'active', expiration: '2027-12-20' },
      3: { name: 'seil.cz', status: 'active', expiration: 'HIDDEN' },
    } } } }) };
  };
  const seznam = await seznamDomen({ login: 'l', heslo: 'h', fetchImpl });
  assert.equal(telo.request.command, 'domains-list');
  assert.equal(telo.request.user, 'l');
  assert.match(telo.request.auth, /^[0-9a-f]{64}$/);
  assert.deepEqual(seznam, [
    { name: 'seil.cz', status: 'active', expiration: null },
    { name: 'vlnenka.cz', status: 'active', expiration: '2027-12-20' },
  ]);
  assert.deepEqual(polozky([{ name: 'a' }]), [{ name: 'a' }]);
  assert.deepEqual(polozky({ name: 'a' }), [{ name: 'a' }]);
  assert.deepEqual(polozky(undefined), []);
});

test('WAPI: chybový kód je čitelná chyba, bez přístupových údajů se nevolá', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ response: { code: 2051, result: 'IP not allowed' } }) });
  await assert.rejects(wapi('ping', {}, { login: 'l', heslo: 'h', fetchImpl }), (e) => e instanceof WapiChyba && e.kod === 2051 && /IP adresy serveru/.test(e.message));
  await assert.rejects(wapi('ping', {}, { login: '', heslo: '', fetchImpl }), /není nastavené/);
});

// ── Smlouvy ──────────────────────────────────────────────────────

test('stav smlouvy: výpovědní lhůta, prodloužení, konec, neurčitá doba', () => {
  const dnes = '2026-11-30';
  assert.equal(vypovedDo({ end_date: '2026-12-31', notice_days: 30 }), '2026-12-01');
  assert.equal(vypovedDo({ end_date: '2026-12-31', notice_days: null }), null);
  let s = stavSmlouvy({ status: 'Aktivní', end_date: '2026-12-31', notice_days: 30, auto_renew: true, renew_months: 12 }, dnes);
  assert.deepEqual([s.ton, s.termin, s.dni], ['varovani', '2026-12-01', 1]);
  s = stavSmlouvy({ status: 'Aktivní', end_date: '2026-12-31', notice_days: 60, auto_renew: true, renew_months: 12 }, dnes);
  assert.equal(s.ton, 'info', 'po výpovědní lhůtě se jen prodlouží');
  assert.match(s.text, /Prodlouží se 31\. 12\. 2026 o 12 měs\./);
  assert.equal(stavSmlouvy({ status: 'Aktivní', end_date: '2026-11-01' }, dnes).ton, 'chyba');
  assert.equal(stavSmlouvy({ status: 'Aktivní', end_date: '2026-12-15' }, dnes).ton, 'varovani');
  assert.equal(stavSmlouvy({ status: 'Aktivní', end_date: '2027-12-15', notice_days: 90 }, dnes).ton, 'ok');
  assert.match(stavSmlouvy({ status: 'Aktivní', end_date: null, notice_days: 60 }, dnes).text, /neurčitou, výpovědní lhůta 60 dní/);
  assert.deepEqual(stavSmlouvy({ status: 'Ukončená', end_date: '2020-01-01' }, dnes), { ton: 'neutral', text: 'Ukončená', termin: null, dni: null });
  assert.deepEqual([milnik(30), milnik(8), milnik(7), milnik(2), milnik(1), milnik(0)], [30, 30, 7, 7, 1, 1]);
});

test('smlouva z formuláře: čísla, SLA v mezích, zaškrtávátko', () => {
  const d = smlouvaZFormulare({ title: ' SLA ', notice_days: '30', renew_months: '0', sla_uptime: '99,5', sla_response_hours: '-1', auto_renew: '1', end_date: '2026-02-30', currency: '' });
  assert.deepEqual([d.title, d.notice_days, d.renew_months, d.sla_uptime, d.sla_response_hours, d.auto_renew, d.end_date, d.currency, d.status],
    ['SLA', 30, null, 99.5, null, true, null, 'CZK', 'Aktivní']);
  assert.equal(smlouvaZFormulare({ sla_uptime: '150' }).sla_uptime, null);
  assert.equal(smlouvaZFormulare({ status: 'Legacy' }).status, 'Legacy', 'hodnota mimo nabídku zůstane');
  assert.equal(pridejMesice('2026-01-31', 1), '2026-02-28');
  assert.equal(pridejMesice('2026-12-31', 12), '2027-12-31');
});

// ── Domény, SSL, aplikace ───────────────────────────────────────

test('domény: stav, název z URL, host pod doménou', () => {
  const dnes = '2026-11-30';
  assert.equal(stavDomeny({ expires_on: '2026-12-20' }, dnes).ton, 'varovani');
  assert.equal(stavDomeny({ expires_on: '2026-12-03' }, dnes).text, 'Expiruje za 3 dny');
  assert.equal(stavDomeny({ expires_on: '2026-11-20' }, dnes).ton, 'chyba');
  assert.equal(stavDomeny({ expires_on: '2027-11-20' }, dnes).ton, 'ok');
  assert.equal(stavDomeny({ expires_on: null }, dnes).ton, 'neutral');
  assert.equal(nazevDomeny('https://www.Vlnenka.cz/kosik'), 'vlnenka.cz');
  assert.equal(nazevDomeny(' shop.vlnenka.cz '), 'shop.vlnenka.cz');
  assert.equal(nazevDomeny('nesmysl'), '');
  assert.equal(nazevDomeny('a..cz'), '');
  assert.ok(hostPodDomenou('shop.vlnenka.cz', 'vlnenka.cz'));
  assert.ok(hostPodDomenou('www.vlnenka.cz', 'vlnenka.cz'));
  assert.ok(!hostPodDomenou('xvlnenka.cz', 'vlnenka.cz'));
});

test('SSL: certifikát z healthchecku má přednost, chyba je problém aplikace', async () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const h = { ssl_expires_at: new Date('2026-12-10T12:00:00Z'), ssl_issuer: "Let's Encrypt" };
  assert.deepEqual(sslAplikace(h, { ssl_certs: [{ domain: 'x.cz', days_left: 80 }] }, 'https://x.cz', now),
    { days_left: 10, expires: '2026-12-10T12:00:00.000Z', issuer: "Let's Encrypt", error: null, zdroj: 'healthcheck' });
  assert.equal(sslAplikace(null, { ssl_certs: [{ domain: 'x.cz', days_left: 80 }] }, 'https://x.cz').zdroj, 'collector');
  const chyba = sslAplikace({ ssl_error: 'certificate has expired' }, {}, 'https://x.cz');
  const stav = stavAplikace({ item: { healthcheck_id: 1 }, health: { ok: true, active: true }, ssl: chyba, vps: {} });
  assert.equal(stav.ton, 'varovani');
  assert.match(stav.problemy[0].text, /certificate has expired/);
  await assert.rejects(certifikatServeru('http://x.cz'), /není https/);
  await assert.rejects(certifikatServeru('nesmysl'), /Neplatná URL/);
});

test('kontejner Coolify: <uuid>-<čas> a compose <služba>-<uuid>-<čas>', () => {
  const uuid = 'ns4wo0gg8c4kccsgsko8kc0g';
  assert.equal(najdiKontejner([{ name: `${uuid}-20261118T100000` }], uuid)?.name, `${uuid}-20261118T100000`);
  assert.equal(najdiKontejner([{ name: `web-${uuid}-20261118T100000` }], uuid)?.name, `web-${uuid}-20261118T100000`);
  assert.equal(najdiKontejner([{ name: 'web-api-1' }], 'api'), null, 'krátký klíč uprostřed jména neplatí');
});

// ── Coolify ──────────────────────────────────────────────────────

test('webhook token: jen nastavený, dost dlouhý a přesně stejný', () => {
  assert.equal(platnyToken('abc', ''), false);
  assert.equal(platnyToken('kratky', 'kratky'), false);
  assert.equal(platnyToken('0123456789abcdefX', '0123456789abcdef'), false);
  assert.equal(platnyToken('0123456789abcdef', '0123456789abcdef'), true);
});

test('nasazení z API Coolify: stav, commit HEAD se zahodí, relativní odkaz', () => {
  const n = zApi({ deployment_uuid: 'd1', application_name: 'web', status: 'finished', commit: 'HEAD', commit_message: null, deployment_url: '/project/a/deployment/d1', finished_at: '2026-11-18T10:00:00Z' }, 'u1');
  assert.deepEqual([n.status, n.commitSha, n.commitMessage, n.occurredAt.toISOString()], ['uspech', '', '', '2026-11-18T10:00:00.000Z']);
  assert.equal(zApi({ status: 'failed', commit: '3eaa8cf1c2' }, 'u1').commitSha, '3eaa8cf1c2');
  assert.equal(zApi({ status: 'cancelled-by-user' }, 'u1').status, 'zruseno');
  assert.equal(zApi({ status: 'in_progress' }, 'u1').status, 'probiha');
});

test('Domény jsou v přístupové matici pod vlastním klíčem', () => {
  assert.equal(matchAccessItem('/monitoring/domeny')?.key, 'monitoring.domeny');
  assert.equal(matchAccessItem('/monitoring')?.key, 'monitoring.vps');
});

// ── Proti databázi a serveru ─────────────────────────────────────

describe('proti databázi a serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const ids = { firma: `tsf${r}`, projekt: `tsp${r}`, projekt2: `tsq${r}`, item: `tsi${r}` };
  const uuid = `uuid${r}abcdefghijklmnop`;
  let sql, http, sid, userId, user2, hcId;
  const odeslane = [];
  const odeslat = async (userId, payload) => { odeslane.push({ userId, ...payload }); return { odeslano: 1, selhalo: 0, duvod: '' }; };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin) VALUES (${`sled-${r}@example.invalid`}, 'x', 'Test', 'Sledování', TRUE) RETURNING id`;
    userId = u.id;
    const [u2] = await sql`INSERT INTO users (email, password_hash, first_name, last_name) VALUES (${`sled2-${r}@example.invalid`}, 'x', 'Druhý', 'Člověk') RETURNING id`;
    user2 = u2.id;
    await sql`INSERT INTO crm_companies (id, name) VALUES (${ids.firma}, ${`Sled ${r}`})`;
    await sql`INSERT INTO projects (id, company_id, name, owner_id, created_by) VALUES (${ids.projekt}, ${ids.firma}, ${`Projekt ${r}`}, ${user2}, ${userId}),
                                                                                   (${ids.projekt2}, ${ids.firma}, ${`Bez vlastníka ${r}`}, NULL, ${userId})`;
    const [h] = await sql`INSERT INTO healthchecks (name, url, active) VALUES (${`HC ${r}`}, ${`https://${r}.example.invalid`}, FALSE) RETURNING id`;
    hcId = h.id;
    await sql`INSERT INTO project_items (id, project_id, type, name, status, production_url, vps_container, healthcheck_id)
              VALUES (${ids.item}, ${ids.projekt}, 'web', ${`Web ${r}`}, 'Aktivní', ${`https://shop.${r}.example.invalid`}, ${uuid.slice(0, 20)}, ${hcId})`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM notification_log WHERE event_key LIKE ${`%${r}%`} OR event_key LIKE ${`${userId}:%`} OR event_key LIKE ${`${user2}:%`} OR event_key LIKE ${`%${ids.projekt}%`}`;
    await sql`DELETE FROM app_deployments WHERE app_uuid LIKE ${`uuid${r}%`}`;
    await sql`DELETE FROM domains WHERE name LIKE ${`%${r}%`}`;
    await sql`DELETE FROM crm_interactions WHERE company_id = ${ids.firma}`;
    await sql`DELETE FROM crm_contracts WHERE company_id = ${ids.firma}`;
    await sql`DELETE FROM time_entries WHERE user_id IN (${userId}, ${user2})`;
    await sql`DELETE FROM tasks WHERE project_id IN (${ids.projekt}, ${ids.projekt2})`;
    await sql`DELETE FROM hr_employments WHERE user_id IN (${userId}, ${user2})`;
    await sql`DELETE FROM accounting_invoices WHERE project_id IN (${ids.projekt}, ${ids.projekt2}) OR id LIKE ${`ts%${r}`}`;
    await sql`DELETE FROM project_items WHERE project_id IN (${ids.projekt}, ${ids.projekt2})`;
    await sql`DELETE FROM healthchecks WHERE id = ${hcId}`;
    await sql`DELETE FROM projects WHERE id IN (${ids.projekt}, ${ids.projekt2})`;
    await sql`DELETE FROM crm_companies WHERE id = ${ids.firma}`;
    await sql`DELETE FROM user_notification_prefs WHERE user_id IN (${userId}, ${user2})`;
    if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id IN (${userId}, ${user2})`;
    await sql.end();
  });

  test('ziskovost: tržby bez DPH, náklady s odpočtem i bez, práce se sazbou i bez ní, storno a cizí projekt ne', async () => {
    await sql`INSERT INTO accounting_invoices (id, type, number, status, project_id, issue_date, amount, vat_amount, total_amount, currency) VALUES
      (${`tsv1${r}`}, 'issued', ${`V1${r}`}, 'Zaplacena', ${ids.projekt}, '2026-03-01', 10000, 2100, 12100, 'CZK'),
      (${`tsv2${r}`}, 'issued', ${`V2${r}`}, 'Storno', ${ids.projekt}, '2026-03-01', 5000, 1050, 6050, 'CZK'),
      (${`tsv3${r}`}, 'issued', ${`V3${r}`}, 'Zaplacena', ${ids.projekt}, '2025-03-01', 4000, 840, 4840, 'CZK'),
      (${`tsv4${r}`}, 'issued', ${`V4${r}`}, 'Zaplacena', ${ids.projekt2}, '2026-03-01', 99999, 0, 99999, 'CZK')`;
    await sql`INSERT INTO accounting_invoices (id, type, number, supplier, status, project_id, issue_date, amount, vat_amount, total_amount, currency, vat_deductible) VALUES
      (${`tsp1${r}`}, 'received', ${`P1${r}`}, 'Hosting', 'Zaplacena', ${ids.projekt}, '2026-04-01', 1000, 210, 1210, 'CZK', TRUE),
      (${`tsp2${r}`}, 'received', ${`P2${r}`}, 'Oběd', 'Zaplacena', ${ids.projekt}, '2026-04-01', 100, 21, 121, 'CZK', FALSE)`;
    await sql`INSERT INTO hr_employments (id, user_id, kind, hourly_rate, active) VALUES (${`tse${r}`}, ${userId}, 'osvc', 600, TRUE)`;
    await sql`INSERT INTO tasks (id, summary, project_id, company_id) VALUES (${`tst${r}`}, 'Úkol', ${ids.projekt}, ${ids.firma})`;
    await sql`INSERT INTO time_entries (user_id, task_id, started_at, ended_at, source, hourly_rate) VALUES
      (${userId}, ${`tst${r}`}, '2026-05-01T08:00:00Z', '2026-05-01T10:00:00Z', 'rucne', 800),
      (${userId}, ${`tst${r}`}, '2026-05-02T08:00:00Z', '2026-05-02T09:00:00Z', 'rucne', NULL),
      (${user2}, ${`tst${r}`}, '2026-05-03T08:00:00Z', '2026-05-03T09:30:00Z', 'rucne', NULL)`;

    const [nast] = await sql`SELECT vat_payer FROM company_settings LIMIT 1`;
    const platce = nast ? nast.vat_payer !== false : true;
    const z = await ziskovostProjektu(sql, ids.projekt, letos('2026-11-30'));
    assert.equal(z.platce, platce);
    assert.equal(z.trzby.czk, platce ? 10000 : 12100, 'jen letošní nestornovaná faktura projektu');
    assert.equal(z.faktury.czk, platce ? 1000 + 121 : 1210 + 121, 'bez nároku na odpočet celá částka');
    assert.equal(z.prace.sekund, 4.5 * 3600);
    assert.equal(z.prace.czk, 2 * 800 + 1 * 600, 'sazba z měření, jinak z pracovního poměru');
    assert.equal(z.prace.sekundBezSazby, 1.5 * 3600, 'druhý člověk sazbu nemá');
    assert.equal(z.zisk, Math.round((z.trzby.czk - z.faktury.czk - z.prace.czk) * 100) / 100);
    const celkem = await ziskovostProjektu(sql, ids.projekt);
    assert.equal(celkem.trzby.czk, platce ? 14000 : 16940, 'celkem i loňská');
  });

  test('smlouva s prodloužením se posune a zapíše do interakcí, termíny k upozornění', async () => {
    const [c] = await sql`INSERT INTO crm_contracts (id, company_id, project_id, title, status, end_date, auto_renew, renew_months)
      VALUES (${`tsc${r}`}, ${ids.firma}, ${ids.projekt}, ${`Servis ${r}`}, 'Aktivní', '2025-06-30', TRUE, 12) RETURNING *`;
    await sql`INSERT INTO crm_contracts (id, company_id, project_id, title, status, end_date, notice_days)
      VALUES (${`tsd${r}`}, ${ids.firma}, ${ids.projekt}, ${`Končí ${r}`}, 'Aktivní', '2026-12-05', 0)`;
    const prodlouzene = (await prodlouzitSmlouvy(sql, '2026-11-30')).filter(s => s.id === c.id);
    assert.equal(prodlouzene[0]?.end_date, '2027-06-30');
    const [po] = await sql`SELECT end_date FROM crm_contracts WHERE id = ${c.id}`;
    assert.equal(po.end_date.toISOString().slice(0, 10), '2027-06-30');
    const [zapis] = await sql`SELECT subject, body FROM crm_interactions WHERE company_id = ${ids.firma}`;
    assert.match(zapis.subject, /se automaticky prodloužila/);
    const k = (await smlouvyKUpozorneni(sql, '2026-11-30')).filter(x => x.smlouva.company_id === ids.firma);
    assert.deepEqual(k.map(x => [x.smlouva.id, x.milnik]), [[`tsd${r}`, 7]]);
  });

  test('upozornění: příjemce, vypnuté v profilu, bez duplicity, výpadek healthchecku', async () => {
    assert.equal(await prijemceProjektu(sql, ids.projekt), user2, 'odpovědná osoba');
    assert.equal(await prijemceProjektu(sql, ids.projekt2), userId, 'bez ní autor');
    odeslane.length = 0;
    const zprava = { typ: 'test_typ', klic: `k${r}`, title: 'T', body: 'B', url: '/', odeslat };
    assert.ok((await upozornit(sql, { userId: user2, ...zprava })).odeslano);
    assert.equal((await upozornit(sql, { userId: user2, ...zprava })).preskoceno, 'už odesláno');
    await sql`INSERT INTO user_notification_prefs (user_id, notify_projekty) VALUES (${userId}, FALSE)`;
    assert.equal((await upozornit(sql, { userId, ...zprava, klic: `k2${r}` })).preskoceno, 'vypnuto v profilu');
    assert.equal(odeslane.length, 1);

    await upozornitNaVypadek(sql, { id: hcId, name: `HC ${r}`, url: 'https://x' }, 'HTTP 502', { odeslat });
    await upozornitNaVypadek(sql, { id: hcId, name: `HC ${r}`, url: 'https://x' }, 'HTTP 502', { odeslat });
    const vypadky = odeslane.filter(o => o.title.includes('neodpovídá'));
    assert.equal(vypadky.length, 1, 'v rámci hodiny jen jednou');
    assert.equal(vypadky[0].userId, user2);
    assert.equal(vypadky[0].url, `/projekty/${ids.projekt}?tab=podprojekty`);
  });

  test('ranní upozornění: další krok, faktura po splatnosti, smlouva, doména; podruhé nic nového', async () => {
    await sql`INSERT INTO crm_interactions (id, company_id, project_id, kind, subject, follow_up_date, created_by)
              VALUES (${`tsk${r}`}, ${ids.firma}, ${ids.projekt}, 'telefonat', ${`Poslat nabídku ${r}`}, '2026-11-29', ${userId})`;
    await sql`INSERT INTO accounting_invoices (id, type, number, status, project_id, issue_date, due_date, total_amount, currency)
              VALUES (${`tso${r}`}, 'issued', ${`O${r}`}, 'Po splatnosti', ${ids.projekt}, '2026-10-01', '2026-10-15', 1500, 'CZK')`;
    await sql`INSERT INTO domains (name, project_id, expires_on, status) VALUES (${`d${r}.cz`}, ${ids.projekt}, '2026-12-03', 'active')`;
    odeslane.length = 0;
    const now = new Date('2026-11-30T09:00:00+01:00');
    await denniUpozorneni(sql, { now, odeslat, vynutit: true });
    const moje = odeslane.filter(o => o.userId === user2);
    assert.ok(moje.some(o => o.title.startsWith('Ozvat se') && o.body.includes(`Poslat nabídku ${r}`) && o.body.includes('od 29. 11. 2026')), 'další krok');
    assert.ok(moje.some(o => o.title.includes(`O${r}`) || o.body.includes(`O${r}`)), 'faktura po splatnosti');
    assert.ok(moje.some(o => o.title.includes(`Končí ${r}`)), 'smlouva');
    assert.ok(moje.some(o => o.title.includes(`d${r}.cz`) && /expiruje za 3 dny/.test(o.title)), 'doména');
    odeslane.length = 0;
    await denniUpozorneni(sql, { now, odeslat, vynutit: true });
    assert.deepEqual(odeslane.filter(o => o.userId === user2 && !o.title.startsWith('Ozvat se')), [], 'faktura, smlouva i doména jen jednou');
  });

  test('domény: synchronizace z WEDOS přiřadí projekt podle adresy, ruční zůstanou', async () => {
    const nazev = `${r}.example.invalid`;
    const vysledek = await synchronizovatDomeny(sql, { nacist: async () => [{ name: nazev, status: 'active', expiration: '2027-01-31' }] });
    assert.ok(vysledek.pocet >= 1);
    const [d] = await sql`SELECT project_id, registrar, expires_on FROM domains WHERE name = ${nazev}`;
    assert.equal(d.project_id, ids.projekt, 'shop.<doména> v produkční URL projektu');
    assert.equal(d.registrar, 'wedos');
    const projektove = await domenyProjektu(sql, ids.projekt, [`shop.${nazev}`]);
    assert.ok(projektove.some(x => x.name === nazev));
  });

  test('SSL: worker uloží konec platnosti i chybu a další 12 h se neptá', async () => {
    await sql`UPDATE healthchecks SET active = TRUE, ssl_checked_at = NULL WHERE id = ${hcId}`;
    try {
      const volane = [];
      const overit = async (url) => { volane.push(url); if (url.includes(r)) return { validTo: new Date('2027-02-01T00:00:00Z'), issuer: 'Test CA' }; throw new Error('jiný'); };
      await zkontrolovatSsl(sql, { overit });
      assert.ok(volane.includes(`https://${r}.example.invalid`));
      const [h] = await sql`SELECT ssl_expires_at, ssl_issuer, ssl_error FROM healthchecks WHERE id = ${hcId}`;
      assert.deepEqual([h.ssl_expires_at.toISOString(), h.ssl_issuer, h.ssl_error], ['2027-02-01T00:00:00.000Z', 'Test CA', null]);
      volane.length = 0;
      await zkontrolovatSsl(sql, { overit });
      assert.ok(!volane.includes(`https://${r}.example.invalid`));
    } finally {
      await sql`UPDATE healthchecks SET active = FALSE WHERE id = ${hcId}`;
    }
  });

  test('webhook Coolify přes server: token, spárování s podprojektem, nepovedené nasazení', async () => {
    await serverBezi();
    const token = process.env.COOLIFY_WEBHOOK_TOKEN;
    const BASE = process.env.TEST_BASE_URL;
    const posli = (t, telo) => fetch(`${BASE}/api/webhook/coolify/${t}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(telo) });
    assert.equal((await posli('spatny-token-123456789', { event: 'deployment_success' })).status, 401);
    if (!token) return; // bez stejného tokenu jako server jen kontrola odmítnutí
    const telo = { event: 'deployment_success', application_name: 'web', application_uuid: uuid, deployment_uuid: `dep${r}`, deployment_url: 'https://coolify.example/d' };
    let res = await (await posli(token, telo)).json();
    assert.deepEqual([res.ok, res.podprojekt], [true, ids.item]);
    res = await (await posli(token, { ...telo, event: 'deployment_failed' })).json();
    const radky = await sql`SELECT status, project_item_id, url FROM app_deployments WHERE external_id = ${`dep${r}`}`;
    assert.deepEqual(radky.map(x => [x.status, x.project_item_id]), [['chyba', ids.item]], 'stejné nasazení jen jednou, poslední stav');
    assert.equal((await posli(token, { event: 'backup_success' })).status, 200);
    const mapa = await nasazeniPodprojektu(sql, [{ id: ids.item, vps_container: uuid.slice(0, 20) }]);
    assert.equal(mapa.get(ids.item).length, 1);
  });

  test('zpracovatWebhook přímo: nepovedené nasazení jde odpovědné osobě, zastavená aplikace taky', async () => {
    odeslane.length = 0;
    await zpracovatWebhook(sql, { event: 'deployment_failed', application_uuid: uuid, application_name: 'web', deployment_uuid: `dep2${r}` }, { odeslat, env: {} });
    await zpracovatWebhook(sql, { event: 'status_changed', status: 'exited', application_uuid: uuid, application_name: 'web' }, { odeslat, env: {} });
    assert.deepEqual(odeslane.map(o => [o.userId, o.title]), [[user2, 'Nasazení selhalo: web'], [user2, '🔴 web: aplikace se zastavila']]);
    assert.deepEqual(await zpracovatWebhook(sql, { event: 'deployment_success' }), { ignorovano: 'bez application_uuid' });
  });

  test('stránky: projekt na všech záložkách, smlouva, domény, přijatá faktura s projektem', async () => {
    await serverBezi();
    const session = await prihlas(sql, userId);
    sid = session.sid;
    http = pozadavky(session.cookie);
    // Projekt má v adrese veřejné ID (src/verejne-adresy.js).
    const pid = Object.fromEntries((await sql`SELECT id, public_id FROM projects WHERE id IN (${ids.projekt}, ${ids.projekt2})`).map(x => [x.id, x.public_id]));
    const projektAdr = `/projekty/${pid[ids.projekt]}`;
    const projekt2Adr = `/projekty/${pid[ids.projekt2]}`;
    assert.match(projektAdr, /^\/projekty\/[0-9a-f]{32}$/);
    assert.match(projekt2Adr, /^\/projekty\/[0-9a-f]{32}$/);
    for (const tab of ['prehled', 'aplikace', 'fakturace', 'smlouvy']) {
      assert.equal((await http.get(`${projektAdr}?tab=${tab}`)).status, 200, tab);
    }
    // Upozornění (push, výpadek healthchecku) nese starou adresu, server ji přesměruje i se záložkou.
    const zUpozorneni = await http.get(`/projekty/${ids.projekt}?tab=podprojekty`);
    assert.equal(zUpozorneni.status, 302);
    assert.equal(zUpozorneni.headers.get('location'), `${projektAdr}?tab=podprojekty`);
    const fakturace = await (await http.get(`${projektAdr}?tab=fakturace`)).text();
    // Odkaz na detail faktury má veřejné ID (src/verejne-adresy.js), stará adresa na něj přesměruje.
    const naklad = await verejna(sql, `/ucetnictvi/prijate-faktury/tsp1${r}`);
    assert.ok(fakturace.includes('<strong>Ziskovost</strong>') && fakturace.includes(`href="${naklad}"`), 'karta ziskovosti a náklad (interní číslo PF z triggeru)');
    assert.ok(!fakturace.includes(`href="${await verejna(sql, `/ucetnictvi/vydane-faktury/tsp1${r}`)}"`), 'přijatá faktura není mezi vydanými');
    // Smlouva v CRM má v adrese také veřejné ID, stará adresa přesměruje.
    const smlouva = await verejna(sql, `/crm/smlouvy/tsc${r}`);
    assert.notEqual(smlouva, `/crm/smlouvy/tsc${r}`);
    assert.equal((await http.get(`/crm/smlouvy/tsc${r}`)).headers.get('location'), smlouva);
    const smlouvaRes = await http.get(smlouva);
    assert.equal(smlouvaRes.status, 200);
    const smlouvaHtml = await smlouvaRes.text();
    assert.ok(smlouvaHtml.includes(`href="${projektAdr}?tab=smlouvy"`), 'smlouva vede na projekt s veřejným ID');
    assert.ok(!smlouvaHtml.includes(`/projekty/${ids.projekt}?`) && !smlouvaHtml.includes(`/projekty/${ids.projekt}"`), 'smlouva bez starého id projektu');
    const smlouvy = await (await http.get(`${projektAdr}?tab=smlouvy`)).text();
    assert.ok(smlouvy.includes(`href="${smlouva}"`), 'záložka Smlouvy vede na smlouvu s veřejným ID');
    assert.equal((await http.get('/monitoring/domeny')).status, 200);
    const stara = await http.get(`/ucetnictvi/prijate-faktury/tsp1${r}`);
    assert.equal(stara.status, 302);
    assert.equal(stara.headers.get('location'), naklad);
    assert.equal((await http.get(naklad)).status, 200);

    // Smlouva z projektu, úprava na detailu, cizí projekt se nepřiřadí.
    let res = await http.post(`${projektAdr}/smlouvy/vytvorit`, { title: `SLA ${r}`, notice_days: '30', sla_uptime: '99.9' });
    const novaSmlouva = res.headers.get('location');
    assert.match(novaSmlouva, /^\/crm\/smlouvy\/[0-9a-f]{32}$/, 'nová smlouva vede na detail s veřejným ID');
    const cid = await idZAdresy(sql, novaSmlouva);
    assert.ok(cid, novaSmlouva);
    res = await http.post(novaSmlouva, { title: `SLA ${r}`, status: 'Aktivní', project_id: 'cizi', end_date: '2027-01-31', notice_days: '45', auto_renew: '1', renew_months: '12' });
    assert.equal(res.headers.get('location'), `${novaSmlouva}?saved=1`);
    const [c] = await sql`SELECT project_id, notice_days, auto_renew, renew_months, sla_uptime FROM crm_contracts WHERE id = ${cid}`;
    assert.deepEqual([c.project_id, c.notice_days, c.auto_renew, c.renew_months, c.sla_uptime], [null, 45, true, 12, null], 'formulář přepisuje celý řádek, cizí projekt ne');

    // Náklad: přiřadit a odebrat z projektu.
    await sql`INSERT INTO accounting_invoices (id, type, number, supplier, issue_date, total_amount) VALUES (${`tsn${r}`}, 'received', ${`N${r}`}, 'X', CURRENT_DATE, 10)`;
    res = await http.post(`${projektAdr}/naklady/priradit`, { invoice_id: `tsn${r}` });
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=fakturace`);
    assert.equal((await sql`SELECT project_id FROM accounting_invoices WHERE id = ${`tsn${r}`}`)[0].project_id, ids.projekt);
    // POST na starou adresu (dřív otevřená stránka) dál projde.
    res = await http.post(`/projekty/${ids.projekt}/naklady/tsn${r}/odebrat`);
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=fakturace`);
    assert.equal((await sql`SELECT project_id FROM accounting_invoices WHERE id = ${`tsn${r}`}`)[0].project_id, null);

    // Odpovědná osoba z Přehledu; prázdná = autor.
    res = await http.post(projektAdr, { tab: 'prehled', name: `Projekt ${r}`, status: 'Aktivní', owner_id: String(userId) });
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=prehled&saved=1`);
    assert.equal(await prijemceProjektu(sql, ids.projekt), userId);

    // Ruční doména u projektu; doména jiného projektu se nepřebere.
    res = await http.post(`${projekt2Adr}/domeny/pridat`, { name: `https://www.d${r}.cz/` });
    assert.equal(res.headers.get('location'), `${projekt2Adr}?tab=podprojekty&error=domena-obsazena`);
    res = await http.post(`${projekt2Adr}/domeny/pridat`, { name: `nova${r}.cz`, expires_on: '2027-05-01' });
    assert.equal(res.headers.get('location'), `${projekt2Adr}?tab=podprojekty`);
    assert.equal((await sql`SELECT project_id FROM domains WHERE name = ${`nova${r}.cz`}`)[0].project_id, ids.projekt2);
  });
});
