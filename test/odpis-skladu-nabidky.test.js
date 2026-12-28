// Odpis skladu na webu e-shopu u objednávky ze schválené nabídky
// (src/nabidky-po-zaplaceni.js, vyzadejOdpisSkladu) a expedice objednávky
// z nabídky bez řádku zboží (podminka v src/expedice.js).
//
// S lokální databází v procesu testu. Web e-shopu je podstrčený (pozadej),
// značka e-shopu taky, nic nejde po síti. Kdo se odpisu dočká: převod se
// zaplaceno_at nebo dobírka, e-shop se zapnutým přepínačem Zakázky z nabídky,
// řádek se SKU zboží, objednávka nestornovaná. Úspěch zapíše
// sklad_vyzadan_at a událost, chyba jednu událost a jeden push a další běh
// to zkusí znovu.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/odpis-skladu-nabidky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { objednavkyKOdpisuSkladu, vyzadejOdpisSkladu, zpracujZaplaceneNabidky } from '../src/nabidky-po-zaplaceni.js';
import { zalozNabidku } from '../src/nabidky.js';
import { zalozPoptavku } from '../src/poptavky.js';
import { objednavkySeStavemSkladu, objednavkyVsechEshopuSeStavemSkladu, pozadejEshopOOdpisSkladu } from '../src/expedice.js';
import { closeAll } from '../src/db.js';
import { closeBrowser } from '../src/pdf.js';

describe('odpis skladu po zaplacení', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { shops: [], poptavky: [], orders: [] };
  let sql; let zap; let vyp;
  let poradi = 0;
  const log = { info() {}, warn() {}, error() {} };
  const email = (kdo) => `${kdo}-${r}@odpis-test.cz`;
  const pozadavky = [];
  let odpoved = { ok: true, httpStatus: 200, uzOdepsano: false };
  const pozadej = async (_log, brand, order) => {
    pozadavky.push({ brandId: brand.id, ...order });
    return typeof odpoved === 'function' ? odpoved() : odpoved;
  };
  const znacka = async (shopId) => ({ id: shopId, slug: `s${shopId}`, url: 'https://odpis.example.invalid' });
  const pushe = [];
  const notify = async (payload) => { pushe.push(payload); };
  const odpis = (opts = {}) => vyzadejOdpisSkladu(sql, log, { notify, pozadej, znacka, ...opts });
  const nabidka = async (id) => (await sql`SELECT * FROM nabidky WHERE id = ${id}`)[0];
  const udalosti = (id) => sql`SELECT druh, text, detail FROM nabidky_udalosti WHERE nabidka_id = ${id} ORDER BY created_at, id`;

  async function eshop(klic, zakazky) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`odp-${klic}-${r}`}, ${`Odpis ${klic} ${r}`}, 'https://odpis.example.invalid', TRUE, ${`Odpis ${r}`}, 'noreply@odpis.example.invalid', '')
      RETURNING *`;
    uklid.shops.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, zakazky_z_nabidky) VALUES (${s.id}, TRUE, ${zakazky})`;
    return s;
  }

  /** Schválená nabídka s objednávkou rovnou v databázi: { n, orderId, orderNumber }. */
  async function zakazka(s, {
    platba = 'Bankovní převod', zaplaceno = true, status = 'Přijata',
    polozky = [['Prize-1', 3, 300], ['PRACE', 1, 2500]], schvalena = true,
  } = {}) {
    const p = await zalozPoptavku(sql, {
      shopId: s.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Odpis ${r}`, jmeno: 'Jana Odpisová',
      email: email('jana'), telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [{ sku: 'Prize-1', nazev: 'Příze', pocet: 1, cenaZaKus: 300, poznamka: '' }],
    });
    uklid.poptavky.push(p.id);
    const n = await zalozNabidku(sql, p.id);
    poradi += 1;
    const orderId = `odp${r}${poradi}`;
    uklid.orders.push(orderId);
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price)
      VALUES (${orderId}, ${s.id}, ${orderId}, ${status}, ${platba}, ${email('jana')}, 100)`;
    for (const [sku, pocet, cena] of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${orderId}, ${sku}, ${sku || 'Svetr'}, ${pocet}, ${cena})`;
    }
    if (schvalena) {
      await sql`
        UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), shop_order_id = ${orderId},
               zaplaceno_at = ${zaplaceno ? new Date() : null}
         WHERE id = ${n.id}`;
    }
    return { n, orderId, orderNumber: orderId };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    zap = await eshop('z', true);
    vyp = await eshop('v', false);
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM notification_log WHERE event_type = 'nabidka_po_zaplaceni' AND event_key LIKE ANY(${uklid.orders.map((i) => `${i}:%`)})`;
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${uklid.orders})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
    await closeAll();
    // Záchranná síť bere i zaplacené nabídky ostatních souborů, jejich faktura otevře prohlížeč.
    await closeBrowser();
  });

  test('požadavek na web: bez tajemství e-shopu se nevolá, s ním POST s číslem a e-mailem', async () => {
    const volani = [];
    const fetchImpl = async (url, opts) => {
      volani.push({ url, opts });
      return { ok: true, status: 200, json: async () => ({ ok: true, uzOdepsano: true }) };
    };
    const order = { shop_id: zap.id, order_number: '26100001', email: 'jana@example.invalid' };
    const brand = { id: zap.id, slug: zap.slug, url: 'https://odpis.example.invalid' };
    const bez = await pozadejEshopOOdpisSkladu(null, brand, order, { fetchImpl });
    assert.equal(bez.ok, false);
    assert.match(bez.error, /tajemství/);
    assert.equal(volani.length, 0);

    await sql`UPDATE shops SET webhook_secret = ${`tajne-${r}`} WHERE id = ${zap.id}`;
    const v = await pozadejEshopOOdpisSkladu(null, brand, order, { fetchImpl });
    assert.deepEqual(v, { ok: true, httpStatus: 200, uzOdepsano: true });
    assert.equal(volani.length, 1);
    assert.equal(volani[0].url, 'https://odpis.example.invalid/api/orders/odepsat-sklad');
    assert.equal(volani[0].opts.method, 'POST');
    assert.equal(volani[0].opts.headers['x-webhook-secret'], `tajne-${r}`);
    assert.deepEqual(JSON.parse(volani[0].opts.body), { orderNumber: '26100001', email: 'jana@example.invalid' });

    const odmitnuto = await pozadejEshopOOdpisSkladu(null, brand, order, {
      fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ error: 'Objednávka nenalezena' }) }),
    });
    assert.deepEqual(odmitnuto, { ok: false, httpStatus: 404, error: 'Objednávka nenalezena' });
    const spadlo = await pozadejEshopOOdpisSkladu(null, brand, order, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.deepEqual(spadlo, { ok: false, error: 'ECONNREFUSED' });
    assert.equal((await pozadejEshopOOdpisSkladu(null, { ...brand, url: '' }, order, { fetchImpl })).ok, false);
  });

  test('převod se zaplaceno_at: jeden požadavek s číslem a e-mailem, sklad_vyzadan_at a událost, další běh nic', async () => {
    odpoved = { ok: true, httpStatus: 200, uzOdepsano: false };
    const z = await zakazka(zap);
    const pred = pozadavky.length;
    const v = await odpis({ orderId: z.orderId });
    assert.deepEqual(v, [{ orderId: z.orderId, nabidkaId: z.n.id, vysledek: 'odepsano' }]);
    assert.equal(pozadavky.length, pred + 1);
    assert.deepEqual(pozadavky.at(-1), { brandId: zap.id, shop_id: zap.id, order_number: z.orderNumber, email: email('jana') });
    assert.ok((await nabidka(z.n.id)).sklad_vyzadan_at);
    const u = (await udalosti(z.n.id)).filter((x) => x.detail?.odpisSkladu);
    assert.equal(u.length, 1);
    assert.equal(u[0].druh, 'objednavka');
    assert.match(u[0].text, /Web e-shopu odepsal sklad k objednávce/);

    assert.deepEqual(await odpis({ orderId: z.orderId }), [], 'odpis jen jednou');
    assert.equal(pozadavky.length, pred + 1);
  });

  test('nedoplacená, přepínač vypnutý, jen práce a doprava, řádek bez SKU, stornovaná, neschválená: bez požadavku', async () => {
    const pred = pozadavky.length;
    const bez = [
      await zakazka(zap, { zaplaceno: false }),
      await zakazka(vyp),
      await zakazka(zap, { polozky: [['PRACE', 1, 2500], [' doprava ', 1, 89]] }),
      await zakazka(zap, { polozky: [['', 1, 4500]] }),
      await zakazka(zap, { status: 'Stornována' }),
      await zakazka(zap, { schvalena: false }),
    ];
    for (const z of bez) assert.deepEqual(await odpis({ orderId: z.orderId }), [], z.orderId);
    const kandidati = (await objednavkyKOdpisuSkladu(sql)).map((k) => k.order_id);
    assert.ok(bez.every((z) => !kandidati.includes(z.orderId)));
    assert.equal(pozadavky.length, pred);
  });

  test('dobírka: odpis i bez zaplaceno_at (žádá se hned po schválení)', async () => {
    odpoved = { ok: true, httpStatus: 200, uzOdepsano: false };
    const z = await zakazka(zap, { platba: 'Dobírka', zaplaceno: false });
    const [v] = await odpis({ orderId: z.orderId });
    assert.equal(v.vysledek, 'odepsano');
  });

  test('chyba webu: jedna událost a jeden push, nový pokus; výjimka nevyletí; pak úspěch', async () => {
    const z = await zakazka(zap);
    pushe.length = 0;
    odpoved = { ok: false, httpStatus: 502, error: 'One SEIL neodpovídá' };
    const [v1] = await odpis({ orderId: z.orderId });
    assert.deepEqual([v1.vysledek, v1.chyba], ['chyba', 'One SEIL neodpovídá']);
    assert.equal(pushe.length, 1);
    assert.match(pushe[0].title, new RegExp(`#${z.orderNumber} z nabídky: odpis skladu`));
    assert.match(pushe[0].body, /One SEIL neodpovídá/);
    assert.equal((await nabidka(z.n.id)).sklad_vyzadan_at, null);

    await odpis({ orderId: z.orderId });
    assert.equal(pushe.length, 1, 'push jen jednou na objednávku');
    const upozorneni = () => udalosti(z.n.id).then((u) => u.filter((x) => x.druh === 'upozorneni'));
    assert.equal((await upozorneni()).length, 1, 'stejný text do historie podruhé ne');
    assert.equal((await upozorneni())[0].detail.druh, 'odpis');

    odpoved = () => { throw new Error('spojení spadlo'); };
    const [v2] = await odpis({ orderId: z.orderId });
    assert.deepEqual([v2.vysledek, v2.chyba], ['chyba', 'spojení spadlo']);
    assert.equal((await upozorneni()).length, 2, 'nový text do historie');
    assert.equal(pushe.length, 1);

    odpoved = { ok: true, httpStatus: 200, uzOdepsano: true };
    const [v3] = await odpis({ orderId: z.orderId });
    assert.equal(v3.vysledek, 'odepsano');
    assert.ok((await udalosti(z.n.id)).some((x) => x.detail?.odpisSkladu && /už byl odepsaný/.test(x.text)));
  });

  test('zpracování zaplacených nabídek vyžádá odpis i bez orderId (záchranná síť běhu Fio)', async () => {
    odpoved = { ok: true, httpStatus: 200, uzOdepsano: false };
    const z = await zakazka(zap);
    const faktury = await zpracujZaplaceneNabidky(sql, log, { notify, pozadejOdpis: pozadej, znacka });
    assert.ok(Array.isArray(faktury));
    assert.ok(pozadavky.some((x) => x.order_number === z.orderNumber));
    assert.ok((await nabidka(z.n.id)).sklad_vyzadan_at);
  });

  test('expedice: objednávka z nabídky bez zboží do skladu nejde, se zbožím ano, běžná objednávka beze změny', async () => {
    const stav = async (orderId) => (await sql`
      SELECT * FROM (${objednavkySeStavemSkladu(sql, zap, sql`WHERE o.id = ${orderId}`)}) x`)[0].sklad_stav;
    // E-shop testu nemá adresu skladu, odesílá sám (rozhodnutí 16. 12. 2026): zaplacené
    // zboží je K objednání u dodavatele, místo Čeká na sklad u e-shopu se skladem.
    const sZbozim = await zakazka(zap, { platba: 'Dobírka', zaplaceno: false });
    assert.equal(await stav(sZbozim.orderId), 'k_objednani');
    const bezZbozi = await zakazka(zap, { platba: 'Dobírka', zaplaceno: false, polozky: [['PRACE', 1, 2500], ['DOPRAVA', 1, 89]] });
    assert.equal(await stav(bezZbozi.orderId), 'neplati', 'sklad nemá co balit');
    const bezSku = await zakazka(zap, { platba: 'Dobírka', zaplaceno: false, polozky: [['', 1, 4500], ['DOPRAVA', 1, 89]] });
    assert.equal(await stav(bezSku.orderId), 'k_objednani', 'řádek bez SKU se počítá jako zboží');

    const bezna = `odpb${r}`;
    uklid.orders.push(bezna);
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price)
              VALUES (${bezna}, ${zap.id}, ${bezna}, 'Přijata', 'Dobírka', ${email('bezna')}, 89)`;
    await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${bezna}, 'DOPRAVA', 'Doprava', 1, 89)`;
    assert.equal(await stav(bezna), 'k_objednani', 'objednávka mimo nabídky se nemění');

    // Příznak bez_zbozi pro sloupec Sklad (seznam i detail): seznam objednávek
    // jinak u zakázky jen s prací psal „Nezaplaceno – do skladu nejde“.
    const priznak = async (orderId) => {
      const [jeden] = await sql`SELECT x.bez_zbozi FROM (${objednavkySeStavemSkladu(sql, zap, sql`WHERE o.id = ${orderId}`)}) x`;
      const [vsechny] = await sql`SELECT x.bez_zbozi FROM (${objednavkyVsechEshopuSeStavemSkladu(sql, sql`WHERE o.id = ${orderId}`)}) x`;
      assert.equal(jeden.bez_zbozi, vsechny.bez_zbozi, 'seznam e-shopu a celkový přehled se shodnou');
      return jeden.bez_zbozi;
    };
    assert.equal(await priznak(bezZbozi.orderId), true);
    assert.equal(await priznak(sZbozim.orderId), false);
    assert.equal(await priznak(bezSku.orderId), false, 'řádek bez SKU je zboží');
    assert.equal(await priznak(bezna), false, 'objednávka mimo nabídky jen s dopravou není zakázka bez zboží');
  });
});
