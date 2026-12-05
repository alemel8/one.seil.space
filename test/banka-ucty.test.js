// Přepínač bankovních účtů na stránce Banka proti běžícímu serveru a lokální
// databázi. Dřív stránka ukazovala jen první účet a pohyby eurového nebo
// dolarového účtu z Fio nebyly nikde vidět; ruční transakce šla vždy do prvního.
//
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test test/banka-ucty.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

describe('přepínač účtů na stránce Banka', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql; let sid; let req; let uzivatel;
  let vychozi; let vychoziZalozen = false; let eur; let neaktivni;

  const html = async (adresa) => {
    const res = await req.get(adresa);
    assert.equal(res.status, 200, adresa);
    return res.text();
  };
  const pohyby = (bankAccountId) => sql`
    SELECT message, currency, amount FROM accounting_bank_transactions
    WHERE bank_account_id = ${bankAccountId} AND message LIKE ${`%${r}%`} ORDER BY id`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`bu-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    const prihlaseni = await prihlas(sql, uzivatel.id);
    sid = prihlaseni.sid;
    req = pozadavky(prihlaseni.cookie);

    [vychozi] = await sql`SELECT id FROM accounting_bank_accounts WHERE active = TRUE ORDER BY id LIMIT 1`;
    if (!vychozi) {
      [vychozi] = await sql`INSERT INTO accounting_bank_accounts (name, currency) VALUES (${`Test CZK ${r}`}, 'CZK') RETURNING id`;
      vychoziZalozen = true;
    }
    [eur] = await sql`INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Fio EUR ${r}`}, ${`29${r}/2010`}, 'EUR') RETURNING id`;
    [neaktivni] = await sql`INSERT INTO accounting_bank_accounts (name, currency, active) VALUES (${`Zrušený ${r}`}, 'USD', FALSE) RETURNING id`;
    await sql`INSERT INTO accounting_bank_transactions ${sql([
      { bank_account_id: vychozi.id, type: 'credit', amount: 100, currency: 'CZK', message: `BU-czk-${r}`, transaction_date: '2026-12-05' },
      { bank_account_id: eur.id, type: 'credit', amount: 20, currency: 'EUR', message: `BU-eur-${r}`, transaction_date: '2026-12-05' },
    ])}`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM accounting_bank_transactions WHERE message LIKE ${`%${r}%`}`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ANY(${[eur?.id, neaktivni?.id, vychoziZalozen ? vychozi.id : null].filter(Boolean)})`;
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('bez parametru výchozí účet, se záložkami všech aktivních účtů', async () => {
    const stranka = await html(`/ucetnictvi/banka?q=${r}`);
    assert.ok(stranka.includes(`BU-czk-${r}`));
    assert.ok(!stranka.includes(`BU-eur-${r}`), 'eurový pohyb na korunovém účtu není');
    assert.match(stranka, /<nav class="tabs" aria-label="Bankovní účty">/);
    assert.match(stranka, new RegExp(`<a href="/ucetnictvi/banka\\?ucet=${eur.id}" class="tab">Fio EUR ${r}</a>`));
    assert.ok(!stranka.includes(`Zrušený ${r}`), 'neaktivní účet v přepínači není');
  });

  test('?ucet= ukáže pohyby toho účtu, neznámý nebo neaktivní účet vede na výchozí', async () => {
    const eurova = await html(`/ucetnictvi/banka?ucet=${eur.id}&q=${r}`);
    assert.ok(eurova.includes(`BU-eur-${r}`));
    assert.ok(!eurova.includes(`BU-czk-${r}`));
    assert.match(eurova, new RegExp(`class="tab active" aria-current="page">Fio EUR ${r}<`));
    assert.match(eurova, new RegExp(`<a href="/ucetnictvi/banka\\?ucet=${eur.id}&amp;q=${r}&amp;page=2"|name="ucet" value="${eur.id}"`));

    for (const spatny of [neaktivni.id, 99999999, 'abc']) {
      const stranka = await html(`/ucetnictvi/banka?ucet=${spatny}&q=${r}`);
      assert.ok(stranka.includes(`BU-czk-${r}`), `?ucet=${spatny} → výchozí účet`);
    }
  });

  test('nová transakce jde do otevřeného účtu a v jeho měně, zpět na tentýž účet', async () => {
    const res = await req.post('/ucetnictvi/banka/vytvorit', {
      bank_account_id: String(eur.id), description: `BU-nova-${r}`, type: 'credit', amount: '15.5',
      date: '2026-12-05', redirect_to: `/ucetnictvi/banka?ucet=${eur.id}`,
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `/ucetnictvi/banka?ucet=${eur.id}`);
    const naEur = await pohyby(eur.id);
    assert.deepEqual(naEur.map(p => [p.message, p.currency, Number(p.amount)]), [
      [`BU-eur-${r}`, 'EUR', 20], [`BU-nova-${r}`, 'EUR', 15.5],
    ]);
  });

  test('neaktivní nebo cizí účet ve formuláři zapíše do výchozího', async () => {
    await req.post('/ucetnictvi/banka/vytvorit', {
      bank_account_id: String(neaktivni.id), description: `BU-neaktivni-${r}`, type: 'debit', amount: '5', currency: 'CZK', date: '2026-12-05',
    });
    const naVychozim = await pohyby(vychozi.id);
    assert.ok(naVychozim.some(p => p.message === `BU-neaktivni-${r}`));
    assert.equal((await pohyby(neaktivni.id)).length, 0);
  });
});
