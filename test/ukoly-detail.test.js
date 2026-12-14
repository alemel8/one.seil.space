// Úkoly (požadavek majitele 14. 12. 2026, src/ukoly.js, migrace 092):
//
//  - rozsah: kdo není správce ani nemá podprávo Všechny úkoly, vidí jen
//    svoje (řeší, založil, řeší jeho To-Do, je v chatu označený) v seznamu,
//    na detailu, v akcích, stopkách, hledání, přehledu Práce a na podprojektu;
//  - malé logo podprojektu v seznamu (znak e-shopu, jinak typ podprojektu);
//  - detail na záložkách: Základní informace s poznámkami a režimem úprav,
//    Interakce (osa s poznámkami a záznamy změn), To-Do (úkoly s rodičem),
//    Naměřený čas (souhrn po lidech) a Komunikace (chat s označováním).
//
// Proti běžícímu serveru a lokální databázi (bez DATABASE_URL se serverová
// část přeskočí, čisté funkce běží vždy).
//
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test test/ukoly-detail.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { dejPodprojekty } from './pomocnici/podprojekty.js';
import { najdiZminky, zpravaHtml, zmenyUkolu, cisloPriority, znakPodprojektu, vidiVsechnyUkoly } from '../src/ukoly.js';

describe('čisté funkce úkolů', () => {
  const lide = [{ id: 1, jmeno: 'Jan Novák' }, { id: 2, jmeno: 'Jan Nováková' }, { id: 3, jmeno: 'Eva Malá' }];

  test('zmínky: celé jméno za @, delší jméno vyhraje, pokračující písmeno ne', () => {
    assert.deepEqual(najdiZminky('Ahoj @Jan Nováková, mrkni', lide).map(c => c.id), [2]);
    assert.deepEqual(najdiZminky('@Jan Novák a @Eva Malá', lide).map(c => c.id), [1, 3]);
    assert.deepEqual(najdiZminky('@Jan Novákovi napiš', lide).map(c => c.id), [], 'pokračující písmeno není zmínka');
    assert.deepEqual(najdiZminky('Jan Novák bez zavináče', lide), []);
    assert.deepEqual(najdiZminky('@Cizí Člověk', lide), [], 'jen lidé z nabídky');
  });

  test('text zprávy: escapovaný, zmínky zvýrazněné', () => {
    const html = zpravaHtml('<b>pozor</b> @Jan Novák & "spol."\nřádek', ['Jan Novák']);
    assert.ok(html.includes('&lt;b&gt;pozor&lt;/b&gt;'), 'HTML se escapuje');
    assert.ok(html.includes('<span class="zminka">@Jan Novák</span>'));
    assert.ok(html.includes('&amp; &quot;spol.&quot;'));
    assert.ok(!html.includes('<b>'));
  });

  test('změny úkolu: řešitel, termín, priorita a texty jako věty osy', () => {
    const pred = { summary: 'A', description: '', poznamky: '', assignee_id: 1, due_date: '2026-12-20', priority_label: '' };
    const po = { summary: 'B', description: 'x', poznamky: '', assignee_id: 2, due_date: null, priority_label: '7 | Vysoká' };
    const zmeny = zmenyUkolu(pred, po, { resitelPred: { first_name: 'Aleš' }, resitelPo: { first_name: 'Ondřej' } });
    assert.deepEqual(zmeny, [
      { druh: 'resitel', text: 'Řeší: Aleš → Ondřej' },
      { druh: 'termin', text: 'Termín: 20. 12. 2026 → bez termínu' },
      { druh: 'priorita', text: 'Priorita: bez priority → 7 | Vysoká' },
      { druh: 'upraveno', text: 'Upraveno: souhrn, popis' },
    ]);
    assert.deepEqual(zmenyUkolu(pred, { ...pred }), [], 'beze změny nic');
  });

  test('priorita z popisku a znak podprojektu', () => {
    assert.equal(cisloPriority('7 | Vysoká'), 7);
    assert.equal(cisloPriority('4 | Wanted'), 4);
    assert.equal(cisloPriority(''), null);
    assert.equal(cisloPriority('11 | moc'), null);
    assert.equal(znakPodprojektu({ podprojekt: null }), null);
    const eshop = znakPodprojektu({ podprojekt: 'ISVANA', klient: 'SEIL', eshop_nazev: 'ISVANA.cz', eshop_logo: 'https://isvana.cz/z.png', eshop_barva: '#16181A' });
    assert.equal(eshop.titulek, 'SEIL · ISVANA');
    assert.equal(eshop.eshop.logo, 'https://isvana.cz/z.png');
    const typ = znakPodprojektu({ podprojekt: 'Web', podprojekt_typ: 'web' });
    assert.equal(typ.eshop, null);
    assert.equal(typ.typ.icon, 'web.svg');
    assert.equal(vidiVsechnyUkoly({ is_admin: true, access: { 'prace.ukoly-vse': false } }), true, 'správce vždy');
    assert.equal(vidiVsechnyUkoly({ is_admin: false, access: {} }), false, 'podprávo je defaultDeny');
    assert.equal(vidiVsechnyUkoly({ is_admin: false, access: { 'prace.ukoly-vse': true } }), true);
  });
});

describe('úkoly: rozsah, logo a záložky detailu', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const id = (k) => `tst-ud-${k}-${r}`;
  const uklid = { users: [], sids: [], tasks: [], shops: [] };
  let sql; let admin; let clen; let kolega; let vsechny; let eshopId;

  async function uzivatel(prefix, { adminem = false, access = {}, podprojekty = [], vlajka = false } = {}) {
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`${prefix}-${r}@example.invalid`}, 'x', ${`Jm${prefix}`}, ${`Pr${r}`}, ${adminem}, TRUE, ${vlajka}) RETURNING id`;
    uklid.users.push(u.id);
    await dejPodprojekty(sql, u.id, podprojekty);
    for (const [klic, povoleno] of Object.entries(access)) {
      await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, ${povoleno})`;
    }
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { id: u.id, jmeno: `Jm${prefix} Pr${r}`, http: pozadavky(cookie) };
  }
  const adresa = (k, dotaz = '') => verejna(sql, `/prace/ukoly/${id(k)}${dotaz}`);
  const stranka = async (kdo, url, stav = 200) => {
    const res = await kdo.http.get(url);
    assert.equal(res.status, stav, url);
    return res.text();
  };
  const ukol = async (k, extra = {}) => {
    const [t] = await sql`INSERT INTO tasks ${sql({
      id: id(k), code: `UD-${k}-${r}`, summary: `Úkol ${k} ${r}`, status: 'todo',
      company_id: id('f'), project_id: id('p'), project_item_id: id('a'), author_id: admin.id, ...extra,
    })} RETURNING id`;
    uklid.tasks.push(t.id);
    return t.id;
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [s] = await sql`INSERT INTO shops (slug, name, logo_mark_url, color_primary) VALUES (${`ud-${r}`}, ${`Eshop${r}.cz`}, ${`https://example.invalid/znak-${r}.png`}, '#761A14') RETURNING id`;
    eshopId = s.id;
    await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${id('f')}, ${`Firma ${r}`}, 'Zákazník')`;
    await sql`INSERT INTO projects (id, company_id, name) VALUES (${id('p')}, ${id('f')}, ${`Projekt ${r}`})`;
    await sql`INSERT INTO project_items (id, project_id, type, name, status, shop_id) VALUES (${id('a')}, ${id('p')}, 'eshop', ${`PodA${r}`}, 'Aktivní', ${eshopId})`;
    await sql`INSERT INTO project_items (id, project_id, type, name, status) VALUES (${id('b')}, ${id('p')}, 'web', ${`PodB${r}`}, 'Aktivní')`;
    admin = await uzivatel('admin', { adminem: true });
    clen = await uzivatel('clen', { access: { 'projekty.seznam': true } });
    kolega = await uzivatel('kolega');
    vsechny = await uzivatel('vsechny', { access: { 'prace.ukoly-vse': true } });
    await ukol('moje', { assignee_id: clen.id, due_date: '2020-01-10' });
    await ukol('zalozil', { assignee_id: admin.id, author_id: clen.id, created_by: clen.id });
    await ukol('cizi', { assignee_id: admin.id, due_date: '2020-01-11' });
    await ukol('rodic', { assignee_id: admin.id, project_item_id: id('b') });
    await ukol('jehotodo', { assignee_id: clen.id, parent_id: id('rodic'), project_item_id: id('b') });
    await ukol('zminka', { assignee_id: admin.id });
    await ukol('bezpod', { assignee_id: clen.id, project_item_id: null });
  });

  after(async () => {
    await sql`DELETE FROM time_entries WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ${id('p')} OR id = ANY(${uklid.tasks}))`;
    await sql`DELETE FROM tasks WHERE parent_id IN (SELECT id FROM tasks WHERE project_id = ${id('p')})`;
    await sql`DELETE FROM tasks WHERE id = ANY(${uklid.tasks}) OR project_id = ${id('p')}`;
    await sql`DELETE FROM project_items WHERE project_id = ${id('p')}`;
    await sql`DELETE FROM projects WHERE id = ${id('p')}`;
    await sql`DELETE FROM crm_companies WHERE id = ${id('f')}`;
    await sql`DELETE FROM shops WHERE id = ${eshopId}`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM user_podprojekty WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('seznam: člen týmu vidí jen svoje, správce a podprávo všechny; To-Do jen přes rodiče', async () => {
    const t = await stranka(clen, `/prace/ukoly?q=${r}`);
    for (const k of ['moje', 'zalozil', 'jehotodo', 'bezpod']) assert.ok(t.includes(`Úkol ${k} ${r}`), `vidí ${k}`);
    for (const k of ['cizi', 'zminka']) assert.ok(!t.includes(`Úkol ${k} ${r}`), `nevidí ${k}`);
    assert.ok(t.includes('jen vaše úkoly'), 'hlavička říká, že jde jen o jeho úkoly');

    // Výchozí pohled bez hledání: To-Do je na záložce rodiče, rodič je vidět kvůli němu.
    const vychozi = await stranka(clen, '/prace/ukoly?velikost=100');
    assert.ok(vychozi.includes(`Úkol rodic ${r}`), 'rodič To-Do, které člen řeší');
    assert.ok(!vychozi.includes(`Úkol jehotodo ${r}`), 'To-Do v seznamu není');
    assert.match(vychozi, new RegExp(`Úkol rodic ${r}[\\s\\S]*?☑ 0/1`), 'počet To-Do u rodiče');

    for (const kdo of [admin, vsechny]) {
      const v = await stranka(kdo, `/prace/ukoly?q=${r}`);
      for (const k of ['moje', 'cizi', 'zminka']) assert.ok(v.includes(`Úkol ${k} ${r}`), `${kdo === admin ? 'správce' : 'podprávo'} vidí ${k}`);
      assert.ok(!v.includes('jen vaše úkoly'));
    }
  });

  test('detail a akce na cizím úkolu jsou 404 a nic nezmění', async () => {
    await stranka(clen, await adresa('cizi'), 404);
    await stranka(clen, await adresa('moje'));
    await stranka(clen, await adresa('jehotodo'), 200);
    await stranka(clen, await adresa('rodic', '?tab=todo'), 200);
    const cizi = await adresa('cizi');
    for (const [cesta, telo] of [
      ['/stav', { status: 'done' }], ['', { summary: 'Přepsáno' }], ['/todo', { summary: 'Cizí To-Do' }],
      ['/interakce', { text: 'cizí poznámka' }], ['/zpravy', { text: 'cizí zpráva' }],
    ]) {
      const res = await clen.http.post(cizi + cesta, telo);
      assert.equal(res.status, 404, `POST ${cesta || '(uložit)'}`);
    }
    const [t] = await sql`SELECT status, summary FROM tasks WHERE id = ${id('cizi')}`;
    assert.deepEqual(t, { status: 'todo', summary: `Úkol cizi ${r}` });
    const [{ n }] = await sql`SELECT (SELECT COUNT(*) FROM task_interakce WHERE task_id = ${id('cizi')})
                                    + (SELECT COUNT(*) FROM task_zpravy WHERE task_id = ${id('cizi')})
                                    + (SELECT COUNT(*) FROM tasks WHERE parent_id = ${id('cizi')}) AS n`;
    assert.equal(Number(n), 0);

    const stopky = await clen.http.post('/prace/stopky/start', { ukol_id: id('cizi') });
    assert.equal(stopky.status, 404, 'stopky na cizí úkol ne');
    const rucne = await clen.http.post('/prace/zaznamy/vytvorit', { ukol_id: id('cizi'), od: '08:00', do: '09:00' });
    assert.equal(rucne.status, 404, 'ruční zápis na cizí úkol ne');
    const [{ m }] = await sql`SELECT COUNT(*)::int AS m FROM time_entries WHERE user_id = ${clen.id}`;
    assert.equal(m, 0);
  });

  test('hledání, přehled Práce a karta podprojektu drží rozsah', async () => {
    const h = await stranka(clen, `/hledat?q=${r}`);
    assert.ok(h.includes(`UD-moje-${r}`) && !h.includes(`UD-cizi-${r}`), 'hledání');
    const p = await stranka(clen, '/prace/prehled?strana=ukoly');
    assert.ok(p.includes(`Úkol moje ${r}`) && !p.includes(`Úkol cizi ${r}`), 'nejbližší termíny');
    const pod = await stranka(clen, await verejna(sql, `/projekty/podprojekty/${id('a')}`));
    assert.ok(pod.includes(`Úkol moje ${r}`) && !pod.includes(`Úkol cizi ${r}`), 'karta Úkoly podprojektu');
    const adm = await stranka(admin, await verejna(sql, `/projekty/podprojekty/${id('a')}`));
    assert.ok(adm.includes(`Úkol cizi ${r}`), 'správce vidí na podprojektu všechny');
  });

  test('seznam: malé logo podprojektu, znak e-shopu nebo typ podprojektu', async () => {
    const t = await stranka(admin, `/prace/ukoly?q=${r}`);
    const radek = (k) => t.slice(t.indexOf(`>UD-${k}-${r}<`) - 600, t.indexOf(`Úkol ${k} ${r}`) + 200);
    assert.ok(radek('moje').includes(`src="https://example.invalid/znak-${r}.png"`), 'znak e-shopu podprojektu');
    assert.ok(radek('moje').includes(`title="Firma ${r} · PodA${r}"`), 'titulek s firmou a podprojektem');
    assert.ok(radek('rodic').includes('/static/img/project-types/web.svg'), 'podprojekt bez e-shopu: ikona typu');
    assert.ok(radek('bezpod').includes('podprojekt-znak-prazdny'), 'úkol bez podprojektu drží místo');
    const p = await stranka(admin, '/prace/prehled?strana=ukoly');
    assert.ok(p.includes(`src="https://example.invalid/znak-${r}.png"`), 'logo i v nejbližších termínech');
  });

  test('detail: pět záložek, Základní informace s poznámkami a uložením do osy', async () => {
    const url = await adresa('moje');
    const t = await stranka(clen, url);
    for (const z of ['Základní informace', 'Interakce', 'To-Do', 'Naměřený čas', 'Komunikace']) assert.ok(t.includes(`>${z}`), z);
    assert.ok(t.includes('name="poznamky"'), 'pole Poznámky');
    assert.ok(t.includes(`action="${url}"`) && t.includes('id="formUkol"'), 'formulář úprav');

    const prazdny = await clen.http.post(url, { summary: '   ' });
    assert.equal(prazdny.headers.get('location'), `${url}?tab=zakladni&upravit=1&error=souhrn`);

    const res = await clen.http.post(url, {
      summary: `Úkol moje ${r}`, description: 'Zadání', poznamky: 'Volat po 10:00',
      assignee_id: String(kolega.id), due_date: '2026-12-31', priority_label: '7 | Vysoká',
    });
    assert.equal(res.headers.get('location'), `${url}?tab=zakladni&saved=1`);
    const [u] = await sql`SELECT poznamky, description, assignee_id, due_date::text AS d, priority, priority_label, modified_by FROM tasks WHERE id = ${id('moje')}`;
    assert.deepEqual(u, { poznamky: 'Volat po 10:00', description: 'Zadání', assignee_id: kolega.id, d: '2026-12-31', priority: 7, priority_label: '7 | Vysoká', modified_by: clen.id });
    const osa = await sql`SELECT druh, text FROM task_interakce WHERE task_id = ${id('moje')} ORDER BY id`;
    assert.deepEqual(osa.map(o => o.druh), ['resitel', 'termin', 'priorita', 'upraveno']);
    assert.equal(osa[0].text, `Řeší: Jmclen Pr${r} → Jmkolega Pr${r}`);
    assert.equal(osa[1].text, 'Termín: 10. 1. 2020 → 31. 12. 2026');

    // Člen úkol založil? Ne, jen ho řešil: po předání kolegovi ho už nevidí.
    await stranka(clen, url, 404);
    await sql`UPDATE tasks SET assignee_id = ${clen.id} WHERE id = ${id('moje')}`;
    const neplatny = await clen.http.post(url, { summary: 'x', assignee_id: '999999999' });
    assert.equal(neplatny.headers.get('location'), `${url}?tab=zakladni&upravit=1&error=resitel`);
  });

  test('Interakce: poznámka, změna stavu, mazání jen vlastní poznámky', async () => {
    const url = await adresa('moje');
    assert.equal((await clen.http.post(`${url}/interakce`, { text: `Poznámka ${r}` })).headers.get('location'), `${url}?tab=interakce`);
    await clen.http.post(`${url}/stav`, { status: 'in_progress', back: `${url}?tab=interakce` });
    const t = await stranka(clen, `${url}?tab=interakce`);
    assert.ok(t.includes(`Poznámka ${r}`));
    assert.ok(t.includes('Stav: Nezačato → Pracuje se'));
    assert.ok(t.includes('Úkol založen'), 'založení na konci osy');

    const [p] = await sql`SELECT id FROM task_interakce WHERE task_id = ${id('moje')} AND druh = 'poznamka'`;
    await kolega.http.post(`${url}/interakce/smazat`, { interakce_id: String(p.id) });
    assert.equal((await sql`SELECT 1 FROM task_interakce WHERE id = ${p.id}`).length, 1, 'cizí poznámku nesmaže (úkol ani nevidí)');
    await sql`UPDATE tasks SET author_id = ${kolega.id} WHERE id = ${id('moje')}`;
    await kolega.http.post(`${url}/interakce/smazat`, { interakce_id: String(p.id) });
    assert.equal((await sql`SELECT 1 FROM task_interakce WHERE id = ${p.id}`).length, 1, 'ani když úkol vidí');
    await clen.http.post(`${url}/interakce/smazat`, { interakce_id: String(p.id) });
    assert.equal((await sql`SELECT 1 FROM task_interakce WHERE id = ${p.id}`).length, 0, 'vlastní smaže');
    const [s] = await sql`SELECT id FROM task_interakce WHERE task_id = ${id('moje')} AND druh = 'stav'`;
    await admin.http.post(`${url}/interakce/smazat`, { interakce_id: String(s.id) });
    assert.equal((await sql`SELECT 1 FROM task_interakce WHERE id = ${s.id}`).length, 1, 'záznam změny nesmaže nikdo');
    await sql`UPDATE tasks SET author_id = ${admin.id} WHERE id = ${id('moje')}`;
  });

  test('To-Do: založení s údaji z úkolu, odškrtnutí, mazání jen bez času', async () => {
    const url = await adresa('zalozil');
    assert.equal((await clen.http.post(`${url}/todo`, { summary: '  ' })).headers.get('location'), `${url}?tab=todo&error=souhrn`);
    const res = await clen.http.post(`${url}/todo`, { summary: `Krok ${r}`, due_date: '2026-12-24' });
    assert.equal(res.headers.get('location'), `${url}?tab=todo`);
    const [d] = await sql`SELECT * FROM tasks WHERE parent_id = ${id('zalozil')}`;
    uklid.tasks.push(d.id);
    assert.equal(d.project_item_id, id('a'));
    assert.equal(d.company_id, id('f'));
    assert.equal(d.project_id, id('p'));
    assert.equal(d.assignee_id, admin.id, 'řešitel z úkolu');
    assert.equal(d.author_id, clen.id);
    assert.match(d.code, /^GUK-\d+$/);

    let t = await stranka(clen, `${url}?tab=todo`);
    assert.ok(t.includes(`Krok ${r}`) && t.includes('0 z 1 hotovo'));
    const todoUrl = await verejna(sql, `/prace/ukoly/${d.id}`);
    await clen.http.post(`${todoUrl}/stav`, { status: 'done', back: `${url}?tab=todo` });
    t = await stranka(clen, `${url}?tab=todo`);
    assert.ok(t.includes('1 z 1 hotovo') && t.includes('todo-hotovo'));
    const osa = await sql`SELECT text FROM task_interakce WHERE task_id = ${id('zalozil')} ORDER BY id`;
    assert.deepEqual(osa.map(o => o.text), [`Přidáno To-Do: Krok ${r}`, `To-Do splněno: Krok ${r}`]);
    const seznam = await stranka(clen, '/prace/ukoly?vse=1&velikost=100');
    assert.ok(!seznam.includes(`Krok ${r}`), 'To-Do není v seznamu úkolů');

    await sql`INSERT INTO time_entries (user_id, task_id, started_at, ended_at) VALUES (${clen.id}, ${d.id}, NOW() - interval '1 hour', NOW())`;
    const drzi = await clen.http.post(`${url}/todo/smazat`, { todo_id: d.id });
    assert.equal(drzi.headers.get('location'), `${url}?tab=todo&error=todo-cas`);
    assert.equal((await sql`SELECT 1 FROM tasks WHERE id = ${d.id}`).length, 1);
    await sql`DELETE FROM time_entries WHERE task_id = ${d.id}`;
    await clen.http.post(`${url}/todo/smazat`, { todo_id: d.id });
    assert.equal((await sql`SELECT 1 FROM tasks WHERE id = ${d.id}`).length, 0, 'bez času smazáno');
  });

  test('Naměřený čas: souhrn po lidech a čas To-Do zvlášť', async () => {
    await sql`INSERT INTO time_entries (user_id, task_id, started_at, ended_at, billable) VALUES
      (${clen.id}, ${id('rodic')}, '2026-12-01 08:00+01', '2026-12-01 10:00+01', TRUE),
      (${admin.id}, ${id('rodic')}, '2026-12-02 08:00+01', '2026-12-02 08:30+01', FALSE),
      (${clen.id}, ${id('jehotodo')}, '2026-12-03 08:00+01', '2026-12-03 09:15+01', TRUE)`;
    const t = await stranka(admin, await adresa('rodic', '?tab=cas'));
    assert.match(t, /<span>Celkem<\/span><strong class="mono">2:30<\/strong>/);
    assert.match(t, /<span>K fakturaci<\/span><strong class="mono">2:00<\/strong>/);
    assert.ok(t.includes(`Jmclen Pr${r}`) && t.includes(`Jmadmin Pr${r}`), 'řádek za každého člověka');
    assert.ok(t.includes('dalších <strong class="mono">1:15</strong>'), 'čas To-Do zvlášť');
  });

  test('Komunikace: zpráva s označením dá push cíl, přístup k úkolu a zvýraznění', async () => {
    const url = await adresa('zminka');
    await stranka(clen, url, 404);
    // Člen je na podprojektu A (rozsah podprojektů), proto ho jde označit.
    await dejPodprojekty(sql, clen.id, [id('a')]);
    const t = await stranka(admin, `${url}?tab=komunikace`);
    assert.ok(t.includes(`data-oznacit="Jmclen Pr${r}"`), 'člen podprojektu v nabídce');
    assert.ok(!t.includes(`data-oznacit="Jmkolega Pr${r}"`), 'kolega mimo úkol a podprojekt ne');

    const res = await admin.http.post(`${url}/zpravy`, { text: `Mrkni na to @Jmclen Pr${r} a <script>x</script>` });
    assert.equal(res.headers.get('location'), `${url}?tab=komunikace#zpravy-konec`);
    const [z] = await sql`SELECT z.id, array_agg(m.user_id) AS kdo FROM task_zpravy z JOIN task_zminky m ON m.zprava_id = z.id WHERE z.task_id = ${id('zminka')} GROUP BY z.id`;
    assert.deepEqual(z.kdo, [clen.id]);

    const c = await stranka(clen, `${url}?tab=komunikace`);
    assert.ok(c.includes(`<span class="zminka">@Jmclen Pr${r}</span>`));
    assert.ok(c.includes('&lt;script&gt;x&lt;/script&gt;') && !c.includes('<script>x</script>'));
    const seznam = await stranka(clen, `/prace/ukoly?q=${r}`);
    assert.ok(seznam.includes(`Úkol zminka ${r}`), 'označený úkol vidí v seznamu');

    await clen.http.post(`${url}/zpravy/smazat`, { zprava_id: String(z.id) });
    assert.equal((await sql`SELECT 1 FROM task_zpravy WHERE id = ${z.id}`).length, 1, 'cizí zprávu nesmaže');
    await admin.http.post(`${url}/zpravy/smazat`, { zprava_id: String(z.id) });
    assert.equal((await sql`SELECT 1 FROM task_zpravy WHERE id = ${z.id}`).length, 0, 'svou smaže');
    await stranka(clen, url, 404);
    await sql`DELETE FROM user_podprojekty WHERE user_id = ${clen.id}`;
  });
});
