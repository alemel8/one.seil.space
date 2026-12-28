// Karta Navázané doklady (src/navazane-doklady.js, views/includes/navazane-doklady.ejs):
//
//   A) bez databáze: sestavRetez, tedy pořadí dokladů, omezený pohled bez
//      práva, další krok s důvodem a tlačítka jen s právem cílové routy;
//   B) s testovací databází a serverem: stejný řetěz z každého článku,
//      karta na objednávce jen u napojené objednávky, běžná faktura z webu
//      si nechá „Z objednávky“, zálohová faktura z karty.
//
// Spuštění (B jen s lokální testovací databází a běžícím serverem):
//   TEST_BASE_URL=http://127.0.0.1:4022 DATABASE_URL=postgresql://…/one_seil_test_nabidky \
//   SESSION_SECRET=… node --test --test-concurrency=1 test/navazane-doklady.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { vykresliStranku } from './pomocnici/render.js';
import { DUVODY_KROKU, retezDokladu, retezKObjednavce, sestavRetez } from '../src/navazane-doklady.js';
import { schvalitNabidku, udajeObjednavkyZFormulare } from '../src/nabidky-objednavka.js';
import { zalozNabidku } from '../src/nabidky.js';
import { zalozPoptavku } from '../src/poptavky.js';
import { closeAll } from '../src/db.js';
import { closeBrowser } from '../src/pdf.js';

delete process.env.RESEND_API_KEY;

// ── A) bez databáze ─────────────────────────────────────────

const VSE = { poptavka: true, nabidky: true, objednavka: true, faktury: true };
const NIC = { poptavka: false, nabidky: false, objednavka: false, faktury: false };
const DEN = new Date('2026-12-03T10:00:00Z');

const POPTAVKA = { id: 'pop1', cislo: 'POP26-0003', stav: 'objednana', created_at: DEN, shop_order_id: null };
const nabidka = (prepis = {}) => ({
  id: 'n1', cislo: 'Q26-0001', stav: 'schvalena', plati_do: null, created_at: DEN, shop_order_id: 'o1', zaplaceno_at: null, soucet: '4589',
  ...prepis,
});
const OBJEDNAVKA = { id: 'o1', order_number: '2026001', status: 'Přijata', payment_method: 'Bankovní převod', total_price: '4589', created_at: DEN };
const zalohova = (prepis = {}) => ({
  id: 7, type: 'proforma', number: 'ZF26-0001', status: 'Nezaplacena', issue_date: new Date('2026-12-03'), due_date: new Date('2026-12-10'),
  total_amount: '4589.00', currency: 'CZK', ...prepis,
});
const FAKTURA = { id: 8, type: 'issued', number: 'FV26-0001', status: 'Zaplacena', issue_date: new Date('2026-12-05'), due_date: null, total_amount: '4589.00', currency: 'CZK' };

function retez(data = {}, { prava = VSE, kotva = { nabidkaId: 'n1' } } = {}) {
  return sestavRetez({
    poptavka: POPTAVKA, nabidky: [nabidka()], order: OBJEDNAVKA, faktury: [zalohova(), FAKTURA], ...data,
  }, { prava, kotva, dnes: '2026-12-07' });
}

describe('navázané doklady bez databáze', () => {
  test('celý řetěz v pořadí, aktuální doklad podle kotvy, bez dalšího kroku', () => {
    const r = retez({ nabidky: [nabidka({ id: 'n0', cislo: 'Q26-0000', stav: 'zrusena', shop_order_id: null }), nabidka()],
      faktury: [zalohova({ status: 'Zaplacena' }), FAKTURA] });
    assert.deepEqual(r.doklady.map(d => [d.krok, d.cislo]), [
      ['poptavka', 'POP26-0003'], ['nabidka', 'Q26-0000'], ['nabidka', 'Q26-0001'],
      ['objednavka', '#2026001'], ['zalohova', 'ZF26-0001'], ['faktura', 'FV26-0001'],
    ]);
    assert.deepEqual(r.doklady.filter(d => d.aktualni).map(d => d.cislo), ['Q26-0001']);
    assert.equal(r.dalsi, null);
    const z = r.doklady.find(d => d.krok === 'zalohova');
    assert.equal(z.url, '/ucetnictvi/vydane-faktury/7');
    assert.match(z.castka, /^4[\s ]589 Kč$/);
    assert.equal(z.datum, '3. 12. 2026');
    assert.equal(retez({}, { kotva: { invoiceId: 8 } }).doklady.find(d => d.aktualni).krok, 'faktura');
    assert.equal(retez({}, { kotva: { orderId: 'o1' } }).doklady.find(d => d.aktualni).krok, 'objednavka');
  });

  test('bez práva jen druh a stav: žádné číslo, datum, částka ani odkaz', () => {
    const r = retez({}, { prava: NIC });
    for (const d of r.doklady) {
      assert.equal(d.omezeny, true);
      for (const k of ['cislo', 'url', 'datum', 'castka', 'id']) assert.ok(!(k in d), `${d.krok}: ${k}`);
      assert.ok(d.druh && d.stavText);
    }
    // Koordinátorka s poptávkami a nabídkami vidí, že zálohovka je zaplacená, ale ne její číslo.
    const k = retez({ faktury: [zalohova({ status: 'Zaplacena' })] }, { prava: { ...NIC, poptavka: true, nabidky: true } });
    const z = k.doklady.find(d => d.krok === 'zalohova');
    assert.equal(z.stavText, 'Zaplacena');
    assert.equal(z.cislo, undefined);
    assert.equal(k.doklady.find(d => d.krok === 'nabidka').cislo, 'Q26-0001');
  });

  test('bez nabídky: Vytvořit nabídku jen s právem a ne na poptávce (tam je v hlavičce)', () => {
    const data = { poptavka: { ...POPTAVKA, stav: 'nova' }, nabidky: [], order: null, faktury: [] };
    const jinde = retez(data, { kotva: { orderId: 'x' } }).dalsi;
    assert.equal(jinde.krok, 'nabidka');
    assert.equal(jinde.duvod, DUVODY_KROKU.bezNabidky);
    assert.deepEqual([jinde.akce.klic, jinde.akce.metoda, jinde.akce.url], ['vytvorit-nabidku', 'post', '/ucetnictvi/poptavky/pop1/vytvorit-nabidku']);
    assert.equal(retez(data, { kotva: { poptavkaId: 'pop1' } }).dalsi.akce, null);
    assert.equal(retez(data, { prava: { ...VSE, nabidky: false }, kotva: {} }).dalsi.akce, null);
    // POST jde přes plugin poptávek: bez práva Přijaté poptávky by skončil 403.
    assert.equal(retez(data, { prava: { ...VSE, poptavka: false }, kotva: {} }).dalsi.akce, null);
    // Odmítnutá nabídka poptávku neuzavře, další jde vytvořit.
    const po = retez({ ...data, nabidky: [nabidka({ stav: 'odmitnuta', shop_order_id: null })] }, { kotva: {} }).dalsi;
    assert.equal(po.duvod, DUVODY_KROKU.zadnaOtevrena);
    assert.equal(po.akce.klic, 'vytvorit-nabidku');
    assert.equal(retez({ ...data, poptavka: { ...POPTAVKA, stav: 'zrusena' } }).dalsi.duvod, DUVODY_KROKU.poptavkaZrusena);
  });

  test('otevřená nabídka: další krok je objednávka, Zákazník schválil vede na rozhodnutí', () => {
    const data = { poptavka: { ...POPTAVKA, stav: 'nabidka_odeslana' }, order: null, faktury: [] };
    const odeslana = retez({ ...data, nabidky: [nabidka({ stav: 'odeslana', shop_order_id: null })] }).dalsi;
    assert.equal(odeslana.krok, 'objednavka');
    assert.equal(odeslana.duvod, DUVODY_KROKU.cekaNaZakaznika);
    assert.deepEqual([odeslana.akce.klic, odeslana.akce.url], ['schvalit', '/ucetnictvi/vydane-nabidky/n1#rozhodnuti']);
    assert.equal(retez({ ...data, nabidky: [nabidka({ stav: 'rozpracovana', shop_order_id: null })] }).dalsi.duvod, DUVODY_KROKU.neodeslana);
    assert.equal(retez({ ...data, nabidky: [nabidka({ stav: 'odeslana', shop_order_id: null })] }, { prava: { ...VSE, nabidky: false } }).dalsi.akce, null);
  });

  test('schválená nabídka bez e-shopu: faktura ručně', () => {
    const d = retez({ nabidky: [nabidka({ shop_order_id: null })], order: null, faktury: [] }).dalsi;
    assert.deepEqual([d.krok, d.duvod, d.akce], ['faktura', DUVODY_KROKU.bezEshopu, null]);
  });

  test('převod bez zálohovky: tlačítko jen u objednávky z nabídky a s právem Vydané nabídky', () => {
    const d = retez({ faktury: [] }).dalsi;
    assert.equal(d.krok, 'zalohova');
    assert.deepEqual([d.akce.klic, d.akce.url], ['zalohova', '/ucetnictvi/vydane-nabidky/n1/zalohova']);
    assert.equal(retez({ faktury: [] }, { prava: { ...VSE, nabidky: false } }).dalsi.akce, null);
    // Objednávka vzniklá postaru (bez nabídky) zálohovku vystaví na svém detailu.
    const postaru = retez({ poptavka: { ...POPTAVKA, shop_order_id: 'o1' }, nabidky: [], faktury: [] }).dalsi;
    assert.deepEqual([postaru.duvod, postaru.akce], [DUVODY_KROKU.bezZalohovePostaru, null]);
    assert.equal(retez({ faktury: [zalohova({ status: 'Storno' })] }).dalsi.duvod, DUVODY_KROKU.zalohovaStorno);
  });

  test('nezaplacená zálohovka: čeká na platbu se splatností', () => {
    const d = retez({ faktury: [zalohova()] }).dalsi;
    assert.equal(d.krok, 'faktura');
    assert.equal(d.duvod, `${DUVODY_KROKU.cekaNaPlatbuNabidka} Splatnost 10. 12. 2026.`);
    assert.equal(d.akce, null);
  });

  test('zaplacená zálohovka bez faktury: důvod z historie a přijetí nižší platby jen s oběma právy', () => {
    const problem = { text: 'Platby pokryly 1 500 Kč z 4 589 Kč zálohové faktury ZF26-0001.', detail: { druh: 'nizsi' } };
    const data = { faktury: [zalohova({ status: 'Zaplacena' })], problem };
    const d = retez(data).dalsi;
    assert.equal(d.duvod, problem.text);
    assert.deepEqual([d.akce.klic, d.akce.metoda, d.akce.url], ['prijmout-nizsi', 'post', '/ucetnictvi/vydane-nabidky/n1/prijmout-nizsi']);
    const otazka = 'Vystavit konečnou fakturu, i když platby nepokryly celou zálohovou fakturu? ';
    assert.equal(d.akce.potvrdit, `${otazka}Objednávka pak půjde do skladu.`);
    const naMiru = retez({ ...data, nabidky: [nabidka({ na_miru: true })] }).dalsi;
    assert.equal(naMiru.akce.potvrdit, `${otazka}Příze pak půjde pletařce.`, 'zakázka na míru');
    const bezFaktur = retez(data, { prava: { ...VSE, faktury: false } }).dalsi;
    assert.deepEqual([bezFaktur.duvod, bezFaktur.akce], [DUVODY_KROKU.nizsiBezPrava, null], 'bez Vydaných faktur jen druh potíže, bez čísla a tlačítka');
    const bezNabidek = retez(data, { prava: { ...VSE, nabidky: false } }).dalsi;
    assert.deepEqual([bezNabidek.duvod, bezNabidek.akce], [DUVODY_KROKU.nizsiBezPrava, null]);
    // Chyba (ne nižší platba): důvod ano, tlačítko ne; bez práva jen obecně.
    const chyba = { ...data, problem: { text: 'Chyba PDF', detail: { druh: 'chyba' } } };
    assert.deepEqual([retez(chyba).dalsi.duvod, retez(chyba).dalsi.akce], ['Chyba PDF', null]);
    assert.equal(retez(chyba, { prava: { ...VSE, faktury: false } }).dalsi.duvod, DUVODY_KROKU.chybaBezPrava);
    assert.equal(retez({ ...data, problem: null }).dalsi.duvod, DUVODY_KROKU.poZaplaceni);
    // Faktura po zaplacení vznikla a někdo ji smazal: sama znovu nevznikne.
    assert.equal(retez({ ...data, nabidky: [nabidka({ zaplaceno_at: DEN })] }).dalsi.duvod, DUVODY_KROKU.fakturaSmazana);
  });

  test('dobírka, karta a stornovaná objednávka', () => {
    assert.equal(retez({ order: { ...OBJEDNAVKA, payment_method: 'Dobírka' }, faktury: [] }).dalsi.duvod, DUVODY_KROKU.dobirka);
    assert.equal(retez({ order: { ...OBJEDNAVKA, payment_method: 'Platba kartou' }, faktury: [] }).dalsi.duvod, DUVODY_KROKU.priVyrizeni);
    assert.equal(retez({ order: { ...OBJEDNAVKA, status: 'Stornována' }, faktury: [] }).dalsi.duvod, DUVODY_KROKU.objednavkaStornovana);
    // Stornovaná faktura není platná faktura: řetěz chce novou.
    const storno = retez({ faktury: [zalohova({ status: 'Zaplacena' }), { ...FAKTURA, status: 'Storno' }] }).dalsi;
    assert.deepEqual([storno.krok, storno.duvod], ['faktura', DUVODY_KROKU.fakturaStorno]);
    assert.equal(retez({ faktury: [zalohova({ status: 'Zaplacena' }), { ...FAKTURA, status: 'Storno' }, FAKTURA] }).dalsi, null);
  });

  test('objednávka převodem ukazuje stav jako přehled (stav_prehledu)', () => {
    const o = retez({ order: { ...OBJEDNAVKA, stav_prehledu: 'Zaplaceno' } }).doklady.find((d) => d.stavText === 'Zaplaceno');
    assert.equal(o?.ton, 'ok');
    assert.equal(o?.stav, 'Přijata');
  });

  test('šablona: odkazy, aktuální doklad bez odkazu na sebe, omezený doklad jen se stavem, tlačítko s potvrzením', async () => {
    const r = retez({ faktury: [zalohova({ status: 'Zaplacena' })],
      problem: { text: 'Platby pokryly <b>málo</b>', detail: { druh: 'nizsi' } } }, { prava: { ...VSE, objednavka: false } });
    const html = await vykresliStranku('../includes/navazane-doklady', { retez: r });
    assert.ok(html.includes('<a href="/ucetnictvi/poptavky/pop1" class="mono retez-cislo">POP26-0003</a>'));
    assert.ok(html.includes('<span class="mono retez-cislo">Q26-0001</span>'), 'aktuální nabídka bez odkazu');
    assert.ok(!html.includes('2026001'), 'objednávka bez práva bez čísla');
    assert.match(html, /data-krok="objednavka">\s*<span class="retez-druh">Přijatá objednávka<\/span>\s*<span class="retez-hlavni">\s*<span class="badge badge-info">Přijata</);
    assert.ok(html.includes('Platby pokryly &lt;b&gt;málo&lt;/b&gt;'), 'důvod je escapovaný');
    assert.ok(html.includes('action="/ucetnictvi/vydane-nabidky/n1/prijmout-nizsi"'));
    assert.ok(html.includes('data-akce="prijmout-nizsi"'));
    // Otázku klade potvrzovací okno One SEIL podle data-potvrdit (public/js/potvrzeni.js).
    assert.match(html, /class="retez-akce" data-potvrdit="[^"]+">/);
    assert.ok(!html.includes('confirm('), 'bez systémového confirm()');
  });
});

// ── B) s databází a serverem ────────────────────────────────

const FORMULAR = {
  jmeno: 'Jana', prijmeni: 'Řetězová', firma: '', ico: '', dic: '', telefon: '777 123 456',
  ulice: 'Dlouhá 1', mesto: 'Brno', psc: '602 00', stat: '', vydejni_misto_id: '12345', vydejni_misto_nazev: 'Brno (trafika)',
  platba: 'transfer',
};

describe('navázané doklady s databází', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], poptavky: [] };
  let sql; let eshop; let spravce; let omezeny;
  const log = { info() {}, warn() {}, error() {} };
  const email = (kdo) => `${kdo}-${r}@retez-test.cz`;

  async function uzivatel(klic, zakazat = []) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`nd-${klic}-${r}@example.invalid`}, 'x', 'Nd', ${`${klic} ${r}`}, TRUE, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    const [u] = await sql`SELECT * FROM users WHERE id = ${x.id}`;
    // Tvar request.user pro volání modulu napřímo (isAllowed čte user.access).
    const access = Object.fromEntries([['ucetnictvi.poptavky-vse', true], ...zakazat.map(k => [k, false])]);
    return { ...u, access, req: pozadavky(cookie) };
  }

  /** Schválená nabídka převodem (zálohovka vznikne): { p, n, orderId, proforma }. */
  async function schvalena(kdo) {
    const p = await zalozPoptavku(sql, {
      shopId: eshop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Řetěz ${r}`, jmeno: 'Jana Řetězová',
      email: email(kdo), telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [{ sku: 'SVETR', nazev: 'Svetr', pocet: 1, cenaZaKus: 2500, poznamka: '' }],
    });
    uklid.poptavky.push(p.id);
    const n = await zalozNabidku(sql, p.id);
    const v = await schvalitNabidku(sql, n.id, udajeObjednavkyZFormulare({ ...FORMULAR, email: email(kdo) }).udaje, { log });
    assert.ok(v.ok, JSON.stringify(v));
    const [proforma] = await sql`SELECT * FROM accounting_invoices WHERE order_id = ${v.orderId} AND type = 'proforma'`;
    return { p, n, orderId: v.orderId, proforma };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    [eshop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`nd-${r}`}, ${`Řetěz ${r}`}, 'https://retez.example.invalid', TRUE, ${`Řetěz ${r}`}, 'noreply@retez.example.invalid', 'ahoj@retez.example.invalid')
      RETURNING *`;
    await sql`INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
              VALUES (${`Řetěz ${r}`}, '', ${eshop.id}, 'objednavka', ${`r${r}NNNN`}, 0, 4, TRUE)`;
    spravce = await uzivatel('S');
    // Koordinátorka: poptávky a nabídky ano, objednávky a faktury ne.
    omezeny = await uzivatel('K', ['ucetnictvi.objednavky', 'ucetnictvi.vydane-faktury']);
  });

  after(async () => {
    if (!sql) return;
    const ids = (await sql`SELECT id FROM shop_orders WHERE shop_id = ${eshop?.id ?? 0}`).map((o) => o.id);
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    if (ids.length) {
      await sql`UPDATE accounting_invoices SET proforma_invoice_id = NULL WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@retez-test.cz`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ${eshop?.id ?? 0}`;
    await sql`DELETE FROM shops WHERE id = ${eshop?.id ?? 0}`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
    await closeAll();
    await closeBrowser();
  });

  test('stejný řetěz z poptávky, nabídky, objednávky i zálohovky; zvýrazněný je doklad stránky', async () => {
    const { p, n, orderId, proforma } = await schvalena('z-kazdeho');
    const kotvy = [{ poptavkaId: p.id }, { nabidkaId: n.id }, { orderId }, { invoiceId: proforma.id }];
    const retezy = await Promise.all(kotvy.map(k => retezDokladu(sql, spravce, k)));
    const tvar = (x) => x.doklady.map(d => `${d.krok}:${d.cislo}:${d.stavText}`);
    for (const x of retezy.slice(1)) assert.deepEqual(tvar(x), tvar(retezy[0]));
    assert.deepEqual(retezy[0].doklady.map(d => d.krok), ['poptavka', 'nabidka', 'objednavka', 'zalohova']);
    assert.deepEqual(retezy.map(x => x.doklady.find(d => d.aktualni)?.krok), ['poptavka', 'nabidka', 'objednavka', 'zalohova']);
    assert.equal(retezy[0].dalsi.krok, 'faktura');
    assert.match(retezy[0].dalsi.duvod, /Čeká se na platbu zálohové faktury/);
  });

  test('přijetí nižší platby u zakázky na míru: otázka o přízi, ne o skladu', async () => {
    const { n, proforma } = await schvalena('nizsi');
    await sql`UPDATE accounting_invoices SET status = 'Zaplacena' WHERE id = ${proforma.id}`;
    await sql`INSERT INTO nabidky_udalosti (nabidka_id, druh, text, detail)
              VALUES (${n.id}, 'upozorneni', 'Platby pokryly méně.', ${sql.json({ poZaplaceni: true, druh: 'nizsi' })})`;
    const otazka = async () => (await retezDokladu(sql, spravce, { nabidkaId: n.id })).dalsi.akce.potvrdit;
    assert.ok((await otazka()).endsWith(' Objednávka pak půjde do skladu.'));
    await sql`UPDATE nabidky SET na_miru = TRUE WHERE id = ${n.id}`;
    assert.ok((await otazka()).endsWith(' Příze pak půjde pletařce.'));
  });

  test('karta na objednávce a zálohovce jen u napojené objednávky; běžná objednávka a faktura z webu beze změny', async () => {
    const { orderId, proforma } = await schvalena('karta');
    // Karta Navázané doklady je na záložce Doklady detailu objednávky.
    const obj = await (await spravce.req.get(`${await verejna(sql, `/ucetnictvi/objednavky/${orderId}`)}?tab=doklady`)).text();
    assert.ok(obj.includes('data-retez'));
    assert.ok(obj.includes('data-krok="objednavka" aria-current="true"'));
    const zal = await (await spravce.req.get(await verejna(sql, `/ucetnictvi/vydane-faktury/${proforma.id}`))).text();
    assert.ok(zal.includes('data-retez'));
    assert.ok(!zal.includes('Zobrazit objednávku'), 'místo odkazu Z objednávky je karta');

    // Běžná objednávka z webu: žádný dotaz na řetěz, faktura si nechá odkaz.
    const webId = `ndweb${r}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, payment_method) VALUES (${webId}, ${eshop.id}, ${`W${r}`}, 'Platba kartou')`;
    const fakturaId = crypto.randomUUID();
    await sql`INSERT INTO accounting_invoices (id, type, number, order_id, shop_id) VALUES (${fakturaId}, 'issued', ${`NDW${r}`}, ${webId}, ${eshop.id})`;
    assert.equal(await retezKObjednavce(sql, spravce, { orderId: webId }, log), null);
    const web = await (await spravce.req.get(`${await verejna(sql, `/ucetnictvi/objednavky/${webId}`)}?tab=doklady`)).text();
    assert.ok(web.includes('aria-current="page">Doklady</a>'), 'záložka Doklady je otevřená');
    assert.ok(!web.includes('data-retez'));
    const fWeb = await (await spravce.req.get(await verejna(sql, `/ucetnictvi/vydane-faktury/${fakturaId}`))).text();
    assert.ok(!fWeb.includes('data-retez'));
    assert.ok(fWeb.includes('Zobrazit objednávku'));
  });

  test('koordinátorka bez objednávek a faktur vidí na nabídce jen druh a stav', async () => {
    const { n, proforma } = await schvalena('omezeny');
    const [o] = await sql`SELECT order_number FROM shop_orders WHERE id = (SELECT shop_order_id FROM nabidky WHERE id = ${n.id})`;
    const stranka = await (await omezeny.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${n.id}`))).text();
    // Jen karta řetězu: číslo objednávky zná schvalující i z karty Rozhodnutí a historie.
    const html = stranka.slice(stranka.indexOf('data-retez'), stranka.indexOf('</ol>', stranka.indexOf('data-retez')));
    assert.ok(html.length > 0);
    assert.ok(html.includes(n.cislo));
    assert.ok(!html.includes(`#${o.order_number}`), 'číslo objednávky bez práva ne');
    assert.ok(!html.includes(proforma.number), 'číslo zálohovky bez práva ne');
    assert.ok(!html.includes(`/ucetnictvi/vydane-faktury/${proforma.id}`));
    assert.ok(!html.includes(await verejna(sql, `/ucetnictvi/vydane-faktury/${proforma.id}`)), 'ani odkaz s veřejným ID');
    assert.match(html, /Zálohová faktura<\/span>\s*<span class="retez-hlavni">\s*<span class="badge badge-varovani">Nezaplacena</);
  });

  test('zálohová faktura z karty: chybějící vystaví a pošle, podruhé už existuje; bez schválení nic', async () => {
    const { n, orderId, proforma } = await schvalena('zalohova');
    await sql`DELETE FROM accounting_invoices WHERE id = ${proforma.id}`;
    const pred = await retezDokladu(sql, spravce, { nabidkaId: n.id });
    assert.equal(pred.dalsi.akce.klic, 'zalohova');
    const cesta = `/ucetnictvi/vydane-nabidky/${n.id}/zalohova`;
    assert.equal((await spravce.req.post(cesta)).headers.get('location'), await verejna(sql, `/ucetnictvi/vydane-nabidky/${n.id}?saved=zalohovaOdeslana#navazane`));
    assert.equal((await sql`SELECT id FROM accounting_invoices WHERE order_id = ${orderId} AND type = 'proforma'`).length, 1);
    assert.equal((await spravce.req.post(cesta)).headers.get('location'), await verejna(sql, `/ucetnictvi/vydane-nabidky/${n.id}?error=zalohovaUz#navazane`));
    const html = await (await spravce.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${n.id}?error=zalohovaUz`))).text();
    const karta = html.slice(html.indexOf('id="navazane"'));
    assert.ok(karta.includes('Zálohová faktura k objednávce už existuje.'), 'hláška je v kartě, kam stránka skočí');

    const p2 = await zalozPoptavku(sql, {
      shopId: eshop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Řetěz2 ${r}`, jmeno: 'Jana', email: email('neschvalena'),
      telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [], polozky: [{ sku: 'X', nazev: 'X', pocet: 1, cenaZaKus: 10, poznamka: '' }],
    });
    uklid.poptavky.push(p2.id);
    const n2 = await zalozNabidku(sql, p2.id);
    assert.equal((await spravce.req.post(`/ucetnictvi/vydane-nabidky/${n2.id}/zalohova`)).headers.get('location'),
      await verejna(sql, `/ucetnictvi/vydane-nabidky/${n2.id}?error=zalohova#navazane`));
  });
});
