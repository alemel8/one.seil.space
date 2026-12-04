// Párování dřívějších vydaných faktur k firmě podle IČO (src/parovani-faktur.js)
// proti serveru a lokální databázi: po založení firmy (POST /crm/firmy/vytvorit),
// po uložení firmy s IČO (POST /crm/firmy/:id) a hláška na detailu.
//
// Založení firmy s IČO se ptá ARES, proto test pouští napodobeninu, která na
// všechno odpoví „v ARES není“ (firma se založí z vyplněného názvu). Server ji
// musí mít v ARES_URL; bez TEST_ARES_PORT se test přeskočí, na skutečný ARES se
// z testů nechodí.
//
//   ARES_URL=http://127.0.0.1:3997 PORT=3999 DATABASE_URL=… SESSION_SECRET=… node src/server.js
//   TEST_ARES_PORT=3997 DATABASE_URL=… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/crm-parovani-faktur.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';

const PORT_ARES = Number(process.env.TEST_ARES_PORT) || 0;
const PRESKOCIT_ARES = PRESKOCIT || (!PORT_ARES && 'bez TEST_ARES_PORT (napodobenina ARES, server s ARES_URL) se test přeskakuje');

/** Náhodné IČO s platnou kontrolní číslicí – testy se nepotkají s daty předchozích běhů. */
function nahodneIco() {
  const zaklad = String(crypto.randomInt(1_000_000, 10_000_000));
  const soucet = [...zaklad].reduce((s, c, i) => s + Number(c) * (8 - i), 0);
  return zaklad + ((11 - (soucet % 11)) % 10);
}

describe('Párování vydaných faktur k firmě podle IČO', { skip: PRESKOCIT_ARES }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const prefix = `TEST-PAR-${r}-`;
  let mock, sql, api, userId, sid;

  /** Vydaná (nebo přijatá) faktura bez firmy, pokud se neřekne jinak. */
  const faktura = async (kod, { ico, type = 'issued', firma = null, castka = 1000 }) => {
    await sql`INSERT INTO accounting_invoices (id, type, number, client_name, client_ico, crm_company_id, issue_date, total_amount)
      VALUES (${prefix + kod}, ${type}, ${`${r}${kod}`}, ${`Odběratel ${kod}`}, ${ico}, ${firma}, CURRENT_DATE, ${castka})`;
  };
  const firmaFaktury = async (kod) => (await sql`SELECT crm_company_id FROM accounting_invoices WHERE id = ${prefix + kod}`)[0].crm_company_id;
  const idZPresmerovani = (res) => res.headers.get('location').match(/^\/crm\/firmy\/([^?]+)\?/)?.[1];

  before(async () => {
    mock = http.createServer((req, res) => {
      req.resume();
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kod: 'NENALEZENO' }));
    });
    await new Promise((res, rej) => mock.listen(PORT_ARES, '127.0.0.1', res).on('error', rej));

    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`parovani-${r}@example.invalid`}, 'x', 'Test', 'Párování', TRUE) RETURNING id`;
    userId = u.id;
    const prihlaseni = await prihlas(sql, userId);
    sid = prihlaseni.sid;
    api = pozadavky(prihlaseni.cookie);
  });

  after(async () => {
    if (sql) {
      await sql`DELETE FROM accounting_invoices WHERE id LIKE ${prefix + '%'}`;
      await sql`DELETE FROM crm_companies WHERE created_by = ${userId} OR modified_by = ${userId}`;
      if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
      if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
      await sql.end();
    }
    await new Promise(res => (mock ? mock.close(res) : res()));
  });

  test('založení firmy přiřadí jen nespárované vydané doklady se stejným IČO', async () => {
    const ico = nahodneIco();
    const jine = nahodneIco();
    const cizi = `par${r}cizi`;
    await sql`INSERT INTO crm_companies (id, name, ico, created_by) VALUES (${cizi}, ${`Cizí firma ${r}`}, ${jine}, ${userId})`;

    await faktura('a', { ico });                               // spáruje se
    await faktura('b', { ico: `CZ ${ico}` });                  // IČO jako DIČ s mezerou: tentýž klíč
    await faktura('c', { ico, castka: -1000 });                // dobropis taky
    await faktura('d', { ico, firma: cizi });                  // už má firmu: nepřepisovat
    await faktura('e', { ico, type: 'received' });             // přijatá faktura: ne
    await faktura('f', { ico: jine });                         // jiné IČO: ne

    const res = await api.post('/crm/firmy/vytvorit', { ico, name: `Nová firma ${r}` });
    assert.equal(res.status, 302);
    const id = idZPresmerovani(res);
    assert.equal(res.headers.get('location'), `/crm/firmy/${id}?saved=1&sparovano=3`);

    assert.equal(await firmaFaktury('a'), id);
    assert.equal(await firmaFaktury('b'), id);
    assert.equal(await firmaFaktury('c'), id);
    assert.equal(await firmaFaktury('d'), cizi, 'doklad jiné firmy zůstal');
    assert.equal(await firmaFaktury('e'), null, 'přijatá faktura se nepáruje');
    assert.equal(await firmaFaktury('f'), null, 'jiné IČO se nepáruje');

    const html = await (await api.get(res.headers.get('location'))).text();
    assert.match(html, /✓ Uloženo\. K firmě se přiřadily dřívější vydané faktury se stejným IČO: 3/);
    assert.match(html, new RegExp(`href="/crm/firmy/${id}\\?tab=faktury"`));
  });

  test('firma bez IČO nic nepáruje; doplněné IČO při uložení ano, podruhé už nic', async () => {
    const ico = nahodneIco();
    await faktura('g', { ico });

    let res = await api.post('/crm/firmy/vytvorit', { name: `Bez IČO ${r}` });
    const id = idZPresmerovani(res);
    assert.equal(res.headers.get('location'), `/crm/firmy/${id}?saved=1`);
    assert.equal(await firmaFaktury('g'), null);

    res = await api.post(`/crm/firmy/${id}`, { name: `Bez IČO ${r}`, ico: ` ${ico.slice(0, 4)} ${ico.slice(4)} ` });
    assert.equal(res.headers.get('location'), `/crm/firmy/${id}?saved=1&sparovano=1`);
    assert.equal(await firmaFaktury('g'), id);

    res = await api.post(`/crm/firmy/${id}`, { name: `Bez IČO ${r}`, ico });
    assert.equal(res.headers.get('location'), `/crm/firmy/${id}?saved=1`, 'nic nového: hláška bez počtu');
  });

  test('dvě firmy se stejným IČO: nepáruje se nic', async () => {
    const ico = nahodneIco();
    await sql`INSERT INTO crm_companies (id, name, ico, created_by) VALUES
      (${`par${r}dup1`}, ${`Dvojče A ${r}`}, ${ico}, ${userId}),
      (${`par${r}dup2`}, ${`Dvojče B ${r}`}, ${'0' + ico.slice(0, 4) + ' ' + ico.slice(4)}, ${userId})`;
    await faktura('h', { ico });

    const res = await api.post(`/crm/firmy/par${r}dup1`, { name: `Dvojče A ${r}`, ico });
    assert.equal(res.headers.get('location'), `/crm/firmy/par${r}dup1?saved=1`);
    assert.equal(await firmaFaktury('h'), null);
  });

  test('detail: hláška jen s kladným číslem v ?sparovano=', async () => {
    const id = `par${r}cizi`;
    for (const hodnota of ['abc', '-2', '0', '<b>5</b>']) {
      const html = await (await api.get(`/crm/firmy/${id}?saved=1&sparovano=${encodeURIComponent(hodnota)}`)).text();
      assert.match(html, /✓ Uloženo/);
      if (hodnota === '<b>5</b>') assert.doesNotMatch(html, /<b>5<\/b>/, 'do stránky jde jen číslo');
      else assert.doesNotMatch(html, /se stejným IČO:/, `?sparovano=${hodnota}`);
    }
  });
});
