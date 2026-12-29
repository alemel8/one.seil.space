// Rozsah e-shopů (src/rozsah-eshopu.js, migrace 078 a 079): kdo má
// v Přístupech zaškrtnuté „Jen vybrané podprojekty“, vidí v Účetnictví, CRM,
// Marketingu a hledání jen záznamy e-shopů svých podprojektů. Záznam bez
// e-shopu nevidí, sekce bez e-shopu (banka, účtenky, Lidé) nemá vůbec.
// Projekty samotné hlídá test/rozsah-podprojektu.test.js.
//
// Čistá část běží bez databáze. Serverová proti běžícímu serveru a lokální
// databázi:
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/rozsah-eshopu.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { verejna } from './pomocnici/verejne.js';
import { isAllowed, VERZE_KATALOGU } from '../src/access.js';
import {
  PRAVIDLA_ADRES, jeOmezeny, overPokrytiAdres, pravidloAdresy, rozsahEshopu, vidiEshop,
} from '../src/rozsah-eshopu.js';

// ── Bez databáze ────────────────────────────────────────────────

const omezeny = (eshopy) => ({ id: 1, jen_vybrane_eshopy: true, eshopy, access: {} });
const volny = { id: 2, jen_vybrane_eshopy: false, eshopy: [5], access: {} };

test('rozsah: bez vlajky všechny e-shopy, s vlajkou jen vybrané, záznam bez e-shopu nikdy', () => {
  assert.equal(jeOmezeny(volny), false);
  assert.equal(rozsahEshopu(volny), null, 'výběr bez vlajky se nepoužije');
  assert.equal(vidiEshop(volny, 9), true);
  assert.equal(vidiEshop(volny, null), true);

  const u = omezeny([3]);
  assert.deepEqual(rozsahEshopu(u), [3]);
  assert.equal(vidiEshop(u, 3), true);
  assert.equal(vidiEshop(u, '3'), true, 'id z formuláře jako text');
  assert.equal(vidiEshop(u, 4), false);
  assert.equal(vidiEshop(u, null), false, 'záznam bez e-shopu omezený nevidí');
  assert.deepEqual(rozsahEshopu(omezeny([])), [], 'prázdný výběr = nic');
});

test('matice: sekce a položky bez e-shopu omezený nemá, ostatní podle matice', () => {
  const u = omezeny([3]);
  for (const klic of ['ucetnictvi.banka', 'ucetnictvi.uctenky', 'ucetnictvi.vydane-objednavky', 'obchod.sklad', 'lide.tym']) {
    assert.equal(isAllowed(u, klic), false, klic);
    assert.equal(isAllowed({ ...u, jen_vybrane_eshopy: false, is_admin: true, access: { [klic]: true } }, klic), true, `${klic} bez omezení`);
  }
  for (const klic of ['ucetnictvi.objednavky', 'ucetnictvi.vydane-faktury', 'ucetnictvi.prijate-faktury', 'crm.kontakty', 'crm.firmy', 'marketing.prehled']) {
    assert.equal(isAllowed(u, klic), true, klic);
  }
  assert.equal(isAllowed({ ...u, access: { 'crm.firmy': false } }, 'crm.firmy'), false, 'matice platí dál');
});

test('pokrytí adres: nová adresa s daty bez pravidla zastaví start, cizí sekce ne', () => {
  assert.doesNotThrow(() => overPokrytiAdres(['/ucetnictvi/objednavky/:id', '/lide/tym', '/nastaveni/eshopy/:id', '/obchod/sklad/karty/:id']));
  assert.throws(() => overPokrytiAdres(['/ucetnictvi/nova-stranka/:id']), /nova-stranka/);
  assert.throws(() => overPokrytiAdres(['/crm/novinka']), /novinka/);
  assert.equal(pravidloAdresy('/ucetnictvi/poptavky/:id/prilohy').druh, 'zaznam', 'hvězdička pod poptávkou');
  for (const vzor of ['/ucetnictvi/poptavky/:id/pletarky/zivnost', '/ucetnictvi/poptavky/:id/pletarky/:oid/vymenit', '/ucetnictvi/poptavky/:id/pletarky/zrusit',
    '/ucetnictvi/poptavky/:id/prilohy/:pid/nahled', '/ucetnictvi/poptavky/:id/stitek-vyrobku', '/crm/pletarky/:id/podminky']) {
    assert.equal(pravidloAdresy(vzor)?.druh, 'zaznam', vzor);
  }
  // Archiv smluv má vlastní pravidla, id v adrese není pletařka.
  assert.equal(pravidloAdresy('/crm/pletarky/archiv').druh, 'kod');
  assert.equal(pravidloAdresy('/crm/pletarky/archiv/:id/smazat').druh, 'zaznam');
  assert.notEqual(pravidloAdresy('/crm/pletarky/archiv/:id/smazat'), pravidloAdresy('/crm/pletarky/:id/smazat'));
  assert.equal(pravidloAdresy('/api/cashflow').druh, 'odeprit');
  for (const [vzor, pravidlo] of Object.entries(PRAVIDLA_ADRES)) {
    assert.ok(['zaznam', 'odeprit', 'kod', 'neutralni'].includes(pravidlo.druh), vzor);
  }
});

// ── Proti serveru ───────────────────────────────────────────────

describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [] };
  const id = (k) => `tst-rz-${k}-${r}`;
  let sql, osami, cizi, prazdny, spravce, novacek;
  let shopA, shopB, podprojekt;

  async function uzivatel(prefix, { admin = false, eshopy = null } = {}) {
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`${prefix}-${r}@example.invalid`}, 'x', 'Test', ${prefix}, ${admin}, TRUE, ${eshopy !== null}) RETURNING id`;
    uklid.users.push(u.id);
    await dejPodprojekty(sql, u.id, (eshopy ?? []).map((s) => podprojekt.get(s)));
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { id: u.id, http: pozadavky(cookie) };
  }

  const text = async (res) => ({ status: res.status, body: await res.text() });

  // Detail v Účetnictví má v adrese veřejné ID (src/verejne-adresy.js): stará
  // adresa svého záznamu přesměruje na veřejnou a ta se otevře. CRM beze změny.
  async function otevre(http, stara, popis) {
    const nova = await verejna(sql, stara);
    if (nova !== stara) {
      const res = await http.get(stara);
      assert.equal(res.status, 302, popis);
      assert.equal(res.headers.get('location'), nova, popis);
    }
    assert.equal((await http.get(nova)).status, 200, `${popis} (${nova})`);
  }
  // Cizí záznam je nenalezený pod starou i veřejnou adresou, přesměrování ID neprozradí.
  async function nenalezeny(http, stara, popis) {
    assert.equal((await http.get(stara)).status, 404, popis);
    const nova = await verejna(sql, stara);
    if (nova !== stara) assert.equal((await http.get(nova)).status, 404, `${popis} (${nova})`);
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [shopA] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`rz-a-${r}`}, ${`Rozsah A ${r}`}, 'https://a.example.invalid', TRUE) RETURNING id, slug`;
    [shopB] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`rz-b-${r}`}, ${`Rozsah B ${r}`}, 'https://b.example.invalid', TRUE) RETURNING id, slug`;
    uklid.shops.push(shopA.id, shopB.id);
    ({ podprojekt } = await projektSEshopy(sql, { firmaId: id('pf'), nazev: `Projekt rozsahu ${r}`, eshopy: [shopA.id, shopB.id] }));

    osami = await uzivatel('osami', { eshopy: [shopA.id] });
    cizi = await uzivatel('cizi', { eshopy: [shopB.id] });
    prazdny = await uzivatel('prazdny', { eshopy: [] });
    spravce = await uzivatel('spravce', { admin: true });
    novacek = await uzivatel('novacek');

    for (const k of ['A', 'B']) {
      const shop = k === 'A' ? shopA : shopB;
      await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${id(`f${k}`)}, ${`Firma${k} ${r}`}, 'Zákazník')`;
      await sql`INSERT INTO crm_contacts (id, first_name, last_name, email, company_id)
        VALUES (${id(`c${k}`)}, 'Kontakt', ${`Kontakt${k}${r}`}, ${`c${k}-${r}@example.invalid`}, ${id(`f${k}`)})`;
      await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, email, first_name, last_name, total_price, crm_contact_id, crm_company_id)
        VALUES (${id(`o${k}`)}, ${shop.id}, ${`RZ${k}${r}`}, 'Přijata', ${`c${k}-${r}@example.invalid`}, 'Kontakt', ${`Kontakt${k}${r}`}, 100, ${id(`c${k}`)}, ${id(`f${k}`)})`;
      await sql`INSERT INTO accounting_invoices (id, type, number, client_name, total_amount, currency, issue_date, due_date, status, shop_id, crm_company_id)
        VALUES (${id(`v${k}`)}, 'issued', ${`VZ${k}${r}`}, ${`Firma${k} ${r}`}, 100, 'CZK', CURRENT_DATE, CURRENT_DATE, 'Nezaplacena', ${shop.id}, ${id(`f${k}`)})`;
      await sql`INSERT INTO accounting_invoices (id, type, number, supplier, amount, vat_amount, total_amount, currency, issue_date, status, shop_id)
        VALUES (${id(`p${k}`)}, 'received', ${`PZ${k}${r}`}, ${`Dodavatel${k} ${r}`}, 100, 0, 100, 'CZK', CURRENT_DATE, 'Nezaplacena', ${shop.id})`;
    }
    await sql`INSERT INTO accounting_invoices (id, type, number, supplier, amount, vat_amount, total_amount, currency, issue_date, status)
      VALUES (${id('p0')}, 'received', ${`PZ0${r}`}, ${`Dodavatel0 ${r}`}, 100, 0, 100, 'CZK', CURRENT_DATE, 'Nezaplacena')`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM accounting_invoices WHERE id LIKE ${`tst-rz-%-${r}`}`;
    await sql`DELETE FROM shop_orders WHERE id LIKE ${`tst-rz-%-${r}`}`;
    await sql`DELETE FROM crm_contacts WHERE id LIKE ${`tst-rz-%-${r}`}`;
    await sql`DELETE FROM crm_companies WHERE id LIKE ${`tst-rz-%-${r}`} OR name LIKE ${`%${r}%`}`;
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
  });

  test('detail záznamu cizího e-shopu nebo bez e-shopu je nenalezený, svůj se otevře', async () => {
    const detaily = {
      oA: '/ucetnictvi/objednavky/', vA: '/ucetnictvi/vydane-faktury/', pA: '/ucetnictvi/prijate-faktury/',
      cA: '/crm/kontakty/', fA: '/crm/firmy/',
    };
    for (const [k, cesta] of Object.entries(detaily)) {
      const svuj = cesta + id(k);
      const ciziZaznam = cesta + id(k.replace('A', 'B'));
      await otevre(osami.http, svuj, svuj);
      await nenalezeny(osami.http, ciziZaznam, ciziZaznam);
      await nenalezeny(cizi.http, svuj, `${svuj} pro e-shop B`);
      await nenalezeny(prazdny.http, svuj, `${svuj} s prázdným výběrem`);
      await otevre(spravce.http, ciziZaznam, `${ciziZaznam} bez omezení`);
    }
    await nenalezeny(osami.http, `/ucetnictvi/prijate-faktury/${id('p0')}`, 'přijatá bez e-shopu');
    await otevre(spravce.http, `/ucetnictvi/prijate-faktury/${id('p0')}`, 'přijatá bez e-shopu pro správce');
  });

  test('akce nad cizím záznamem neprojde', async () => {
    const res = await osami.http.post(`/crm/firmy/${id('fB')}/poznamky`, { notes: 'z cizího e-shopu' });
    assert.equal(res.status, 404);
    const [f] = await sql`SELECT notes FROM crm_companies WHERE id = ${id('fB')}`;
    assert.notEqual(f.notes, 'z cizího e-shopu');
  });

  test('seznamy ukazují jen svůj e-shop', async () => {
    const seznamy = [
      [`/ucetnictvi/objednavky?q=${r}`, `RZA${r}`, `RZB${r}`],
      [`/ucetnictvi/vydane-faktury?q=${r}`, `VZA${r}`, `VZB${r}`],
      [`/ucetnictvi/prijate-faktury?q=${r}`, `PZA${r}`, `PZB${r}`],
      [`/crm/kontakty?q=${r}`, `KontaktA${r}`, `KontaktB${r}`],
      [`/crm/firmy?q=${r}`, `FirmaA ${r}`, `FirmaB ${r}`],
    ];
    for (const [cesta, svuj, ciziText] of seznamy) {
      const { status, body } = await text(await osami.http.get(cesta));
      assert.equal(status, 200, cesta);
      assert.ok(body.includes(svuj), `${cesta}: chybí ${svuj}`);
      assert.ok(!body.includes(ciziText), `${cesta}: je tam ${ciziText}`);
      const vse = await text(await spravce.http.get(cesta));
      assert.ok(vse.body.includes(svuj) && vse.body.includes(ciziText), `${cesta}: správce vidí obojí`);
    }
    const prijate = await text(await osami.http.get(`/ucetnictvi/prijate-faktury?q=${r}`));
    assert.ok(!prijate.body.includes(`PZ0${r}`), 'přijatá bez e-shopu v seznamu není');
  });

  test('hledání jen ve svém e-shopu', async () => {
    const res = await osami.http.get(`/api/hledat?q=${r}`);
    assert.equal(res.status, 200);
    const body = await res.text();
    // Přijaté mají ve výsledku interní číslo, proto se hledá podle odkazu.
    // Odkaz do Účetnictví má veřejné ID, do CRM id záznamu.
    const cesty = { o: '/ucetnictvi/objednavky/', v: '/ucetnictvi/vydane-faktury/', p: '/ucetnictvi/prijate-faktury/', c: '/crm/kontakty/', f: '/crm/firmy/' };
    const odkaz = (k) => verejna(sql, cesty[k[0]] + id(k));
    for (const k of ['oA', 'vA', 'pA', 'cA', 'fA']) assert.ok(body.includes(`"${await odkaz(k)}"`), `${k} ${body}`);
    for (const k of ['oB', 'vB', 'pB', 'p0', 'cB', 'fB']) {
      assert.ok(!body.includes(id(k)), k);
      assert.ok(!body.includes((await odkaz(k)).split('/').pop()), `${k} ani veřejným ID`);
    }
  });

  test('cizí e-shop v adrese je nenalezený, sekce bez e-shopu odepřené', async () => {
    for (const cesta of [`/ucetnictvi/objednavky?eshop=${shopB.slug}`, `/marketing/naklady?eshop=${shopB.slug}`, `/crm/kontakty?eshop=${shopB.slug}`]) {
      assert.equal((await osami.http.get(cesta)).status, 404, cesta);
    }
    assert.equal((await osami.http.get(`/ucetnictvi/objednavky?eshop=${shopA.slug}`)).status, 200);
    for (const cesta of ['/ucetnictvi/banka', '/ucetnictvi/uctenky', '/lide/tym', '/api/cashflow']) {
      assert.equal((await osami.http.get(cesta)).status, 403, cesta);
    }
    const res = await osami.http.post('/crm/firmy/vytvorit', { name: `Nová ${r}` });
    assert.equal(res.status, 403, 'firmu omezený nezakládá');
    assert.equal((await sql`SELECT 1 FROM crm_companies WHERE name = ${`Nová ${r}`}`).length, 0);
  });

  test('Přístupy: správce uloží rozsah, uživatel ho hned má', async () => {
    const res = await spravce.http.post('/lide/pristupy', {
      acc_verze: VERZE_KATALOGU, acc_user: String(novacek.id),
      [`acc__${novacek.id}__ucetnictvi.objednavky`]: 'on',
      [`pp__${novacek.id}__omezit`]: 'on', [`pp__${novacek.id}__p_${podprojekt.get(shopA.id)}`]: 'on',
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /saved=1/);
    const [u] = await sql`SELECT jen_vybrane_eshopy FROM users WHERE id = ${novacek.id}`;
    assert.equal(u.jen_vybrane_eshopy, true);
    const vyber = await sql`SELECT project_item_id FROM user_podprojekty WHERE user_id = ${novacek.id}`;
    assert.deepEqual(vyber.map((v) => v.project_item_id), [podprojekt.get(shopA.id)]);
    await nenalezeny(novacek.http, `/ucetnictvi/objednavky/${id('oB')}`, 'cizí objednávka');
    await otevre(novacek.http, `/ucetnictvi/objednavky/${id('oA')}`, 'svá objednávka');

    // Bez zaškrtnutí „Jen vybrané“ se výběr nepoužije a vlajka spadne.
    await spravce.http.post('/lide/pristupy', {
      acc_verze: VERZE_KATALOGU, acc_user: String(novacek.id),
      [`acc__${novacek.id}__ucetnictvi.objednavky`]: 'on',
    });
    const [po] = await sql`SELECT jen_vybrane_eshopy FROM users WHERE id = ${novacek.id}`;
    assert.equal(po.jen_vybrane_eshopy, false);
    await otevre(novacek.http, `/ucetnictvi/objednavky/${id('oB')}`, 'bez vlajky i objednávka e-shopu B');
  });

  test('stránka Přístupů ukáže podprojekty s e-shopem', async () => {
    const { status, body } = await text(await spravce.http.get('/lide/pristupy'));
    assert.equal(status, 200);
    assert.ok(body.includes('Jen vybrané podprojekty'));
    assert.ok(body.includes(`pp__${osami.id}__p_${podprojekt.get(shopA.id)}`));
    assert.ok(body.includes(`e-shop Rozsah A ${r}`));
    assert.ok(!body.includes(`pp__${spravce.id}__omezit`), 'správce omezit nejde');
  });

  test('domovská stránka a Finance pro omezeného bez banky', async () => {
    assert.equal((await osami.http.get('/')).status, 200);
    const res = await osami.http.get('/api/prehled/finance');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(!JSON.stringify(data.eshopy ?? []).includes(shopB.slug), 'cizí e-shop ve Financích není');
  });
});

