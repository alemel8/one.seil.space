// Smazání přijaté faktury: vždy s potvrzením, i z POHODY, jen bez spárované platby.
// Jede proti běžícímu serveru a lokální databázi, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/smazani-prijate-faktury.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { writeFile, mkdir, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';

const r = crypto.randomBytes(4).toString('hex');
const SEZNAM = '/ucetnictvi/prijate-faktury';
const MEDIA = path.join(path.dirname(fileURLToPath(import.meta.url)), '../data/media');

describe('smazání přijaté faktury', { skip: PRESKOCIT }, () => {
  let sql, req, adminId, ucet;
  const uklid = { sids: [], faktury: [], banka: [], soubory: [], disk: [] };
  let citac = 0;

  const faktura = async (over = {}) => {
    const id = `TEST-SP-${r}-${++citac}`;
    await sql`
      INSERT INTO accounting_invoices ${sql({ id, type: 'received', number: `SP-${r}-${citac}`, supplier: `Dodavatel ${r}`, issue_date: '2025-06-01', total_amount: 121, ...over })}`;
    uklid.faktury.push(id);
    return id;
  };
  const soubor = async () => {
    const nazev = `test-sp-${r}-${++citac}.pdf`;
    await mkdir(MEDIA, { recursive: true });
    await writeFile(path.join(MEDIA, nazev), '%PDF-1.4 test');
    uklid.soubory.push(nazev);
    return nazev;
  };
  const existuje = async (id) => (await sql`SELECT 1 FROM accounting_invoices WHERE id = ${id}`).length === 1;
  const smaz = (id) => req.post(`${SEZNAM}/${id}/smazat`);
  // Detail má v adrese veřejné ID, GET se starým id jen přesměruje (src/verejne-adresy.js).
  const detail = async (id) => (await req.get(await verejna(sql, `${SEZNAM}/${id}`))).text();

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    [{ id: adminId }] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_active, is_admin)
      VALUES (${`sp-${r}@example.invalid`}, 'x', 'Test', 'Mazání', TRUE, TRUE) RETURNING id`;
    const s = await prihlas(sql, adminId);
    uklid.sids.push(s.sid);
    req = pozadavky(s.cookie);
    [ucet] = await sql`INSERT INTO accounting_bank_accounts (name) VALUES (${`Sp ${r}`}) RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    if (uklid.banka.length) await sql`DELETE FROM accounting_bank_transactions WHERE id = ANY(${uklid.banka})`;
    if (ucet) await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucet.id}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.faktury})`;
    if (uklid.disk.length) await sql`DELETE FROM gdrive_soubory WHERE file_id = ANY(${uklid.disk})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (adminId) await sql`DELETE FROM users WHERE id = ${adminId}`;
    await sql.end();
    for (const nazev of uklid.soubory) await unlink(path.join(MEDIA, nazev)).catch(() => {});
  });

  test('faktura mimo POHODU zmizí i s položkami a přílohou, tlačítko se ptá a seznam to řekne', async () => {
    const priloha = await soubor();
    const id = await faktura({ attachment_path: priloha, attachment_mime: 'application/pdf' });
    await sql`INSERT INTO accounting_invoice_items (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total) VALUES (${id}, 'P', 1, 'ks', 100, 21, 100, 21, 121)`;

    const html = await detail(id);
    assert.ok(html.includes(`action="${await verejna(sql, `${SEZNAM}/${id}/smazat`)}"`));
    // Každý formulář smazání se nejdřív zeptá, i ten v hlavičce.
    const formulare = html.match(/<form[^>]*\/smazat"[^>]*>/g) || [];
    assert.equal(formulare.length, 2);
    for (const f of formulare) {
      assert.ok(!f.includes('confirm('), f); // ptá se okno One SEIL podle data-potvrdit
      assert.ok(f.includes(`data-potvrdit="Opravdu smazat přijatou fakturu SP-${r}-`), f);
      assert.ok(f.includes('Smaže se i příloha.'), f);
    }

    const res = await smaz(id);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${SEZNAM}?smazano=1`);
    assert.equal(await existuje(id), false);
    assert.equal((await sql`SELECT 1 FROM accounting_invoice_items WHERE invoice_id = ${id}`).length, 0);
    assert.equal(existsSync(path.join(MEDIA, priloha)), false);
    assert.ok((await (await req.get(res.headers.get('location'))).text()).includes('Faktura byla smazána.'));
  });

  test('soubor, na který ukazuje i jiný záznam, zůstane', async () => {
    const priloha = await soubor();
    const a = await faktura({ attachment_path: priloha });
    await faktura({ attachment_path: priloha });
    assert.equal((await smaz(a)).headers.get('location'), `${SEZNAM}?smazano=1`);
    assert.equal(existsSync(path.join(MEDIA, priloha)), true);
  });

  const zPohody = [
    ['V POHODĚ', { pohoda_v_evidenci: true }],
    ['Odesláno do POHODY', { pohoda_exported_at: new Date() }],
  ];
  for (const [nazev, over] of zPohody) {
    test(`${nazev}: smaže se, okno upozorní, že v POHODĚ zůstane`, async () => {
      const id = await faktura(over);
      const html = await detail(id);
      assert.ok(!html.includes('Smazat nejde'));
      const formulare = html.match(/<form[^>]*\/smazat"[^>]*>/g) || [];
      assert.equal(formulare.length, 2);
      for (const f of formulare) assert.ok(f.includes('Faktura zůstane v POHODĚ, tam ji smažte ručně.'), f);
      assert.equal((await smaz(id)).headers.get('location'), `${SEZNAM}?smazano=1`);
      assert.equal(await existuje(id), false);
    });
  }

  test('faktura mimo POHODU na POHODU v okně neupozorňuje', async () => {
    const id = await faktura();
    assert.ok(!(await detail(id)).includes('zůstane v POHODĚ'));
  });

  test('spárovaná platba fakturu drží, z obou stran párování', async () => {
    const a = await faktura();
    const [tx] = await sql`INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, transaction_date, matched_invoice_id) VALUES (${ucet.id}, 'debit', 121, CURRENT_DATE, ${a}) RETURNING id`;
    uklid.banka.push(tx.id);
    const html = await detail(a);
    assert.ok(!html.includes(await verejna(sql, `${SEZNAM}/${a}/smazat`)));
    assert.ok(html.includes('Smazat nejde. Doklad je spárovaný s platbou v bance.'));
    const res = await smaz(a);
    assert.equal(res.headers.get('location'), await verejna(sql, `${SEZNAM}/${a}?smazatError=banka`));
    assert.equal(await existuje(a), true);
    assert.ok((await (await req.get(res.headers.get('location'))).text()).includes('Faktura se nesmazala'));

    const b = await faktura({ bank_transaction_id: tx.id });
    assert.equal((await smaz(b)).headers.get('location'), await verejna(sql, `${SEZNAM}/${b}?smazatError=banka`));
    assert.equal(await existuje(b), true);
  });

  test('vydaná faktura tudy nejde, neznámá dá 404', async () => {
    const vydana = await faktura({ type: 'issued', client_name: `Klient ${r}` });
    assert.equal((await smaz(vydana)).status, 404);
    assert.equal(await existuje(vydana), true);
    assert.equal((await smaz('neexistuje')).status, 404);
  });

  test('poslední interní číslo PF se vrátí, starší ne', async () => {
    // Rok 2097: čítač interní řady pro něj jinde nikdo nepoužívá.
    await sql`DELETE FROM interni_rady WHERE druh = 'PF' AND rok = 97`;
    const posledni = async () => (await sql`SELECT posledni FROM interni_rady WHERE druh = 'PF' AND rok = 97`)[0]?.posledni;
    const prvni = await faktura({ issue_date: '2097-03-01' });
    const druha = await faktura({ issue_date: '2097-03-02' });
    const cislo = async (id) => (await sql`SELECT internal_number FROM accounting_invoices WHERE id = ${id}`)[0].internal_number;
    assert.equal(await cislo(prvni), 'PF97-0001');
    assert.equal(await cislo(druha), 'PF97-0002');

    await smaz(prvni);
    assert.equal(await posledni(), 2, 'starší číslo se nevrací, další by kolidovalo');
    await smaz(druha);
    assert.equal(await posledni(), 1);
    const treti = await faktura({ issue_date: '2097-03-03' });
    assert.equal(await cislo(treti), 'PF97-0002');
    await sql`DELETE FROM interni_rady WHERE druh = 'PF' AND rok = 97`;
  });

  test('soubor z Disku zůstane zapsaný jako načtený, automatika fakturu znovu nezaloží', async () => {
    const fileId = `test-sp-${r}`;
    uklid.disk.push(fileId);
    const id = await faktura({ gdrive_file_id: fileId, source: 'gdrive' });
    await sql`INSERT INTO gdrive_soubory (file_id, nazev, stav, invoice_id) VALUES (${fileId}, 'a.pdf', 'naimportovano', ${id})`;
    assert.ok((await detail(id)).includes('Soubor na Google Disku zůstane'));
    await smaz(id);
    const [zaznam] = await sql`SELECT stav, invoice_id FROM gdrive_soubory WHERE file_id = ${fileId}`;
    // Automatika bere jen cekajici a chyba, takže smazanou fakturu sama nezaloží.
    assert.deepEqual({ ...zaznam }, { stav: 'naimportovano', invoice_id: null });
  });
});
