// Účty kontaktu po e-shopech (src/ucty-eshopu.js) proti lokální databázi
// a běžícímu serveru: karta Účty v e-shopech na detailu kontaktu, sloupec
// E-shop u objednávek a filtr „Registrovaný v e-shopu…“ na seznamu kontaktů.
// Vykreslení karty bez databáze: test/render-kontakt.test.js.
//
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test test/ucty-eshopu.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { ESHOP_S_UCTEM_NA_KONTAKTU, registraceVEshopu, uctyKontaktu } from '../src/ucty-eshopu.js';
import { verejna } from './pomocnici/verejne.js';

describe('účty kontaktu po e-shopech', { skip: PRESKOCIT }, () => {
  const r = Math.random().toString(36).slice(2, 9);
  const SHODA = `Ucty${r}`;
  // Zákaznice Toneráčku, která se pak registrovala v druhém e-shopu (bez hesla v záloze).
  const obou = `ue-${r}-obou`;
  // Host druhého e-shopu z objednávky, na Toneráčku nic.
  const host = `ue-${r}-host`;
  // Toneráček jen s objednávkou, bez registrace; poznámka je stará (ne hash).
  const tonHost = `ue-${r}-tonhost`;
  // Kontakt z CRM bez účtu a objednávek.
  const nic = `ue-${r}-nic`;
  const firma = `uf-${r}`;

  let sql; let sid; let req; let uzivatel; let ton; let druhy;
  const objednavky = [];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`ucty-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    const prihlaseni = await prihlas(sql, uzivatel.id);
    sid = prihlaseni.sid;
    req = pozadavky(prihlaseni.cookie);

    [ton] = await sql`SELECT id, name FROM shops WHERE slug = ${ESHOP_S_UCTEM_NA_KONTAKTU}`;
    assert.ok(ton, 'Toneráček je v databázi od migrace 030');
    [druhy] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-ucty-${r}`}, ${`Druhý e-shop ${r}`}, 'https://example.invalid', TRUE, 'Test', 'noreply@example.invalid')
      RETURNING id, name, slug`;

    await sql`INSERT INTO crm_companies (id, name) VALUES (${firma}, ${`Firma ${SHODA}`})`;
    await sql`INSERT INTO crm_contacts
      (id, first_name, last_name, email, is_registered, notes, last_login, marketing_consent, gdpr_consent_at, created_at, company_id) VALUES
      (${obou}, 'Obou', ${SHODA}, ${`obou-${r}@example.invalid`}, TRUE, 'PWDHASH:$2b$10$xyz', '2026-10-01T10:00:00Z', TRUE, '2026-01-15T10:00:00Z', '2026-09-01T16:55:00Z', ${firma})`;
    await sql`INSERT INTO crm_contacts (id, first_name, last_name, email, is_registered, notes) VALUES
      (${host}, 'Host', ${SHODA}, ${`host-${r}@example.invalid`}, FALSE, ''),
      (${tonHost}, 'Tonhost', ${SHODA}, ${`tonhost-${r}@example.invalid`}, FALSE, 'Zákazník Toneráček.cz'),
      (${nic}, 'Nic', ${SHODA}, ${`nic-${r}@example.invalid`}, FALSE, '')`;
    await sql`INSERT INTO crm_contact_shops
      (contact_id, shop_id, is_registered, registered_at, active, password_backup, marketing_consent, gdpr_consent_at) VALUES
      (${obou}, ${druhy.id}, TRUE, '2026-11-01T19:55:00Z', TRUE, '', FALSE, NULL),
      (${host}, ${druhy.id}, FALSE, '2026-11-20T10:00:00Z', TRUE, '', FALSE, NULL)`;

    const obj = (id, shop, kontakt, cislo) => ({
      id: `uo-${r}-${id}`, shop_id: shop, order_number: `${cislo}${r}`, status: 'Přijata', email: 'o@example.invalid',
      total_price: 100, crm_contact_id: kontakt, crm_company_id: kontakt === obou ? firma : null,
    });
    objednavky.push(
      obj('t1', ton.id, obou, 'T'), obj('d1', druhy.id, obou, 'D'), obj('d2', druhy.id, obou, 'E'),
      obj('h1', druhy.id, host, 'H'), obj('th1', ton.id, tonHost, 'U'),
    );
    await sql`INSERT INTO shop_orders ${sql(objednavky)}`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky.map(o => o.id)})`;
    await sql`DELETE FROM crm_contacts WHERE id = ANY(${[obou, host, tonHost, nic]})`;
    await sql`DELETE FROM crm_companies WHERE id = ${firma}`;
    if (druhy) await sql`DELETE FROM shops WHERE id = ${druhy.id}`;
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('zákaznice obou e-shopů: dva účty, Toneráček z kontaktu, druhý z účtu e-shopu', async () => {
    const ucty = await uctyKontaktu(sql, obou);
    assert.deepEqual(ucty.map(u => u.slug), [ESHOP_S_UCTEM_NA_KONTAKTU, druhy.slug], 'Toneráček první');
    const [t, d] = ucty;
    assert.equal(t.eshop, ton.name);
    assert.deepEqual(
      { ucet: t.ucet, registrovany: t.registrovany, aktivni: t.aktivni, heslo: t.heslo, newsletter: t.newsletter, objednavek: t.objednavek },
      { ucet: true, registrovany: true, aktivni: true, heslo: true, newsletter: true, objednavek: 1 });
    assert.equal(t.od.toISOString(), '2026-09-01T16:55:00.000Z', 'u Toneráčku vznik kontaktu');
    assert.equal(t.prihlaseni.toISOString(), '2026-10-01T10:00:00.000Z');
    assert.equal(t.souhlas_gdpr_at.toISOString(), '2026-01-15T10:00:00.000Z');

    assert.deepEqual(
      { ucet: d.ucet, registrovany: d.registrovany, heslo: d.heslo, newsletter: d.newsletter, souhlas: d.souhlas_gdpr_at, objednavek: d.objednavek },
      { ucet: true, registrovany: true, heslo: false, newsletter: false, souhlas: null, objednavek: 2 },
      'heslo, souhlasy a objednávky druhého e-shopu jsou jeho vlastní, ne Toneráčku');
    assert.equal(d.od.toISOString(), '2026-11-01T19:55:00.000Z', 'registrace v druhém e-shopu');
  });

  test('host druhého e-shopu, Toneráček jen s objednávkou, kontakt bez účtů', async () => {
    const [h, ...zbytek] = await uctyKontaktu(sql, host);
    assert.equal(zbytek.length, 0, 'Toneráček bez registrace a objednávek se neukazuje');
    assert.deepEqual({ slug: h.slug, ucet: h.ucet, registrovany: h.registrovany, objednavek: h.objednavek },
      { slug: druhy.slug, ucet: true, registrovany: false, objednavek: 1 });

    const th = await uctyKontaktu(sql, tonHost);
    assert.equal(th.length, 1);
    assert.deepEqual({ slug: th[0].slug, ucet: th[0].ucet, registrovany: th[0].registrovany, heslo: th[0].heslo, objednavek: th[0].objednavek },
      { slug: ESHOP_S_UCTEM_NA_KONTAKTU, ucet: false, registrovany: false, heslo: false, objednavek: 1 },
      'stará poznámka o zdroji není heslo');

    assert.equal((await uctyKontaktu(sql, nic)).length, 0);
  });

  test('podmínka Registrovaný v e-shopu: Toneráček podle kontaktu, jinde podle účtu e-shopu', async () => {
    const nase = [obou, host, tonHost, nic];
    const kdo = async (slug) => (await sql`
      SELECT c.id FROM crm_contacts c WHERE c.id = ANY(${nase}) AND ${registraceVEshopu(sql, slug)} ORDER BY c.id`).map(x => x.id);
    assert.deepEqual(await kdo(ESHOP_S_UCTEM_NA_KONTAKTU), [obou]);
    assert.deepEqual(await kdo(druhy.slug), [obou], 'host z objednávky registrovaný není');
  });

  test('seznam kontaktů: filtr podle e-shopu, neznámý e-shop filtr nepoužije', async () => {
    const jmena = async (dotaz) => {
      const res = await req.get(`/crm/kontakty?q=${SHODA}${dotaz}`);
      assert.equal(res.status, 200);
      const html = await res.text();
      return { html, kdo: ['Obou', 'Host', 'Tonhost', 'Nic'].filter(j => html.includes(`>${j} ${SHODA}</a>`)) };
    };
    let { html, kdo } = await jmena('');
    assert.deepEqual(kdo, ['Obou', 'Host', 'Tonhost', 'Nic']);
    assert.ok(html.includes(`<option value="${druhy.slug}" >Registrovaný v ${druhy.name}</option>`), 'volba e-shopu ve filtru');

    ({ html, kdo } = await jmena(`&eshop=${druhy.slug}`));
    assert.deepEqual(kdo, ['Obou']);
    assert.ok(html.includes(`<option value="${druhy.slug}" selected>`), 'vybraný e-shop zůstane ve filtru');
    assert.ok(html.includes('Zrušit filtr'));

    ({ kdo } = await jmena(`&eshop=${ESHOP_S_UCTEM_NA_KONTAKTU}`));
    assert.deepEqual(kdo, ['Obou']);

    ({ kdo } = await jmena('&eshop=neexistuje'));
    assert.deepEqual(kdo, ['Obou', 'Host', 'Tonhost', 'Nic'], 'překlep v adrese neschová všechny');
  });

  test('detail kontaktu: karta Účty v e-shopech, hash hesla skrytý, objednávky s e-shopem', async () => {
    // Detail má v adrese veřejné ID (src/verejne-adresy.js), stará adresa jen přesměruje.
    const kontaktObou = await verejna(sql, `/crm/kontakty/${obou}`);
    let res = await req.get(kontaktObou);
    assert.equal(res.status, 200);
    let html = await res.text();
    const karta = html.slice(html.indexOf('<strong>Účty v e-shopech</strong>'));
    assert.ok(karta.includes(`<strong>${ton.name}</strong>`) && karta.includes(`<strong>${druhy.name}</strong>`));
    assert.ok(!html.includes('PWDHASH') && !html.includes('$2b$10$'), 'záložní hash hesla Toneráčku se nevypíše');

    res = await req.get(`${kontaktObou}?tab=objednavky`);
    assert.equal(res.status, 200);
    html = await res.text();
    assert.ok(html.includes('<th>E-shop</th>'));
    assert.ok(html.includes(`>${ton.name}</span>`) && html.includes(`>${druhy.name}</span>`));

    res = await req.get(await verejna(sql, `/crm/firmy/${firma}?tab=objednavky`));
    assert.equal(res.status, 200);
    html = await res.text();
    assert.ok(html.includes('<th>E-shop</th>'), 'i na detailu firmy');

    res = await req.get(await verejna(sql, `/crm/kontakty/${nic}`));
    assert.equal(res.status, 200);
    html = await res.text();
    assert.ok(html.includes('Kontakt nemá účet ani objednávku v žádném e-shopu.'));
  });
});
