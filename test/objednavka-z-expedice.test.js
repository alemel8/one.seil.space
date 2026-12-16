// Vydaná objednávka z expedice do skladu (etapa E3, migrace 082,
// zalozObjednavkuZExpedice v src/expedice.js).
//
//  - řádky z položek odeslaných objednávek (čistá funkce);
//  - založení nad databází: Objednaná, dodavatel zboží e-shopu, vazby na
//    objednávky, jedna na běh i při souběhu, přeskočení běhu bez příznaku
//    nebo bez e-mailu, chyba nevyhazuje;
//  - snímek přepínače e-shopu v zalozBeh;
//  - proti serveru: řádek U dodavatele na detailu objednávky, hlášky po
//    odeslání, karta Přijaté objednávky na detailu VO, přepínač a záložní
//    tlačítko v Nastavení → Eshopy → Expedice do skladu.
//
// Úplný běh expedice (Zásilkovna, Resend) se tu nespouští: napojení za
// email_sent_at hlídá revize, tady se volá přímo to, co běh volá.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4031 \
//   SESSION_SECRET=<stejný jako server> node --test test/objednavka-z-expedice.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { radkyObjednavkyDodavateli, zalozObjednavkuZExpedice, zalozBeh } from '../src/expedice.js';
import { nakupPrehled, objednavkyKNakupu, nakupyKObjednavce, smazNakup } from '../src/nakupni-doklady.js';
import { closeAll } from '../src/db.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';

const polozka = (over = {}) => ({
  order_id: 'o1', sku: 'C123', supplier_code: '11208', name: 'Canon CRG-737', quantity: 1,
  cost_price: '512.40', cost_price_vat_included: false, ...over,
});

describe('řádky objednávky dodavateli', () => {
  test('bez dopočtených řádků, stejný kód a cena se sečtou, poznámka nese objednávky', () => {
    const { cenySDph, polozky } = radkyObjednavkyDodavateli([
      polozka({ quantity: 2 }),
      polozka({ order_id: 'o2', quantity: 1 }),
      polozka({ order_id: 'o2', sku: 'DOPRAVA', supplier_code: '', name: 'Doprava', cost_price: null }),
      polozka({ order_id: 'o2', sku: 'sleva-reg', supplier_code: '', name: 'Sleva' }),
      polozka({ order_id: 'o2', sku: 'T55', supplier_code: '20001', name: 'Brother TN-2421', cost_price: '701' }),
    ], new Map([['o1', '261001'], ['o2', '261002']]));
    assert.equal(cenySDph, false);
    assert.deepEqual(polozky, [
      { nazev: 'Canon CRG-737', kod: '11208', pocet: 3, jednotka: 'ks', cena: '512.40', poznamka: 'obj. #261001, #261002' },
      { nazev: 'Brother TN-2421', kod: '20001', pocet: 1, jednotka: 'ks', cena: '701.00', poznamka: 'obj. #261002' },
    ]);
  });

  test('jiná cena je jiný řádek; bez kódu dodavatele SKU s varováním, multipack, bez ceny', () => {
    const { polozky } = radkyObjednavkyDodavateli([
      polozka(),
      polozka({ cost_price: '499.00' }),
      polozka({ sku: 'MC12', supplier_code: '', name: 'Multipack', cost_price: null }),
      polozka({ sku: 'C77', supplier_code: ' ', name: 'Bez kódu', cost_price: '' }),
    ]);
    assert.deepEqual(polozky.map(p => [p.kod, p.cena, p.poznamka]), [
      ['11208', '512.40', ''],
      ['11208', '499.00', ''],
      ['MC12', null, 'multipack, chybí kód dodavatele'],
      ['C77', null, 'chybí kód dodavatele'],
    ]);
  });

  test('ceny s DPH jen když je tak hlásí každá položka s cenou; opačný příznak bez ceny s poznámkou', () => {
    assert.equal(radkyObjednavkyDodavateli([polozka({ cost_price_vat_included: true })]).cenySDph, true);
    assert.equal(radkyObjednavkyDodavateli([polozka({ cost_price: null })]).cenySDph, false, 'bez cen bez DPH');
    const smisene = radkyObjednavkyDodavateli([
      polozka(),
      polozka({ sku: 'C9', supplier_code: '9', name: 'S DPH', cost_price: '1210.5', cost_price_vat_included: true }),
      polozka({ sku: 'C8', supplier_code: '8', name: 'Neznámo', cost_price: '10', cost_price_vat_included: null }),
    ]);
    assert.equal(smisene.cenySDph, false);
    assert.deepEqual(smisene.polozky.map(p => [p.kod, p.cena, p.poznamka]), [
      ['11208', '512.40', ''],
      ['9', null, 'nákupní cena s DPH 1\u00a0210,50 Kč'],
      ['8', '10.00', ''],
    ]);
    assert.deepEqual(radkyObjednavkyDodavateli([]), { cenySDph: false, polozky: [] });
  });
});

describe('napojení na běh expedice (src/expedice.js)', () => {
  // Úplný běh tu nejede (Zásilkovna, Resend), pořadí zápisů je ale zákon
  // hlavičky expedice: objednávka smí vzniknout až za bodem bez návratu.
  const zdroj = readFileSync(new URL('../src/expedice.js', import.meta.url), 'utf8');
  const telo = (od, po) => zdroj.slice(zdroj.indexOf(od), zdroj.indexOf(po, zdroj.indexOf(od)));

  test('provedExpedici: až za email_sent_at a dokončením běhu', () => {
    const proved = telo('async function provedExpedici', 'async function ulozPozastavene');
    const zapis = proved.indexOf('SET email_sent_at = NOW()');
    const dokonceni = proved.indexOf('await dokonciBeh(sql, dispatch)');
    const objednavka = proved.indexOf('zalozObjednavkuZExpedice(sql, log, dispatch.id)');
    assert.ok(zapis > 0 && dokonceni > zapis && objednavka > dokonceni, 'pořadí: email_sent_at → dokončení → objednávka');
    assert.equal(proved.split('zalozObjednavkuZExpedice(').length - 1, 1, 'jen jednou');
  });

  test('obnova po odeslání: pád dopisování evidence i dokončení po restartu', () => {
    const spust = telo('export async function spustExpedici', 'async function provedExpedici');
    assert.ok(spust.indexOf('zalozObjednavkuZExpedice(sql, log, dispatch.id)') > spust.indexOf('if (aktualni?.email_sent_at)'));
    const shop = telo('async function zpracujShop', 'export async function tikExpedice');
    const dokoncit = shop.slice(shop.indexOf("akce === 'dokoncit'"), shop.indexOf("akce === 'oznacit-chybu'"));
    assert.match(dokoncit, /dokonciBeh\(sql, dnesni\)[\s\S]*zalozObjednavkuZExpedice\(sql, log, dnesni\.id\)/);
  });
});

describe('vydaná objednávka z expedice proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const u = {};
  const f = {};
  const uklid = { users: [], sids: [] };
  let sql;
  const logy = [];
  const log = { info: () => {}, warn: () => {}, error: (o, zprava) => logy.push(zprava) };

  async function uzivatel(klic, { admin = false, zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`ze-${klic}-${r}@example.invalid`}, 'x', 'Ze', ${`${klic} ${r}`}, ${admin}, TRUE) RETURNING id, is_admin`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, access: Object.fromEntries(zakazat.map(k => [k, false])), cookie, req: pozadavky(cookie) };
  }

  /** Běh, který odeslal e-mail a orazítkoval objednávky (jako provedExpedici). */
  async function beh(orderIds, { s = true, odeslano = true, kind = 'auto', startedBy = null, orderId = null } = {}) {
    const [b] = await sql`
      INSERT INTO warehouse_dispatches (shop_id, kind, run_date, status, attempt, recipient, s_objednavkou, email_sent_at, started_by, order_id, order_count)
      VALUES (${f.shop}, ${kind}, ${kind === 'auto' ? `2026-0${(f.den = (f.den ?? 0) + 1) % 9 + 1}-1${f.den % 9}` : '2026-12-14'}, 'odeslano', 1,
              'sklad@top.example.invalid', ${s}, ${odeslano ? new Date('2026-12-14T05:02:00Z') : null}, ${startedBy}, ${orderId}, ${orderIds.length})
      RETURNING *`;
    await sql`UPDATE shop_orders SET warehouse_sent_at = NOW(), warehouse_dispatch_id = ${b.id} WHERE id = ANY(${orderIds}::text[])`;
    return b;
  }

  async function objednavka(cislo, polozky) {
    const id = `ze-${r}-${cislo}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, created_at)
              VALUES (${id}, ${f.shop}, ${cislo}, 'Zaplaceno', 'Platba kartou', ${new Date(Date.now() - 1000 * Number(cislo.slice(-1)))})`;
    for (const p of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price, cost_price, cost_price_vat_included)
                VALUES (${id}, ${p.sku}, ${p.supplier_code}, ${p.name}, ${p.quantity}, 100, ${p.cost_price}, ${p.cost_price_vat_included})`;
    }
    return id;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    f.firma = `zef${r}`;
    await sql`INSERT INTO crm_companies (id, name, ico) VALUES (${f.firma}, ${`TOP ${r} s.r.o.`}, '')`;
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, warehouse_email, dodavatel_crm_company_id, expedice_objednavka)
      VALUES (${`ze-${r}`}, ${`Toner ${r}`}, 'https://ze.example.invalid', TRUE, 'sklad@top.example.invalid', ${f.firma}, TRUE)
      RETURNING *`;
    f.shop = s.id; f.shopRow = s;
    u.A = await uzivatel('A', { admin: true });
    u.Z = await uzivatel('Z', { admin: true, zakazat: ['ucetnictvi.vydane-objednavky-zbozi'] });
    u.N = await uzivatel('N', { zakazat: ['ucetnictvi.objednavky'] });
    f.o1 = await objednavka('26100' + '1', [
      { sku: 'C123', supplier_code: '11208', name: 'Canon CRG-737', quantity: 2, cost_price: 512.4, cost_price_vat_included: false },
      { sku: 'DOPRAVA', supplier_code: '', name: 'Doprava', quantity: 1, cost_price: null, cost_price_vat_included: null },
    ]);
    f.o2 = await objednavka('26100' + '2', [
      { sku: 'C123', supplier_code: '11208', name: 'Canon CRG-737', quantity: 1, cost_price: 512.4, cost_price_vat_included: false },
      { sku: 'T55', supplier_code: '20001', name: 'Brother TN-2421', quantity: 3, cost_price: 701, cost_price_vat_included: false },
    ]);
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM nakupni_doklady WHERE shop_id = ${f.shop}`;
    await sql`DELETE FROM shop_orders WHERE shop_id = ${f.shop}`;
    await sql`DELETE FROM warehouse_dispatches WHERE shop_id = ${f.shop}`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM shops WHERE id = ${f.shop}`;
    await sql`DELETE FROM crm_companies WHERE id = ${f.firma}`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
    await closeAll();
  });

  test('založení: Objednaná, dodavatel zboží, řádky, vazby, událost; podruhé tatáž', async () => {
    const b = await beh([f.o1, f.o2]);
    f.beh = b;
    const v = await zalozObjednavkuZExpedice(sql, log, b.id);
    assert.equal(v.stav, 'zalozena');
    assert.match(v.cislo, /^VO26-\d{4}$/);
    const [d] = await sql`SELECT * FROM nakupni_doklady WHERE id = ${v.id}`;
    assert.equal(d.druh, 'vydana_objednavka');
    assert.equal(d.stav, 'objednana', 'e-mail skladu je objednávka');
    assert.equal(d.shop_id, f.shop);
    assert.equal(d.crm_company_id, f.firma);
    assert.equal(d.warehouse_dispatch_id, b.id);
    assert.equal(d.ceny_s_dph, false);
    assert.equal(d.created_by, null, 'automat');
    assert.equal(d.nazev, 'Expedice do skladu 14. 12. 2026');
    assert.equal(d.text, 'Objednáno e-mailem expedice do skladu na sklad@top.example.invalid 14. 12. 2026 6:02 (automat).\nPřijaté objednávky: #261002, #261001.');
    const radky = await sql`SELECT kod, pocet, cena_za_jednotku, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${v.id} ORDER BY poradi`;
    assert.deepEqual(radky.map(x => [x.kod, x.pocet, x.cena_za_jednotku, x.poznamka]), [
      ['11208', '3.000', '512.40', 'obj. #261002, #261001'],
      ['20001', '3.000', '701.00', 'obj. #261002'],
    ], 'pořadí objednávek jako v e-mailu (přijetí), doprava vynechaná');
    const vazby = await sql`SELECT order_id FROM nakupni_doklady_objednavky WHERE doklad_id = ${v.id} ORDER BY order_id`;
    assert.deepEqual(vazby.map(x => x.order_id), [f.o1, f.o2].sort());
    const [ud] = await sql`SELECT druh, text FROM nakupni_doklady_udalosti WHERE doklad_id = ${v.id}`;
    assert.deepEqual([ud.druh, ud.text], ['zalozen', 'Vydaná objednávka založena z expedice do skladu (automat, objednávek: 2)']);

    const znovu = await zalozObjednavkuZExpedice(sql, log, b.id);
    assert.deepEqual(znovu, { stav: 'existuje', id: v.id, cislo: v.cislo });
    f.vo = v;
  });

  test('souběh dvou volání (automat po restartu a tlačítko) založí jednu', async () => {
    const o = await objednavka('261003', [{ sku: 'C1', supplier_code: '1', name: 'Jedna', quantity: 1, cost_price: 1, cost_price_vat_included: false }]);
    const b = await beh([o], { kind: 'rucni', startedBy: u.A.id, orderId: o });
    const vysledky = await Promise.all([zalozObjednavkuZExpedice(sql, log, b.id), zalozObjednavkuZExpedice(sql, log, b.id)]);
    assert.deepEqual(vysledky.map(x => x.stav).sort(), ['existuje', 'zalozena']);
    assert.equal(vysledky[0].id, vysledky[1].id);
    const [d] = await sql`SELECT created_by, text FROM nakupni_doklady WHERE warehouse_dispatch_id = ${b.id}`;
    assert.equal(d.created_by, u.A.id, 'ručně: kdo běh spustil');
    assert.match(d.text, /\(ručně\)/);
    f.behRucni = b; f.o3 = o;
  });

  test('přeskočí běh bez příznaku, bez e-mailu a bez objednávek; chyba nevyhazuje', async () => {
    const o = await objednavka('261004', [{ sku: 'C1', supplier_code: '1', name: 'Jedna', quantity: 1, cost_price: 1, cost_price_vat_included: false }]);
    const bez = await beh([o], { s: false });
    assert.deepEqual(await zalozObjednavkuZExpedice(sql, log, bez.id), { stav: 'preskoceno' });
    await sql`UPDATE shop_orders SET warehouse_dispatch_id = NULL, warehouse_sent_at = NULL WHERE id = ${o}`;
    const neodeslany = await beh([o], { odeslano: false });
    assert.deepEqual(await zalozObjednavkuZExpedice(sql, log, neodeslany.id), { stav: 'preskoceno' });
    const prazdny = await beh([]);
    assert.deepEqual(await zalozObjednavkuZExpedice(sql, log, prazdny.id), { stav: 'preskoceno' });
    assert.deepEqual(await zalozObjednavkuZExpedice(sql, log, 999999999), { stav: 'preskoceno' }, 'neexistující běh');
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE warehouse_dispatch_id = ANY(${[bez.id, neodeslany.id, prazdny.id]})`)[0].n, 0);

    logy.length = 0;
    const chyba = await zalozObjednavkuZExpedice(sql, log, 'neni-cislo', { push: false });
    assert.equal(chyba.stav, 'chyba');
    assert.deepEqual(logy, ['Vydaná objednávka k expedici nevznikla']);
  });

  test('zalozBeh si pamatuje přepínač e-shopu', async () => {
    const zap = await zalozBeh(sql, { shop: f.shopRow, kind: 'auto', runDate: '2027-03-01' });
    assert.equal(zap.s_objednavkou, true);
    await sql`UPDATE warehouse_dispatches SET status = 'prazdno' WHERE id = ${zap.id}`;
    const vyp = await zalozBeh(sql, { shop: { ...f.shopRow, expedice_objednavka: false }, kind: 'rucni', runDate: '2027-03-01' });
    assert.equal(vyp.s_objednavkou, false);
    await sql`UPDATE warehouse_dispatches SET status = 'prazdno' WHERE id = ${vyp.id}`;
    const stary = await zalozBeh(sql, { shop: { id: f.shop, warehouse_email: 'x@example.invalid' }, kind: 'rucni', runDate: '2027-03-02' });
    assert.equal(stary.s_objednavkou, false, 'řádek e-shopu bez sloupce');
    await sql`UPDATE warehouse_dispatches SET status = 'prazdno' WHERE id = ${stary.id}`;
  });

  test('vazby oběma směry s právy a hledání podle čísla objednávky', async () => {
    const naDokladu = await objednavkyKNakupu(sql, u.A, f.vo.id);
    assert.deepEqual(naDokladu.map(o => [o.cislo, o.url]), [
      ['261002', `/ucetnictvi/objednavky/${f.o2}`], ['261001', `/ucetnictvi/objednavky/${f.o1}`],
    ]);
    assert.ok((await objednavkyKNakupu(sql, u.N, f.vo.id)).every(o => o.url === null), 'bez práva na objednávky jen číslo');
    assert.deepEqual((await nakupyKObjednavce(sql, u.A, f.o1)).map(n => [n.cislo, n.firma, n.stavText, n.url]),
      [[f.vo.cislo, `TOP ${r} s.r.o.`, 'Objednaná', `/ucetnictvi/vydane-objednavky/zbozi/${f.vo.id}`]]);
    assert.equal((await nakupyKObjednavce(sql, u.Z, f.o1))[0].url, null, 'bez práva na zboží jen číslo');
    const nalezene = await nakupPrehled(sql, 'vydana_objednavka', { q: '261002', uzivatel: u.A }, { zalozka: 'vse', limit: 20, offset: 0 });
    assert.deepEqual(nalezene.map(d => d.id), [f.vo.id]);
  });

  test('smazaná objednávka vazby vezme a tlačítko ji založí znovu', async () => {
    await sql`UPDATE nakupni_doklady SET stav = 'rozpracovana' WHERE id = ${f.vo.id}`;
    const v = await smazNakup(sql, 'vydana_objednavka', f.vo.id, {});
    assert.ok(v && !v.prekazka);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady_objednavky WHERE doklad_id = ${f.vo.id}`)[0].n, 0);
    const znovu = await zalozObjednavkuZExpedice(sql, log, f.beh.id, { push: false });
    assert.equal(znovu.stav, 'zalozena');
    assert.notEqual(znovu.id, f.vo.id);
    f.vo = znovu;
  });

  describe('proti serveru', () => {
    before(serverBezi);
    // Detaily mají v adrese veřejné ID (src/verejne-adresy.js); stará adresa GET přesměruje.
    const adr = (url) => verejna(sql, url);
    const re = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    test('detail objednávky: řádek U dodavatele a hláška po odeslání z detailu', async () => {
      const html = await (await u.A.req.get(await adr(`/ucetnictvi/objednavky/${f.o3}?expedice=${f.behRucni.id}`))).text();
      const [vo] = await sql`SELECT id, cislo FROM nakupni_doklady WHERE warehouse_dispatch_id = ${f.behRucni.id}`;
      const odkaz = re(await adr(`/ucetnictvi/vydane-objednavky/zbozi/${vo.id}`));
      assert.match(html, new RegExp(`data-nakupy-objednavky>\\s*<a href="${odkaz}">${vo.cislo}</a>`));
      assert.match(html, new RegExp(`Odesláno do skladu na sklad@top\\.example\\.invalid\\.[\\s\\S]{0,200}Vydaná objednávka dodavateli: <a href="${odkaz}">${vo.cislo}</a>`));
      const bezPrava = await (await u.Z.req.get(await adr(`/ucetnictvi/objednavky/${f.o3}`))).text();
      assert.ok(bezPrava.includes(vo.cislo) && !bezPrava.includes('/ucetnictvi/vydane-objednavky/zbozi/'), 'bez práva na zboží jen číslo');
    });

    test('seznam objednávek: hláška hromadného odeslání s objednávkou i bez ní', async () => {
      const o = await objednavka('261005', [{ sku: 'C1', supplier_code: '1', name: 'Jedna', quantity: 1, cost_price: 1, cost_price_vat_included: false }]);
      const bezObjednavky = await beh([o], { kind: 'rucni' });
      const html = await (await u.A.req.get(`/ucetnictvi/objednavky?eshop=${encodeURIComponent(`ze-${r}`)}&expedice=${f.beh.id},${bezObjednavky.id}`)).text();
      assert.match(html, new RegExp(`Vydaná objednávka dodavateli: <a href="${re(await adr(`/ucetnictvi/vydane-objednavky/zbozi/${f.vo.id}`))}">${f.vo.cislo}</a>`));
      assert.match(html, new RegExp(`Vydaná objednávka dodavateli nevznikla, založte ji v <a href="${re(await adr(`/nastaveni/eshopy/${f.shop}?tab=expedice`))}">`));
      f.behBez = bezObjednavky;
    });

    test('detail vydané objednávky: karta Přijaté objednávky a původ z expedice', async () => {
      const html = await (await u.A.req.get(await adr(`/ucetnictvi/vydane-objednavky/zbozi/${f.vo.id}?tab=objednavky`))).text();
      assert.match(html, /data-z-expedice>\s*Vznikla z expedice do skladu: e-mail na sklad@top\.example\.invalid\s*14\. 12\. 2026 6:02\s*\(automat\)/);
      const odkazy = [...html.matchAll(/<tr data-prijata-objednavka>\s*<td><a href="([^"]+)">#(\d+)<\/a>/g)].map(m => [m[1], m[2]]);
      assert.deepEqual(odkazy, [[await adr(`/ucetnictvi/objednavky/${f.o2}`), '261002'], [await adr(`/ucetnictvi/objednavky/${f.o1}`), '261001']]);
      const hledani = await (await u.A.req.get(`/ucetnictvi/vydane-objednavky/zbozi?q=261001&tab=vse`)).text();
      assert.ok(hledani.includes(f.vo.cislo), 'seznam najde objednávku podle čísla přijaté objednávky');
    });

    test('Nastavení: přepínač se uloží jen z formuláře s kadencí, historie a záložní tlačítko', async () => {
      const formular = { warehouse_email: 'sklad@top.example.invalid', warehouse_email_bcc: '', warehouse_dispatch_since: '', kadence: '1', warehouse_dispatch_time: '06:00' };
      const priznak = async () => (await sql`SELECT expedice_objednavka FROM shops WHERE id = ${f.shop}`)[0].expedice_objednavka;
      await u.A.req.post(`/nastaveni/eshopy/${f.shop}/expedice`, formular);
      assert.equal(await priznak(), false, 'nezaškrtnutý přepínač vypne');
      await u.A.req.post(`/nastaveni/eshopy/${f.shop}/expedice`, { ...formular, expedice_objednavka: '1' });
      assert.equal(await priznak(), true);
      const { kadence, ...bezKadence } = formular;
      await u.A.req.post(`/nastaveni/eshopy/${f.shop}/expedice`, bezKadence);
      assert.equal(await priznak(), true, 'starý formulář přepínač nechá');

      const nastaveni = await adr(`/nastaveni/eshopy/${f.shop}`);
      const html = await (await u.A.req.get(`${nastaveni}?tab=expedice`)).text();
      assert.match(html, new RegExp(`Ano, ke každé expedici vznikne vydaná objednávka pro TOP ${r} s\\.r\\.o\\.`));
      assert.ok(html.includes(`action="${nastaveni}/expedice/${f.behBez.id}/objednavka"`), 'záložní tlačítko');

      assert.equal((await u.Z.req.post(`/nastaveni/eshopy/${f.shop}/expedice/${f.behBez.id}/objednavka`)).status, 403, 'bez práva na zboží');
      assert.equal((await u.A.req.post(`/nastaveni/eshopy/${f.shop + 100000}/expedice/${f.behBez.id}/objednavka`)).status, 404, 'běh jiného e-shopu');
      const res = await u.A.req.post(`/nastaveni/eshopy/${f.shop}/expedice/${f.behBez.id}/objednavka`);
      assert.equal(res.headers.get('location'), `${nastaveni}?tab=expedice&saved=1`);
      const [vo] = await sql`SELECT cislo FROM nakupni_doklady WHERE warehouse_dispatch_id = ${f.behBez.id}`;
      assert.ok(vo, 'tlačítko objednávku založilo');
      const znovu = await u.A.req.post(`/nastaveni/eshopy/${f.shop}/expedice/${f.behBez.id}/objednavka`);
      assert.equal(znovu.headers.get('location'), `${nastaveni}?tab=expedice&saved=1`, 'opakovaný klik vrátí tutéž');
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE warehouse_dispatch_id = ${f.behBez.id}`)[0].n, 1);

      const bezPriznaku = await beh([], { s: false });
      const nelze = await u.A.req.post(`${nastaveni}/expedice/${bezPriznaku.id}/objednavka`);
      assert.equal(nelze.headers.get('location'), `${nastaveni}?tab=expedice&error=objednavka-nevznikla`, 'i přes veřejné ID e-shopu');
    });
  });
});
