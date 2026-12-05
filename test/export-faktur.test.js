// Exporty vydaných a přijatých faktur do CSV: text (číslo, klient nebo
// dodavatel, IČO, měna, stav, interní číslo), který začíná znakem vzorce,
// dostane apostrof (bezVzorce ze src/csv.js); částky a data ne, záporná částka
// zůstane číslem. Řádky bez znaku vzorce mají týž tvar jako před 5. 12. 2026.
//
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test --test-concurrency=1 test/export-faktur.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

const VZOREC = '=HYPERLINK("http://example.invalid";"x")';
const VZOREC_V_CSV = '"\'=HYPERLINK(""http://example.invalid"";""x"")"';

describe('exporty faktur do CSV', { skip: PRESKOCIT }, () => {
  const r = Math.random().toString(36).slice(2, 9);
  let sql; let req; let uzivatel; let sid;
  const faktury = [];

  const vloz = async (k, data) => {
    const id = `EF-${r}-${k}`;
    await sql`INSERT INTO accounting_invoices ${sql({ id, ...data })}`;
    faktury.push(id);
  };
  /** Hlavička a řádky tohoto testu (podle r) jako surový text; BOM zvlášť, fetch.text() by ho zahodil. */
  const stahni = async (adresa) => {
    const res = await req.get(adresa);
    const bajty = new Uint8Array(await res.arrayBuffer());
    const bom = bajty[0] === 0xEF && bajty[1] === 0xBB && bajty[2] === 0xBF;
    const radky = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bom ? bajty.subarray(3) : bajty).split('\n');
    return { res, bom, hlavicka: radky[0], nase: radky.filter(x => x.includes(r)) };
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin)
      VALUES (${`ef-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    const prihlaseni = await prihlas(sql, uzivatel.id);
    sid = prihlaseni.sid;
    req = pozadavky(prihlaseni.cookie);

    // Stav ani splatnost nedávají faktury do hlídání splatnosti (bere jen „Nezaplacena“).
    await vloz('V1', {
      type: 'issued', number: `EF${r}-1`, client_name: 'Firma "Uvozovky" s.r.o.', client_ico: '12345678',
      issue_date: '2026-03-03', paid_date: '2026-03-10', taxable_date: '2026-03-01',
      amount: 1000, vat_amount: 210, total_amount: 1210, currency: 'CZK', status: 'Zaplacena',
    });
    await vloz('V2', {
      type: 'issued', number: `-EF${r}-2`, client_name: VZOREC, client_ico: '+12345678',
      issue_date: '2026-03-02', amount: -100, vat_amount: -21, total_amount: -121, currency: '@CZK', status: '+Zaplacena',
    });
    // Interní číslo přijaté faktury od roku 2026 doplní trigger; prázdné jde jen u staršího dokladu.
    await vloz('P1', {
      type: 'received', number: `=P${r}-1`, supplier: '@Dodavatel', supplier_ico: '-123',
      issue_date: '2026-03-03', due_date: '2026-04-01', amount: 500, vat_amount: 105, total_amount: 605,
      currency: '-EUR', status: '=Zaplacena', internal_number: `+PF${r}`,
    });
    await vloz('P2', {
      type: 'received', number: `P${r}-2`, supplier: 'Dodavatel "U Lípy" s.r.o.', supplier_ico: null,
      issue_date: '2025-03-02', paid_date: '2025-03-05', amount: -50, vat_amount: -10.5, total_amount: -60.5,
      currency: 'EUR', status: 'Zaplacena',
    });
  });

  after(async () => {
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury})`;
    if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
    if (uzivatel) await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('vydané: apostrof jen před textem se znakem vzorce, částky a data beze změny', async () => {
    const { res, bom, hlavicka, nase } = await stahni('/ucetnictvi/vydane-faktury/export.csv');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="vydane-faktury.csv"');
    assert.ok(bom, 'BOM kvůli Excelu');
    assert.equal(hlavicka, 'Číslo;Klient;IČO;Vystavení;Splatnost;Zaplaceno;Základ;DPH;Celkem;Měna;Stav;DUZP');
    assert.deepEqual(nase, [
      `"EF${r}-1";"Firma ""Uvozovky"" s.r.o.";"12345678";"2026-03-03";"";"2026-03-10";"1000,00";"210,00";"1210,00";"CZK";"Zaplacena";"2026-03-01"`,
      `"'-EF${r}-2";${VZOREC_V_CSV};"'+12345678";"2026-03-02";"";"";"-100,00";"-21,00";"-121,00";"'@CZK";"'+Zaplacena";"2026-03-02"`,
    ]);
  });

  test('přijaté: apostrof i u dodavatele, interního čísla, měny a stavu; záporná částka zůstane číslem', async () => {
    const { res, bom, hlavicka, nase } = await stahni('/ucetnictvi/prijate-faktury/export.csv');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="prijate-faktury.csv"');
    assert.ok(bom, 'BOM kvůli Excelu');
    assert.equal(hlavicka, 'Číslo;Dodavatel;IČO;Přijato;Splatnost;Zaplaceno;Základ;DPH;Celkem;Měna;Stav;Interní číslo');
    assert.deepEqual(nase, [
      `"'=P${r}-1";"'@Dodavatel";"'-123";"2026-03-03";"2026-04-01";"";"500,00";"105,00";"605,00";"'-EUR";"'=Zaplacena";"'+PF${r}"`,
      `"P${r}-2";"Dodavatel ""U Lípy"" s.r.o.";"";"2025-03-02";"";"2025-03-05";"-50,00";"-10,50";"-60,50";"EUR";"Zaplacena";""`,
    ]);
  });
});
