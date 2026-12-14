// Úkoly podprojektu (tasks.project_item_id): karta Úkoly na detailu
// podprojektu, založení úkolu z ní, podprojekt v seznamu Úkolů (filtr
// a sloupec Klient), na detailu úkolu a na záložce Práce projektu.
// Proti běžícímu serveru a lokální databázi (bez DATABASE_URL se přeskočí).
//
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test test/ukoly-podprojektu.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { dejPodprojekty } from './pomocnici/podprojekty.js';

describe('úkoly podprojektu', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const id = (k) => `tst-up-${k}-${r}`;
  const uklid = { users: [], sids: [], tasks: [] };
  let sql; let admin; let omezeny; let ondrej;

  async function uzivatel(prefix, { adminem = false, vlajka = false, podprojekty = [], access = {} } = {}) {
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`${prefix}-${r}@example.invalid`}, 'x', ${`Jmeno${prefix}`}, ${`Prijmeni${r}`}, ${adminem}, TRUE, ${vlajka}) RETURNING id`;
    uklid.users.push(u.id);
    await dejPodprojekty(sql, u.id, podprojekty);
    for (const [klic, povoleno] of Object.entries(access)) {
      await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, ${povoleno})`;
    }
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { id: u.id, http: pozadavky(cookie) };
  }
  const html = async (http, adresa) => {
    const res = await http.get(await verejna(sql, adresa));
    assert.equal(res.status, 200, adresa);
    return res.text();
  };
  const ukol = async (k, item, extra = {}) => {
    const [t] = await sql`INSERT INTO tasks ${sql({
      id: id(k), code: `UP-${k}-${r}`, summary: `Úkol ${k} ${r}`, status: 'todo',
      company_id: id('f'), project_id: id('p'), project_item_id: item ? id(item) : null, ...extra,
    })} RETURNING id`;
    uklid.tasks.push(t.id);
    return t.id;
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${id('f')}, ${`Firma ${r}`}, 'Zákazník')`;
    await sql`INSERT INTO projects (id, company_id, name) VALUES (${id('p')}, ${id('f')}, ${`Projekt ${r}`})`;
    for (const k of ['a', 'b']) {
      await sql`INSERT INTO project_items (id, project_id, type, name, status) VALUES (${id(k)}, ${id('p')}, 'eshop', ${`Podprojekt${k.toUpperCase()}${r}`}, 'Aktivní')`;
    }
    admin = await uzivatel('admin', { adminem: true });
    ondrej = await uzivatel('resitel', { access: { 'projekty.seznam': false } });
    omezeny = await uzivatel('omezeny', { vlajka: true, podprojekty: [id('a')], access: { 'projekty.seznam': true } });
    await ukol('a1', 'a', { due_date: '2020-01-31', priority: 9, priority_label: '9 | Kritická', assignee_id: ondrej.id });
    await ukol('a2', 'a', { status: 'done', done_at: new Date() });
    await ukol('b1', 'b');
    await ukol('p1', null);
  });

  after(async () => {
    await sql`DELETE FROM tasks WHERE id = ANY(${uklid.tasks}) OR project_item_id IN (${id('a')}, ${id('b')}) OR project_id = ${id('p')}`;
    await sql`DELETE FROM project_items WHERE project_id = ${id('p')}`;
    await sql`DELETE FROM projects WHERE id = ${id('p')}`;
    await sql`DELETE FROM crm_companies WHERE id = ${id('f')}`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM user_podprojekty WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('detail podprojektu: karta Úkoly jen s jeho úkoly, po termínu a s prioritou, formulář mimo formulář podprojektu', async () => {
    const t = await html(admin.http, `/projekty/podprojekty/${id('a')}`);
    assert.ok(t.includes('id="ukoly"'), 'karta Úkoly');
    assert.ok(t.includes(`Úkol a1 ${r}`) && t.includes(`Úkol a2 ${r}`), 'oba úkoly podprojektu');
    assert.ok(!t.includes(`Úkol b1 ${r}`), 'úkol jiného podprojektu ne');
    assert.ok(!t.includes(`Úkol p1 ${r}`), 'úkol projektu bez podprojektu ne');
    assert.match(t, /1 otevřených z 2/);
    assert.match(t, /31\. 1\. 2020 ⚠/, 'po termínu');
    assert.ok(t.includes('9 | Kritická'), 'priorita');
    assert.ok(t.indexOf(`Úkol a1 ${r}`) < t.indexOf(`Úkol a2 ${r}`), 'hotový úkol dole');
    // Modal s formulářem úkolu stojí za formulářem podprojektu, ne v něm.
    const konecFormulare = t.indexOf('</form>', t.indexOf('id="formPodprojekt"'));
    assert.ok(konecFormulare > 0 && t.indexOf('id="modalNovyUkolPodprojektu"') > konecFormulare, 'nový úkol mimo formulář podprojektu');
    assert.ok(t.includes(`name="project_item_id" value="${id('a')}"`), 'formulář nese podprojekt');
  });

  test('založení z podprojektu: projekt i firma z podprojektu, návrat na podprojekt', async () => {
    const souhrn = `Nový z podprojektu ${r}`;
    const res = await admin.http.post('/prace/ukoly/vytvorit', {
      summary: souhrn, project_item_id: id('b'), assignee_id: ondrej.id, due_date: '2027-01-31',
      returnTo: `/projekty/podprojekty/${id('b')}`,
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await verejna(sql, `/projekty/podprojekty/${id('b')}`));
    const [t] = await sql`SELECT * FROM tasks WHERE summary = ${souhrn}`;
    uklid.tasks.push(t.id);
    assert.equal(t.project_item_id, id('b'));
    assert.equal(t.project_id, id('p'));
    assert.equal(t.company_id, id('f'));
    assert.equal(t.assignee_id, ondrej.id);
    assert.equal(t.status, 'todo');
    assert.match(t.code, /^GUK-\d+$/);
    assert.ok((await html(admin.http, `/projekty/podprojekty/${id('b')}`)).includes(souhrn));
  });

  test('neexistující podprojekt: úkol vznikne bez podprojektu, projekt z formuláře platí dál', async () => {
    const souhrn = `Bez podprojektu ${r}`;
    const res = await admin.http.post('/prace/ukoly/vytvorit', { summary: souhrn, project_item_id: `neni-${r}`, project_id: id('p') });
    assert.equal(res.status, 302);
    const [t] = await sql`SELECT * FROM tasks WHERE summary = ${souhrn}`;
    uklid.tasks.push(t.id);
    assert.equal(t.project_item_id, null);
    assert.equal(t.project_id, id('p'));
    assert.equal(t.company_id, id('f'));
  });

  test('seznam Úkolů: filtr podprojektu, klient s podprojektem a filtr drží stránkování', async () => {
    const t = await html(admin.http, `/prace/ukoly?podprojekt=${id('a')}&vse=1`);
    assert.ok(t.includes(`Úkol a1 ${r}`) && t.includes(`Úkol a2 ${r}`));
    assert.ok(!t.includes(`Úkol b1 ${r}`) && !t.includes(`Úkol p1 ${r}`));
    assert.ok(t.includes(`Firma ${r} · PodprojektA${r}`), 'klient a podprojekt v jednom sloupci');
    assert.ok(t.includes(`<option value="${id('a')}" selected>PodprojektA${r} (Projekt ${r})</option>`), 'vybraný podprojekt ve filtru');
    assert.match(t, /Zrušit filtr/);
    const vse = await html(admin.http, `/prace/ukoly?q=${r}`);
    assert.ok(vse.includes(`Úkol p1 ${r}`) && vse.includes(`Úkol b1 ${r}`), 'bez filtru i úkol bez podprojektu');
    assert.ok(!vse.includes(`Úkol a2 ${r}`), 'hotové skryté jako dřív');
  });

  test('detail úkolu: podprojekt v hlavičce a v kartě Stav, odkaz jen s Projekty', async () => {
    const adresa = `/prace/ukoly/${id('a1')}`;
    const t = await html(admin.http, adresa);
    assert.ok(t.includes(`PodprojektA${r} ·`), 'v hlavičce');
    assert.ok(t.includes(`href="${await verejna(sql, `/projekty/podprojekty/${id('a')}`)}"`), 'správce má odkaz na podprojekt');
    const bez = await html(ondrej.http, adresa);
    assert.ok(bez.includes(`PodprojektA${r}`), 'bez Projektů jen text');
    assert.ok(!bez.includes('href="/projekty/podprojekty/'), 'bez odkazu na podprojekt');
  });

  test('záložka Práce projektu: podprojekt u úkolu', async () => {
    const t = await html(admin.http, `/projekty/${id('p')}?tab=prace`);
    assert.ok(t.includes(`· PodprojektA${r}`) && t.includes(`· PodprojektB${r}`));
  });

  test('omezený na podprojekt: na kartě jen svoje úkoly, nový úkol na podprojektu nezakládá', async () => {
    // Úkoly vidí jen svoje (src/ukoly.js, test/ukoly-detail.test.js), i na svém podprojektu.
    await ukol('a3', 'a', { assignee_id: omezeny.id });
    const t = await html(omezeny.http, `/projekty/podprojekty/${id('a')}`);
    assert.ok(t.includes(`Úkol a3 ${r}`), 'svůj úkol na svém podprojektu');
    assert.ok(!t.includes(`Úkol a1 ${r}`), 'úkol, který řeší někdo jiný, ne');
    assert.ok(!t.includes('modalNovyUkolPodprojektu'), 'bez tlačítka a formuláře');
    const cizi = await omezeny.http.get(await verejna(sql, `/projekty/podprojekty/${id('b')}`));
    assert.equal(cizi.status, 404, 'cizí podprojekt dál nenalezený');
  });
});
