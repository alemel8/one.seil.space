// Párování dřívějších vydaných i přijatých faktur k firmě podle IČO a DIČ (src/parovani-faktur.js)
// proti serveru a lokální databázi: po založení firmy (POST /crm/firmy/vytvorit),
// po uložení firmy (POST /crm/firmy/:id), hláška na detailu, hromadné párování
// po importu z POHODY a firma podle DIČ při vystavení faktury.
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
import { verejna, idZAdresy } from './pomocnici/verejne.js';
import { sparujFaktury } from '../src/parovani-faktur.js';

const PORT_ARES = Number(process.env.TEST_ARES_PORT) || 0;
const PRESKOCIT_ARES = PRESKOCIT || (!PORT_ARES && 'bez TEST_ARES_PORT (napodobenina ARES, server s ARES_URL) se test přeskakuje');

/** Náhodné IČO s platnou kontrolní číslicí – testy se nepotkají s daty předchozích běhů. */
function nahodneIco() {
  const zaklad = String(crypto.randomInt(1_000_000, 10_000_000));
  const soucet = [...zaklad].reduce((s, c, i) => s + Number(c) * (8 - i), 0);
  return zaklad + ((11 - (soucet % 11)) % 10);
}

describe('Párování faktur k firmě podle IČO a DIČ', { skip: PRESKOCIT_ARES }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const prefix = `TEST-PAR-${r}-`;
  let mock, sql, api, userId, sid;
  const vystavene = [];   // faktury z POST /ucetnictvi/vydane-faktury/vytvorit

  /**
   * Vydaná (nebo přijatá) faktura bez firmy, pokud se neřekne jinak. `ico` a `dic`
   * jsou odběratele, `dodavatelIco` a `dodavatelDic` dodavatele (přijatá faktura).
   */
  const faktura = async (kod, { ico = '', dic = '', type = 'issued', firma = null, castka = 1000, dodavatelIco = null, dodavatelDic = '' }) => {
    await sql`INSERT INTO accounting_invoices (id, type, number, client_name, client_ico, client_dic, supplier, supplier_ico, supplier_dic, crm_company_id, issue_date, total_amount)
      VALUES (${prefix + kod}, ${type}, ${`${r}${kod}`}, ${`Odběratel ${kod}`}, ${ico}, ${dic}, ${`Dodavatel ${kod}`}, ${dodavatelIco}, ${dodavatelDic}, ${firma}, CURRENT_DATE, ${castka})`;
  };
  /** Firma rovnou v databázi (bez ARES). */
  const firma = async (kod, { ico = '', dic = '' }) => {
    await sql`INSERT INTO crm_companies (id, name, ico, dic, created_by) VALUES (${`par${r}${kod}`}, ${`Firma ${kod} ${r}`}, ${ico}, ${dic}, ${userId})`;
    return `par${r}${kod}`;
  };
  /** Zahraniční DIČ, které se s ničím z předchozích běhů nepotká. */
  const nahodneDic = () => `${crypto.randomInt(100_000_000, 1_000_000_000)}${String.fromCharCode(65 + crypto.randomInt(26))}`;
  const firmaFaktury = async (kod) => (await sql`SELECT crm_company_id FROM accounting_invoices WHERE id = ${prefix + kod}`)[0].crm_company_id;
  // Adresy detailů mají veřejné ID (src/verejne-adresy.js), testy pracují s id firmy.
  const idZPresmerovani = (res) => idZAdresy(sql, res.headers.get('location'));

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
      await sql`DELETE FROM accounting_invoices WHERE id LIKE ${prefix + '%'} OR id = ANY(${vystavene})`;
      await sql`DELETE FROM crm_companies WHERE created_by = ${userId} OR modified_by = ${userId}`;
      if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
      if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
      await sql.end();
    }
    await new Promise(res => (mock ? mock.close(res) : res()));
  });

  test('založení firmy přiřadí jen nespárované doklady se stejným IČO, přijaté podle dodavatele', async () => {
    const ico = nahodneIco();
    const jine = nahodneIco();
    const cizi = `par${r}cizi`;
    await sql`INSERT INTO crm_companies (id, name, ico, created_by) VALUES (${cizi}, ${`Cizí firma ${r}`}, ${jine}, ${userId})`;

    await faktura('a', { ico });                               // spáruje se
    await faktura('b', { ico: `CZ ${ico}` });                  // IČO jako DIČ s mezerou: tentýž klíč
    await faktura('c', { ico, castka: -1000 });                // dobropis taky
    await faktura('d', { ico, firma: cizi });                  // už má firmu: nepřepisovat
    await faktura('e', { ico, type: 'received' });             // přijatá s IČO odběratele: ne
    await faktura('e2', { type: 'received', dodavatelIco: ico }); // přijatá od firmy (dodavatel): ano
    await faktura('e3', { type: 'received', dodavatelIco: ico, firma: cizi }); // přijatá s firmou: nepřepisovat
    await faktura('f', { ico: jine });                         // jiné IČO: ne

    const res = await api.post('/crm/firmy/vytvorit', { ico, name: `Nová firma ${r}` });
    assert.equal(res.status, 302);
    const id = await idZPresmerovani(res);
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/${id}?saved=1&sparovano=4`));

    assert.equal(await firmaFaktury('a'), id);
    assert.equal(await firmaFaktury('b'), id);
    assert.equal(await firmaFaktury('c'), id);
    assert.equal(await firmaFaktury('d'), cizi, 'doklad jiné firmy zůstal');
    assert.equal(await firmaFaktury('e'), null, 'přijatá faktura se nepáruje podle odběratele');
    assert.equal(await firmaFaktury('e2'), id, 'přijatá faktura od firmy se spárovala');
    assert.equal(await firmaFaktury('e3'), cizi, 'přijatá faktura jiné firmy zůstala');
    assert.equal(await firmaFaktury('f'), null, 'jiné IČO se nepáruje');

    const html = await (await api.get(res.headers.get('location'))).text();
    assert.match(html, /✓ Uloženo\. K firmě se přiřadily její dřívější faktury \(vydané i přijaté\): 4/);
    assert.match(html, new RegExp(`href="${await verejna(sql, `/crm/firmy/${id}`)}\\?tab=faktury"`));
  });

  test('firma bez IČO nic nepáruje; doplněné IČO při uložení ano, podruhé už nic', async () => {
    const ico = nahodneIco();
    await faktura('g', { ico });

    let res = await api.post('/crm/firmy/vytvorit', { name: `Bez IČO ${r}` });
    const id = await idZPresmerovani(res);
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/${id}?saved=1`));
    assert.equal(await firmaFaktury('g'), null);

    res = await api.post(`/crm/firmy/${id}`, { name: `Bez IČO ${r}`, ico: ` ${ico.slice(0, 4)} ${ico.slice(4)} ` });
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/${id}?saved=1&sparovano=1`));
    assert.equal(await firmaFaktury('g'), id);

    res = await api.post(`/crm/firmy/${id}`, { name: `Bez IČO ${r}`, ico });
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/${id}?saved=1`), 'nic nového: hláška bez počtu');
  });

  test('dvě firmy se stejným IČO: nepáruje se nic', async () => {
    const ico = nahodneIco();
    await sql`INSERT INTO crm_companies (id, name, ico, created_by) VALUES
      (${`par${r}dup1`}, ${`Dvojče A ${r}`}, ${ico}, ${userId}),
      (${`par${r}dup2`}, ${`Dvojče B ${r}`}, ${'0' + ico.slice(0, 4) + ' ' + ico.slice(4)}, ${userId})`;
    await faktura('h', { ico });

    const res = await api.post(`/crm/firmy/par${r}dup1`, { name: `Dvojče A ${r}`, ico });
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/par${r}dup1?saved=1`));
    assert.equal(await firmaFaktury('h'), null);
  });

  test('detail: hláška jen s kladným číslem v ?sparovano=', async () => {
    const id = `par${r}cizi`;
    for (const hodnota of ['abc', '-2', '0', '<b>5</b>']) {
      const html = await (await api.get(await verejna(sql, `/crm/firmy/${id}?saved=1&sparovano=${encodeURIComponent(hodnota)}`))).text();
      assert.match(html, /✓ Uloženo/);
      if (hodnota === '<b>5</b>') assert.doesNotMatch(html, /<b>5<\/b>/, 'do stránky jde jen číslo');
      else assert.doesNotMatch(html, /dřívější faktury/, `?sparovano=${hodnota}`);
    }
  });

  // ── DIČ ──────────────────────────────────────────────────

  test('zahraniční firma bez IČO: páruje se podle DIČ, IČO jiné firmy z CRM má přednost', async () => {
    const dic = nahodneDic();
    const jinaFirma = await firma('dicjina', { ico: nahodneIco() });
    const [{ ico: icoJine }] = await sql`SELECT ico FROM crm_companies WHERE id = ${jinaFirma}`;

    await faktura('j', { dic });                                       // spáruje se
    await faktura('k', { dic: ` ${dic.toLowerCase().slice(0, 4)} ${dic.toLowerCase().slice(4)} ` }); // jiný zápis
    await faktura('l', { dic: nahodneDic() });                         // jiné DIČ: ne
    await faktura('m', { ico: icoJine, dic });                         // IČO patří jiné firmě v CRM: ne
    await faktura('n', { ico: nahodneIco(), dic });                    // IČO, které v CRM není: firma IČO nemá, rozhodne DIČ

    // Bez IČO se ARES neptá, firma se založí z názvu a DIČ.
    const res = await api.post('/crm/firmy/vytvorit', { name: `Alterna ${r} PTE LTD`, dic });
    const id = await idZPresmerovani(res);
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/${id}?saved=1&sparovano=3`));
    assert.equal(await firmaFaktury('j'), id);
    assert.equal(await firmaFaktury('k'), id);
    assert.equal(await firmaFaktury('l'), null);
    assert.equal(await firmaFaktury('m'), null, 'IČO z faktury patří jiné firmě');
    assert.equal(await firmaFaktury('n'), id);
  });

  test('česká firma s IČO: faktura bez IČO se spáruje podle DIČ, faktura s jiným IČO ne', async () => {
    const ico = nahodneIco();
    const id = await firma('czdic', { ico, dic: `CZ${ico}` });
    await faktura('o', { dic: `CZ${ico}` });                  // bez IČO, DIČ sedí
    await faktura('p', { ico: nahodneIco(), dic: `CZ${ico}` }); // obě strany s IČO a jiným: DIČ nerozhoduje

    const res = await api.post(`/crm/firmy/${id}`, { name: `Firma czdic ${r}`, ico, dic: `CZ${ico}` });
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/${id}?saved=1&sparovano=1`));
    assert.equal(await firmaFaktury('o'), id);
    assert.equal(await firmaFaktury('p'), null);
  });

  test('stejné DIČ u dvou firem (skupina DPH): podle DIČ se nepáruje', async () => {
    const dic = nahodneDic();
    const a = await firma('skupA', { dic });
    await firma('skupB', { dic: dic.toLowerCase() });
    await faktura('q', { dic });

    const res = await api.post(`/crm/firmy/${a}`, { name: `Firma skupA ${r}`, dic });
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/${a}?saved=1`));
    assert.equal(await firmaFaktury('q'), null);
  });

  test('hromadné párování po importu z POHODY: všechny firmy, IČO i DIČ', async () => {
    const ico = nahodneIco();
    const dic = nahodneDic();
    const sIco = await firma('impico', { ico: `${ico.slice(0, 3)} ${ico.slice(3)}` }); // starší zápis s mezerou
    const sDic = await firma('impdic', { dic });
    await faktura('r', { ico });
    await faktura('s', { dic });
    await faktura('r2', { type: 'received', dodavatelIco: `CZ${ico}` });   // přijatá podle IČO dodavatele
    await faktura('s2', { type: 'received', dodavatelDic: dic.toLowerCase() }); // přijatá podle DIČ dodavatele

    const vysledek = await sparujFaktury(sql);
    assert.ok(vysledek.podleIco >= 2 && vysledek.podleDic >= 2, JSON.stringify(vysledek));
    assert.ok(vysledek.vydanych >= 2 && vysledek.prijatych >= 2, JSON.stringify(vysledek));
    assert.equal(vysledek.celkem, vysledek.podleIco + vysledek.podleDic + vysledek.podleNazvu);
    assert.equal(vysledek.celkem, vysledek.vydanych + vysledek.prijatych);
    assert.equal(await firmaFaktury('r'), sIco);
    assert.equal(await firmaFaktury('s'), sDic);
    assert.equal(await firmaFaktury('r2'), sIco);
    assert.equal(await firmaFaktury('s2'), sDic);
    assert.deepEqual(await sparujFaktury(sql, { firmaId: sDic }), { podleIco: 0, podleDic: 0, podleNazvu: 0, celkem: 0, vydanych: 0, prijatych: 0 }, 'podruhé nic');
  });

  test('nová faktura bez IČO dostane firmu podle DIČ', async () => {
    const dic = nahodneDic();
    const id = await firma('vystdic', { dic });
    const res = await api.post('/ucetnictvi/vydane-faktury/vytvorit', {
      client_name: `Jiný zápis názvu ${r}`, client_dic: dic.toLowerCase(), client_email: 'test@example.invalid',
      item_name: 'Služba', item_qty: '1', item_unit: 'ks', item_price: '100', item_vat: '0',
      issue_date: '2026-12-01', due_date: '2026-12-15',
    });
    const loc = res.headers.get('location') || '';
    assert.match(loc, /^\/ucetnictvi\/vydane-faktury\/[^?]+$/, `faktura se vystavila: ${loc}`);
    const fakturaId = await idZAdresy(sql, loc);
    vystavene.push(fakturaId);
    const [f] = await sql`SELECT crm_company_id FROM accounting_invoices WHERE id = ${fakturaId}`;
    assert.equal(f.crm_company_id, id);
  });
});
