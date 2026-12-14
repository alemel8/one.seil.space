// Přístup k přílohám – kdo smí otevřít výplatní pásku, platbu, osobní
// dokument nebo přílohu úkolu a kdo ne. Tabulku pravidel i řádky, které
// databáze nedovolí (bez vlastníka), zkouší bez serveru test/prilohy-vlastnik.test.js.
//
// Testy jedou proti běžícímu serveru a lokální testovací databázi
// (DATABASE_URL, ne produkční .env); přihlášení obchází vložením session
// přímo do DB, stejně jako test/invoices.test.js. Všechna vytvořená data se
// na konci mažou.
//
//   DATABASE_URL=… TEST_BASE_URL=http://127.0.0.1:3999 SESSION_SECRET=… node --test test/prilohy.test.js

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { MEDIA_DIR } from '../src/attachments.js';
import { verejna } from './pomocnici/verejne.js';

const BASE   = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const SECRET = process.env.SESSION_SECRET || 'one-seil-space-secret-change-in-production-32chars';

let sql;
// Úklid musí být adresný: testy běží souběžně a mazání „všeho, co začíná
// na test" by odhlásilo jiný test uprostřed běhu.
const uklid = { users: [], soubory: [], sids: [], tasks: [], shops: [], kontakty: [] };
const ctx = {};   // { spravce, ekonom, vlastnik, cizi, … } → { id, cookie }

function prihlas(userId) {
  const sid = 'test' + crypto.randomBytes(12).toString('hex');
  const sig = crypto.createHmac('sha256', SECRET).update(sid).digest('base64').replace(/=/g, '');
  return { sid, cookie: `sessionId=${sid}.${sig}`, userId };
}

async function zalozSession(s) {
  uklid.sids.push(s.sid);
  await sql`
    INSERT INTO session (sid, sess, expire) VALUES (
      ${s.sid},
      ${{ cookie: { originalMaxAge: 28800000, httpOnly: true, path: '/', sameSite: 'lax', secure: false }, userId: s.userId }},
      ${new Date(Date.now() + 3600_000)}
    )
  `;
}

async function zalozUzivatele(email, isAdmin) {
  const [u] = await sql`
    INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
    VALUES (${email}, 'x', 'Test', ${isAdmin ? 'Správce' : 'Uživatel'}, ${isAdmin})
    RETURNING id
  `;
  uklid.users.push(u.id);
  const s = prihlas(u.id);
  await zalozSession(s);
  return { id: u.id, cookie: s.cookie };
}

const get = (p, cookie) => fetch(BASE + p, { headers: cookie ? { cookie } : {}, redirect: 'manual' });
// Příloha na veřejné adrese, jak ji stránky odkazují (src/verejne-adresy.js).
const pr = (id) => verejna(sql, `/doklady/priloha/${id}`);

before(async () => {
  sql = postgres(process.env.DATABASE_URL, { ssl: process.env.DATABASE_SSL === 'true', max: 3 });
  const health = await fetch(BASE + '/health').catch(() => null);
  assert.ok(health?.ok, `server neběží na ${BASE} – spusť npm start`);

  const r = crypto.randomBytes(4).toString('hex');
  ctx.spravce  = await zalozUzivatele(`test-admin-${r}@example.invalid`, true);
  // Výplatní pásky chtějí i od správce právo na Mzdy (test/mzdy-pristup.test.js).
  await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.spravce.id}, 'lide.mzdy', TRUE)`;
  ctx.vlastnik = await zalozUzivatele(`test-owner-${r}@example.invalid`, false);
  ctx.cizi     = await zalozUzivatele(`test-other-${r}@example.invalid`, false);

  // Mzdový list vlastníka s výplatní páskou
  const runId = 'test_run_' + r;
  await sql`
    INSERT INTO hr_payroll_runs (id, user_id, period, gross, net)
    VALUES (${runId}, ${ctx.vlastnik.id}, DATE '2026-01-01', 35000, 18822)
  `;
  const nazev = `test_paska_${r}.pdf`;
  await writeFile(path.join(MEDIA_DIR, nazev), '%PDF-1.4 TAJNA PASKA');
  uklid.soubory.push(nazev);
  const [pas] = await sql`
    INSERT INTO attachments (path, original_name, mime, size, category, payroll_run_id)
    VALUES (${nazev}, 'Výplatnice_mezd 01.pdf', 'application/pdf', 20, 'vyplatni_paska', ${runId})
    RETURNING id
  `;
  ctx.paskaId = pas.id;

  // Příloha úkolu – pracovní materiál, ne osobní údaj; vidí ji, kdo vidí úkol
  // (src/ukoly.js): úkol řeší vlastník, cizí ho nevidí.
  const taskId = 'test_task_' + r;
  uklid.tasks.push(taskId);
  await sql`INSERT INTO tasks (id, summary, assignee_id) VALUES (${taskId}, 'Testovací úkol', ${ctx.vlastnik.id})`;
  const nazevU = `test_ukol_${r}.xml`;
  await writeFile(path.join(MEDIA_DIR, nazevU), '<?xml version="1.0"?><x/>');
  uklid.soubory.push(nazevU);
  const [pu] = await sql`
    INSERT INTO attachments (path, original_name, mime, size, category, task_id)
    VALUES (${nazevU}, 'export.xml', 'text/xml', 25, 'priloha_ukolu', ${taskId})
    RETURNING id
  `;
  ctx.ukolId = pu.id;

  // Platby mimo mzdu (Ekonomika lidí): správce výše má Mzdy, ale Ekonomiku
  // výslovně zakázanou; druhý správce ji má povolenou.
  await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.spravce.id}, 'lide.ekonomika', FALSE)`;
  ctx.ekonom = await zalozUzivatele(`test-ekonom-${r}@example.invalid`, true);
  await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.ekonom.id}, 'lide.ekonomika', TRUE)`;

  // Odměna vlastníka s dokladem
  const platbaId = 'test_platba_' + r;
  await sql`
    INSERT INTO hr_payroll_items (id, user_id, kind, paid_on, amount, description)
    VALUES (${platbaId}, ${ctx.vlastnik.id}, 'odmena', DATE '2026-01-15', 777, 'Testovací odměna')
  `;
  const nazevP = `test_platba_${r}.pdf`;
  await writeFile(path.join(MEDIA_DIR, nazevP), '%PDF-1.4 TAJNA PLATBA');
  uklid.soubory.push(nazevP);
  const [pp] = await sql`
    INSERT INTO attachments (path, original_name, mime, size, category, payroll_item_id)
    VALUES (${nazevP}, 'doklad_odmena.pdf', 'application/pdf', 21, 'doklad_o_nakupu', ${platbaId})
    RETURNING id
  `;
  ctx.platbaId = pp.id;

  // Smlouva vlastníka mezi osobními dokumenty
  const dokumentId = 'test_dokument_' + r;
  await sql`INSERT INTO hr_documents (id, user_id, title) VALUES (${dokumentId}, ${ctx.vlastnik.id}, 'Testovací smlouva')`;
  const nazevD = `test_dokument_${r}.pdf`;
  await writeFile(path.join(MEDIA_DIR, nazevD), '%PDF-1.4 TAJNA SMLOUVA');
  uklid.soubory.push(nazevD);
  const [pd] = await sql`
    INSERT INTO attachments (path, original_name, mime, size, category, document_id)
    VALUES (${nazevD}, 'smlouva.pdf', 'application/pdf', 22, 'smluvni_dokument', ${dokumentId})
    RETURNING id
  `;
  ctx.dokumentId = pd.id;

  // Ukázka práce pletařky (migrace 065): účet e-shopu, profil a příloha.
  // Správce, kterému někdo vzal Pletařky, ji neotevře.
  ctx.spravceBezPletarek = await zalozUzivatele(`test-admin-nopl-${r}@example.invalid`, true);
  await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.spravceBezPletarek.id}, 'crm.pletarky', FALSE)`;
  ctx.sPravemPletarek = await zalozUzivatele(`test-pletarky-${r}@example.invalid`, false);
  await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.sPravemPletarek.id}, 'crm.pletarky', TRUE)`;
  const [shop] = await sql`
    INSERT INTO shops (slug, name, url, active) VALUES (${`test-prilohy-${r}`}, ${`Test přílohy ${r}`}, '', FALSE)
    RETURNING id`;
  uklid.shops.push(shop.id);
  const kontakt = `test_pletarka_${r}`;
  uklid.kontakty.push(kontakt);
  await sql`INSERT INTO crm_contacts (id, first_name, email) VALUES (${kontakt}, 'Testovací Pletařka', ${`pletarka-${r}@pletarky-test.cz`})`;
  await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shop.id}, TRUE)`;
  await sql`
    INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj)
    VALUES (${kontakt}, ${kontakt}, ${shop.id}, DATE '2028-12-07', 'obsluha')`;
  const nazevK = `pletarka-test${r}.png`;
  await writeFile(path.join(MEDIA_DIR, nazevK), 'UKAZKA PRACE');
  uklid.soubory.push(nazevK);
  const [pk] = await sql`
    INSERT INTO attachments (path, original_name, mime, size, category, pletarka_id)
    VALUES (${nazevK}, 'svetr.png', 'image/png', 12, 'ukazka', ${kontakt})
    RETURNING id`;
  ctx.ukazkaId = pk.id;
});

after(async () => {
  if (!sql) return;
  if (uklid.sids.length)  await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
  if (uklid.tasks.length) await sql`DELETE FROM tasks WHERE id = ANY(${uklid.tasks})`;
  // Účet e-shopu, profil pletařky i řádek ukázky padají kaskádou s e-shopem.
  if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
  if (uklid.kontakty.length) await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
  if (uklid.users.length) {
    // Mzdy, platby a dokumenty brání smazání uživatele (RESTRICT), přílohy
    // padají kaskádou za nimi, user_access za uživatelem.
    await sql`DELETE FROM hr_payroll_runs WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM hr_payroll_items WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM hr_documents WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
  }
  for (const f of uklid.soubory) await unlink(path.join(MEDIA_DIR, f)).catch(() => {});
  await sql.end();
});

describe('přístup k přílohám', () => {
  test('odhlášený se k dokladům nedostane ani přímo, ani přes přílohu', async () => {
    // data/media bývalo na veřejné cestě a stačilo uhodnout název souboru.
    // Odhlášeného teď odchytí globální guard a pošle ho na přihlášení –
    // proto 302, ne 401 (na 401 v routě se dostane leda API klient).
    const primo = await fetch(`${BASE}/media/${uklid.soubory[0]}`, { redirect: 'manual' });
    assert.equal(primo.status, 302, '/media musí přesměrovat na přihlášení');
    assert.ok(!(await primo.text()).includes('PASKA'), 'obsah se nesmí prozradit');

    const chranena = await get(await pr(ctx.paskaId), null);
    assert.equal(chranena.status, 302);
    assert.ok(!(await chranena.text()).includes('PASKA'));
  });

  test('/media/ vydá přihlášenému jen profilovou fotku, pásku ani jiný soubor podle jména ne', async () => {
    const foto = `test_foto_${crypto.randomBytes(3).toString('hex')}.png`;
    await writeFile(path.join(MEDIA_DIR, foto), 'PNG-FOTKA');
    uklid.soubory.push(foto);
    await sql`UPDATE users SET photo = ${foto} WHERE id = ${ctx.vlastnik.id}`;

    // Fotku vidí každý z týmu (topbar, Tým), s ETag a revalidací.
    let res = await get(`/media/${foto}`, ctx.cizi.cookie);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('cache-control'), 'private, no-cache');
    assert.equal(await res.text(), 'PNG-FOTKA');
    const etag = res.headers.get('etag');
    res = await fetch(`${BASE}/media/${foto}`, { headers: { cookie: ctx.cizi.cookie, 'if-none-match': etag }, redirect: 'manual' });
    assert.equal(res.status, 304);

    // Výplatní páska ani příloha úkolu podle jména ne – ani pro správce.
    for (const soubor of uklid.soubory.filter((f) => f !== foto)) {
      res = await get(`/media/${soubor}`, ctx.spravce.cookie);
      assert.equal(res.status, 404, soubor);
      assert.ok(!(await res.text()).includes('PASKA'), soubor);
    }
    assert.equal((await get('/media/neexistuje.png', ctx.spravce.cookie)).status, 404);
    assert.equal((await get('/media/..%2F.env', ctx.spravce.cookie)).status, 404);

    // Smazaná fotka (photo = NULL) se už nevydá, i když soubor na disku zůstal.
    await sql`UPDATE users SET photo = NULL WHERE id = ${ctx.vlastnik.id}`;
    assert.equal((await get(`/media/${foto}`, ctx.cizi.cookie)).status, 404);
  });

  test('vlastník svoji výplatní pásku otevře', async () => {
    const res = await get(await pr(ctx.paskaId), ctx.vlastnik.cookie);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    // stahuje se pod původním názvem, ne pod tím na disku; diakritika je
    // podle RFC 6266 v filename*, protože do hlavičky nesmí projít
    const cd = res.headers.get('content-disposition');
    assert.match(cd, /filename\*=UTF-8''/);
    assert.equal(
      decodeURIComponent(cd.split("filename*=UTF-8''")[1]),
      'Výplatnice_mezd 01.pdf',
    );
  });

  test('správce vidí i cizí výplatní pásku', async () => {
    const res = await get(await pr(ctx.paskaId), ctx.spravce.cookie);
    assert.equal(res.status, 200);
  });

  test('cizí zaměstnanec na výplatní pásku nedosáhne', async () => {
    const res = await get(await pr(ctx.paskaId), ctx.cizi.cookie);
    assert.equal(res.status, 403);
    assert.ok(!(await res.text()).includes('PASKA'), 'obsah se nesmí prozradit');
  });

  test('platba v Ekonomice lidí: vlastník ano, cizí ne, správce jen s právem na Ekonomiku', async () => {
    const vlastni = await get(await pr(ctx.platbaId), ctx.vlastnik.cookie);
    assert.equal(vlastni.status, 200);
    assert.match(await vlastni.text(), /TAJNA PLATBA/);

    const cizi = await get(await pr(ctx.platbaId), ctx.cizi.cookie);
    assert.equal(cizi.status, 403);
    assert.ok(!(await cizi.text()).includes('PLATBA'), 'obsah se nesmí prozradit');

    // Právo na Mzdy nestačí: platby mimo mzdu patří k Ekonomice lidí.
    const zakaz = await get(await pr(ctx.platbaId), ctx.spravce.cookie);
    assert.equal(zakaz.status, 403, 'správce s výslovným zákazem lide.ekonomika');
    assert.ok(!(await zakaz.text()).includes('PLATBA'), 'obsah se nesmí prozradit');

    assert.equal((await get(await pr(ctx.platbaId), ctx.ekonom.cookie)).status, 200);
  });

  test('osobní dokument: vlastník a správce ano, cizí ne', async () => {
    const vlastni = await get(await pr(ctx.dokumentId), ctx.vlastnik.cookie);
    assert.equal(vlastni.status, 200);
    assert.match(await vlastni.text(), /TAJNA SMLOUVA/);

    const cizi = await get(await pr(ctx.dokumentId), ctx.cizi.cookie);
    assert.equal(cizi.status, 403);
    assert.ok(!(await cizi.text()).includes('SMLOUVA'), 'obsah se nesmí prozradit');

    // Dokument žádné právo nechce: správci nevadí ani zákaz Ekonomiky lidí.
    const spravce = await get(await pr(ctx.dokumentId), ctx.spravce.cookie);
    assert.equal(spravce.status, 200);
    assert.match(await spravce.text(), /TAJNA SMLOUVA/);
  });

  test('příloha úkolu: vidí ji, kdo vidí úkol, cizí dostane 404', async () => {
    const cizi = await get(await pr(ctx.ukolId), ctx.cizi.cookie);
    assert.equal(cizi.status, 404, 'cizí úkol: příloha nenalezená jako úkol');
    assert.ok(!(await cizi.text()).includes('<x/>'), 'obsah se nesmí prozradit');
    assert.equal((await get(await pr(ctx.ukolId), ctx.spravce.cookie)).status, 200, 'správce vidí všechny úkoly');
    const res = await get(await pr(ctx.ukolId), ctx.vlastnik.cookie);
    assert.equal(res.status, 200);
    // XML se nabídne ke stažení, ne k zobrazení v prohlížeči
    assert.match(res.headers.get('content-disposition'), /^attachment/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });

  test('ukázka práce pletařky jen s právem Pletařky, bez něj ani pro správce', async () => {
    const bez = await get(await pr(ctx.ukazkaId), ctx.spravceBezPletarek.cookie);
    assert.equal(bez.status, 403);
    assert.ok(!(await bez.text()).includes('UKAZKA'), 'obsah se nesmí prozradit');

    const sPravem = await get(await pr(ctx.ukazkaId), ctx.sPravemPletarek.cookie);
    assert.equal(sPravem.status, 200);
    assert.equal(await sPravem.text(), 'UKAZKA PRACE');
    // Bez uloženého řádku platí výchozí „vidí“ jako u Kontaktů.
    assert.equal((await get(await pr(ctx.ukazkaId), ctx.spravce.cookie)).status, 200);
  });

  test('diakritika v názvu souboru neshodí odpověď', async () => {
    // HTTP hlavička nesnese nic mimo ASCII. „Výplatní_páska_Trojek_Lukáš.pdf"
    // dřív vracela 500 (ERR_INVALID_CHAR) a soubor nešel otevřít vůbec.
    const nazev = `test_diakritika_${crypto.randomBytes(3).toString('hex')}.pdf`;
    await writeFile(path.join(MEDIA_DIR, nazev), '%PDF-1.4 test');
    uklid.soubory.push(nazev);
    const [a] = await sql`
      INSERT INTO attachments (path, original_name, mime, size, category, payroll_run_id)
      VALUES (${nazev}, 'Výplatní_páska_červenec_Trojek_Lukáš_Ž.pdf', 'application/pdf', 13,
              'vyplatni_paska', (SELECT id FROM hr_payroll_runs LIMIT 1))
      RETURNING id
    `;
    const res = await get(await pr(a.id), ctx.spravce.cookie);
    assert.equal(res.status, 200);
    const cd = res.headers.get('content-disposition');
    assert.match(cd, /filename\*=UTF-8''/, 'původní název musí projít v filename*');
    assert.ok(!/[^\x20-\x7E]/.test(cd), 'v hlavičce nesmí zůstat znak mimo ASCII');
    assert.match(await res.text(), /^%PDF/);
  });

  test('neexistující nebo nesmyslné id nespadne', async () => {
    assert.equal((await get('/doklady/priloha/99999999', ctx.spravce.cookie)).status, 404);
    assert.equal((await get('/doklady/priloha/abc', ctx.spravce.cookie)).status, 400);
    assert.equal((await get('/doklady/priloha/-1', ctx.spravce.cookie)).status, 400);
    assert.equal((await get(`/doklady/priloha/${'0'.repeat(32)}`, ctx.spravce.cookie)).status, 404, 'neznámé veřejné ID');
  });

  test('stará adresa přílohy přesměruje na veřejnou i s ?download=1', async () => {
    const res = await get(`/doklady/priloha/${ctx.paskaId}?download=1`, ctx.vlastnik.cookie);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${await pr(ctx.paskaId)}?download=1`);
    assert.match(res.headers.get('location'), /^\/doklady\/priloha\/[0-9a-f]{32}\?download=1$/);
    assert.ok(!(await res.text()).includes('PASKA'), 'přesměrování bez obsahu souboru');
    assert.equal(res.headers.get('content-disposition'), null);
    // Cizí přílohu stará adresa nepřesměruje: veřejné ID se nikdo nedozví.
    const cizi = await get(`/doklady/priloha/${ctx.paskaId}`, ctx.cizi.cookie);
    assert.equal(cizi.headers.get('location'), null);
    assert.notEqual(cizi.status, 200);
  });
});
