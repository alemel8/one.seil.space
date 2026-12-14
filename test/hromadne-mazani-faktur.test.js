// Hromadné mazání faktur ze seznamu: jen s podprávem jednatele, vždy s potvrzením,
// stejné překážky jako na detailu. Jede proti běžícímu serveru a lokální databázi.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/hromadne-mazani-faktur.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { rokVPraze } from '../src/series-format.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { idZAdresy } from './pomocnici/verejne.js';

const r = crypto.randomBytes(4).toString('hex');
const VYDANE = '/ucetnictvi/vydane-faktury';
const PRIJATE = '/ucetnictvi/prijate-faktury';
const PRAVA = ['ucetnictvi.vydane-faktury-mazani', 'ucetnictvi.prijate-faktury-mazani'];

describe('hromadné mazání faktur', { skip: PRESKOCIT }, () => {
  let sql, jednatel, spravce, clen, rada, ucet;
  const uklid = { sids: [], users: [], faktury: [], banka: [] };
  let citac = 0;

  const uzivatel = async (pripona, admin, prava) => {
    const [{ id }] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_active, is_admin)
      VALUES (${`hm-${pripona}-${r}@example.invalid`}, 'x', 'Test', ${pripona}, TRUE, ${admin}) RETURNING id`;
    uklid.users.push(id);
    for (const klic of prava) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${id}, ${klic}, TRUE)`;
    const s = await prihlas(sql, id);
    uklid.sids.push(s.sid);
    return pozadavky(s.cookie);
  };
  // Formulář posílá ids opakovaně, URLSearchParams z objektu by pole slepil čárkou.
  const smazVybrane = (req, seznam, ids, navrat) => req.post(`${seznam}/smazat-vybrane`,
    [...ids.map(id => ['ids', id]), ...(navrat === undefined ? [] : [['navrat', navrat]])]);
  const faktura = async (over = {}) => {
    const id = `TEST-HM-${r}-${++citac}`;
    await sql`
      INSERT INTO accounting_invoices ${sql({ id, type: 'issued', number: `HM-${r}-${citac}`, client_name: `Klient ${r}`, supplier: `Dodavatel ${r}`, issue_date: '2025-06-01', total_amount: 121, ...over })}`;
    uklid.faktury.push(id);
    return id;
  };
  const existuje = async (id) => (await sql`SELECT 1 FROM accounting_invoices WHERE id = ${id}`).length === 1;
  const citacRady = async () => (await sql`SELECT current_number FROM invoice_number_series WHERE id = ${rada.id}`)[0].current_number;
  const zRady = async () => {
    const res = await jednatel.post(`${VYDANE}/vytvorit`, { client_name: `Klient ${r}`, series_id: String(rada.id), item_name: 'S', item_qty: '1', item_unit: 'ks', item_price: '100', item_vat: '21' });
    // Přesměrování míří na detail s veřejným ID (src/verejne-adresy.js).
    const id = await idZAdresy(sql, res.headers.get('location'));
    uklid.faktury.push(id);
    return id;
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    jednatel = await uzivatel('jednatel', true, PRAVA);
    spravce = await uzivatel('spravce', true, []);
    clen = await uzivatel('clen', false, PRAVA);
    [rada] = await sql`
      INSERT INTO invoice_number_series (name, prefix, format, current_number, start_number, padding, entity_type, active, rok_citace)
      VALUES (${`Hromadně ${r}`}, '', ${`hm${r}-YYNNNN`}, 0, 1, 4, 'faktura', TRUE, ${rokVPraze()}) RETURNING *`;
    [ucet] = await sql`INSERT INTO accounting_bank_accounts (name) VALUES (${`Hm ${r}`}) RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    if (uklid.banka.length) await sql`DELETE FROM accounting_bank_transactions WHERE id = ANY(${uklid.banka})`;
    if (ucet) await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucet.id}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.faktury})`;
    if (rada) await sql`DELETE FROM invoice_number_series WHERE id = ${rada.id}`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
      await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    }
    await sql.end();
  });

  test('tlačítko a potvrzení vidí jen jednatel, ostatním server odpoví 403 a nic nesmaže', async () => {
    for (const seznam of [VYDANE, PRIJATE]) {
      const html = await (await jednatel.get(seznam)).text();
      const form = html.match(/<form id="bulkSmazatForm"[^>]*>/)?.[0] || '';
      assert.ok(form.includes(`action="${seznam}/smazat-vybrane"`), seznam);
      // Ptá se okno One SEIL (public/js/potvrzeni.js); otázku podle výběru obnovuje bulkUpdate().
      assert.match(form, /data-potvrdit="Opravdu smazat vybrané [^"]+"/, 'vždy se zeptá');
      assert.ok(!form.includes('confirm('));
      assert.ok(html.includes(`name="navrat" value="${seznam}"`));
      assert.ok(html.includes('function bulkOtazkaSmazani()'));
      assert.ok(html.includes("setAttribute('data-potvrdit', bulkOtazkaSmazani())"));
      for (const jiny of [spravce, clen]) assert.ok(!(await (await jiny.get(seznam)).text()).includes('smazat-vybrane'), seznam);
    }
    const vydana = await faktura();
    const prijata = await faktura({ type: 'received' });
    for (const jiny of [spravce, clen]) {
      assert.equal((await smazVybrane(jiny, VYDANE, [vydana])).status, 403);
      assert.equal((await smazVybrane(jiny, PRIJATE, [prijata])).status, 403);
    }
    assert.equal(await existuje(vydana), true);
    assert.equal(await existuje(prijata), true);
  });

  test('vydané: smaže, co jde, od nejvyššího čísla vrátí čísla řady a vrátí se na stejnou stránku', async () => {
    const start = await citacRady();
    const [a, b, c] = [await zRady(), await zRady(), await zRady()];
    const sPlatbou = await faktura();
    const [tx] = await sql`INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, transaction_date, matched_invoice_id) VALUES (${ucet.id}, 'credit', 121, CURRENT_DATE, ${sPlatbou}) RETURNING id`;
    uklid.banka.push(tx.id);
    const prijata = await faktura({ type: 'received' });

    const res = await smazVybrane(jednatel, VYDANE, [b, sPlatbou, a, c, prijata, b], `${VYDANE}?q=${r}&page=2&smazano=9`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${VYDANE}?q=${r}&page=2&smazano=3&nesmazano=1`);
    for (const id of [a, b, c]) assert.equal(await existuje(id), false);
    assert.equal(await existuje(sPlatbou), true, 'spárovaná platba drží');
    assert.equal(await existuje(prijata), true, 'přijatá faktura se ze seznamu vydaných nemaže');
    assert.equal(await citacRady(), start, 'všechna tři čísla se vrátila');

    const html = await (await jednatel.get(res.headers.get('location'))).text();
    assert.ok(html.includes('Smazáno: 3 doklady.'));
    assert.ok(html.includes('Nesmazáno: 1 doklad.'));
  });

  test('přijaté: smaže i fakturu z POHODY, nesmaže spárovanou; cizí návrat nepustí ven', async () => {
    const z = await faktura({ type: 'received', pohoda_v_evidenci: true });
    const y = await faktura({ type: 'received' });
    const sPlatbou = await faktura({ type: 'received' });
    const [tx] = await sql`INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, transaction_date, matched_invoice_id) VALUES (${ucet.id}, 'debit', 121, CURRENT_DATE, ${sPlatbou}) RETURNING id`;
    uklid.banka.push(tx.id);

    const res = await smazVybrane(jednatel, PRIJATE, [z, y, sPlatbou, 'neexistuje'], '//cizi.example/x');
    assert.equal(res.headers.get('location'), `${PRIJATE}?smazano=2&nesmazano=1`);
    assert.equal(await existuje(z), false);
    assert.equal(await existuje(y), false);
    assert.equal(await existuje(sPlatbou), true);
    const html = await (await jednatel.get(res.headers.get('location'))).text();
    assert.ok(html.includes('Smazáno: 2 faktury.'));
    assert.ok(html.includes('Nesmazáno: 1 faktura.'));

    const jedna = await faktura({ type: 'received' });
    const res2 = await smazVybrane(jednatel, PRIJATE, [jedna]);
    assert.equal(res2.headers.get('location'), `${PRIJATE}?smazano=1`);
    assert.ok((await (await jednatel.get(res2.headers.get('location'))).text()).includes('Faktura byla smazána.'));
  });

  test('prázdný výběr nic nedělá', async () => {
    const res = await smazVybrane(jednatel, VYDANE, [], `${VYDANE}?typ=vydane`);
    assert.equal(res.headers.get('location'), `${VYDANE}?typ=vydane`);
  });
});
