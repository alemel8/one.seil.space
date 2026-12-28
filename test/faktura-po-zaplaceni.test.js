// Konečná faktura hned po zaplacení zálohovky k objednávce ze schválené
// nabídky (src/nabidky-po-zaplaceni.js, vystavFakturuPoZaplaceni
// v src/vyrizeni-objednavky.js) a připomínka platby s větou o zakázce.
//
// Část A bez databáze: text připomínky. Část B s lokální databází v procesu
// testu: stažení z Fio (bez tokenů, jen záchranná síť), DUZP = den platby,
// e-mail a řádek v invoice_emails, nižší platba (jeden push, objednávka
// nejde do skladu, doplatek dokončí, přijmout nižší vystaví), pohyb v jiné
// měně, ruční stav bez pohybu, smazaná faktura znovu nevznikne, faktura od
// člověka, souběh s vyřízením a ručním „Vystavit fakturu“, sledování zásilek
// (vyřízení bez druhé faktury a bez e-mailu) a objednávky mimo nabídky beze
// změny. Část C proti serveru: ruční párování, ruční stav a přijmout nižší
// platbu přes routy, po ní i závazné potvrzení vybrané pletařce.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4022 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/faktura-po-zaplaceni.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { pripominkaPlatby } from '../src/email.js';
import { schvalitNabidku, udajeObjednavkyZFormulare } from '../src/nabidky-objednavka.js';
import { poZruseniParovani, zpracujZaplaceneNabidky } from '../src/nabidky-po-zaplaceni.js';
import { zalozNabidku } from '../src/nabidky.js';
import { zalozPoptavku } from '../src/poptavky.js';
import { registrujUcetEshopu, zalozPletarku } from '../src/pletarky.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { stahniZFio } from '../src/fio-banka.js';
import { objednavkySeStavemSkladu } from '../src/expedice.js';
import { tikSledovaniZasilek } from '../src/sledovani-zasilek.js';
import { podZamkemObjednavky, vyridObjednavku } from '../src/vyrizeni-objednavky.js';
import { closeAll } from '../src/db.js';
import { closeBrowser } from '../src/pdf.js';

// Odeslání v procesu testu nesmí nikdy dojít do Resendu.
delete process.env.RESEND_API_KEY;

const FORMULAR = {
  jmeno: 'Jana', prijmeni: 'Platící', firma: '', ico: '', dic: '', telefon: '777 123 456',
  ulice: 'Dlouhá 1', mesto: 'Brno', psc: '602 00', stat: '', vydejni_misto_id: '12345', vydejni_misto_nazev: 'Brno (trafika)',
  platba: 'transfer',
};

// ── A) bez databáze ─────────────────────────────────────────

describe('připomínka platby', () => {
  const zprava = {
    brand: { name: 'Dílna', color_primary: '#B5536B', support_email: '' }, issuer: {},
    order: { order_number: '261292402' }, items: [], proforma: { number: 'ZF1', total_amount: 100, currency: 'CZK', issue_date: '2026-12-03' },
    paymentDetails: { iban: '', variableSymbol: '261292402' },
  };
  test('objednávka z nabídky: „pustíme se do vaší zakázky“, jinak beze změny', () => {
    assert.ok(pripominkaPlatby({ ...zprava, zNabidky: true }).html.includes('Jakmile platba dorazí, pustíme se do vaší zakázky.'));
    const bezna = pripominkaPlatby(zprava).html;
    assert.ok(bezna.includes('Jakmile peníze přijdou, objednávku vám připravíme k odeslání.'));
    assert.ok(!bezna.includes('zakázky'));
  });
});

// ── B) s lokální databází ───────────────────────────────────

describe('faktura po zaplacení zálohovky', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { shops: [], poptavky: [], orders: [] };
  let sql; let eshop; let ucet;
  const log = { info() {}, warn() {}, error() {} };
  const pushe = [];
  const notify = async (payload) => { pushe.push(payload); };
  const odeslane = [];
  const posta = async (_sql, order, faktura, volby) => { odeslane.push({ order: order.id, faktura: faktura.id, ...volby }); };
  const email = (kdo) => `${kdo}-${r}@platba-test.cz`;
  let pohybu = 0;

  /** Schválená nabídka převodem: { p, n, orderId, proforma }. */
  async function schvalena(kdo, cena = 4589) {
    const p = await zalozPoptavku(sql, {
      shopId: eshop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Platba ${r}`, jmeno: 'Jana Platící',
      email: email(kdo), telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [{ sku: 'SVETR', nazev: 'Svetr', pocet: 1, cenaZaKus: cena, poznamka: '' }],
    });
    uklid.poptavky.push(p.id);
    const n = await zalozNabidku(sql, p.id);
    const v = await schvalitNabidku(sql, n.id, udajeObjednavkyZFormulare({ ...FORMULAR, email: email(kdo) }).udaje, { log });
    assert.equal(v.ok, true, JSON.stringify(v));
    uklid.orders.push(v.orderId);
    const [proforma] = await sql`SELECT * FROM accounting_invoices WHERE order_id = ${v.orderId} AND type = 'proforma'`;
    assert.ok(proforma, 'zálohovka vznikla');
    return { p, n, orderId: v.orderId, proforma };
  }
  /** Příchozí pohyb spárovaný k zálohovce, zálohovka Zaplacena ke dni pohybu (jako zaplatDokladPohybem). */
  async function zaplat(proforma, castka, { mena = 'CZK', den = '2026-12-03' } = {}) {
    pohybu++;
    const [t] = await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, variable_symbol, transaction_date, matched_invoice_id, matched_at)
      VALUES (${ucet.id}, ${`fpz-${r}-${pohybu}`}, 'credit', ${castka}, ${mena}, '', ${den}, ${proforma.id}, NOW()) RETURNING id`;
    await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = COALESCE(paid_date, ${den}::date), bank_transaction_id = COALESCE(bank_transaction_id, ${t.id}) WHERE id = ${proforma.id}`;
    return t.id;
  }
  const faktury = (orderId) => sql`SELECT * FROM accounting_invoices WHERE order_id = ${orderId} AND type = 'issued'`;
  const nabidka = async (id) => (await sql`SELECT * FROM nabidky WHERE id = ${id}`)[0];
  const udalosti = (id) => sql`SELECT druh, text, detail FROM nabidky_udalosti WHERE nabidka_id = ${id} ORDER BY created_at, id`;
  const zpracuj = (opts = {}) => zpracujZaplaceneNabidky(sql, log, { notify, odesliFakturu: posta, ...opts });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    [eshop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`fpz-${r}`}, ${`Platby ${r}`}, 'https://platby.example.invalid', TRUE, ${`Platby ${r}`}, 'noreply@platby.example.invalid', 'ahoj@platby.example.invalid')
      RETURNING *`;
    uklid.shops.push(eshop.id);
    await sql`INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
              VALUES (${`Platby ${r}`}, '', ${eshop.id}, 'objednavka', ${`p${r}NNNN`}, 0, 4, TRUE)`;
    [ucet] = await sql`INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Fpz ${r}`}, ${`fpz${r}`}, 'CZK') RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    const obj = await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${uklid.shops})`;
    const ids = obj.map((o) => o.id);
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucet?.id ?? 0}`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucet?.id ?? 0}`;
    await sql`DELETE FROM notification_log WHERE event_type = 'nabidka_po_zaplaceni' AND event_key LIKE ANY(${ids.map((i) => `${i}:%`)})`;
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    if (ids.length) {
      await sql`UPDATE accounting_invoices SET proforma_invoice_id = NULL WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@platba-test.cz`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
    await closeAll();
    await closeBrowser();
  });

  test('stažení z Fio: faktura s datem plnění v den platby, e-mail v invoice_emails, nabídka zaplacená, do skladu', async () => {
    const { n, orderId, proforma } = await schvalena('fio');
    const sklad = async () => (await sql`SELECT * FROM (${objednavkySeStavemSkladu(sql, eshop, sql`WHERE o.id = ${orderId}`)}) x`)[0].sklad_stav;
    await zaplat(proforma, 4589, { den: '2026-12-03' });
    assert.equal(await sklad(), 'neplati', 'zaplacená zálohovka bez faktury do skladu nejde');

    // Bez tokenů: stažení nic nestáhne, jen zpracuje zaplacené zálohovky (skutečný e-mail s PDF).
    const v = await stahniZFio(sql, { tokeny: [], log, poZaplaceni: { notify } });
    assert.ok(v.faktury.some((x) => x.orderId === orderId && x.vysledek === 'vystavena' && x.email === 'odeslan'), JSON.stringify(v.faktury));

    const [f] = await faktury(orderId);
    assert.ok(f, 'konečná faktura vznikla');
    assert.equal(f.proforma_invoice_id, proforma.id);
    assert.equal(f.status, 'Zaplacena');
    assert.equal(f.taxable_date.toISOString().slice(0, 10), '2026-12-03', 'DUZP = den platby');
    assert.equal(f.paid_date.toISOString().slice(0, 10), '2026-12-03');
    assert.ok((await nabidka(n.id)).zaplaceno_at);
    const [mail] = await sql`SELECT kind, status, subject, email FROM invoice_emails WHERE invoice_id = ${f.id}`;
    assert.deepEqual([mail.kind, mail.status, mail.email], ['faktura', 'odeslano', email('fio')]);
    const [o] = await sql`SELECT order_number FROM shop_orders WHERE id = ${orderId}`;
    assert.equal(mail.subject, `Děkujeme za platbu objednávky #${o.order_number}`);
    assert.ok((await udalosti(n.id)).some((u) => u.druh === 'platba' && u.text.includes(`vystavena faktura ${f.number} s datem plnění 3. 12. 2026`)));
    // E-shop testu nemá adresu skladu, odesílá sám (rozhodnutí 16. 12. 2026): zaplacená
    // objednávka je K objednání u dodavatele, u e-shopu se skladem by čekala na sklad.
    assert.equal(await sklad(), 'k_objednani', 'po faktuře je zaplacená, zboží jde objednat');

    // Další běh nic nezdvojí.
    assert.deepEqual((await zpracuj({ orderId })), []);
    assert.equal((await faktury(orderId)).length, 1);
  });

  test('nižší platba: faktura nevznikne, jeden push a jedna událost; doplatek fakturu dokončí', async () => {
    const { n, orderId, proforma } = await schvalena('nizsi');
    await zaplat(proforma, 4000);
    pushe.length = 0;
    const [v] = await zpracuj({ orderId });
    assert.equal(v.vysledek, 'nizsi');
    assert.equal((await faktury(orderId)).length, 0);
    assert.equal((await nabidka(n.id)).zaplaceno_at, null);
    assert.equal(pushe.length, 1);
    assert.match(pushe[0].body, /Platby pokryly 4\s000 Kč z 4\s589 Kč/);
    await zpracuj({ orderId });
    assert.equal(pushe.length, 1, 'push jen jednou na objednávku');
    assert.equal((await udalosti(n.id)).filter((u) => u.druh === 'upozorneni').length, 1, 'stejný text do historie podruhé ne');
    const [stav] = await sql`SELECT * FROM (${objednavkySeStavemSkladu(sql, eshop, sql`WHERE o.id = ${orderId}`)}) x`;
    assert.equal(stav.sklad_stav, 'neplati', 'nedoplacená objednávka do skladu nejde');

    await zaplat(proforma, 589, { den: '2026-12-05' });
    const [d] = await zpracuj({ orderId });
    assert.equal(d.vysledek, 'vystavena');
    const [f] = await faktury(orderId);
    assert.equal(f.taxable_date.toISOString().slice(0, 10), '2026-12-03', 'den úhrady zálohovky (první platba) se nemění');
    assert.ok(odeslane.some((x) => x.faktura === f.id && x.sledovani === false && /Děkujeme za platbu/.test(x.predmet)));
  });

  test('přijmout nižší platbu vystaví fakturu; pohyb v jiné měně se nepočítá', async () => {
    const { n, orderId, proforma } = await schvalena('prijmout');
    await zaplat(proforma, 4589, { mena: 'EUR' });
    assert.equal((await zpracuj({ orderId }))[0].vysledek, 'nizsi', 'EUR se do CZK zálohovky nepočítá');
    await zaplat(proforma, 4500);
    assert.equal((await zpracuj({ orderId }))[0].vysledek, 'nizsi');
    const [v] = await zpracuj({ orderId, prijmoutNizsi: true });
    assert.equal(v.vysledek, 'vystavena');
    assert.ok((await udalosti(n.id)).some((u) => u.druh === 'platba' && u.text.includes('Obsluha přijala nižší platbu 4 500 Kč z 4 589 Kč')));
  });

  test('ruční stav bez pohybu = celá částka; smazaná faktura znovu sama nevznikne', async () => {
    const { n, orderId, proforma } = await schvalena('rucne');
    await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = '2026-12-04' WHERE id = ${proforma.id}`;
    assert.equal((await zpracuj({ orderId }))[0].vysledek, 'vystavena');
    const [f] = await faktury(orderId);
    assert.equal(f.taxable_date.toISOString().slice(0, 10), '2026-12-04');
    await sql`DELETE FROM accounting_invoices WHERE id = ${f.id}`;
    assert.deepEqual(await zpracuj({ orderId }), [], 'zaplaceno_at se nemaže');
    assert.equal((await faktury(orderId)).length, 0);
    assert.ok((await nabidka(n.id)).zaplaceno_at);
  });

  test('fakturu vystavil člověk dřív: jen zaplaceno_at, druhá nevznikne', async () => {
    const { n, orderId, proforma } = await schvalena('clovek');
    await zaplat(proforma, 4589);
    // Ruční „Vystavit fakturu“ pod zámkem objednávky (jako routa).
    const { generateInvoiceForOrder } = await import('../src/routes/invoices.js');
    await podZamkemObjednavky(sql, orderId, async (tx) => {
      const [order] = await tx`SELECT * FROM shop_orders WHERE id = ${orderId}`;
      const [zf] = await tx`SELECT * FROM accounting_invoices WHERE id = ${proforma.id}`;
      return generateInvoiceForOrder(tx, order, { fromProforma: zf });
    });
    assert.equal((await zpracuj({ orderId }))[0].vysledek, 'existovala');
    assert.equal((await faktury(orderId)).length, 1);
    assert.ok((await nabidka(n.id)).zaplaceno_at);
  });

  test('souběh s vyřízením: jedna faktura, jeden e-mail', async () => {
    const { orderId, proforma } = await schvalena('soubeh');
    await zaplat(proforma, 4589);
    // Sledovací číslo už je, vyřízení tedy o balík e-shop nežádá.
    await sql`UPDATE shop_orders SET tracking_number = ${`Z${r}`} WHERE id = ${orderId}`;
    const maily = [];
    const sledujPostu = async (_s, order, faktura) => { maily.push(faktura.id); };
    await Promise.all([
      zpracujZaplaceneNabidky(sql, log, { orderId, notify, odesliFakturu: sledujPostu }),
      vyridObjednavku(sql, log, orderId, { odesliFakturu: sledujPostu }),
    ]);
    assert.equal((await faktury(orderId)).length, 1);
    assert.equal(maily.length, 1);
  });

  test('sledování zásilek vyřídí objednávku z nabídky s fakturou bez druhé faktury a bez e-mailu', async () => {
    const { orderId, proforma } = await schvalena('zasilka');
    await zaplat(proforma, 4589);
    await zpracuj({ orderId });
    const cislo = `Z${String(parseInt(r, 16) % 1_000_000).padStart(6, '0')}9999`;
    await sql`UPDATE shop_orders SET tracking_number = ${cislo}, warehouse_sent_at = NOW() - interval '2 hours', packet_status = '' WHERE id = ${orderId}`;
    const maily = [];
    await tikSledovaniZasilek(null, {
      sql,
      nactiStav: async (c) => {
        if (c !== cislo) throw new Error('cizí zásilka');
        return { codeText: 'arrived', statusText: 'arrived', dateTime: new Date(), isReturning: false };
      },
      vyrid: (s, l, id, opts) => vyridObjednavku(s, l, id, { ...opts, odesliFakturu: async () => { maily.push(id); } }),
      notify,
    });
    const [o] = await sql`SELECT status, auto_fulfilled_at FROM shop_orders WHERE id = ${orderId}`;
    assert.equal(o.status, 'Vyřízena');
    assert.ok(o.auto_fulfilled_at);
    assert.equal((await faktury(orderId)).length, 1);
    assert.deepEqual(maily, [], 'zákazník fakturu dostal už po zaplacení');
  });

  test('objednávka mimo nabídky: po zaplacení zálohovky se nic nevystaví, do skladu jde jako dřív', async () => {
    const id = `fpz-obj-${r}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price)
              VALUES (${id}, ${eshop.id}, ${`b${r}`}, 'Přijata', 'Bankovní převod', ${email('bezna')}, 1000)`;
    await sql`INSERT INTO accounting_invoices (id, type, status, order_id, shop_id, total_amount, paid_date)
              VALUES (${`fpz-zf-${r}`}, 'proforma', 'Zaplacena', ${id}, ${eshop.id}, 1000, '2026-12-03')`;
    assert.deepEqual(await zpracuj({ orderId: id }), []);
    assert.equal((await faktury(id)).length, 0);
    const [stav] = await sql`SELECT * FROM (${objednavkySeStavemSkladu(sql, eshop, sql`WHERE o.id = ${id}`)}) x`;
    // E-shop bez adresy skladu: zaplacená je K objednání u dodavatele (rozhodnutí 16. 12. 2026).
    assert.equal(stav.sklad_stav, 'k_objednani');
  });

  test('zrušené párování: bez jiné platby zálohovka zase nezaplacená a faktura sama nevznikne', async () => {
    const { n, orderId, proforma } = await schvalena('zruseni');
    const prvni = await zaplat(proforma, 4000);
    const druhy = await zaplat(proforma, 589);
    // Jedno ze dvou párování zrušené: zbývá spárovaná platba, stav se nemění.
    await sql`UPDATE accounting_bank_transactions SET matched_invoice_id = NULL WHERE id = ${druhy}`;
    assert.equal(await poZruseniParovani(sql, log, proforma.id), false);
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${proforma.id}`)[0].status, 'Zaplacena');
    // Zrušené i druhé: nic spárovaného nezůstalo, zálohovka se vrací.
    await sql`UPDATE accounting_bank_transactions SET matched_invoice_id = NULL WHERE id = ${prvni}`;
    assert.equal(await poZruseniParovani(sql, log, proforma.id), true);
    const [z] = await sql`SELECT status, paid_date, bank_transaction_id FROM accounting_invoices WHERE id = ${proforma.id}`;
    assert.deepEqual([z.status, z.paid_date, z.bank_transaction_id], ['Nezaplacena', null, null]);
    assert.ok((await udalosti(n.id)).some((u) => u.druh === 'platba' && u.detail?.zrusenoParovani));
    assert.deepEqual(await zpracuj({ orderId }), []);
    assert.equal((await faktury(orderId)).length, 0, 'bez platby nevznikne faktura jako z ruční úhrady');
    assert.equal(await poZruseniParovani(sql, log, proforma.id), false, 'nezaplacenou podruhé nevrací');
  });

  test('zrušené párování u nabídky se zaplaceno_at: zálohovka zůstává zaplacená i se stornovanou fakturou, bez události', async () => {
    const { n, orderId, proforma } = await schvalena('zaplaceno-at');
    const pohyb = await zaplat(proforma, 4589);
    assert.equal((await zpracuj({ orderId }))[0].vysledek, 'vystavena');
    assert.ok((await nabidka(n.id)).zaplaceno_at, 'nabídka zaplacená');
    // Konečná faktura stornovaná: nebrání (jako u běžné objednávky), rozhoduje zaplaceno_at.
    await sql`UPDATE accounting_invoices SET status = 'Storno' WHERE order_id = ${orderId} AND type = 'issued'`;
    const pred = (await udalosti(n.id)).length;
    await sql`UPDATE accounting_bank_transactions SET matched_invoice_id = NULL WHERE id = ${pohyb}`;
    assert.equal(await poZruseniParovani(sql, log, proforma.id), false);
    const [z] = await sql`SELECT status, paid_date FROM accounting_invoices WHERE id = ${proforma.id}`;
    assert.equal(z.status, 'Zaplacena', 'se zaplaceno_at se zálohovka nevrací');
    assert.ok(z.paid_date, 'den úhrady zůstal');
    const po = await udalosti(n.id);
    assert.equal(po.length, pred, 'bez události v historii nabídky');
    assert.ok(!po.some((u) => u.detail?.zrusenoParovani));
    assert.deepEqual(await zpracuj({ orderId }), [], 'nic dalšího se nevystaví');
  });

  test('odchozí pohyb spárovaný k zálohovce není úhrada celé částky', async () => {
    const { orderId, proforma } = await schvalena('odchozi');
    pohybu++;
    const [t] = await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, variable_symbol, transaction_date, matched_invoice_id, matched_at)
      VALUES (${ucet.id}, ${`fpz-${r}-${pohybu}`}, 'debit', 4589, 'CZK', '', '2026-12-03', ${proforma.id}, NOW()) RETURNING id`;
    await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = '2026-12-03', bank_transaction_id = ${t.id} WHERE id = ${proforma.id}`;
    const [v] = await zpracuj({ orderId });
    assert.equal(v.vysledek, 'nizsi');
    assert.equal((await faktury(orderId)).length, 0);
    assert.ok(pushe.at(-1).body.includes('Platby pokryly 0 Kč z 4'), 'odchozí pohyb se do pokrytí nepočítá');
  });

  test('stornovaná objednávka se zaplacenou zálohovkou: faktura nevznikne, jeden push', async () => {
    const { n, orderId, proforma } = await schvalena('storno');
    await zaplat(proforma, 4589);
    await sql`UPDATE shop_orders SET status = 'Stornována' WHERE id = ${orderId}`;
    pushe.length = 0;
    const [v] = await zpracuj({ orderId });
    assert.equal(v.vysledek, 'stornovana');
    assert.equal((await faktury(orderId)).length, 0);
    assert.equal((await nabidka(n.id)).zaplaceno_at, null, 'po obnovení objednávky fakturu vystaví další běh');
    assert.equal(pushe.length, 1);
    assert.match(pushe[0].body, /stornovaná/);
    await zpracuj({ orderId });
    assert.equal(pushe.length, 1, 'push jen jednou');
    await sql`UPDATE shop_orders SET status = 'Přijata' WHERE id = ${orderId}`;
    assert.equal((await zpracuj({ orderId }))[0].vysledek, 'vystavena');
  });

  test('stornovaná vydaná faktura se nepočítá: vznikne nová', async () => {
    const { n, orderId, proforma } = await schvalena('fstorno');
    await zaplat(proforma, 4589);
    await sql`INSERT INTO accounting_invoices (id, type, status, order_id, shop_id, total_amount)
              VALUES (${`fpz-fs-${r}`}, 'issued', 'Storno', ${orderId}, ${eshop.id}, 4589)`;
    const [v] = await zpracuj({ orderId });
    assert.equal(v.vysledek, 'vystavena');
    const vse = await faktury(orderId);
    assert.deepEqual(vse.map((f) => f.status).sort(), ['Storno', 'Zaplacena']);
    assert.ok((await nabidka(n.id)).zaplaceno_at);
  });

  test('neodeslaný e-mail: faktura zůstane, upozornění a push', async () => {
    const { n, orderId, proforma } = await schvalena('selhani');
    await zaplat(proforma, 4589);
    pushe.length = 0;
    const [v] = await zpracujZaplaceneNabidky(sql, log, {
      orderId, notify, odesliFakturu: async () => { throw new Error('Resend nedostupný'); },
    });
    assert.equal(v.vysledek, 'vystavena');
    assert.equal(v.email, 'chyba');
    assert.equal((await faktury(orderId)).length, 1);
    assert.ok((await udalosti(n.id)).some((u) => u.druh === 'upozorneni' && u.text.includes('Resend nedostupný')));
    assert.equal(pushe.length, 1);
  });
});

// ── C) proti serveru ────────────────────────────────────────

describe('faktura po zaplacení přes routy', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], poptavky: [] };
  let sql; let eshop; let ucet; let spravce; let bezFaktur;
  const log = { info() {}, warn() {}, error() {} };
  const email = (kdo) => `${kdo}-${r}@platba-test.cz`;

  async function uzivatel(klic, zakazat = []) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`fpz-${klic}-${r}@example.invalid`}, 'x', 'Fpz', ${`${klic} ${r}`}, TRUE, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, req: pozadavky(cookie) };
  }
  async function schvalena(kdo) {
    const p = await zalozPoptavku(sql, {
      shopId: eshop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Routa ${r}`, jmeno: 'Jana Routová',
      email: email(kdo), telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [{ sku: 'SVETR', nazev: 'Svetr', pocet: 1, cenaZaKus: 2000, poznamka: '' }],
    });
    uklid.poptavky.push(p.id);
    const n = await zalozNabidku(sql, p.id);
    const v = await schvalitNabidku(sql, n.id, udajeObjednavkyZFormulare({ ...FORMULAR, email: email(kdo) }).udaje, { log });
    const [proforma] = await sql`SELECT * FROM accounting_invoices WHERE order_id = ${v.orderId} AND type = 'proforma'`;
    return { n, orderId: v.orderId, proforma };
  }
  const faktury = (orderId) => sql`SELECT id FROM accounting_invoices WHERE order_id = ${orderId} AND type = 'issued'`;
  /** K nabídce vybraná pletařka, které závaznému potvrzení po zaplacení nic nebrání: id oslovení. */
  async function vybranaPletarka(n) {
    const den = (kolik) => pridejDny(prazskeDatum(new Date()), kolik);
    await sql`
      INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_odkaz, podminky_odkaz)
      VALUES (${eshop.id}, TRUE, 'https://routy.example.invalid/zakazky', 'https://routy.example.invalid/podminky')`;
    const pletarka = await sql.begin(async (tx) => {
      const { contactId } = await registrujUcetEshopu(tx, eshop, { email: email('pletarka'), jmeno: 'Drahomíra', prijmeni: 'Smyšlená', telefon: '+420 608 000 111' });
      return zalozPletarku(tx, { contactId, shopId: eshop.id, zdroj: 'obsluha', emailOverenAt: new Date() });
    });
    await sql`INSERT INTO pletarky_podminky (pletarka_id, verze, zdroj, vlastnictvi, prohlaseni) VALUES (${pletarka.id}, ${den(-1)}, 'ucet', TRUE, TRUE)`;
    const [o] = await sql`
      INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, cena_prace, termin, odpoved_at, rozhodnuto_at)
      SELECT poptavka_id, ${pletarka.id}, 'vybrana', 1500, ${den(40)}, NOW(), NOW() FROM nabidky WHERE id = ${n.id} RETURNING id`;
    return o.id;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    [eshop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`fpz-r-${r}`}, ${`Routy ${r}`}, 'https://routy.example.invalid', TRUE, ${`Routy ${r}`}, 'noreply@routy.example.invalid', 'ahoj@routy.example.invalid')
      RETURNING *`;
    await sql`INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
              VALUES (${`Routy ${r}`}, '', ${eshop.id}, 'objednavka', ${`q${r}NNNN`}, 0, 4, TRUE)`;
    [ucet] = await sql`INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Fpzr ${r}`}, ${`fpzr${r}`}, 'CZK') RETURNING id`;
    spravce = await uzivatel('S');
    bezFaktur = await uzivatel('B', ['ucetnictvi.vydane-faktury']);
  });

  after(async () => {
    if (!sql) return;
    const ids = (await sql`SELECT id FROM shop_orders WHERE shop_id = ${eshop?.id ?? 0}`).map((o) => o.id);
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucet?.id ?? 0}`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucet?.id ?? 0}`;
    await sql`DELETE FROM notification_log WHERE event_type = 'nabidka_po_zaplaceni' AND event_key LIKE ANY(${ids.map((i) => `${i}:%`)})`;
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    if (ids.length) {
      await sql`UPDATE accounting_invoices SET proforma_invoice_id = NULL WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@platba-test.cz`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ${eshop?.id ?? 0}`;
    await sql`DELETE FROM shops WHERE id = ${eshop?.id ?? 0}`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
    await closeAll();
    await closeBrowser();
  });

  test('ruční spárování pohybu se zálohovkou vystaví konečnou fakturu', async () => {
    const { orderId, proforma } = await schvalena('parovani');
    const [t] = await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, transaction_date)
      VALUES (${ucet.id}, ${`fpzr-${r}-1`}, 'credit', 2000, 'CZK', '2026-12-02') RETURNING id`;
    const res = await spravce.req.post(`/ucetnictvi/banka/${t.id}/parovat`, { document_type: 'invoice', document_id: proforma.id });
    assert.equal(res.status, 302);
    assert.equal((await faktury(orderId)).length, 1);
    const [f] = await sql`SELECT taxable_date FROM accounting_invoices WHERE order_id = ${orderId} AND type = 'issued'`;
    assert.equal(f.taxable_date.toISOString().slice(0, 10), '2026-12-02', 'DUZP = den pohybu, ne den párování');
  });

  test('ruční stav Zaplacena na zálohovce vystaví konečnou fakturu; přijatou fakturu stav vydané nemění', async () => {
    const { orderId, proforma } = await schvalena('stav');
    // Detail má v adrese veřejné ID, GET se starým id jen přesměruje (src/verejne-adresy.js).
    const adresa = await verejna(sql, `/ucetnictvi/vydane-faktury/${proforma.id}`);
    const detail = () => spravce.req.get(adresa).then((x) => x.text());
    assert.match(await detail(), /data-faktura-po-zaplaceni/, 'formulář stavu předem řekne, že se hned vystaví faktura');
    const res = await spravce.req.post(`/ucetnictvi/vydane-faktury/${proforma.id}/stav`, { status: 'Zaplacena', paid_date: '2026-12-01' });
    assert.equal(res.status, 302);
    assert.equal((await faktury(orderId)).length, 1);
    assert.doesNotMatch(await detail(), /data-faktura-po-zaplaceni/, 'po zaplacení už poznámka nepatří');
    // Stav přijaté faktury přepne jen přijatou: zálohovku podle id ne.
    const { proforma: druha } = await schvalena('prijata');
    await spravce.req.post(`/ucetnictvi/prijate-faktury/${druha.id}/stav`, { status: 'Zaplacena' });
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${druha.id}`)[0].status, 'Nezaplacena');
  });

  test('zrušení párování přes routu vrátí zálohovku na Nezaplacena, faktura nevznikne', async () => {
    const { orderId, proforma } = await schvalena('zruseni');
    const [t] = await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, transaction_date)
      VALUES (${ucet.id}, ${`fpzr-${r}-3`}, 'credit', 1500, 'CZK', '2026-12-02') RETURNING id`;
    await spravce.req.post(`/ucetnictvi/banka/${t.id}/parovat`, { document_type: 'invoice', document_id: proforma.id });
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${proforma.id}`)[0].status, 'Zaplacena', 'párování zaplatí i jinou částku');
    assert.equal((await faktury(orderId)).length, 0, 'nižší platba fakturu nevystaví');
    assert.equal((await spravce.req.post(`/ucetnictvi/banka/${t.id}/zrusit-parovani`, {})).status, 302);
    const [z] = await sql`SELECT status, paid_date FROM accounting_invoices WHERE id = ${proforma.id}`;
    assert.deepEqual([z.status, z.paid_date], ['Nezaplacena', null]);
    await zpracujZaplaceneNabidky(sql, log, { orderId, notify: async () => {}, odesliFakturu: async () => {} });
    assert.equal((await faktury(orderId)).length, 0);
  });

  test('přijmout nižší platbu: bez práva Vydané faktury ne, s ním faktura a pletařce závazné potvrzení', async () => {
    const { n, orderId, proforma } = await schvalena('nizsi');
    const osloveni = await vybranaPletarka(n);
    const potvrzeno = async () => (await sql`SELECT potvrzeno_at FROM poptavky_pletarky WHERE id = ${osloveni}`)[0].potvrzeno_at;
    await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, transaction_date, matched_invoice_id, matched_at)
      VALUES (${ucet.id}, ${`fpzr-${r}-2`}, 'credit', 1500, 'CZK', '2026-12-02', ${proforma.id}, NOW())`;
    await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = '2026-12-02' WHERE id = ${proforma.id}`;
    const cesta = `/ucetnictvi/vydane-nabidky/${n.id}/prijmout-nizsi`;
    // Přesměrování na nabídku nese veřejné ID (src/verejne-adresy.js).
    const nabidka = await verejna(sql, `/ucetnictvi/vydane-nabidky/${n.id}`);
    assert.equal((await bezFaktur.req.post(cesta)).headers.get('location'), `${nabidka}?error=nizsiPravo#navazane`);
    assert.equal((await faktury(orderId)).length, 0);
    assert.equal(await potvrzeno(), null);
    assert.equal((await spravce.req.post(cesta)).headers.get('location'), `${nabidka}?saved=faktura#navazane`);
    assert.equal((await faktury(orderId)).length, 1);
    assert.ok(await potvrzeno(), 'potvrzení odejde hned, ne až s plánovačem');
    assert.equal((await spravce.req.post(cesta)).headers.get('location'), `${nabidka}?error=nizsi#navazane`, 'podruhé už není co');
  });
});
