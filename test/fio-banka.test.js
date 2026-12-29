// Stahování pohybů z Fio API (src/fio-banka.js) a jejich párování s doklady
// (src/banka.js).
//
// Část bez databáze čte odpověď Fio ve tvaru z dokumentace API a hlídá
// chybové stavy. Část s databází jede proti DATABASE_URL (lokální testovací
// DB s migrací 062) s podvrženým fetch – na Fio se nic neposílá. Všechno, co
// vytvoří, na konci smaže.
//   DATABASE_URL=… node --test test/fio-banka.test.js

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  bezTokenu, CEKANI_MS, datumPohybu, FioChyba, odKdyStahovat, otiskTokenu, prectiVypis,
  stahniPohyby, stahniZFio, stavFio, tokenyFio, zdrojeTokenu,
} from '../src/fio-banka.js';
import { klicVs, sparujNezlikvidovane, ulozPohyby } from '../src/banka.js';
import { strankovani } from '../src/strankovani.js';
import { closeBrowser } from '../src/pdf.js';
import { lokalniDatabaze } from './pomocnici/server.js';
import { vykresliStranku } from './pomocnici/render.js';

// Konec každého stažení spouští háček po zaplacení i s potvrzením přijaté
// platby zákazníkovi (src/potvrzeni-platby.js). Odeslání ani push v procesu
// testu nesmí nikam dojít: bez klíče Resendu a s podstrčenou poštou.
delete process.env.RESEND_API_KEY;
const BEZ_POSTY = { notify: async () => {}, odeslatPotvrzeni: async () => ({ subject: '', resendId: '' }) };

const TOKEN = 'a'.repeat(32) + crypto.randomBytes(16).toString('hex');

/** Sloupec v JSON Fio: { value, name, id }. */
const sloupec = (id, value) => ({ value, name: `sloupec ${id}`, id });

/** Pohyb v JSON Fio; prázdné sloupce posílá Fio jako null. */
function pohyb({ id, datum = '2026-12-05+0100', objem, mena = 'CZK', protiucet = null, kod = null, nazev = null,
  vs = null, ks = null, ss = null, identifikace = null, zprava = null, typ = 'Bezhotovostní příjem',
  provedl = null, upresneni = null, komentar = null }) {
  const s = (n, v) => (v == null ? null : sloupec(n, v));
  return {
    column22: s(22, id), column0: s(0, datum), column1: s(1, objem), column14: s(14, mena),
    column2: s(2, protiucet), column10: s(10, nazev), column3: s(3, kod), column12: null,
    column4: s(4, ks), column5: s(5, vs), column6: s(6, ss), column7: s(7, identifikace),
    column16: s(16, zprava), column8: s(8, typ), column9: s(9, provedl), column18: s(18, upresneni),
    column25: s(25, komentar), column26: null, column17: s(17, 2105685816),
  };
}

const vypis = (transakce, info = {}) => ({
  accountStatement: {
    info: {
      accountId: '2400222222', bankId: '2010', currency: 'CZK', iban: 'CZ7920100000002400222222', bic: 'FIOBCZPPXXX',
      openingBalance: 195.0, closingBalance: 195.01, dateStart: '2026-12-05+0100', dateEnd: '2026-12-05+0100',
      idFrom: null, idTo: null, idLastDownload: null, ...info,
    },
    transactionList: { transaction: transakce },
  },
});

/** Podvržený fetch: zapisuje adresy a vrací, co dostane z `odpoved(url)`. */
function falesnyFetch(odpoved) {
  const adresy = [];
  const fetchImpl = async (url) => {
    adresy.push(url);
    const { status = 200, json } = await odpoved(url);
    return { status, ok: status >= 200 && status < 300, json: async () => json };
  };
  return { adresy, fetchImpl };
}

describe('odpověď Fio API', () => {
  test('čte sloupce pohybu podle dokumentace', () => {
    const { ucet, pohyby } = prectiVypis(vypis([
      pohyb({ id: 1148734530, objem: 1500.5, protiucet: '2900233333', kod: '0800', nazev: 'Firma s.r.o.',
        vs: '0020260042', ks: '0558', zprava: 'Platba faktury', provedl: 'Novák, Jan', komentar: 'Poznámka' }),
    ]));
    assert.deepEqual(ucet, { cislo: '2400222222', kodBanky: '2010', mena: 'CZK', iban: 'CZ7920100000002400222222', bic: 'FIOBCZPPXXX' });
    assert.deepEqual(pohyby, [{
      externalId: '1148734530', datum: '2026-12-05', castka: 1500.5, mena: 'CZK',
      protiucet: '2900233333/0800', nazevProtiuctu: 'Firma s.r.o.', vs: '0020260042', ks: '0558', ss: '',
      zprava: 'Platba faktury', poznamka: 'Bezhotovostní příjem | provedl Novák, Jan | Poznámka',
    }]);
  });

  test('platba kartou: popis z uživatelské identifikace, mezera místo hodnoty je prázdno', () => {
    const [p] = prectiVypis(vypis([
      pohyb({ id: 1, objem: -15.9, identifikace: 'Nákup: PENNY MARKET s.r.o., Jaroměř, CZ', komentar: ' ',
        typ: 'Platba kartou', upresneni: '15.90 EUR' }),
    ])).pohyby;
    assert.equal(p.castka, -15.9);
    assert.equal(p.zprava, 'Nákup: PENNY MARKET s.r.o., Jaroměř, CZ');
    assert.equal(p.poznamka, 'Platba kartou | 15.90 EUR');
    assert.equal(p.protiucet, '');
  });

  test('datum v milisekundách je pražský den, ne UTC', () => {
    // Příklad z dokumentace: 1340661600000 = 25. 6. 2012 22:00 UTC = 26. 6. v Praze
    assert.equal(datumPohybu(1340661600000), '2012-06-26');
    assert.equal(datumPohybu('2026-01-02+0100'), '2026-01-02');
    assert.equal(datumPohybu('2026-07-27+02:00'), '2026-07-27');
    assert.equal(datumPohybu(null), null);
  });

  test('pohyb bez ID se vynechá, jinak by se ukládal při každém stažení znovu', () => {
    const { pohyby } = prectiVypis(vypis([pohyb({ id: null, objem: 10 }), pohyb({ id: 5, objem: 10 })]));
    assert.deepEqual(pohyby.map(p => p.externalId), ['5']);
  });

  test('prázdný výpis i odpověď bez hlavičky', () => {
    assert.deepEqual(prectiVypis({ accountStatement: { info: { accountId: '1', bankId: '2010' }, transactionList: { transaction: [] } } }).pohyby, []);
    assert.deepEqual(prectiVypis({ accountStatement: { info: { accountId: '1' } } }).pohyby, []);
    assert.throws(() => prectiVypis({}), FioChyba);
  });
});

describe('stažení', () => {
  test('adresa období: periods/token/od/do/transactions.json', async () => {
    const { adresy, fetchImpl } = falesnyFetch(() => ({ json: vypis([]) }));
    await stahniPohyby(TOKEN, '2026-11-28', '2026-12-05', fetchImpl);
    assert.deepEqual(adresy, [`https://fioapi.fio.cz/v1/rest/periods/${TOKEN}/2026-11-28/2026-12-05/transactions.json`]);
  });

  test('chyby Fio: 500 neplatný token, 409 jen odklad, 422 stará data', async () => {
    const chyba = async (status) => stahniPohyby(TOKEN, '2026-12-05', '2026-12-05', falesnyFetch(() => ({ status })).fetchImpl)
      .then(() => assert.fail('mělo selhat'), err => err);
    const neplatny = await chyba(500);
    assert.ok(neplatny instanceof FioChyba && !neplatny.prechodna);
    assert.match(neplatny.message, /token neplatí/);
    assert.equal((await chyba(409)).prechodna, true);
    assert.match((await chyba(422)).message, /starší 90 dní/);
    assert.match((await chyba(503)).message, /chybou 503/);
  });

  test('na pomalou chybu 500 se čeká: Fio ji u neplatného tokenu posílá až po ~30 s', async () => {
    assert.ok(CEKANI_MS >= 45_000, `čekání ${CEKANI_MS} ms`);
    let signal;
    const fetchImpl = async (url, moznosti) => {
      signal = moznosti.signal;
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const err = await stahniPohyby(TOKEN, '2026-12-05', '2026-12-05', fetchImpl).catch(e => e);
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    assert.equal(err.message, `Fio API není dostupné: neodpovědělo do ${CEKANI_MS / 1000} s.`);
  });

  test('výpadek sítě: zpráva bez tokenu z adresy', async () => {
    const fetchImpl = async (url) => { throw new TypeError('fetch failed', { cause: new Error(`connect ECONNREFUSED ${url}`) }); };
    const err = await stahniPohyby(TOKEN, '2026-12-05', '2026-12-05', fetchImpl).catch(e => e);
    assert.ok(err instanceof FioChyba);
    assert.ok(!err.message.includes(TOKEN), err.message);
    assert.match(err.message, /není dostupné/);
  });

  test('od kdy: nový token dneškem, jinak týden zpátky, nejdál 89 dní', () => {
    assert.equal(odKdyStahovat(null, '2026-12-05'), '2026-12-05');
    assert.equal(odKdyStahovat('2026-12-05', '2026-12-05'), '2026-11-28');
    assert.equal(odKdyStahovat('2026-12-01', '2026-12-05'), '2026-11-24');
    assert.equal(odKdyStahovat('2026-06-01', '2026-12-05'), '2026-09-07');
  });

  test('tokeny z prostředí: čárka nebo mezera, bez opakování; otisk token neprozradí', () => {
    assert.deepEqual(tokenyFio({ FIO_API_TOKEN: ' abc, def ;abc\n' }), ['abc', 'def']);
    assert.deepEqual(tokenyFio({}), []);
    assert.deepEqual(zdrojeTokenu({
      FIO_API_TOKEN_USD: 'usd', FIO_API_URL: 'http://x', FIO_API_TOKEN: 'czk', FIO_API_TOKEN_EUR: 'eur, czk', FIO_API_TOKENX: 'ne',
    }), [
      { promenna: 'FIO_API_TOKEN', token: 'czk' },
      { promenna: 'FIO_API_TOKEN_EUR', token: 'eur' },
      { promenna: 'FIO_API_TOKEN_USD', token: 'usd' },
    ], 'nejdřív FIO_API_TOKEN, pak _EUR a _USD; adresa API ani podobné názvy nejsou token');
    assert.deepEqual(tokenyFio({ FIO_API_TOKEN_EUR: 'eur' }), ['eur'], 'stačí i jen token pro jinou měnu');
    assert.equal(otiskTokenu(TOKEN).length, 16);
    assert.ok(!TOKEN.includes(otiskTokenu(TOKEN)));
    assert.equal(bezTokenu(`x/${TOKEN}/y`, [TOKEN]), 'x/…/y');
  });
});

describe('klíč variabilního symbolu', () => {
  test('jen číslice, posledních 10, bez úvodních nul', () => {
    assert.equal(klicVs('0020260042'), '20260042');
    assert.equal(klicVs(' 2026 0042 '), '20260042');
    assert.equal(klicVs('ZF-20260042'), '20260042');
    assert.equal(klicVs('112233445566'), '2233445566');
    assert.equal(klicVs(''), '');
    assert.equal(klicVs('000'), '');
    assert.equal(klicVs(null), '');
  });
});

describe('stránka Banka', () => {
  const CZK = { id: 1, name: 'Hlavní účet', account_number: '2800828200/2010', currency: 'CZK' };
  const EUR = { id: 2, name: 'Fio EUR 2900000001', account_number: '2900000001/2010', currency: 'EUR' };
  const USD = { id: 3, name: 'Fio USD 2900000002', account_number: '2900000002/2010', currency: 'USD' };
  const vykresli = (fio, fioVysledek = null, { ucty = [CZK], ucet = ucty[0], q = '' } = {}) => {
    const query = { ...(ucet.id !== ucty[0].id && { ucet: String(ucet.id) }), ...(q && { q }) };
    return vykresliStranku('accounting/bank', {
      pageTitle: 'Banka', currentPath: '/ucetnictvi/banka', transactions: [], total: 0, q, typeFilter: '', likvidace: '',
      strany: strankovani({ cesta: '/ucetnictvi/banka', query, celkem: 0, naStranku: 50, zachovat: ['ucet', 'q', 'type', 'likvidace'] }),
      fio, fioVysledek, ucty, ucet, adresaUctu: ucet.id === ucty[0].id ? '/ucetnictvi/banka' : `/ucetnictvi/banka?ucet=${ucet.id}`,
    });
  };
  const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  test('bez tokenu: jen poznámka, tlačítko Stáhnout z Fio chybí', async () => {
    const html = await vykresli({ zapnuto: false, tokeny: [] });
    assert.match(text(html), /na serveru chybí FIO_API_TOKEN/);
    assert.ok(!html.includes('/ucetnictvi/banka/fio'));
  });

  test('s tokenem: tlačítko, kdy se naposledy stahovalo, chyba jako hláška', async () => {
    const ok = await vykresli({ zapnuto: true, tokeny: [{
      promenna: 'FIO_API_TOKEN', token_otisk: 'x', bank_account_id: 1, posledni_uspech_at: new Date('2026-12-05T13:15:00Z'), ucet: 'Hlavní účet',
    }] });
    assert.match(ok, /<form method="post" action="\/ucetnictvi\/banka\/fio">\s*<button/);
    assert.match(text(ok), /Pohyby z Fio se stahují samy každých 10 minut .* Naposledy staženo 5\. 12\. 2026 14:15\./);
    assert.ok(!ok.includes('hlaska-chyba'));
    assert.ok(!ok.includes('class="tabs"'), 'jeden účet: bez přepínače');

    const nikdy = await vykresli({ zapnuto: true, tokeny: [{ promenna: 'FIO_API_TOKEN', token_otisk: 'x' }] });
    assert.match(text(nikdy), /Stahování z Fio zatím neproběhlo\./);

    const chyba = await vykresli({ zapnuto: true, tokeny: [{
      promenna: 'FIO_API_TOKEN', token_otisk: 'x', bank_account_id: 1, chyba: 'Fio token neplatí: <test>',
      chyba_od: new Date('2026-12-05T09:00:00Z'), posledni_uspech_at: new Date('2026-12-04T09:00:00Z'), ucet: 'Hlavní účet',
    }] });
    assert.match(chyba, /class="hlaska hlaska-chyba" role="alert"/);
    assert.match(text(chyba), /Stahování z Fio selhává od 5\. 12\. 2026 10:00: Fio token neplatí: &lt;test&gt;/);
    assert.match(text(chyba), /Naposledy staženo 4\. 12\. 2026 10:00\./);
    assert.ok(!text(chyba).includes('se stahují samy'), 'při chybě netvrdí, že se stahuje');
    assert.ok(!text(chyba).includes('nestahují'), 'účet token má, jen selhává');
  });

  describe('víc účtů', () => {
    const ucty = [CZK, EUR, USD];
    const fio = { zapnuto: true, tokeny: [
      { promenna: 'FIO_API_TOKEN', token_otisk: 'a', bank_account_id: 1, ucet: CZK.name, posledni_uspech_at: new Date('2026-12-05T13:15:00Z') },
      { promenna: 'FIO_API_TOKEN_EUR', token_otisk: 'b', bank_account_id: 2, ucet: EUR.name, chyba: 'x', chyba_od: new Date('2026-12-05T13:15:00Z') },
      { promenna: 'FIO_API_TOKEN_USD', token_otisk: 'c' },
    ] };

    test('přepínač účtů: výchozí bez parametru, ostatní ?ucet=, otevřený je aktivní', async () => {
      const html = await vykresli(fio, null, { ucty, ucet: EUR });
      assert.match(html, /<nav class="tabs" aria-label="Bankovní účty">/);
      assert.match(html, /<a href="\/ucetnictvi\/banka" class="tab">Hlavní účet \(CZK\)<\/a>/);
      assert.match(html, /<a href="\/ucetnictvi\/banka\?ucet=2" class="tab active" aria-current="page">Fio EUR 2900000001<\/a>/);
      assert.match(html, /<a href="\/ucetnictvi\/banka\?ucet=3" class="tab">Fio USD 2900000002<\/a>/);
    });

    test('formuláře na stránce drží otevřený účet', async () => {
      const html = await vykresli(fio, null, { ucty, ucet: EUR, q: 'x' });
      assert.match(html, /<form method="get" class="filtr-lista">\s*<input type="hidden" name="ucet" value="2">/);
      assert.match(html, /<form method="post" action="\/ucetnictvi\/banka\/fio">\s*<input type="hidden" name="ucet" value="2">/);
      assert.match(html, /<input type="hidden" name="bank_account_id" value="2">/);
      assert.match(html, /<input type="hidden" name="redirect_to" value="\/ucetnictvi\/banka\?ucet=2&amp;q=x">/);
      assert.match(html, /<option selected>EUR<\/option>/, 'měna nové transakce podle účtu');
      assert.match(text(html), /Zapíše se do účtu Fio EUR 2900000001 ?\./);
      assert.match(html, /<a href="\/ucetnictvi\/banka\?ucet=2" class="btn btn-ghost">Zrušit filtr<\/a>/);

      const vychozi = await vykresli(fio, null, { ucty, ucet: CZK });
      assert.ok(!/name="ucet"/.test(vychozi), 'výchozí účet parametr nenese');
      assert.match(vychozi, /<option selected>CZK<\/option>/);
    });

    test('stav Fio: u účtu jeho stažení, chyby všech tokenů vidět všude', async () => {
      const czk = text(await vykresli(fio, null, { ucty, ucet: CZK }));
      assert.match(czk, /Pohyby z Fio se stahují samy .* Naposledy staženo 5\. 12\. 2026 14:15\./);
      assert.match(czk, /Stahování z Fio \(Fio EUR 2900000001\) selhává/, 'chyba eurového účtu je vidět i na korunovém');

      const eur = text(await vykresli(fio, null, { ucty, ucet: EUR }));
      assert.match(eur, /Stahování z Fio \(Fio EUR 2900000001\) selhává/);
      assert.ok(!eur.includes('se stahují samy'));

      const usd = text(await vykresli(fio, null, { ucty, ucet: USD }));
      assert.match(usd, /Stahování z Fio \(FIO_API_TOKEN_USD\) zatím neproběhlo\./, 'nový token účet ještě nezná');

      const bezTokenu = text(await vykresli({ zapnuto: true, tokeny: fio.tokeny.slice(0, 2) }, null, { ucty, ucet: USD }));
      assert.match(bezTokenu, /Pohyby tohoto účtu se z Fio nestahují/);
    });
  });

  test('výsledek ručního stažení česky podle počtu', async () => {
    const fio = { zapnuto: true, tokeny: [{ token_otisk: 'x' }] };
    const veta = async (nove, sparovano) => text(await vykresli(fio, { stav: 'ok', nove, sparovano })).match(/Z Fio [^.]*\./)[0];
    assert.equal(await veta(0, 0), 'Z Fio nepřibyl žádný nový pohyb.');
    assert.equal(await veta(1, 1), 'Z Fio přibyl 1 nový pohyb, z toho 1 spárovaný s dokladem.');
    assert.equal(await veta(3, 0), 'Z Fio přibyly 3 nové pohyby.');
    assert.equal(await veta(7, 2), 'Z Fio přibylo 7 nových pohybů, z toho 2 spárované s doklady.');
    assert.equal(await veta(12, 5), 'Z Fio přibylo 12 nových pohybů, z toho 5 spárovaných s doklady.');
    assert.match(text(await vykresli(fio, { stav: 'pockat', nove: 0, sparovano: 0 })), /jednou za 30 sekund/);
    // Starší pohyby, ke kterým faktura přišla po platbě, jsou zvlášť: nepatří do „z toho“.
    const dodatecne = async (d) => text(await vykresli(fio, { stav: 'ok', nove: 0, sparovano: 0, dodatecne: d })).match(/Dodatečně [^.]*\./)?.[0];
    assert.equal(await dodatecne(0), undefined);
    assert.equal(await dodatecne(1), 'Dodatečně se spároval 1 starší pohyb, faktura k němu přišla až po platbě.');
    assert.equal(await dodatecne(3), 'Dodatečně se spárovaly 3 starší pohyby, faktura k nim přišla až po platbě.');
    assert.equal(await dodatecne(6), 'Dodatečně se spárovalo 6 starších pohybů, faktura k nim přišla až po platbě.');
  });
});

describe('uložení a párování v databázi', { skip: !process.env.DATABASE_URL && 'chybí DATABASE_URL' }, () => {
  let sql;
  const r = crypto.randomBytes(4).toString('hex');
  // Náhodná čísla, ať se nepotkají s doklady jiných testů.
  const cislo = () => String(1_000_000_000 + crypto.randomInt(0, 999_999_999)).slice(1);
  const vs = { faktura: cislo(), podretezec: cislo(), dvojice: cislo(), objednavka: cislo(), dobirka: cislo(), vydaj: cislo(), planovac: cislo(),
    prijata: cislo(), pohoda: cislo(), castka: cislo(), mena: cislo(), dve: cislo(), pozdeVydana: cislo(), pozdePrijata: cislo(), csv: cislo(), rucni: cislo(), stary: cislo(), clovek: cislo(),
    zruseno: cislo(), zrusenaPrijata: cislo(), nezruseno: cislo() };
  const ucetCislo = '9' + cislo().slice(1);
  let shopId, ucetId;
  const tokeny = [TOKEN, 'b'.repeat(32) + r];
  const ids = { faktury: [], objednavky: [] };

  const faktura = async (prepis) => {
    const id = `fio-${r}-${ids.faktury.length}`;
    await sql`INSERT INTO accounting_invoices ${sql({
      id, type: 'issued', status: 'Nezaplacena', issue_date: '2026-12-01', total_amount: 1000, currency: 'CZK', ...prepis,
    })}`;
    ids.faktury.push(id);
    return id;
  };
  const objednavka = async (cisloObjednavky, payment_method) => {
    const id = `fio-o-${r}-${ids.objednavky.length}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method)
              VALUES (${id}, ${shopId}, ${cisloObjednavky}, 'Nová', ${payment_method})`;
    ids.objednavky.push(id);
    return id;
  };
  const doklad = async (id) => (await sql`
    SELECT status, paid_date::text AS paid_date, bank_transaction_id FROM accounting_invoices WHERE id = ${id}`)[0];
  const platba = (id, castka, vsPlatby, datum = '2026-12-03') => ({
    externalId: `${r}-${id}`, datum, castka, mena: 'CZK', vs: vsPlatby, zprava: `test ${r}`,
  });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [{ id: shopId }] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`fio-${r}`}, 'Test Fio', 'https://example.invalid', TRUE) RETURNING id`;
    [{ id: ucetId }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Test Fio ${r}`}, 'Fio banka', ${`${ucetCislo}/2010`}, 'CZK') RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM fio_stahovani WHERE token_otisk = ANY(${tokeny.map(otiskTokenu)})`;
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId} OR external_id LIKE ${r + '-%'}`;
    await sql`DELETE FROM accounting_bank_imports WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${ids.objednavky})`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetId}`;
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    await sql.end();
    await closeBrowser(); // stažení může vystavit fakturu cizí zálohovce v téže databázi a PDF drží prohlížeč
  });

  test('jednoznačná shoda se spáruje, doklad je zaplacený dnem pohybu a nese odkaz na pohyb', async () => {
    const id = await faktura({ number: `FV-${vs.faktura}` });
    const souhrn = await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [platba('a', 1000, `00${vs.faktura}`)] });
    assert.deepEqual(souhrn, { imported: 1, skipped: 0, matched: 1 });
    const [tx] = await sql`SELECT id, matched_invoice_id, matched_at FROM accounting_bank_transactions WHERE external_id = ${`${r}-a`}`;
    assert.equal(tx.matched_invoice_id, id);
    assert.ok(tx.matched_at);
    assert.deepEqual(await doklad(id), { status: 'Zaplacena', paid_date: '2026-12-03', bank_transaction_id: tx.id });
  });

  test('stejný pohyb podruhé se přeskočí', async () => {
    const souhrn = await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [platba('a', 1000, vs.faktura)] });
    assert.deepEqual(souhrn, { imported: 0, skipped: 1, matched: 0 });
  });

  test('VS jako pouhá část čísla dokladu se už nepáruje', async () => {
    // Dřív LIKE '%vs%': platba pod cizím nebo zkráceným symbolem
    // „zaplatila“ doklad, jehož číslo symbol jen obsahovalo.
    const id = await faktura({ number: `FV-${vs.podretezec}7` });
    const souhrn = await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [
      platba('b1', 1000, vs.podretezec),
      platba('b2', 1000, `${vs.podretezec}7`.slice(4)),
    ] });
    assert.deepEqual(souhrn, { imported: 2, skipped: 0, matched: 0 });
    assert.equal((await doklad(id)).status, 'Nezaplacena');
  });

  test('symbol na dva doklady nechá platbu obsluze', async () => {
    const a = await faktura({ number: vs.dvojice });
    const b = await faktura({ number: `ZF-${vs.dvojice}`, type: 'proforma' });
    const souhrn = await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [platba('c', 1000, vs.dvojice)] });
    assert.equal(souhrn.matched, 0);
    assert.equal((await doklad(a)).status, 'Nezaplacena');
    assert.equal((await doklad(b)).status, 'Nezaplacena');
  });

  test('zálohovka e-shopu se páruje přes číslo objednávky', async () => {
    const o = await objednavka(`T-${vs.objednavka}`, 'Bankovní převod');
    const id = await faktura({ number: `ZF${r}`, type: 'proforma', order_id: o, shop_id: shopId });
    const souhrn = await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [platba('d', 1000, vs.objednavka, '2026-12-04')] });
    assert.equal(souhrn.matched, 1);
    const stav = await doklad(id);
    assert.equal(stav.status, 'Zaplacena');
    assert.equal(stav.paid_date, '2026-12-04');
  });

  test('faktura k dobírce a výdaj se nepárují', async () => {
    const o = await objednavka(`D-${r}`, 'Dobírka');
    const dobirka = await faktura({ number: vs.dobirka, order_id: o, shop_id: shopId });
    // Odchozí platba pod symbolem, který sedí na naši vydanou fakturu.
    const vydana = await faktura({ number: vs.vydaj });
    const souhrn = await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [
      platba('e', 1000, vs.dobirka),
      platba('f', -1000, vs.vydaj),
    ] });
    assert.deepEqual(souhrn, { imported: 2, skipped: 0, matched: 0 });
    assert.equal((await doklad(dobirka)).status, 'Nezaplacena');
    assert.equal((await doklad(vydana)).status, 'Nezaplacena');
    const [vydaj] = await sql`SELECT type, amount FROM accounting_bank_transactions WHERE external_id = ${`${r}-f`}`;
    assert.equal(vydaj.type, 'debit');
    assert.equal(Number(vydaj.amount), 1000);
  });

  test('pohyb bez částky nebo data se neuloží', async () => {
    const souhrn = await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [
      { ...platba('g', NaN, ''), castka: NaN },
      { ...platba('h', 10, ''), datum: null },
    ] });
    assert.deepEqual(souhrn, { imported: 0, skipped: 2, matched: 0 });
  });

  test('výdaj se spáruje s přijatou fakturou podle čísla od dodavatele, když sedí i částka', async () => {
    const id = await faktura({ type: 'received', number: `PF${r}a`, supplier_number: `FA-${vs.prijata}`, supplier: 'Dodavatel', total_amount: 1210 });
    // Stejné číslo od jiného dodavatele s jinou částkou platbu nezmate.
    const jina = await faktura({ type: 'received', number: `PF${r}b`, supplier_number: vs.prijata, supplier: 'Jiný', total_amount: 99 });
    const souhrn = await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [platba('p1', -1210, vs.prijata, '2026-12-02')] });
    assert.deepEqual(souhrn, { imported: 1, skipped: 0, matched: 1 });
    const [tx] = await sql`SELECT id, matched_invoice_id FROM accounting_bank_transactions WHERE external_id = ${`${r}-p1`}`;
    assert.equal(tx.matched_invoice_id, id);
    assert.deepEqual(await doklad(id), { status: 'Zaplacena', paid_date: '2026-12-02', bank_transaction_id: tx.id });
    assert.equal((await doklad(jina)).status, 'Nezaplacena');
  });

  test('výdaj: zaplacená faktura z POHODY dostane jen odkaz; jiná částka, měna nebo dvě shody nechají platbu obsluze', async () => {
    // Bez čísla od dodavatele se bere číslo faktury.
    const pohoda = await faktura({ type: 'received', number: vs.pohoda, status: 'Zaplacena', paid_date: '2026-11-30', total_amount: 300 });
    const castka = await faktura({ type: 'received', number: vs.castka, total_amount: 400 });
    const mena = await faktura({ type: 'received', number: vs.mena, total_amount: 50, currency: 'EUR' });
    const dveA = await faktura({ type: 'received', number: `A${vs.dve}`, total_amount: 60 });
    const dveB = await faktura({ type: 'received', number: `B${vs.dve}`, total_amount: 60 });
    const souhrn = await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [
      platba('p2', -300, vs.pohoda), platba('p3', -401, vs.castka), platba('p4', -50, vs.mena), platba('p5', -60, vs.dve),
    ] });
    assert.deepEqual(souhrn, { imported: 4, skipped: 0, matched: 1 });
    const [tx] = await sql`SELECT id FROM accounting_bank_transactions WHERE external_id = ${`${r}-p2`}`;
    assert.deepEqual(await doklad(pohoda), { status: 'Zaplacena', paid_date: '2026-11-30', bank_transaction_id: tx.id });
    for (const id of [castka, mena, dveA, dveB]) assert.equal((await doklad(id)).status, 'Nezaplacena');
  });

  test('dodatečně: faktura, která přijde po platbě, se spáruje při dalším stažení; CSV, ruční, staré a zlikvidované pohyby ne', async () => {
    const now = new Date('2026-12-05T12:00:00Z');
    await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [
      platba('l1', 1000, vs.pozdeVydana), platba('l2', -700, vs.pozdePrijata), platba('l3', 1000, vs.stary, '2026-08-01'),
    ] });
    const [{ id: importId }] = await sql`INSERT INTO accounting_bank_imports (bank_account_id, filename) VALUES (${ucetId}, ${`test-${r}.csv`}) RETURNING id`;
    const pohyb = (navic) => ({ bank_account_id: ucetId, type: 'credit', amount: 1000, currency: 'CZK', transaction_date: '2026-12-03', message: `test ${r}`, ...navic });
    const jinaFaktura = await faktura({ number: `JINA${r}` });
    await sql`INSERT INTO accounting_bank_transactions ${sql([
      pohyb({ external_id: `${r}-l4`, import_id: importId, variable_symbol: vs.csv, matched_invoice_id: null }),
      pohyb({ external_id: null, import_id: null, variable_symbol: vs.rucni, matched_invoice_id: null }),
      pohyb({ external_id: `${r}-l6`, import_id: null, variable_symbol: vs.clovek, matched_invoice_id: jinaFaktura }),
    ])}`;

    // Faktury přišly až teď.
    const vydana = await faktura({ number: `FV-${vs.pozdeVydana}` });
    const prijata = await faktura({ type: 'received', number: `PF${r}l`, supplier_number: vs.pozdePrijata, total_amount: 700 });
    const nesmi = [];
    for (const v of [vs.stary, vs.csv, vs.rucni, vs.clovek]) nesmi.push(await faktura({ number: v }));

    const { vysledky, dodatecne } = await stahniZFio(sql, { tokeny: [], now, poZaplaceni: BEZ_POSTY });
    assert.deepEqual(vysledky, []);
    assert.ok(dodatecne >= 2, `dodatečně ${dodatecne}`);
    const odkaz = async (ext) => (await sql`SELECT id, matched_invoice_id FROM accounting_bank_transactions WHERE external_id = ${ext}`)[0];
    const [l1, l2] = [await odkaz(`${r}-l1`), await odkaz(`${r}-l2`)];
    assert.equal(l1.matched_invoice_id, vydana);
    assert.equal(l2.matched_invoice_id, prijata);
    assert.deepEqual(await doklad(vydana), { status: 'Zaplacena', paid_date: '2026-12-03', bank_transaction_id: l1.id });
    assert.equal((await doklad(prijata)).bank_transaction_id, l2.id);
    for (const id of nesmi) assert.equal((await doklad(id)).status, 'Nezaplacena', id);
    assert.equal((await odkaz(`${r}-l6`)).matched_invoice_id, jinaFaktura, 'co zlikvidoval člověk, zůstane');

    // Podruhé už není co párovat.
    await sparujNezlikvidovane(sql, { now });
    const [{ pocet }] = await sql`SELECT COUNT(*)::int AS pocet FROM accounting_bank_transactions WHERE external_id IN (${`${r}-l1`}, ${`${r}-l2`}) AND matched_invoice_id IS NOT NULL`;
    assert.equal(pocet, 2);
  });

  test('dodatečně: pohyb, jehož párování člověk zrušil (matched_by bez dokladu), se sám znovu nespáruje, příjem ani výdaj', async () => {
    const now = new Date('2026-12-05T12:00:00Z');
    const [{ id: clovek }] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`fio-zruseni-${r}@example.invalid`}, 'x', 'Test', 'Fio', FALSE, TRUE) RETURNING id`;
    try {
      await ulozPohyby(sql, { bankAccountId: ucetId, pohyby: [
        platba('z1', 1000, vs.zruseno), platba('z2', -700, vs.zrusenaPrijata), platba('z3', 1000, vs.nezruseno),
      ] });
      // Zrušené párování (POST …/zrusit-parovani): pohyb bez dokladu se značkou člověka.
      await sql`UPDATE accounting_bank_transactions SET matched_by = ${clovek} WHERE external_id IN (${`${r}-z1`}, ${`${r}-z2`})`;
      // Doklady, ke kterým by je VS spároval (třeba tytéž, jejichž párování člověk zrušil).
      const vydana = await faktura({ number: `FV-${vs.zruseno}` });
      const prijata = await faktura({ type: 'received', number: `PF${r}z`, supplier_number: vs.zrusenaPrijata, total_amount: 700 });
      const bezZnacky = await faktura({ number: `FV-${vs.nezruseno}` });

      await sparujNezlikvidovane(sql, { now });
      const odkaz = async (ext) => (await sql`SELECT id, matched_invoice_id, matched_by FROM accounting_bank_transactions WHERE external_id = ${ext}`)[0];
      for (const ext of [`${r}-z1`, `${r}-z2`]) {
        assert.deepEqual([(await odkaz(ext)).matched_invoice_id, (await odkaz(ext)).matched_by], [null, clovek], ext);
      }
      assert.deepEqual(await doklad(vydana), { status: 'Nezaplacena', paid_date: null, bank_transaction_id: null });
      assert.equal((await doklad(prijata)).bank_transaction_id, null);
      const z3 = await odkaz(`${r}-z3`);
      assert.equal(z3.matched_invoice_id, bezZnacky, 'pohyb bez značky dodatečně ano');
      assert.equal((await doklad(bezZnacky)).bank_transaction_id, z3.id);
    } finally {
      await sql`UPDATE accounting_bank_transactions SET matched_by = NULL WHERE matched_by = ${clovek}`;
      await sql`DELETE FROM users WHERE id = ${clovek}`;
    }
  });

  describe('plánovač', () => {
    const vypisUctu = (transakce) => vypis(transakce, { accountId: ucetCislo, bankId: '2010' });
    let odpoved = () => ({ json: vypisUctu([]) });
    const { adresy, fetchImpl } = falesnyFetch((url) => odpoved(url));
    const stahni = (now, token = TOKEN) => stahniZFio(sql, { tokeny: [token], now: new Date(now), fetchImpl, poZaplaceni: BEZ_POSTY });
    const stav = async (token = TOKEN) => (await sql`
      SELECT bank_account_id, stazeno_do::text AS stazeno_do, chyba, chyba_od, posledni_uspech_at, novych_celkem, sparovano_celkem
      FROM fio_stahovani WHERE token_otisk = ${otiskTokenu(token)}`)[0];
    const od = (url) => url.split('/').slice(-3, -1);

    test('první stažení jen dnešek, účet podle čísla z hlavičky, nové pohyby se spárují', async () => {
      const id = await faktura({ number: `FV-${vs.planovac}` });
      odpoved = () => ({ json: vypisUctu([
        pohyb({ id: `${r}1`, objem: 1000, vs: vs.planovac, datum: '2026-12-05+0100' }),
        pohyb({ id: `${r}2`, objem: -50, typ: 'Poplatek', datum: '2026-12-05+0100' }),
      ]) });
      const { vysledky } = await stahni('2026-12-05T10:00:00Z');
      assert.equal(adresy.length, 1);
      assert.deepEqual(od(adresy[0]), ['2026-12-05', '2026-12-05']);
      assert.deepEqual(vysledky, [{ otisk: otiskTokenu(TOKEN), imported: 2, skipped: 0, matched: 1 }]);
      const s = await stav();
      assert.equal(s.bank_account_id, ucetId, 'účet 9…/2010 už v systému je, nový se nezakládá');
      assert.equal(s.stazeno_do, '2026-12-05');
      assert.equal(s.chyba, null);
      assert.equal(s.novych_celkem, 2);
      assert.equal(s.sparovano_celkem, 1);
      assert.equal((await doklad(id)).status, 'Zaplacena');
    });

    test('do 30 sekund se na Fio znovu nesahá', async () => {
      const { vysledky } = await stahni('2026-12-05T10:00:20Z');
      assert.deepEqual(vysledky, [{ otisk: otiskTokenu(TOKEN), preskoceno: true }]);
      assert.equal(adresy.length, 1);
    });

    test('další stažení týden zpátky, co už v systému je, se přeskočí', async () => {
      const { vysledky } = await stahni('2026-12-05T10:10:00Z');
      assert.deepEqual(od(adresy.at(-1)), ['2026-11-28', '2026-12-05']);
      assert.deepEqual(vysledky[0], { otisk: otiskTokenu(TOKEN), imported: 0, skipped: 2, matched: 0 });
    });

    test('neplatný token: chyba se zapíše a stránka ji ukáže, úspěch ji smaže', async () => {
      odpoved = () => ({ status: 500 });
      await stahni('2026-12-05T10:20:00Z');
      let s = await stav();
      assert.match(s.chyba, /token neplatí/);
      assert.ok(s.chyba_od);
      const chybaOd = s.chyba_od;
      await stahni('2026-12-05T10:30:00Z');
      assert.deepEqual((await stav()).chyba_od, chybaOd, 'chyba trvá od prvního selhání');

      const naStrance = await stavFio(sql, { FIO_API_TOKEN_EUR: TOKEN });
      assert.equal(naStrance.zapnuto, true);
      assert.match(naStrance.tokeny[0].chyba, /token neplatí/);
      assert.equal(naStrance.tokeny[0].ucet, `Test Fio ${r}`);
      assert.equal(naStrance.tokeny[0].bank_account_id, ucetId);
      assert.equal(naStrance.tokeny[0].promenna, 'FIO_API_TOKEN_EUR');
      assert.equal(naStrance.tokeny[0].token_otisk, otiskTokenu(TOKEN));
      const novy = await stavFio(sql, { FIO_API_TOKEN: 'jeste-nestahoval' });
      assert.deepEqual(novy.tokeny, [{ promenna: 'FIO_API_TOKEN', token_otisk: otiskTokenu('jeste-nestahoval') }]);
      assert.deepEqual(await stavFio(sql, {}), { zapnuto: false, tokeny: [] });

      odpoved = () => ({ status: 409 });
      const { vysledky } = await stahni('2026-12-05T10:40:00Z');
      assert.equal(vysledky[0].prechodna, true);

      odpoved = () => ({ json: vypisUctu([]) });
      await stahni('2026-12-05T10:50:00Z');
      s = await stav();
      assert.equal(s.chyba, null);
      assert.equal(s.chyba_od, null);
    });

    test('nový token k témuž účtu naváže, kde skončil starý', async () => {
      const novy = tokeny[1];
      await stahni('2026-12-09T08:00:00Z', novy);
      assert.deepEqual(od(adresy.at(-1)), ['2026-12-09', '2026-12-09']);
      assert.equal((await stav(novy)).stazeno_do, '2026-12-05', 'převzal den starého tokenu');
      await stahni('2026-12-09T08:10:00Z', novy);
      assert.deepEqual(od(adresy.at(-1)), ['2026-11-28', '2026-12-09'], 'doplní mezeru od 5. 12.');
      assert.equal((await stav(novy)).stazeno_do, '2026-12-09');
    });
  });
});
