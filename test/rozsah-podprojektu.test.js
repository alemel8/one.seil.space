// Rozsah podprojektů (src/rozsah-eshopu.js, migrace 079): kdo má v Přístupech
// zaškrtnuté „Jen vybrané podprojekty“, vidí v Projektech jen projekty se
// svým podprojektem a v nich jen svoje podprojekty, a to jen ke čtení.
// Data modulů (Účetnictví, CRM, Marketing…) vidí jen pro e-shopy svých
// podprojektů, to hlídá test/rozsah-eshopu.test.js. Správce omezený není
// nikdy, ani s vlajkou v databázi.
//
// Čistá část běží bez databáze. Serverová proti běžícímu serveru a lokální
// databázi:
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/rozsah-podprojektu.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { dejPodprojekty } from './pomocnici/podprojekty.js';
import { verejna, verejne } from './pomocnici/verejne.js';
import { isAllowed, VERZE_KATALOGU } from '../src/access.js';
import {
  jeOmezeny, pravidloAdresy, rozsahEshopu, rozsahPodprojektu, vidiPodprojekt,
} from '../src/rozsah-eshopu.js';

// ── Bez databáze ────────────────────────────────────────────────

const omezeny = (podprojekty, eshopy = []) => ({ id: 1, jen_vybrane_eshopy: true, podprojekty, eshopy, access: {} });

test('správce omezený není nikdy, ani s vlajkou', () => {
  const admin = { ...omezeny(['a'], [3]), is_admin: true };
  assert.equal(jeOmezeny(admin), false);
  assert.equal(rozsahPodprojektu(admin), null);
  assert.equal(rozsahEshopu(admin), null);
  assert.equal(vidiPodprojekt(admin, 'cizi'), true);
  assert.equal(isAllowed(admin, 'monitoring.vps'), true, 'správce má Monitoring dál');
});

test('podprojekty: jen vybrané, prázdný výběr = nic, bez vlajky vše', () => {
  const u = omezeny(['a', 'b']);
  assert.deepEqual(rozsahPodprojektu(u), ['a', 'b']);
  assert.equal(vidiPodprojekt(u, 'a'), true);
  assert.equal(vidiPodprojekt(u, 'c'), false);
  assert.equal(vidiPodprojekt(u, null), false);
  assert.deepEqual(rozsahPodprojektu(omezeny([])), []);
  assert.equal(vidiPodprojekt(omezeny([]), 'a'), false);
  const volny = { ...u, jen_vybrane_eshopy: false };
  assert.equal(rozsahPodprojektu(volny), null);
  assert.equal(vidiPodprojekt(volny, 'c'), true);
});

test('Monitoring je omezenému zavřený, Projekty podle matice', () => {
  const u = omezeny(['a']);
  for (const klic of ['monitoring.vps', 'monitoring.domeny', 'monitoring.healthchecky']) {
    assert.equal(isAllowed(u, klic), false, klic);
  }
  assert.equal(isAllowed(u, 'projekty.seznam'), true);
  assert.equal(isAllowed({ ...u, access: { 'projekty.seznam': false } }, 'projekty.seznam'), false);
});

test('pravidla adres Projektů: projekt a podprojekt jen ke čtení, zbytek odepřený', () => {
  assert.equal(pravidloAdresy('/projekty').druh, 'kod');
  for (const vzor of ['/projekty/:id', '/projekty/podprojekty/:id']) {
    assert.equal(pravidloAdresy(vzor).druh, 'zaznam', vzor);
    assert.equal(pravidloAdresy(vzor).jenCteni, true, vzor);
  }
  for (const vzor of ['/projekty/vytvorit', '/projekty/sablony', '/projekty/sablony/:sid', '/projekty/sablony/:sid/vystavit',
    '/projekty/:id/smazat', '/projekty/:id/podprojekty/vytvorit', '/projekty/podprojekty/:id/smazat']) {
    assert.equal(pravidloAdresy(vzor).druh, 'odeprit', vzor);
  }
});

// ── Proti serveru ───────────────────────────────────────────────

describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [] };
  const id = (k) => `tst-rp-${k}-${r}`;
  let sql, omezenyA, bezPodprojektu, adminSVlajkou, spravce;
  let shopA, shopB;

  async function uzivatel(prefix, { admin = false, vlajka = false, podprojekty = [] } = {}) {
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`${prefix}-${r}@example.invalid`}, 'x', 'Test', ${`${prefix}${r}`}, ${admin}, TRUE, ${vlajka}) RETURNING id`;
    uklid.users.push(u.id);
    await dejPodprojekty(sql, u.id, podprojekty);
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { id: u.id, http: pozadavky(cookie) };
  }

  const text = async (res) => ({ status: res.status, body: await res.text() });

  // Objednávka, projekt i podprojekt mají v adrese veřejné ID
  // (src/verejne-adresy.js): stará adresa svého záznamu přesměruje na veřejnou
  // a ta se otevře.
  async function otevre(http, stara, popis) {
    const nova = await verejna(sql, stara);
    assert.notEqual(nova, stara, `${stara} má veřejnou adresu`);
    const res = await http.get(stara);
    assert.equal(res.status, 302, popis);
    assert.equal(res.headers.get('location'), nova, popis);
    assert.equal((await http.get(nova)).status, 200, `${popis} (${nova})`);
  }
  // Cizí záznam je nenalezený pod starou i veřejnou adresou. Stará adresa
  // nepřesměruje a veřejné ID cizího záznamu neprozradí ani v těle odpovědi.
  async function nenalezeny(http, stara, popis) {
    const nova = await verejna(sql, stara);
    assert.notEqual(nova, stara, `${stara} má veřejnou adresu`);
    const res = await http.get(stara);
    assert.equal(res.status, 404, popis);
    assert.equal(res.headers.get('location'), null, `${popis}: bez přesměrování`);
    assert.ok(!(await res.text()).includes(nova.split('/').pop()), `${popis}: bez veřejného ID`);
    assert.equal((await http.get(nova)).status, 404, `${popis} (veřejná adresa)`);
  }
  const projekt = (k) => `/projekty/${id(k)}`;
  const podprojekt = (k) => `/projekty/podprojekty/${id(k)}`;
  const verejneId = async (stara) => (await verejna(sql, stara)).split('/').pop();

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [shopA] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`rp-a-${r}`}, ${`Podprojekt A ${r}`}, 'https://a.example.invalid', TRUE) RETURNING id`;
    [shopB] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`rp-b-${r}`}, ${`Podprojekt B ${r}`}, 'https://b.example.invalid', TRUE) RETURNING id`;
    uklid.shops.push(shopA.id, shopB.id);

    // Projekt 1 (firma F1): e-shop A, e-shop B, web bez e-shopu.
    // Projekt 2 (firma F2): e-shop B.
    for (const [f, p] of [['f1', 'p1'], ['f2', 'p2']]) {
      await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${id(f)}, ${`Klient ${f} ${r}`}, 'Zákazník')`;
      await sql`INSERT INTO projects (id, company_id, name) VALUES (${id(p)}, ${id(f)}, ${`Projekt ${p} ${r}`})`;
    }
    const polozky = [
      ['iA', 'p1', 'eshop', shopA.id], ['iB', 'p1', 'eshop', shopB.id], ['iW', 'p1', 'web', null], ['iC', 'p2', 'eshop', shopB.id],
    ];
    for (const [k, p, typ, shop] of polozky) {
      await sql`INSERT INTO project_items (id, project_id, type, name, status, shop_id)
        VALUES (${id(k)}, ${id(p)}, ${typ}, ${`Polozka${k}${r}`}, 'Aktivní', ${shop})`;
    }
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, email, first_name, last_name, total_price)
      VALUES (${id('oA')}, ${shopA.id}, ${`RPA${r}`}, 'Přijata', ${`oa-${r}@example.invalid`}, 'Test', 'A', 100),
             (${id('oB')}, ${shopB.id}, ${`RPB${r}`}, 'Přijata', ${`ob-${r}@example.invalid`}, 'Test', 'B', 100)`;

    omezenyA = await uzivatel('rp-omezeny', { vlajka: true, podprojekty: [id('iA')] });
    bezPodprojektu = await uzivatel('rp-nic', { vlajka: true });
    adminSVlajkou = await uzivatel('rp-admin-vlajka', { admin: true, vlajka: true, podprojekty: [id('iA')] });
    spravce = await uzivatel('rp-spravce', { admin: true });
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM shop_orders WHERE id LIKE ${`tst-rp-%-${r}`}`;
    await sql`DELETE FROM crm_companies WHERE id LIKE ${`tst-rp-%-${r}`}`;
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
  });

  test('seznam projektů: jen projekt se svým podprojektem', async () => {
    const { status, body } = await text(await omezenyA.http.get(`/projekty?q=${r}`));
    assert.equal(status, 200);
    assert.ok(body.includes(`Projekt p1 ${r}`), 'svůj projekt');
    assert.ok(!body.includes(`Projekt p2 ${r}`), 'cizí projekt');
    assert.ok(body.includes(`href="${await verejna(sql, projekt('p1'))}"`), 'karta svého projektu vede na veřejnou adresu');
    assert.ok(!body.includes(await verejneId(projekt('p2'))), 'veřejné ID cizího projektu se neukáže');
    assert.ok(!body.includes('/projekty/sablony'), 'šablony faktur omezený nevidí');

    const nic = await text(await bezPodprojektu.http.get('/projekty'));
    assert.equal(nic.status, 200);
    assert.ok(!nic.body.includes(`Projekt p1 ${r}`));
    assert.ok(nic.body.includes('Zatím nemáte přístup k žádnému podprojektu'), 'bez filtru vysvětlí, proč nic nevidí');

    for (const kdo of [spravce, adminSVlajkou]) {
      const vse = await text(await kdo.http.get(`/projekty?q=${r}`));
      assert.ok(vse.body.includes(`Projekt p1 ${r}`) && vse.body.includes(`Projekt p2 ${r}`), 'správce vidí oba');
    }
  });

  test('detail projektu: jen svůj podprojekt, vždy záložka Podprojekty', async () => {
    const p1 = await verejna(sql, projekt('p1'));
    const [svuj, ...cizi] = await verejne(sql, ['iA', 'iB', 'iW'].map(podprojekt));
    for (const tab of ['', '?tab=fakturace', '?tab=prehled']) {
      const presmerovani = await omezenyA.http.get(`${projekt('p1')}${tab}`);
      assert.equal(presmerovani.status, 302, `${tab}: stará adresa svého projektu přesměruje`);
      assert.equal(presmerovani.headers.get('location'), `${p1}${tab}`, tab);

      const { status, body } = await text(await omezenyA.http.get(`${p1}${tab}`));
      assert.equal(status, 200, tab);
      assert.ok(body.includes(`PolozkaiA${r}`), `${tab}: svůj podprojekt`);
      assert.ok(body.includes(`href="${svuj}"`), `${tab}: svůj podprojekt odkazuje na veřejnou adresu`);
      assert.ok(!body.includes(`PolozkaiB${r}`), `${tab}: cizí podprojekt se stejným klientem`);
      assert.ok(!body.includes(`PolozkaiW${r}`), `${tab}: web bez e-shopu`);
      for (const adresa of cizi) assert.ok(!body.includes(adresa.split('/').pop()), `${tab}: veřejné ID cizího podprojektu se neukáže`);
      for (const adresa of [projekt('p1'), p1]) {
        assert.ok(!body.includes(`${adresa}/smazat`), `${tab}: bez mazání`);
        assert.ok(!body.includes(`${adresa}/podprojekty/vytvorit`), `${tab}: bez přidání podprojektu`);
      }
    }
    await nenalezeny(omezenyA.http, projekt('p2'), 'projekt bez svého podprojektu');
    await nenalezeny(bezPodprojektu.http, projekt('p1'), 'bez podprojektu');

    const vse = await text(await adminSVlajkou.http.get(`${p1}?tab=podprojekty`));
    assert.equal(vse.status, 200);
    assert.ok(vse.body.includes(`PolozkaiB${r}`) && vse.body.includes(`PolozkaiW${r}`), 'správce s vlajkou vidí vše');
  });

  test('detail podprojektu: svůj ke čtení, cizí nenalezený', async () => {
    await otevre(omezenyA.http, podprojekt('iA'), 'svůj podprojekt');
    const iA = await verejna(sql, podprojekt('iA'));
    const svuj = await text(await omezenyA.http.get(iA));
    assert.equal(svuj.status, 200);
    for (const adresa of [podprojekt('iA'), iA]) assert.ok(!svuj.body.includes(`${adresa}/smazat`), 'bez mazání');
    for (const k of ['iB', 'iW', 'iC']) {
      await nenalezeny(omezenyA.http, podprojekt(k), k);
    }
    await otevre(spravce.http, podprojekt('iC'), 'správce');
  });

  test('úpravy projektů omezený nedělá, ani u svého podprojektu', async () => {
    // Stará i veřejná adresa: 403.
    for (const cesta of [podprojekt('iA'), await verejna(sql, podprojekt('iA'))]) {
      const zmena = await omezenyA.http.post(cesta, { shop_id: String(shopB.id), name: 'přepsáno' });
      assert.equal(zmena.status, 403, `${cesta}: připojit si cizí e-shop by rozšířilo rozsah`);
    }
    const [i] = await sql`SELECT shop_id, name FROM project_items WHERE id = ${id('iA')}`;
    assert.equal(i.shop_id, shopA.id);
    assert.equal(i.name, `PolozkaiA${r}`);

    const odepreno = [
      [`/projekty/${id('p1')}`, { name: 'přepsáno' }],
      [`/projekty/${id('p1')}/smazat`, {}],
      [`/projekty/${id('p1')}/podprojekty/vytvorit`, { name: 'nový', type: 'eshop', shop_id: String(shopB.id) }],
      [`/projekty/podprojekty/${id('iA')}/smazat`, {}],
      ['/projekty/vytvorit', { name: `Nový ${r}`, company_id: id('f1') }],
    ];
    for (const [cesta, telo] of odepreno) {
      const verejnaCesta = await verejna(sql, cesta);
      if (cesta !== '/projekty/vytvorit') assert.notEqual(verejnaCesta, cesta, `${cesta} má veřejnou adresu`);
      for (const c of new Set([cesta, verejnaCesta])) {
        assert.equal((await omezenyA.http.post(c, telo)).status, 403, c);
      }
    }
    assert.equal((await sql`SELECT 1 FROM projects WHERE id = ${id('p1')} AND name = ${`Projekt p1 ${r}`}`).length, 1, 'projekt beze změny');
    assert.equal((await sql`SELECT 1 FROM project_items WHERE project_id = ${id('p1')}`).length, 3, 'podprojekty beze změny');
    assert.equal((await sql`SELECT 1 FROM projects WHERE name = ${`Nový ${r}`}`).length, 0);
    assert.equal((await omezenyA.http.get('/projekty/sablony')).status, 403);
  });

  test('data modulů plynou z e-shopu podprojektu', async () => {
    await otevre(omezenyA.http, `/ucetnictvi/objednavky/${id('oA')}`, 'svůj podprojekt');
    await nenalezeny(omezenyA.http, `/ucetnictvi/objednavky/${id('oB')}`, 'cizí e-shop');
    await nenalezeny(bezPodprojektu.http, `/ucetnictvi/objednavky/${id('oA')}`, 'bez podprojektu');
    await otevre(adminSVlajkou.http, `/ucetnictvi/objednavky/${id('oB')}`, 'správce s vlajkou');
    assert.equal((await omezenyA.http.get('/monitoring')).status, 403, 'Monitoring celé firmy');
  });

  test('hledání: jen projekty se svým podprojektem', async () => {
    const body = await (await omezenyA.http.get(`/api/hledat?q=${r}`)).text();
    assert.ok(body.includes(`"url":"${await verejna(sql, projekt('p1'))}"`), body);
    assert.ok(!body.includes(`Projekt p2 ${r}`), body);
    assert.ok(!body.includes(id('p2')) && !body.includes(await verejneId(projekt('p2'))), body);
  });

  test('Přístupy: správce uloží podprojekty, správci se vlajka neuloží', async () => {
    const novacek = await uzivatel('rp-novacek');
    const res = await spravce.http.post('/lide/pristupy', {
      acc_verze: VERZE_KATALOGU, acc_user: String(novacek.id),
      [`acc__${novacek.id}__projekty.seznam`]: 'on',
      [`acc__${novacek.id}__ucetnictvi.objednavky`]: 'on',
      [`pp__${novacek.id}__omezit`]: 'on',
      [`pp__${novacek.id}__p_${id('iC')}`]: 'on',
      [`pp__${novacek.id}__p_neexistuje-${r}`]: 'on',
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /saved=1/);
    const vyber = await sql`SELECT project_item_id FROM user_podprojekty WHERE user_id = ${novacek.id}`;
    assert.deepEqual(vyber.map((v) => v.project_item_id), [id('iC')], 'neznámý podprojekt se zahodí');
    await otevre(novacek.http, projekt('p2'), 'projekt s podprojektem iC');
    await nenalezeny(novacek.http, projekt('p1'), 'projekt bez vybraného podprojektu');
    await otevre(novacek.http, `/ucetnictvi/objednavky/${id('oB')}`, 'e-shop B z podprojektu iC');
    await nenalezeny(novacek.http, `/ucetnictvi/objednavky/${id('oA')}`, 'e-shop A');

    await spravce.http.post('/lide/pristupy', {
      acc_verze: VERZE_KATALOGU, acc_user: String(adminSVlajkou.id),
      [`pp__${adminSVlajkou.id}__omezit`]: 'on',
    });
    const [a] = await sql`SELECT jen_vybrane_eshopy FROM users WHERE id = ${adminSVlajkou.id}`;
    assert.equal(a.jen_vybrane_eshopy, false, 'správce omezit nejde');
  });

  test('detail podprojektu ukáže správci, kdo z omezených ho má', async () => {
    const iA = await verejna(sql, podprojekt('iA'));
    const { status, body } = await text(await spravce.http.get(iA));
    assert.equal(status, 200);
    // Jen karta Přístup: výběr řešitele nového úkolu nabízí všechny aktivní lidi.
    const karta = body.slice(body.indexOf('<strong>Přístup</strong>'), body.indexOf('<strong>Záznam</strong>'));
    assert.ok(karta.length > 0, 'karta Přístup');
    assert.ok(karta.includes(`rp-omezeny${r}`), 'omezený člověk s podprojektem');
    assert.ok(!karta.includes(`rp-nic${r}`), 'omezený bez podprojektu');
    const omezenemu = await text(await omezenyA.http.get(iA));
    assert.equal(omezenemu.status, 200);
    assert.ok(!omezenemu.body.includes('/lide/pristupy'), 'omezený Přístupy nevidí');
  });
});
