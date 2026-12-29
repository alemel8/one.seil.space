// Zpětná likvidace (src/zpetna-likvidace.js), doplnění starších pohybů z Fio
// (doplnHistorii v src/fio-banka.js), likvidace z detailu faktury a hromadné
// upomínky (src/routes/invoices.js). Varování návrhu podle e-shopu (sklad,
// balík po zaplacení z src/balik-po-zaplaceni.js) a u zrušeného párování;
// balík při provedení jen u platby za posledních OKNO_DNI dní, i když se už
// zaplacené zálohovce pohyb jen přiřadí (podle dne její úhrady); web e-shopu
// je podvržená funkce (pozadejBalik), nic se nevolá. Zakázce na míru balík
// po zaplacení nevznikne, návrh o něm proto mlčí.
//
// Část s databází jede proti DATABASE_URL (lokální testovací DB), Fio je
// podvržený fetch. Stránky a routy proti běžícímu serveru (TEST_BASE_URL)
// se shodným SESSION_SECRET; server bez RESEND_API_KEY e-maily jen zaloguje.
// Všechno, co testy vytvoří, na konci smažou.
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test --test-concurrency=1 test/zpetna-likvidace.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { navrhLikvidace, pohybyKDokladu, prectiPary, provedLikvidaci, hodnotaParu } from '../src/zpetna-likvidace.js';
import { doplnHistorii, otiskTokenu } from '../src/fio-banka.js';
import { sparujNezlikvidovane } from '../src/banka.js';
import { OKNO_DNI, balikPoPripojeniPohybu, podejBalikyPoZaplaceni } from '../src/balik-po-zaplaceni.js';
import { closeAll } from '../src/db.js';
import { klicPrijemce, stupenPodleDni } from '../src/routes/invoices.js';
import { souhrnnaUpominka } from '../src/email.js';
import { zalozNabidku } from '../src/nabidky.js';
import { zalozPoptavku } from '../src/poptavky.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

describe('bez databáze', () => {
  test('páry z formuláře: id pohybu a dokladu, nesmysly se zahodí', () => {
    assert.deepEqual(prectiPary(['12:abc', 'x:1', '7:id:s:dvojteckou', '', null]), [
      { txId: 12, docId: 'abc' }, { txId: 7, docId: 'id:s:dvojteckou' },
    ]);
    assert.deepEqual(prectiPary('3:d'), [{ txId: 3, docId: 'd' }]);
    assert.equal(hodnotaParu({ pohyb: { id: 5 }, doklad: { id: 'f-1' } }), '5:f-1');
  });

  test('stupeň upomínky podle dní po splatnosti: nejvyšší dosažený, nejméně 1', () => {
    assert.equal(stupenPodleDni(0), 1);
    assert.equal(stupenPodleDni(13), 1);
    assert.equal(stupenPodleDni(14), 2);
    assert.equal(stupenPodleDni(400), 3);
    assert.equal(stupenPodleDni(10, [{ level: 2, days: 5 }]), 2);
  });

  test('příjemce: stejné adresy v jiném pořadí a velikosti písmen jsou týž, jiný e-shop ne', () => {
    assert.equal(klicPrijemce(null, 'A@x.cz, b@y.cz'), klicPrijemce(null, 'b@y.cz,a@X.cz'));
    assert.notEqual(klicPrijemce(1, 'a@x.cz'), klicPrijemce(null, 'a@x.cz'));
  });

  test('souhrnná upomínka: všechny faktury, součet za měnu, VS jen kde se liší od čísla', () => {
    const f = (number, total, currency = 'CZK', vs = number) => ({
      invoice: { number, total_amount: total, currency, due_date: '2026-11-01' }, variableSymbol: vs, daysOverdue: 45,
    });
    const { subject, html } = souhrnnaUpominka({
      faktury: [f('21260001', 1000), f('ZF-2026', 500, 'CZK', '261234'), f('21260003', 20, 'EUR')],
      issuer: { name: 'SEIL s.r.o.' }, brand: null, level: 3, paymentDetails: { bankAccount: '123/2010', iban: 'CZ00' },
    });
    assert.match(subject, /^Předžalobní výzva k úhradě faktur 21260001, ZF-2026, 21260003$/);
    for (const cislo of ['21260001', 'ZF-2026', '21260003']) assert.ok(html.includes(cislo), cislo);
    assert.match(html, /VS 261234/);
    assert.ok(!html.includes('VS 21260001'), 'VS shodný s číslem se neopakuje');
    assert.match(html, /Celkem k úhradě \(CZK\)/);
    assert.match(html, /Celkem k úhradě \(EUR\)/);
    assert.match(html, /1\s500,00\s+Kč|1\s500,00/);
    assert.match(html, /u každé platby ten, který je u faktury v tabulce/);
    const sedm = souhrnnaUpominka({ faktury: Array.from({ length: 7 }, (_, i) => f(`F${i}`, 1)), issuer: {}, level: 1 });
    assert.match(sedm.subject, /^Upozornění na neuhrazené faktury F0, F1, F2, F3, F4, …$/);
  });
});

describe('v databázi', { skip: !process.env.DATABASE_URL && 'chybí DATABASE_URL' }, () => {
  let sql;
  const r = crypto.randomBytes(4).toString('hex');
  // Náhodná čísla, ať se nepotkají s doklady jiných testů.
  const cislo = () => String(1_000_000_000 + crypto.randomInt(0, 999_999_999)).slice(1);
  let shopId, ucetId;
  const ids = { faktury: [], objednavky: [], eshopy: [], uzivatele: [], poptavky: [] };

  const faktura = async (prepis) => {
    const id = `zl-${r}-${ids.faktury.length}`;
    await sql`INSERT INTO accounting_invoices ${sql({
      id, type: 'issued', status: 'Po splatnosti', issue_date: '2026-09-01', due_date: '2026-09-15',
      total_amount: 1000, currency: 'CZK', client_name: `Klient ${r}`, ...prepis,
    })}`;
    ids.faktury.push(id);
    return id;
  };
  const objednavka = async (prepis) => {
    const id = `zl-o-${r}-${ids.objednavky.length}`;
    await sql`INSERT INTO shop_orders ${sql({ id, shop_id: shopId, status: 'Nová', payment_method: 'Bankovní převod', ...prepis })}`;
    ids.objednavky.push(id);
    return id;
  };
  const pohyb = async (prepis) => (await sql`INSERT INTO accounting_bank_transactions ${sql({
    bank_account_id: ucetId, type: 'credit', amount: 1000, currency: 'CZK', transaction_date: '2026-09-20',
    message: `zl ${r}`, counterparty_name: `Plátce ${r}`, ...prepis,
  })} RETURNING id`)[0].id;
  const doklad = async (id) => (await sql`
    SELECT status, paid_date::text AS paid_date, bank_transaction_id FROM accounting_invoices WHERE id = ${id}`)[0];
  const mojeNavrhy = async () => {
    const { pary, nejasne } = await navrhLikvidace(sql, { od: '2026-01-01' });
    const moje = (p) => p.pohyb.message === `zl ${r}`;
    return { pary: pary.filter(moje), nejasne: nejasne.filter(moje) };
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    // E-shop se skladem (zálohovka neodeslaná do skladu má varování); bez dnů
    // expedice, ať ho automatická expedice běžícího serveru nebere.
    [{ id: shopId }] = await sql`
      INSERT INTO shops (slug, name, url, active, warehouse_email, warehouse_dispatch_days)
      VALUES (${`zl-${r}`}, 'Test ZL', 'https://example.invalid', TRUE, ${`sklad-${r}@example.invalid`}, '{}') RETURNING id`;
    [{ id: ucetId }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Test ZL ${r}`}, 'Fio banka', ${`9${cislo().slice(1)}/2010`}, 'CZK') RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM invoice_reminders WHERE invoice_id = ANY(${ids.faktury})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId} OR message = ${`zl ${r}`}`;
    await sql`DELETE FROM accounting_bank_imports WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM podani_baliku WHERE order_id = ANY(${ids.objednavky})`;
    await sql`DELETE FROM shop_order_items WHERE order_id = ANY(${ids.objednavky})`;
    await sql`DELETE FROM poptavky WHERE id = ANY(${ids.poptavky})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${ids.objednavky})`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetId}`;
    await sql`DELETE FROM shops WHERE id = ANY(${[shopId, ...ids.eshopy]})`;
    if (ids.uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${ids.uzivatele})`;
    await sql.end();
    // Tajemství e-shopu při podání balíku čte webhookSecretEshopu přes getDb().
    await closeAll();
  });

  describe('návrh a provedení', () => {
    const vs = {};
    const doklady = {};
    const pohyby = {};

    before(async () => {
      for (const k of ['vydana', 'zaplacena', 'jinaCastka', 'zalohovka', 'dobirka', 'dve', 'prijata', 'mena', 'dvePlatby', 'castkaNesedi']) vs[k] = cislo();
      doklady.vydana = await faktura({ number: `FV-${vs.vydana}` });
      doklady.zaplacena = await faktura({ number: vs.zaplacena, status: 'Zaplacena', paid_date: '2026-09-18' });
      doklady.jinaCastka = await faktura({ number: vs.jinaCastka, status: 'Zaplacena', total_amount: 999 });
      const obj = await objednavka({ order_number: vs.zalohovka });
      doklady.zalohovka = await faktura({ type: 'proforma', number: `ZF-${r}`, order_id: obj });
      const dob = await objednavka({ order_number: `D${r}`, payment_method: 'Dobírka' });
      doklady.dobirka = await faktura({ number: vs.dobirka, order_id: dob });
      doklady.dveA = await faktura({ number: `A-${vs.dve}`, total_amount: 500 });
      doklady.dveB = await faktura({ number: `B-${vs.dve}`, total_amount: 1000 });
      doklady.prijata = await faktura({ type: 'received', number: `PF${r}`, supplier_number: vs.prijata, total_amount: 700, status: 'Nezaplacena' });
      doklady.mena = await faktura({ number: vs.mena, currency: 'EUR' });
      doklady.dvePlatby = await faktura({ number: vs.dvePlatby });
      doklady.castkaNesedi = await faktura({ number: vs.castkaNesedi, total_amount: 1200 });
      await sql`INSERT INTO invoice_reminders (invoice_id, level, days_overdue, status) VALUES (${doklady.vydana}, 1, 5, 'ceka')`;

      pohyby.vydana = await pohyb({ variable_symbol: vs.vydana, transaction_date: '2026-09-21' });
      pohyby.zaplacena = await pohyb({ variable_symbol: vs.zaplacena });
      pohyby.jinaCastka = await pohyb({ variable_symbol: vs.jinaCastka });
      pohyby.zalohovka = await pohyb({ variable_symbol: vs.zalohovka });
      pohyby.dobirka = await pohyb({ variable_symbol: vs.dobirka });
      pohyby.dve = await pohyb({ variable_symbol: vs.dve });
      pohyby.prijata = await pohyb({ type: 'debit', amount: 700, variable_symbol: vs.prijata });
      pohyby.mena = await pohyb({ variable_symbol: vs.mena });
      pohyby.dvePlatby1 = await pohyb({ variable_symbol: vs.dvePlatby, amount: 400 });
      pohyby.dvePlatby2 = await pohyb({ variable_symbol: vs.dvePlatby, amount: 600 });
      pohyby.castkaNesedi = await pohyb({ variable_symbol: vs.castkaNesedi });
      pohyby.stary = await pohyb({ variable_symbol: vs.vydana, transaction_date: '2025-12-31' });
    });

    test('navrhne jen jednoznačné páry ve správném směru a měně', async () => {
      const { pary, nejasne } = await mojeNavrhy();
      const par = (txId) => pary.find(p => p.pohyb.id === txId);

      assert.equal(par(pohyby.vydana)?.doklad.id, doklady.vydana, 'VS proti posledním číslicím čísla faktury');
      assert.equal(par(pohyby.vydana).akce, 'zaplati');
      assert.equal(par(pohyby.vydana).zaskrtnout, true);

      assert.equal(par(pohyby.zaplacena)?.doklad.id, doklady.zaplacena);
      assert.equal(par(pohyby.zaplacena).akce, 'pripoji', 'zaplacené jen přiřadí pohyb');
      assert.equal(par(pohyby.jinaCastka), undefined, 'zaplacená s jinou částkou se nenavrhuje');

      assert.equal(par(pohyby.zalohovka)?.doklad.id, doklady.zalohovka, 'zálohovka podle čísla objednávky');
      assert.equal(par(pohyby.zalohovka).zaskrtnout, false, 'objednávka neodešla do skladu: nezaškrtnuto');
      assert.match(par(pohyby.zalohovka).varovani.join(' '), /neodešla do skladu/);

      assert.equal(par(pohyby.dobirka), undefined, 'dobírka podle čísla ne');
      assert.equal(par(pohyby.dve)?.doklad.id, doklady.dveB, 'dva kandidáti: rozhodne přesná částka');
      assert.equal(par(pohyby.prijata)?.doklad.id, doklady.prijata, 'výdaj k přijaté podle čísla od dodavatele');
      assert.equal(par(pohyby.mena), undefined, 'jiná měna ne');
      assert.equal(par(pohyby.stary), undefined, 'starší než zadaný den ne');

      assert.equal(par(pohyby.castkaNesedi)?.zaskrtnout, false, 'částka nesedí: nezaškrtnuto');
      assert.match(par(pohyby.castkaNesedi).varovani.join(' '), /Částka platby se liší/);

      assert.equal(par(pohyby.dvePlatby1), undefined);
      assert.equal(par(pohyby.dvePlatby2), undefined);
      assert.deepEqual(nejasne.filter(n => n.kandidati.some(d => d.id === doklady.dvePlatby)).map(n => n.pohyb.id).sort(),
        [pohyby.dvePlatby1, pohyby.dvePlatby2].sort(), 'dvě platby na jeden doklad jsou nejasné');
    });

    test('provedení: zaplatí ke dni platby, zaplacenému přiřadí pohyb, zruší čekající upomínky', async () => {
      const v = await provedLikvidaci(sql, { pary: [
        { txId: pohyby.vydana, docId: doklady.vydana },
        { txId: pohyby.zaplacena, docId: doklady.zaplacena },
        { txId: pohyby.prijata, docId: doklady.prijata },
        { txId: pohyby.mena, docId: doklady.prijata },        // doklad už je zlikvidovaný
        { txId: pohyby.dobirka, docId: doklady.prijata },     // příjem k přijaté: špatný směr
      ] });
      assert.deepEqual(v, { zaplaceno: 2, pripojeno: 1, preskoceno: 2 });
      assert.deepEqual(await doklad(doklady.vydana), { status: 'Zaplacena', paid_date: '2026-09-21', bank_transaction_id: pohyby.vydana });
      assert.deepEqual(await doklad(doklady.zaplacena), { status: 'Zaplacena', paid_date: '2026-09-18', bank_transaction_id: pohyby.zaplacena });
      assert.equal((await doklad(doklady.prijata)).status, 'Zaplacena');
      const [{ status }] = await sql`SELECT status FROM invoice_reminders WHERE invoice_id = ${doklady.vydana}`;
      assert.equal(status, 'zrusena');
      const [{ matched_invoice_id }] = await sql`SELECT matched_invoice_id FROM accounting_bank_transactions WHERE id = ${pohyby.dobirka}`;
      assert.equal(matched_invoice_id, null);

      // Podruhé se už nic nenavrhne ani neprovede.
      const { pary } = await mojeNavrhy();
      assert.ok(!pary.some(p => [pohyby.vydana, pohyby.zaplacena, pohyby.prijata].includes(p.pohyb.id)));
      assert.deepEqual(await provedLikvidaci(sql, { pary: [{ txId: pohyby.vydana, docId: doklady.vydana }] }),
        { zaplaceno: 0, pripojeno: 0, preskoceno: 1 });
    });
  });

  describe('varování podle e-shopu a zrušené párování', () => {
    const dnes = prazskeDatum(new Date());
    const nedavno = pridejDny(dnes, -2);
    const davno = pridejDny(dnes, -(OKNO_DNI + 6));
    const e = {};
    const p = {};
    let uzivatel;

    // Bez dnů expedice: automatická expedice běžícího serveru e-shop nebere.
    const eshop = async (klic, { sklad = '', balik = false } = {}) => {
      const [{ id }] = await sql`
        INSERT INTO shops (slug, name, url, active, webhook_secret, warehouse_email, warehouse_dispatch_days,
                           balik_po_zaplaceni, balik_po_zaplaceni_od)
        VALUES (${`zl-${klic}-${r}`}, ${`Test ZL ${klic}`}, 'http://127.0.0.1:9', TRUE, ${`tajemstvi-${r}`},
                ${sklad}, '{}', ${balik}, ${balik ? new Date(Date.now() - 3_600_000) : null})
        RETURNING id`;
      ids.eshopy.push(id);
      return id;
    };
    /** Převod se zálohovkou a nespárovaný příjem s VS čísla objednávky ke dni `den`. */
    const prevod = async (eshopId, { den = nedavno, tracking = '' } = {}) => {
      const vsObj = cislo();
      const oid = await objednavka({
        shop_id: eshopId, order_number: vsObj, status: 'Přijata', email: `zl-${r}@example.invalid`,
        pickup_point_id: '12345', pickup_point_name: 'Brno', tracking_number: tracking,
      });
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${oid}, 'C123', 'Toner', 1, 1000)`;
      const zf = await faktura({ type: 'proforma', status: 'Nezaplacena', number: `ZFP-${cislo()}`, order_id: oid, shop_id: eshopId });
      const tx = await pohyb({ variable_symbol: vsObj, transaction_date: den });
      return { oid, zf, tx, cislo: vsObj };
    };
    const paryPohybu = async (now) => {
      const { pary } = await navrhLikvidace(sql, { od: '2026-01-01', ...(now ? { now } : {}) });
      return (x) => pary.find(par => par.pohyb.id === x.tx);
    };

    before(async () => {
      e.bezSkladu = await eshop('bez');
      e.sklad = await eshop('sklad', { sklad: `sklad-${r}@example.invalid` });
      e.balik = await eshop('balik', { balik: true });
      e.skladBalik = await eshop('sklad-balik', { sklad: `sklad-${r}@example.invalid`, balik: true });
      p.bezSkladu = await prevod(e.bezSkladu);
      p.sklad = await prevod(e.sklad);
      p.balik = await prevod(e.balik);
      p.balikDavno = await prevod(e.balik, { den: davno });
      p.balikSeZasilkou = await prevod(e.balik, { tracking: 'Z1234567890' });
      p.skladBalik = await prevod(e.skladBalik);
      p.skladBalikDavno = await prevod(e.skladBalik, { den: davno });
      [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active) VALUES (${`zl-${r}@example.invalid`}, 'x', TRUE) RETURNING id`;
      ids.uzivatele.push(uzivatel.id);
    });

    test('zálohovka: e-shop bez skladu a bez balíku nevaruje, se skladem a s balíkem po zaplacení podle pravdy', async () => {
      const par = await paryPohybu();
      const varovani = (x) => par(x).varovani.join(' ');

      assert.equal(par(p.bezSkladu)?.doklad.id, p.bezSkladu.zf);
      assert.deepEqual([par(p.bezSkladu).varovani, par(p.bezSkladu).zaskrtnout], [[], true], 'Dílna bez přepínače: po zaplacení nic neodejde');

      assert.equal(varovani(p.sklad), `Objednávka #${p.sklad.cislo} ještě neodešla do skladu: po zaplacení ji může poslat ranní expedice.`);
      assert.equal(par(p.sklad).zaskrtnout, false);

      assert.equal(varovani(p.balik), `Objednávka #${p.balik.cislo} ještě nemá balík Zásilkovny: po zaplacení se může hned podat.`);
      assert.equal(par(p.balik).zaskrtnout, false);
      assert.ok(!/skladu|expedice/.test(varovani(p.balik)), 'e-shop bez skladu o skladu nemluví');
      assert.deepEqual([par(p.balikDavno).varovani, par(p.balikDavno).zaskrtnout], [[], true], `platba starší ${OKNO_DNI} dní: automat balík nepodá`);
      assert.deepEqual([par(p.balikSeZasilkou).varovani, par(p.balikSeZasilkou).zaskrtnout], [[], true], 'balík už je');

      assert.equal(varovani(p.skladBalik),
        `Objednávka #${p.skladBalik.cislo} ještě neodešla do skladu: po zaplacení se může hned podat balík Zásilkovny a ranní expedice ji pak může poslat do skladu.`);
      assert.equal(varovani(p.skladBalikDavno), `Objednávka #${p.skladBalikDavno.cislo} ještě neodešla do skladu: po zaplacení ji může poslat ranní expedice.`);

      // Okno automatu se posouvá s dnem: za 13 dní je i dnešní-2 platba mimo.
      const pozdeji = await paryPohybu(new Date(Date.now() + (OKNO_DNI - 1) * 86_400_000));
      assert.deepEqual([pozdeji(p.balik).varovani, pozdeji(p.balik).zaskrtnout], [[], true]);
    });

    test('zakázka na míru: balík po platbě nečeká a nepodá se, návrh nevaruje a pár je zaškrtnutý', async () => {
      const zakazka = async () => {
        const x = await prevod(e.balik);
        const poptavka = await zalozPoptavku(sql, {
          shopId: e.balik, zdroj: 'rucne', typ: 'Upletení', nazev: `ZL ${r}`, jmeno: 'Jana', email: `zl-${r}@example.invalid`, telefon: '', firma: '', ico: '',
          jazyk: 'cs', zprava: '', udaje: [], polozky: [{ sku: 'PRACE', nazev: 'Práce pletařky', pocet: 1, cenaZaKus: 1000, poznamka: '' }],
        });
        ids.poptavky.push(poptavka.id);
        const n = await zalozNabidku(sql, poptavka.id);
        await sql`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), zaplaceno_at = NOW(), shop_order_id = ${x.oid}, na_miru = TRUE WHERE id = ${n.id}`;
        return x;
      };
      const nezaplacena = await zakazka();
      const zaplacena = await zakazka();
      await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${nedavno} WHERE id = ${zaplacena.zf}`;
      const par = await paryPohybu();
      for (const [x, akce] of [[nezaplacena, 'zaplati'], [zaplacena, 'pripoji']]) {
        assert.deepEqual([par(x)?.akce, par(x).varovani, par(x).zaskrtnout, par(x).balik], [akce, [], true, false], akce);
      }
      assert.deepEqual([...await balikPoPripojeniPohybu(sql, [zaplacena.zf])], []);
      const volani = [];
      await provedLikvidaci(sql, {
        pary: [nezaplacena, zaplacena].map((x) => ({ txId: x.tx, docId: x.zf })),
        poZaplaceni: { pozadejBalik: async (_log, _brand, order) => { volani.push(order.order_number); return { ok: true, httpStatus: 200 }; }, notify: async () => {} },
      });
      assert.equal((await doklad(nezaplacena.zf)).status, 'Zaplacena');
      assert.deepEqual(volani, []);
    });

    test('pohyb se zrušeným párováním je v návrhu nezaškrtnutý s varováním', async () => {
      const v = cislo();
      const f = await faktura({ number: v });
      const tx = await pohyb({ variable_symbol: v, matched_by: uzivatel.id });
      const par = await paryPohybu();
      assert.equal(par({ tx })?.doklad.id, f, 'pár se navrhne');
      assert.equal(par({ tx }).zaskrtnout, false);
      assert.deepEqual(par({ tx }).varovani, ['Párování této platby někdo ručně zrušil.']);
      // Okno Zlikvidovat bankou na detailu faktury ho nabízí dál.
      const [dok] = await sql`SELECT i.*, NULL AS order_number FROM accounting_invoices i WHERE id = ${f}`;
      assert.equal((await pohybyKDokladu(sql, { doklad: dok, limit: 500 }))[0]?.id, tx);
    });

    test('provedení: balík po zaplacení jen u platby z posledních dní, starší platba ho nepodá', async () => {
      const volani = [];
      const pozadejBalik = async (_log, _brand, order) => {
        volani.push(order.order_number);
        await sql`UPDATE shop_orders SET tracking_number = ${`Z${crypto.randomInt(1e9, 9e9)}`} WHERE id = ${order.id}`;
        return { ok: true, httpStatus: 200 };
      };
      const znacka = async (id) => ({ id, slug: `zl-${r}`, url: 'http://127.0.0.1:9' });
      const v = await provedLikvidaci(sql, {
        pary: [{ txId: p.balik.tx, docId: p.balik.zf }, { txId: p.balikDavno.tx, docId: p.balikDavno.zf }],
        poZaplaceni: { pozadejBalik, znacka, notify: async () => {} },
      });
      assert.deepEqual(v, { zaplaceno: 2, pripojeno: 0, preskoceno: 0 });
      assert.equal((await doklad(p.balik.zf)).status, 'Zaplacena');
      assert.equal((await doklad(p.balikDavno.zf)).status, 'Zaplacena');
      assert.deepEqual(volani, [p.balik.cislo], 'web e-shopu jen pro nedávnou platbu');
      const cisla = await sql`SELECT id, tracking_number FROM shop_orders WHERE id = ANY(${[p.balik.oid, p.balikDavno.oid]})`;
      const cisloZasilky = (oid) => cisla.find(o => o.id === oid).tracking_number;
      assert.match(cisloZasilky(p.balik.oid), /^Z\d+$/);
      assert.equal(cisloZasilky(p.balikDavno.oid), '', `platba starší ${OKNO_DNI} dní balík nepodá`);
    });

    test('už zaplacená zálohovka: přiřazení pohybu varuje podle dne úhrady a po provedení podá balík jen u nedávné úhrady', async () => {
      const volani = [];
      const pozadejBalik = async (_log, _brand, order) => {
        volani.push(order.order_number);
        await sql`UPDATE shop_orders SET tracking_number = ${`Z${crypto.randomInt(1e9, 9e9)}`} WHERE id = ${order.id}`;
        return { ok: true, httpStatus: 200 };
      };
      const znacka = async (id) => ({ id, slug: `zl-${r}`, url: 'http://127.0.0.1:9' });
      const poZaplaceni = { pozadejBalik, znacka, notify: async () => {} };
      // Ruční úhrada před dnem zapnutí přepínače (e-shop ho zapnul před hodinou),
      // pohyb s VS a přesnou částkou dorazil až teď: sám se nespáruje (zálohovka je zaplacená).
      const rucne = async (eshopId, den) => {
        const x = await prevod(eshopId, { den });
        await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${den}, modified_at = NOW() - INTERVAL '3 days' WHERE id = ${x.zf}`;
        return x;
      };
      const nedavna = await rucne(e.balik, pridejDny(dnes, -3));
      const stara = await rucne(e.balik, davno);
      const bezPrepinace = await rucne(e.bezSkladu, pridejDny(dnes, -3));

      // Ruční úhradu před dnem zapnutí automat nebere (fáze 1), až přiřazený pohyb by ji pustil.
      for (const x of [nedavna, stara]) {
        assert.deepEqual(await podejBalikyPoZaplaceni(sql, null, { orderId: x.oid, ...poZaplaceni, pozadej: pozadejBalik }), []);
      }
      assert.deepEqual(volani, []);

      const par = await paryPohybu();
      assert.deepEqual([par(nedavna)?.akce, par(nedavna).zaskrtnout, par(nedavna).balik], ['pripoji', false, true]);
      assert.deepEqual(par(nedavna).varovani, [`Objednávka #${nedavna.cislo} ještě nemá balík Zásilkovny: po přiřazení platby se může hned podat.`]);
      assert.deepEqual([par(stara)?.akce, par(stara).varovani, par(stara).zaskrtnout, par(stara).balik], ['pripoji', [], true, false],
        `úhrada starší ${OKNO_DNI} dní: automat balík nepodá ani po přiřazení`);
      assert.deepEqual([par(bezPrepinace)?.akce, par(bezPrepinace).varovani, par(bezPrepinace).zaskrtnout], ['pripoji', [], true], 'e-shop bez přepínače');
      // Okno Zlikvidovat bankou a Spárovat v Bance počítají totéž.
      assert.deepEqual([...await balikPoPripojeniPohybu(sql, [nedavna.zf, stara.zf, bezPrepinace.zf])], [nedavna.zf]);

      const v = await provedLikvidaci(sql, {
        pary: [{ txId: nedavna.tx, docId: nedavna.zf }, { txId: stara.tx, docId: stara.zf }], poZaplaceni,
      });
      assert.deepEqual(v, { zaplaceno: 0, pripojeno: 2, preskoceno: 0 });
      assert.deepEqual(volani, [nedavna.cislo], 'balík hned po přiřazení jen u nedávné úhrady');
      for (const [x, den] of [[nedavna, pridejDny(dnes, -3)], [stara, davno]]) {
        assert.deepEqual(await doklad(x.zf), { status: 'Zaplacena', paid_date: den, bank_transaction_id: x.tx }, 'den úhrady zůstane');
      }
      const cisla = await sql`SELECT id, tracking_number FROM shop_orders WHERE id = ANY(${[nedavna.oid, stara.oid]})`;
      assert.match(cisla.find(o => o.id === nedavna.oid).tracking_number, /^Z\d+$/);
      assert.equal(cisla.find(o => o.id === stara.oid).tracking_number, '');
    });
  });

  test('okno na detailu faktury: jen nezlikvidované pohyby správného směru, nahoře VS a částka', async () => {
    const v = cislo();
    const id = await faktura({ number: v, total_amount: 2420.5 });
    const [dok] = await sql`SELECT i.*, NULL AS order_number FROM accounting_invoices i WHERE id = ${id}`;
    const jiny = await pohyb({ variable_symbol: '', amount: 2420.5, transaction_date: '2026-12-01' });
    const sVs = await pohyb({ variable_symbol: `00${v}`, amount: 100, transaction_date: '2026-10-01' });
    const vydaj = await pohyb({ type: 'debit', variable_symbol: v, amount: 2420.5 });
    const zlikvidovany = await pohyb({ variable_symbol: v, amount: 2420.5 });
    await sql`UPDATE accounting_bank_transactions SET matched_invoice_id = ${ids.faktury[0]} WHERE id = ${zlikvidovany}`;

    const moje = (await pohybyKDokladu(sql, { doklad: dok, limit: 500 })).filter(p => p.message === `zl ${r}`);
    const poradi = moje.map(p => p.id);
    assert.ok(!poradi.includes(vydaj), 'výdaj k vydané faktuře ne');
    assert.ok(!poradi.includes(zlikvidovany), 'zlikvidovaný ne');
    assert.ok(poradi.indexOf(sVs) < poradi.indexOf(jiny), 'shoda VS je nad shodou částky');
    assert.equal(moje.find(p => p.id === sVs).vs_sedi, true);
    assert.equal(moje.find(p => p.id === jiny).castka_sedi, true);
    const castkou = (await pohybyKDokladu(sql, { doklad: dok, q: '2 420,5', limit: 500 })).map(p => p.id);
    assert.ok(castkou.includes(jiny) && !castkou.includes(sVs), 'hledání částky s mezerou a čárkou');
  });

  describe('doplnění starších pohybů z Fio', () => {
    const TOKEN = 'h'.repeat(32) + r;
    const cisloUctu = '8' + cislo().slice(1);
    const fioPohyb = (id, objem, vsP, datum) => ({
      column22: { value: id }, column0: { value: `${datum}+0100` }, column1: { value: objem }, column14: { value: 'CZK' },
      column5: vsP ? { value: vsP } : null, column16: { value: `zl ${r}` },
    });
    const vypis = (transakce) => ({ accountStatement: { info: { accountId: cisloUctu, bankId: '2010', currency: 'CZK' }, transactionList: { transaction: transakce } } });
    let odpoved;
    const adresy = [];
    const fetchImpl = async (url) => { adresy.push(url); const { status = 200, json } = odpoved(); return { status, ok: status === 200, json: async () => json }; };
    let novyUcet;

    after(async () => {
      await sql`DELETE FROM fio_stahovani WHERE token_otisk = ${otiskTokenu(TOKEN)}`;
      if (novyUcet) {
        await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${novyUcet}`;
        await sql`DELETE FROM accounting_bank_imports WHERE bank_account_id = ${novyUcet}`;
        await sql`DELETE FROM accounting_bank_accounts WHERE id = ${novyUcet}`;
      }
    });

    test('uloží pohyby od zadaného dne jako import, nepáruje je a dodatečné párování je nebudí', async () => {
      const v = cislo();
      const id = await faktura({ number: v, status: 'Nezaplacena' });
      odpoved = () => ({ json: vypis([fioPohyb(`${r}h1`, 1000, v, '2026-10-02'), fioPohyb(`${r}h2`, -50, null, '2026-10-03')]) });
      const cekani = [];
      const { vysledky } = await doplnHistorii(sql, { od: '2026-01-01', tokeny: [TOKEN], fetchImpl, now: () => new Date('2026-12-16T10:00:00Z'), cekej: async (ms) => { cekani.push(ms); } });
      assert.deepEqual(adresy.at(-1).split('/').slice(-3, -1), ['2026-01-01', '2026-12-16']);
      assert.equal(vysledky[0].imported, 2);
      novyUcet = vysledky[0].bankAccountId;
      assert.deepEqual(cekani, [], 'bez předchozího dotazu se nečeká');
      const radky = await sql`SELECT import_id, matched_invoice_id FROM accounting_bank_transactions WHERE external_id IN (${`${r}h1`}, ${`${r}h2`})`;
      assert.equal(radky.length, 2);
      assert.ok(radky.every(x => x.import_id && x.matched_invoice_id === null), 'uloženo jako import, nespárováno');
      const [imp] = await sql`SELECT format, rows_imported, date_from::text AS od FROM accounting_bank_imports WHERE id = ${radky[0].import_id}`;
      assert.deepEqual(imp, { format: 'fio_api', rows_imported: 2, od: '2026-01-01' });
      const [stav] = await sql`SELECT stazeno_do FROM fio_stahovani WHERE token_otisk = ${otiskTokenu(TOKEN)}`;
      assert.equal(stav.stazeno_do, null, 'pravidelné stahování se neposouvá');

      await sparujNezlikvidovane(sql, { now: new Date('2026-12-16T10:00:00Z') });
      assert.equal((await doklad(id)).status, 'Nezaplacena', 'import dodatečné párování nebudí');
    });

    test('před chvílí se stahovalo: počká; co už v systému je, přeskočí; 422 řekne, že je potřeba odemknout', async () => {
      const cekani = [];
      const { vysledky } = await doplnHistorii(sql, { tokeny: [TOKEN], fetchImpl, now: () => new Date('2026-12-16T10:00:10Z'), cekej: async (ms) => { cekani.push(ms); } });
      assert.equal(cekani.length, 1);
      assert.ok(cekani[0] > 20_000 && cekani[0] <= 31_000, `čeká ${cekani[0]} ms`);
      assert.equal(vysledky[0].imported, 0);
      assert.equal(vysledky[0].skipped, 2);
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM accounting_bank_imports WHERE bank_account_id = ${novyUcet}`;
      assert.equal(n, 1, 'import bez nového pohybu se nezakládá');

      odpoved = () => ({ status: 422 });
      const chyba = await doplnHistorii(sql, { tokeny: [TOKEN], fetchImpl, now: () => new Date('2026-12-16T11:00:00Z'), cekej: async () => {} });
      assert.equal(chyba.vysledky[0].odemknout, true);
      assert.match(chyba.vysledky[0].chyba, /starší 90 dní/);
      assert.ok(!chyba.vysledky[0].chyba.includes(TOKEN), 'token v chybě není');
    });
  });
});

describe('stránky a routy', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const cislo = () => String(1_000_000_000 + crypto.randomInt(0, 999_999_999)).slice(1);
  let sql; let sid; let req; let uzivatel; let ucetId;
  const faktury = [];

  const faktura = async (prepis) => {
    const id = `zls-${r}-${faktury.length}`;
    await sql`INSERT INTO accounting_invoices ${sql({
      id, type: 'issued', status: 'Po splatnosti', issue_date: '2026-09-01', due_date: '2026-09-15',
      amount: 1000, vat_amount: 0, total_amount: 1000, currency: 'CZK', client_name: `Klient ${r}`, ...prepis,
    })}`;
    faktury.push(id);
    return id;
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`zls-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    ({ sid } = await prihlas(sql, uzivatel.id));
    req = pozadavky((await prihlas(sql, uzivatel.id)).cookie);
    [{ id: ucetId }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Test ZLS ${r}`}, 'Fio banka', ${`7${cislo().slice(1)}/2010`}, 'CZK') RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM invoice_emails WHERE invoice_id = ANY(${faktury})`;
    await sql`DELETE FROM invoice_reminders WHERE invoice_id = ANY(${faktury})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetId}`;
    await sql`DELETE FROM session WHERE user_id = ${uzivatel.id}`.catch(() => sql`DELETE FROM session WHERE sid = ${sid}`);
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('zpětná likvidace: stránka navrhne pár a formulář ho zlikviduje', async () => {
    const v = cislo();
    const id = await faktura({ number: v });
    const [{ id: tx }] = await sql`INSERT INTO accounting_bank_transactions ${sql({
      bank_account_id: ucetId, type: 'credit', amount: 1000, currency: 'CZK', transaction_date: '2026-10-05',
      variable_symbol: v, message: `zls ${r}`,
    })} RETURNING id`;
    const stranka = await req.get('/ucetnictvi/banka/zpetna-likvidace');
    assert.equal(stranka.status, 200);
    const html = await stranka.text();
    assert.ok(html.includes(`value="${tx}:${id}"`), 'pár je v návrhu');
    assert.match(html, new RegExp(`value="${tx}:${id}" checked`), 'bez varování předem zaškrtnutý');

    const odeslano = await req.post('/ucetnictvi/banka/zpetna-likvidace', { od: '2026-01-01', pary: `${tx}:${id}` });
    assert.equal(odeslano.status, 302);
    assert.match(odeslano.headers.get('location'), /hotovo=1&zaplaceno=1&pripojeno=0&preskoceno=0/);
    const [d] = await sql`SELECT status, paid_date::text AS paid_date FROM accounting_invoices WHERE id = ${id}`;
    assert.deepEqual(d, { status: 'Zaplacena', paid_date: '2026-10-05' });
    const po = await (await req.get(odeslano.headers.get('location'))).text();
    assert.match(po, /Zlikvidováno: 1 doklad zaplacený/);
  });

  test('detail faktury: tlačítko Zlikvidovat bankou, pohyby z API a párování zpět na detail', async () => {
    const v = cislo();
    const id = await faktura({ number: v, total_amount: 777 });
    const [{ id: tx }] = await sql`INSERT INTO accounting_bank_transactions ${sql({
      bank_account_id: ucetId, type: 'credit', amount: 777, currency: 'CZK', transaction_date: '2026-11-02',
      variable_symbol: v, message: `zls ${r}`, counterparty_name: `Plátce ${r}`,
    })} RETURNING id`;
    const detail = await req.get(`/ucetnictvi/vydane-faktury/${id}`);
    const adresa = detail.status === 302 ? detail.headers.get('location') : `/ucetnictvi/vydane-faktury/${id}`;
    const html = await (await req.get(adresa)).text();
    assert.match(html, /data-likvidovat-bankou/);
    assert.match(html, /id="modalLikvidaceBankou"/);

    const api = await req.get(`/api/banka/pohyby?doklad=${id}`);
    assert.equal(api.status, 200);
    const { pohyby } = await api.json();
    assert.equal(pohyby[0].id, tx, 'pohyb se shodným VS je první');
    assert.equal(pohyby[0].vs_sedi, true);

    const navrat = `/ucetnictvi/vydane-faktury/${id}`;
    const par = await req.post(`/ucetnictvi/banka/${tx}/parovat`, { document_type: 'invoice', document_id: id, redirect_to: navrat });
    assert.equal(par.status, 302);
    // Návrat na detail, adresu přepíše vrstva veřejných ID (src/verejne-adresy.js).
    const [{ public_id }] = await sql`SELECT public_id FROM accounting_invoices WHERE id = ${id}`;
    assert.ok([navrat, `/ucetnictvi/vydane-faktury/${public_id}`].includes(par.headers.get('location')), par.headers.get('location'));
    const [d] = await sql`SELECT status, bank_transaction_id FROM accounting_invoices WHERE id = ${id}`;
    assert.deepEqual(d, { status: 'Zaplacena', bank_transaction_id: tx });

    const poParovani = await (await req.get(adresa)).text();
    assert.match(poParovani, /data-sparovany-pohyb/, 'karta se spárovaným pohybem');
    assert.ok(!/data-likvidovat-bankou/.test(poParovani), 'zlikvidovanou fakturu už nenabízí');

    // Zlikvidovaný pohyb jiná faktura nepřebere (otevřené okno ve druhé kartě).
    const jina = await faktura({ number: cislo() });
    await req.post(`/ucetnictvi/banka/${tx}/parovat`, { document_type: 'invoice', document_id: jina, redirect_to: navrat });
    const [{ matched_invoice_id }] = await sql`SELECT matched_invoice_id FROM accounting_bank_transactions WHERE id = ${tx}`;
    assert.equal(matched_invoice_id, id);
  });

  test('hromadné upomínky: jeden e-mail na příjemce, přeskočí faktury mimo splatnost a bez e-mailu', async () => {
    const a1 = await faktura({ number: `U1-${r}`, client_email: `klient-${r}@example.cz` });
    const a2 = await faktura({ number: `U2-${r}`, client_email: `KLIENT-${r}@example.cz` });
    const b = await faktura({ number: `U3-${r}`, client_email: `jiny-${r}@example.cz`, due_date: pridejDny(prazskeDatum(new Date()), -5) });
    const nezaplacena = await faktura({ number: `U4-${r}`, status: 'Nezaplacena', client_email: `klient-${r}@example.cz` });
    const bezEmailu = await faktura({ number: `U5-${r}`, client_name: `Nikdo ${r}` });

    const res = await req.post('/ucetnictvi/vydane-faktury/upominky-vybrane', new URLSearchParams([
      ...[a1, a2, b, nezaplacena, bezEmailu].map(id => ['ids', id]), ['level', 'auto'], ['navrat', '/ucetnictvi/vydane-faktury?status=Po%20splatnosti'],
    ]));
    assert.equal(res.status, 302);
    const kam = new URL(res.headers.get('location'), 'http://x');
    assert.equal(kam.pathname, '/ucetnictvi/vydane-faktury');
    assert.equal(kam.searchParams.get('status'), 'Po splatnosti', 'filtr seznamu zůstane');
    assert.deepEqual(Object.fromEntries(['emailu', 'faktur', 'preskoceno', 'bezEmailu', 'chyb'].map(k => [k, kam.searchParams.get(k)])),
      { emailu: '2', faktur: '3', preskoceno: '1', bezEmailu: '1', chyb: null });

    const zaznamy = await sql`SELECT invoice_id, subject, status, reminder_level FROM invoice_emails WHERE invoice_id = ANY(${[a1, a2, b]}) ORDER BY invoice_id`;
    assert.equal(zaznamy.length, 3);
    assert.ok(zaznamy.every(z => z.status === 'odeslano'));
    const predmet = (id) => zaznamy.find(z => z.invoice_id === id).subject;
    assert.equal(predmet(a1), predmet(a2), 'obě faktury téhož klienta jedním e-mailem');
    assert.match(predmet(a1), new RegExp(`U1-${r}, U2-${r}`));
    assert.equal(zaznamy.find(z => z.invoice_id === a1).reminder_level, 3, 'auto: přes 30 dní po splatnosti je 3. stupeň');
    assert.equal(zaznamy.find(z => z.invoice_id === b).reminder_level, 1, 'b: méně dní, nižší stupeň');
    const upominky = await sql`SELECT invoice_id, status FROM invoice_reminders WHERE invoice_id = ANY(${[a1, a2, b]})`;
    assert.equal(upominky.length, 3);
    assert.ok(upominky.every(u => u.status === 'odeslana'));

    const seznam = await (await req.get(res.headers.get('location'))).text();
    assert.match(seznam, /Odesláno: 2 upomínky za 3 faktury/);
    assert.match(seznam, /Přeskočeno: 1 faktura/);
    assert.match(seznam, /Bez e-mailu: 1 faktura/);
  });

  test('Banka: tlačítka a hlášky doplnění starších pohybů', async () => {
    const html = await (await req.get('/ucetnictvi/banka?historie=odemknout&nove=0&od=2026-01-01')).text();
    assert.match(html, /data-zpetna-likvidace/);
    assert.match(html, /data-historie="odemknout"/);
    const ok = await (await req.get('/ucetnictvi/banka?historie=ok&nove=245&od=2026-01-01')).text();
    assert.match(ok, /se doplnilo 245 starších pohybů od 1\. 1\. 2026/);
    const chyba = await (await req.get('/ucetnictvi/banka?historie=chyba&zprava=%3Cb%3Ex%3C%2Fb%3E')).text();
    assert.match(chyba, /Starší pohyby se nedoplnily: &lt;b&gt;x&lt;\/b&gt;/, 'zpráva z adresy se escapuje');
  });
});
