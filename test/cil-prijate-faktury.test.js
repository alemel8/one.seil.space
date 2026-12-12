// Cíl přijaté faktury (src/cil-prijate-faktury.js): nová faktura dostane
// e-shop podle dodavatele. VLNA - HEP → Dílna Vlněnka, zboží od TOP
// Distribution → Toneráček, jejich leasing auta a všechno ostatní SEIL.
// Ruční výběr ve formuláři pravidlo přebije.
//
// Čistá část běží bez databáze. Serverová proti běžícímu serveru a lokální
// databázi:
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/cil-prijate-faktury.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas } from './pomocnici/server.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { PRAVIDLA_CILE, pravidloCile, popisPravidel } from '../src/cil-prijate-faktury.js';

const TOP = '01546449';
const VLNA = '18383254';

// ── Bez databáze ────────────────────────────────────────────────

test('pravidla: VLNA - HEP Dílně, zboží TOP Distribution Toneráčku, ostatní SEIL', () => {
  assert.equal(pravidloCile({ ico: VLNA, dodavatel: 'VLNA - HEP s.r.o.' })?.eshop, 'dilnavlnenka');
  assert.equal(pravidloCile({ ico: TOP, text: 'Kazety alternativní pro HP: 655 BK CZ109AE' })?.eshop, 'toneracek');
  assert.equal(pravidloCile({ ico: TOP, text: 'zboží' })?.eshop, 'toneracek');
  assert.equal(pravidloCile({ ico: TOP, text: '' })?.eshop, 'toneracek', 'bez předmětu plnění je to zboží');
  assert.equal(pravidloCile({ ico: '28115694', dodavatel: 'WEDOS, a.s.' }), null);
  assert.equal(pravidloCile({}), null);
});

test('pravidla: leasing auta od TOP Distribution zůstává SEILu', () => {
  for (const text of [
    'Operativní leasing osobního vozidla Audi Q7, VIN WAUZZZ4M1MD034801, SPZ',
    'operativní leasing Audi Q7 10/26',
    'OPERATIVNÍ LEASING',
    'Pronájem vozidla',
  ]) assert.equal(pravidloCile({ ico: TOP, text }), null, text);
});

test('pravidla: IČO v jiném zápisu, DIČ a název jen bez IČO', () => {
  assert.equal(pravidloCile({ ico: ' 015 46 449 ' })?.eshop, 'toneracek', 'mezery');
  assert.equal(pravidloCile({ ico: '1546449' })?.eshop, 'toneracek', 'bez úvodní nuly');
  assert.equal(pravidloCile({ dic: 'CZ18383254' })?.eshop, 'dilnavlnenka', 'jen DIČ');
  assert.equal(pravidloCile({ ico: '', dodavatel: 'Vlna-Hep s.r.o.' })?.eshop, 'dilnavlnenka', 'název bez IČO');
  assert.equal(pravidloCile({ dodavatel: 'TOP DISTRIBUTION s.r.o.', text: 'toner' })?.eshop, 'toneracek');
  assert.equal(pravidloCile({ ico: '28115694', dodavatel: 'TOP Distribution s.r.o.' }), null, 'jiné platné IČO, název nerozhoduje');
});

test('pravidla: popis pro nápovědu formuláře s názvy e-shopů', () => {
  const popis = popisPravidel([{ slug: 'toneracek', name: 'Toneráček.cz' }, { slug: 'dilnavlnenka', name: 'DílnaVlněnka.cz' }]);
  assert.equal(popis.length, PRAVIDLA_CILE.length);
  assert.deepEqual(popis.find(p => p.eshop === 'DílnaVlněnka.cz')?.dodavatel, 'VLNA - HEP s.r.o.');
  assert.match(popis.find(p => p.eshop === 'Toneráček.cz')?.poznamka, /leasing/);
  assert.equal(popisPravidel([]).find(p => p.dodavatel.startsWith('VLNA'))?.eshop, 'dilnavlnenka', 'bez e-shopu v systému slug');
});

// ── Proti serveru ───────────────────────────────────────────────

describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [], faktury: [] };
  let sql, spravce, jenDilna, jenToneracek, toneracek, dilna, podprojekt;
  const firmaProjektu = `tst-cil-pf-${r}`;

  async function uzivatel(prefix, { admin = false, eshopy = null } = {}) {
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`${prefix}-${r}@example.invalid`}, 'x', 'Test', ${prefix}, ${admin}, TRUE, ${eshopy !== null}) RETURNING id`;
    uklid.users.push(u.id);
    await dejPodprojekty(sql, u.id, (eshopy ?? []).map((s) => podprojekt.get(s)));
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { id: u.id, cookie };
  }

  async function eshop(slug, name) {
    const [s] = await sql`SELECT id FROM shops WHERE slug = ${slug}`;
    if (s) return s.id;
    const [n] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${slug}, ${name}, 'https://example.invalid', TRUE) RETURNING id`;
    uklid.shops.push(n.id);
    return n.id;
  }

  const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
  async function nova(kdo, pole) {
    const fd = new FormData();
    const vse = { number: `CIL-${crypto.randomBytes(4).toString('hex')}`, issue_date: '2026-12-12', amount: '100', ...pole };
    for (const [k, v] of Object.entries(vse)) fd.append(k, v);
    const res = await fetch(BASE + '/ucetnictvi/prijate-faktury/vytvorit', { method: 'POST', headers: { cookie: kdo.cookie }, body: fd });
    const data = await res.json();
    if (data.id) uklid.faktury.push(data.id);
    const [f] = data.id ? await sql`SELECT shop_id FROM accounting_invoices WHERE id = ${data.id}` : [];
    return { status: res.status, shop: f?.shop_id ?? null };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    toneracek = await eshop('toneracek', 'Toneráček.cz');
    dilna = await eshop('dilnavlnenka', 'DílnaVlněnka.cz');
    ({ podprojekt } = await projektSEshopy(sql, { firmaId: firmaProjektu, nazev: `Projekt cíle ${r}`, eshopy: [toneracek, dilna] }));
    spravce = await uzivatel('cil-spravce', { admin: true });
    jenDilna = await uzivatel('cil-dilna', { eshopy: [dilna] });
    jenToneracek = await uzivatel('cil-toner', { eshopy: [toneracek] });
  });

  after(async () => {
    if (!sql) return;
    if (uklid.faktury.length) await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.faktury})`;
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql`DELETE FROM crm_companies WHERE id = ${firmaProjektu}`;
    if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
  });

  test('volba Podle dodavatele (i bez pole) dá cíl podle pravidel', async () => {
    assert.deepEqual(await nova(spravce, { supplier: 'TOP Distribution s.r.o.', supplier_ico: TOP, notes: 'Kazety alternativní pro HP' }),
      { status: 201, shop: toneracek }, 'bez pole shop_id');
    assert.deepEqual(await nova(spravce, { supplier: 'VLNA - HEP s.r.o.', supplier_ico: VLNA, shop_id: 'auto' }),
      { status: 201, shop: dilna });
    assert.deepEqual(await nova(spravce, { supplier: 'TOP Distribution s.r.o.', supplier_ico: TOP, shop_id: 'auto', notes: 'operativní leasing Audi Q7 12/26' }),
      { status: 201, shop: null }, 'leasing auta SEIL');
    assert.deepEqual(await nova(spravce, { supplier: `Jiný dodavatel ${r}`, supplier_ico: '27082440', shop_id: 'auto' }),
      { status: 201, shop: null }, 'ostatní SEIL');
  });

  test('ruční výběr pravidlo přebije', async () => {
    assert.deepEqual(await nova(spravce, { supplier: 'TOP Distribution s.r.o.', supplier_ico: TOP, shop_id: '' }),
      { status: 201, shop: null }, 'výslovně SEIL');
    assert.deepEqual(await nova(spravce, { supplier: 'TOP Distribution s.r.o.', supplier_ico: TOP, shop_id: String(dilna) }),
      { status: 201, shop: dilna }, 'jiný e-shop');
  });

  test('omezený na e-shop: pravidlo v jeho rozsahu platí, mimo něj dostane faktura jeho e-shop', async () => {
    assert.deepEqual(await nova(jenToneracek, { supplier: 'TOP Distribution s.r.o.', supplier_ico: TOP }), { status: 201, shop: toneracek });
    assert.deepEqual(await nova(jenDilna, { supplier: 'TOP Distribution s.r.o.', supplier_ico: TOP }), { status: 201, shop: dilna });
    assert.deepEqual(await nova(jenDilna, { supplier: 'TOP Distribution s.r.o.', supplier_ico: TOP, shop_id: String(toneracek) }),
      { status: 400, shop: null }, 'cizí e-shop výslovně ne');
  });

  test('formulář: výchozí volba Podle dodavatele s pravidly, omezený ji nemá', async () => {
    const stranka = async (kdo) => (await fetch(BASE + '/ucetnictvi/prijate-faktury', { headers: { cookie: kdo.cookie } })).text();
    const html = await stranka(spravce);
    assert.match(html, /<option value="auto" selected>Podle dodavatele<\/option>/);
    assert.match(html, /VLNA - HEP s\.r\.o\. → /);
    assert.match(html, /leasing auta zůstává SEILu/);
    assert.doesNotMatch(await stranka(jenDilna), /Podle dodavatele/);
  });
});
