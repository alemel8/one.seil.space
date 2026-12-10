// Pokladna e-shopu s katalogem v One SEILu (src/obchod-objednavka.js,
// POST /api/eshop/objednavky, …/rezervace, …/platba, GET /api/eshop/sklad).
// Hlídá:
//
//  - INSERT do shop_orders má stejné sloupce jako starý POST /api/eshop/orders
//    a PLATBY jsou kopie PAYMENT_LABELS (Dílna a Toneráček se nemění);
//  - tvar těla a mantinely pomocných řádků (bez databáze);
//  - ceny přesně podle katalogu, limity kusů, součet, zveřejnění;
//  - klíč opakování: stejné tělo = táž objednávka, jiné tělo = 409,
//    chyba ceny klíč nespotřebuje;
//  - 20 souběžných objednávek o poslední kus: projde právě jedna;
//  - rezervace pro kartu a změna platby karta → dobírka / převod;
//  - kroky po commitu (dokonceno_at) a jejich dokončení tikem.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/obchod-objednavka.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import * as S from '../src/sklad.js';
import { PLATBY, ChybaPokladny, overTeloObjednavky, otiskObjednavky, dokonciNedokoncene } from '../src/obchod-objednavka.js';

const zdroj = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const tichy = { info() {}, warn() {}, error() {} };

/** Seznam sloupců prvního INSERT INTO shop_orders (…) ve zdrojáku. */
function sloupceInsertu(text) {
  const m = /INSERT INTO shop_orders \(([^)]*)\)/.exec(text);
  return m[1].split(',').map((s) => s.trim()).filter(Boolean);
}

const KATALOG = { doprava_max_kc: 200, dobirka_max_kc: 100, sleva_max_pct: 10, max_kusu_polozky: 3, max_kusu_objednavky: 5 };

/** Platné tělo objednávky; změny přes `zmeny`. */
function telo(zmeny = {}) {
  return {
    idempotencyKey: `test-${crypto.randomBytes(6).toString('hex')}`,
    paymentMethod: 'card', status: 'Čeká na platbu',
    customer: { email: 'zakaznik@example.invalid', firstName: 'Jana', lastName: 'Testová', phone: '+420600000000', address: 'Ulice 1', city: 'Brno', zip: '60200' },
    shipping: { method: 'Zásilkovna', pickupPointId: '123', pickupPointName: 'Brno, Hlavní' },
    items: [{ sku: 'OS-AKA', quantity: 1, price: 4990, name: 'Aka' }, { sku: 'DOPRAVA', quantity: 1, price: 79, name: 'Doprava' }],
    totalPrice: 5069,
    ...zmeny,
  };
}

describe('pokladna bez databáze', () => {
  test('INSERT objednávky má stejné sloupce jako starý POST /api/eshop/orders', () => {
    const stary = sloupceInsertu(zdroj('routes/eshop-api.js'));
    const novy = sloupceInsertu(zdroj('obchod-objednavka.js'));
    assert.ok(stary.length > 40);
    assert.deepEqual(novy, stary);
  });

  test('PLATBY jsou kopie PAYMENT_LABELS', () => {
    const m = /const PAYMENT_LABELS = \{([^}]*)\}/.exec(zdroj('routes/eshop-api.js'));
    const stare = Object.fromEntries([...m[1].matchAll(/(\w+):\s*'([^']*)'/g)].map((x) => [x[1], x[2]]));
    assert.deepEqual({ ...PLATBY }, stare);
    assert.equal(PLATBY.card, S.PLATBA_KARTOU);
    assert.equal(PLATBY.transfer, S.PLATBA_PREVODEM);
    assert.equal(PLATBY.cod, S.PLATBA_DOBIRKOU);
  });

  test('tvar těla: chyby jsou 400 se jménem pole nebo kódem', () => {
    const kod = (b) => {
      try {
        overTeloObjednavky(b, KATALOG);
        return 'ok';
      } catch (err) {
        assert.ok(err instanceof ChybaPokladny);
        assert.equal(err.status, 400);
        return err.kod === 'neplatna-data' ? `pole:${err.detail.pole}` : `${err.kod}:${err.detail.duvod ?? err.detail.sku ?? ''}`;
      }
    };
    assert.equal(kod(telo()), 'ok');
    assert.equal(kod(null), 'pole:telo');
    assert.equal(kod(telo({ idempotencyKey: 'kratky' })), 'pole:idempotencyKey');
    assert.equal(kod(telo({ idempotencyKey: 'mezera v klici' })), 'pole:idempotencyKey');
    assert.equal(kod(telo({ paymentMethod: 'bitcoin' })), 'pole:paymentMethod');
    assert.equal(kod(telo({ status: 'Přijata' })), 'pole:status', 'karta musí čekat na platbu');
    assert.equal(kod(telo({ status: 'Zaplaceno' })), 'pole:status');
    assert.equal(kod(telo({ paymentMethod: 'transfer', status: 'Čeká na platbu' })), 'pole:status');
    assert.equal(kod(telo({ paymentMethod: 'transfer', status: undefined })), 'ok');
    assert.equal(kod(telo({ customer: { email: 'bez-zavinace' } })), 'pole:customer.email');
    assert.equal(kod(telo({ shipping: {} })), 'pole:shipping.method');
    assert.equal(kod(telo({ totalPrice: 5069.5 })), 'pole:totalPrice');
    assert.equal(kod(telo({ items: [] })), 'pole:items');
    const p = (items) => kod(telo({ items }));
    const doprava = { sku: 'DOPRAVA', quantity: 1, price: 79 };
    assert.equal(p([{ sku: 'OS-AKA', quantity: 0, price: 4990 }, doprava]), 'pole:items[0].quantity');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990.5 }, doprava]), 'pole:items[0].price');
    assert.equal(p([{ sku: 'os aka', quantity: 1, price: 4990 }, doprava]), 'pole:items[0].sku');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }, { sku: 'os-aka', quantity: 1, price: 4990 }, doprava]), 'duplicitni-polozka:OS-AKA');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }, { sku: 'PRACE', quantity: 1, price: 500 }, doprava]), 'neznama-polozka:PRACE');
    assert.equal(p([doprava]), 'pole:items', 'jen doprava bez zboží');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }]), 'pomocny-radek:chybi');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }, { ...doprava, quantity: 2 }]), 'pomocny-radek:mnozstvi');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }, { ...doprava, price: 201 }]), 'pomocny-radek:mantinel');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }, { ...doprava, price: -1 }]), 'pomocny-radek:mantinel');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }, doprava, { sku: 'DOBIRKA', quantity: 1, price: 49 }]), 'pomocny-radek:jen-dobirka');
    assert.equal(kod(telo({ paymentMethod: 'cod', status: undefined, items: [{ sku: 'OS-AKA', quantity: 1, price: 4990 }, doprava, { sku: 'DOBIRKA', quantity: 1, price: 101 }] })),
      'pomocny-radek:mantinel');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }, doprava, { sku: 'SLEVA-REG', quantity: 1, price: -499 }]), 'ok', '10 % ze zboží');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }, doprava, { sku: 'SLEVA-REG', quantity: 1, price: -500 }]), 'pomocny-radek:mantinel');
    assert.equal(p([{ sku: 'OS-AKA', quantity: 1, price: 4990 }, doprava, { sku: 'SLEVA-REG', quantity: 1, price: 10 }]), 'pomocny-radek:mantinel', 'sleva nesmí přičítat');
    assert.equal(p(Array.from({ length: 51 }, (_, i) => ({ sku: `X${i}`, quantity: 1, price: 1 }))), 'pole:items');
  });

  test('otisk: pořadí položek a adresa ho nemění, cena, platba a výdejní místo ano', () => {
    const d = (b) => otiskObjednavky(overTeloObjednavky(b, KATALOG));
    const zaklad = telo({ idempotencyKey: 'stejny-klic-1' });
    const o = d(zaklad);
    assert.equal(d({ ...zaklad, items: [...zaklad.items].reverse() }), o);
    assert.equal(d({ ...zaklad, customer: { ...zaklad.customer, address: 'Jiná 2', phone: '+420700000000' } }), o);
    assert.equal(d({ ...zaklad, customer: { ...zaklad.customer, email: 'ZAKAZNIK@example.invalid' } }), o, 'e-mail bez ohledu na velikost písmen');
    assert.notEqual(d({ ...zaklad, shipping: { ...zaklad.shipping, pickupPointId: '124' } }), o);
    assert.notEqual(d({ ...zaklad, paymentMethod: 'transfer', status: undefined }), o);
    assert.notEqual(d({ ...zaklad, items: [{ ...zaklad.items[0], quantity: 2 }, zaklad.items[1]], totalPrice: 10059 }), o);
  });
});

describe('pokladna proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const R = r.toUpperCase();
  const uklid = { shops: [], karty: [] };
  const f = {};
  let sql;

  async function api(klic, metoda, cesta, body, { typ = 'application/json' } = {}) {
    const res = await fetch(BASE + cesta, {
      method: metoda,
      headers: { authorization: `Bearer ${klic}`, ...(body === undefined ? {} : { 'content-type': typ }) },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  const objednat = (b, klic = f.klic) => api(klic, 'POST', '/api/eshop/objednavky', b);

  /** E-shop s identitou, klíčem, aktivním katalogem a (volitelně) řadou objednávek. */
  async function eshop(nazev, { rada = true } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`pok-${nazev}-${r}`}, ${`Pokladna ${nazev} ${r}`}, 'https://pokladna.example.invalid', TRUE, 'Pokladna', 'pokladna@example.invalid')
      RETURNING id`;
    uklid.shops.push(s.id);
    const klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label) VALUES (${s.id}, ${crypto.createHash('sha256').update(klic).digest('hex')}, 'test')`;
    await sql`INSERT INTO shop_katalog (shop_id, aktivni, aktivni_od, sleva_max_pct) VALUES (${s.id}, TRUE, now(), 10)`;
    if (rada) {
      await sql`
        INSERT INTO invoice_number_series (name, prefix, format, current_number, start_number, padding, shop_id, entity_type, active)
        VALUES (${`Objednávky ${nazev} ${r}`}, '', 'YYMMXXXX', 0, 1, 4, ${s.id}, 'objednavka', TRUE)`;
    }
    return { id: s.id, klic };
  }

  async function produkt(shopId, sku, cena, { zverejneno = true, kolekce = null } = {}) {
    const [p] = await sql`
      INSERT INTO katalog_produkty (shop_id, sku, slug, nazev, nazev_na_doklad, cena, zverejneno, poprve_zverejneno_at, kolekce_id)
      VALUES (${shopId}, ${sku}, ${sku.toLowerCase()}, ${`Sada ${sku}`}, ${`Sada nožů ${sku}`}, ${cena}, ${zverejneno},
              ${zverejneno ? new Date() : null}, ${kolekce})
      RETURNING id`;
    return p.id;
  }

  async function karta(shopId, sku, kusu, cena = null) {
    const [k] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`POK${R}-${sku}`}, ${`Karta ${sku} ${r}`}) RETURNING id, kod`;
    uklid.karty.push(k.id);
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${shopId}, ${sku}, ${k.id})`;
    if (kusu) await S.transakceSkladu(sql, (tx) => S.prijem(tx, { radky: [{ kartaId: k.id, pocet: kusu, cena }] }));
    return k;
  }

  const zbozi = (sku, cena, quantity = 1) => ({ sku, quantity, price: cena, name: sku });
  const DOPRAVA = { sku: 'DOPRAVA', quantity: 1, price: 79, name: 'Zásilkovna' };
  const obj = (items, zmeny = {}) => telo({ items: [...items, DOPRAVA], totalPrice: items.reduce((s, p) => s + p.price * p.quantity, 0) + 79, ...zmeny });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    await serverBezi();
    const e = await eshop('osa');
    f.shop = e.id;
    f.klic = e.klic;
    await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od) VALUES (${f.shop}, 'ostry', now() - interval '1 day')`;
    const [skryta] = await sql`INSERT INTO katalog_kolekce (shop_id, slug, nazev, zverejneno) VALUES (${f.shop}, 'skryta', 'Skrytá', FALSE) RETURNING id`;
    await produkt(f.shop, 'OS-AKA', 4990);
    await produkt(f.shop, 'OS-MID', 3990);
    await produkt(f.shop, 'OS-SUM', 2990);
    await produkt(f.shop, 'OS-KON', 1990, { zverejneno: false });
    await produkt(f.shop, 'OS-SKR', 1990, { kolekce: skryta.id });
    f.aka = await karta(f.shop, 'OS-AKA', 10, 1500);
    f.mid = await karta(f.shop, 'OS-MID', 1);
    f.sum = await karta(f.shop, 'OS-SUM', 3);
    await karta(f.shop, 'OS-KON', 5);
    await karta(f.shop, 'OS-SKR', 5);

    const bez = await eshop('bezrady', { rada: false });
    f.bezRady = bez;
    await produkt(bez.id, 'OS-AKA', 4990);
  });

  after(async () => {
    if (!sql) return;
    const objednavky = (await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${uklid.shops})`).map((x) => x.id);
    await sql`DELETE FROM obchod_problemy WHERE shop_id = ANY(${uklid.shops}) OR order_id = ANY(${objednavky}) OR sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM accounting_invoice_items WHERE invoice_id IN (SELECT id FROM accounting_invoices WHERE order_id = ANY(${objednavky}))`.catch(() => {});
    await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${objednavky})`;
    await sql`DELETE FROM pokladna_objednavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_objednavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_order_items WHERE order_id = ANY(${objednavky})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    const kontakty = (await sql`SELECT id FROM crm_contacts WHERE lower(email) = 'zakaznik@example.invalid'`).map((x) => x.id);
    await sql`DELETE FROM crm_contact_shops WHERE contact_id = ANY(${kontakty})`.catch(() => {});
    await sql`DELETE FROM crm_contacts WHERE id = ANY(${kontakty})`.catch(() => {});
    const doklady = (await sql`SELECT DISTINCT doklad_id FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty}) AND doklad_id IS NOT NULL`).map((x) => x.doklad_id);
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${doklady})`;
    await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_katalog WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${uklid.karty})`;
    await sql.end();
  });

  const volne = async (k) => (await S.stavKaret(sql, [k.id])).get(k.id).dostupne;

  test('karta: objednávka čeká na platbu, ceny a názvy z katalogu, kus je rezervovaný', async () => {
    const pred = await volne(f.aka);
    const b = obj([zbozi('OS-AKA', 4990, 2)]);
    const res = await objednat(b);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const v = res.body;
    assert.ok(v.orderId && v.orderNumber);
    assert.equal(v.opakovani, false);
    assert.equal(v.invoiceNumber, '');
    const drzet = new Date(v.drzetDo).getTime();
    assert.ok(Math.abs(drzet - Date.now() - 120 * 60_000) < 60_000, 'karta drží 120 minut');
    assert.equal(drzet - new Date(v.platitDo).getTime(), 60 * 60_000, 'platba končí hodinu před koncem držení');

    const [o] = await sql`SELECT * FROM shop_orders WHERE id = ${v.orderId}`;
    assert.equal(o.status, 'Čeká na platbu');
    assert.equal(o.payment_method, 'Platba kartou');
    assert.equal(o.paid_at, null);
    assert.equal(Number(o.total_price), 10059);
    assert.equal(o.pickup_point_id, '123');
    const polozky = await sql`SELECT sku, name, quantity, price::int AS price, product_id, supplier_code, cost_price, cost_price_vat_included FROM shop_order_items WHERE order_id = ${v.orderId} ORDER BY sku`;
    assert.deepEqual(polozky.map((p) => [p.sku, p.name, p.quantity, p.price]), [['DOPRAVA', 'Zásilkovna', 1, 79], ['OS-AKA', 'Sada nožů OS-AKA', 2, 4990]]);
    const aka = polozky.find((p) => p.sku === 'OS-AKA');
    assert.match(aka.product_id, /^\d+$/);
    assert.equal(aka.supplier_code, f.aka.kod);
    assert.equal(Number(aka.cost_price), 1500);
    assert.equal(aka.cost_price_vat_included, false);
    assert.equal(polozky.find((p) => p.sku === 'DOPRAVA').cost_price, null);

    assert.equal(await volne(f.aka), pred - 2);
    const [so] = await sql`SELECT zdroj FROM sklad_objednavky WHERE order_id = ${v.orderId}`;
    assert.equal(so.zdroj, 'pokladna');
    const [p] = await sql`SELECT celkem, otisk FROM pokladna_objednavky WHERE shop_id = ${f.shop} AND klic = ${b.idempotencyKey}`;
    assert.equal(p.celkem, 10059);
    f.karta = { telo: b, v };
  });

  test('kroky po commitu: dokonceno_at a kontakt v CRM', async () => {
    let p;
    for (let i = 0; i < 50; i++) {
      [p] = await sql`SELECT dokonceno_at FROM pokladna_objednavky WHERE shop_id = ${f.shop} AND klic = ${f.karta.telo.idempotencyKey}`;
      if (p.dokonceno_at) break;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    assert.ok(p.dokonceno_at, 'kroky po commitu doběhly');
    const [o] = await sql`SELECT crm_contact_id FROM shop_orders WHERE id = ${f.karta.v.orderId}`;
    assert.ok(o.crm_contact_id, 'kontakt v CRM');
  });

  test('klíč opakování: stejné tělo vrátí tutéž objednávku, jiné tělo 409', async () => {
    const znovu = await objednat(f.karta.telo);
    assert.equal(znovu.status, 200);
    assert.equal(znovu.body.orderId, f.karta.v.orderId);
    assert.equal(znovu.body.orderNumber, f.karta.v.orderNumber);
    assert.equal(znovu.body.opakovani, true);
    const jine = await objednat({ ...f.karta.telo, shipping: { ...f.karta.telo.shipping, pickupPointId: '999' } });
    assert.equal(jine.status, 409);
    assert.equal(jine.body.kod, 'klic-pouzit');
    assert.equal(jine.body.orderId, f.karta.v.orderId);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM pokladna_objednavky WHERE shop_id = ${f.shop} AND klic = ${f.karta.telo.idempotencyKey}`;
    assert.equal(n, 1);
  });

  test('souběžně se stejným klíčem: jedna objednávka', async () => {
    const b = obj([zbozi('OS-AKA', 4990)]);
    const vysledky = await Promise.all(Array.from({ length: 5 }, () => objednat(b)));
    assert.deepEqual(vysledky.map((x) => x.status), [200, 200, 200, 200, 200]);
    assert.equal(new Set(vysledky.map((x) => x.body.orderId)).size, 1);
    assert.equal(vysledky.filter((x) => !x.body.opakovani).length, 1);
  });

  test('ceny a limity: změněná cena, koncept, skrytá kolekce, neznámé zboží, kusy a součet', async () => {
    const zmenena = obj([zbozi('OS-AKA', 4500)]);
    const res = await objednat(zmenena);
    assert.equal(res.status, 409);
    assert.equal(res.body.kod, 'cena-zmenena');
    assert.deepEqual(res.body.polozky, [{ sku: 'OS-AKA', cena: 4990 }]);
    // Chyba ceny klíč nespotřebovala: se správnou cenou projde.
    const opravena = await objednat(obj([zbozi('OS-AKA', 4990)], { idempotencyKey: zmenena.idempotencyKey }));
    assert.equal(opravena.status, 200, JSON.stringify(opravena.body));

    const kod = async (b) => { const x = await objednat(b); return `${x.status} ${x.body.kod}`; };
    assert.equal(await kod(obj([zbozi('OS-KON', 1990)])), '409 nezverejneno');
    assert.equal(await kod(obj([zbozi('OS-SKR', 1990)])), '409 nezverejneno');
    assert.equal(await kod(obj([zbozi('OS-NIC', 100)])), '400 neznama-polozka');
    assert.equal(await kod(obj([zbozi('OS-AKA', 4990, 4)])), '409 prilis-kusu');
    assert.equal(await kod(obj([zbozi('OS-AKA', 4990, 3), zbozi('OS-SUM', 2990, 3)])), '409 prilis-kusu-objednavky');
    const spatnySoucet = obj([zbozi('OS-AKA', 4990)]);
    const x = await objednat({ ...spatnySoucet, totalPrice: spatnySoucet.totalPrice - 1 });
    assert.equal(x.status, 409);
    assert.deepEqual([x.body.kod, x.body.ocekavano], ['soucet-nesedi', spatnySoucet.totalPrice]);
    assert.equal(await kod(telo({ items: [zbozi('OS-AKA', 4990), DOPRAVA], totalPrice: 5069, status: 'Přijata' })), '400 neplatna-data');
  });

  test('brány: Content-Type, zastavený prodej, vypnutý katalog, e-shop bez řady', async () => {
    const t = await api(f.klic, 'POST', '/api/eshop/objednavky', 'idempotencyKey=x', { typ: 'application/x-www-form-urlencoded' });
    assert.deepEqual([t.status, t.body.kod], [415, 'nepodporovany-typ']);
    await sql`UPDATE shop_katalog SET prodej_zastaven = TRUE WHERE shop_id = ${f.shop}`;
    try {
      const z = await objednat(obj([zbozi('OS-AKA', 4990)]));
      assert.deepEqual([z.status, z.body.kod], [503, 'prodej-zastaven']);
    } finally {
      await sql`UPDATE shop_katalog SET prodej_zastaven = FALSE WHERE shop_id = ${f.shop}`;
    }
    await sql`UPDATE shop_katalog SET aktivni = FALSE WHERE shop_id = ${f.bezRady.id}`;
    const v = await objednat(obj([zbozi('OS-AKA', 4990)]), f.bezRady.klic);
    assert.deepEqual([v.status, v.body.kod], [404, 'nepodporovano']);
    await sql`UPDATE shop_katalog SET aktivni = TRUE WHERE shop_id = ${f.bezRady.id}`;
    const bez = await objednat(obj([zbozi('OS-AKA', 4990)]), f.bezRady.klic);
    assert.deepEqual([bez.status, bez.body.kod], [503, 'rada-chybi']);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM shop_orders WHERE shop_id = ${f.bezRady.id}`;
    assert.equal(n, 0, 'bez řady nevznikne objednávka ani s číslem „poslední + 1“');
  });

  test('20 souběžných objednávek o poslední kus: projde právě jedna', async () => {
    assert.equal(await volne(f.mid), 1);
    const vysledky = await Promise.all(Array.from({ length: 20 }, () => objednat(obj([zbozi('OS-MID', 3990)], { paymentMethod: 'transfer', status: undefined }))));
    const stavy = vysledky.map((x) => `${x.status} ${x.body.kod ?? ''}`.trim());
    assert.equal(stavy.filter((s) => s === '200').length, 1, stavy.join(', '));
    assert.equal(stavy.filter((s) => s === '409 nedostatek').length, 19, stavy.join(', '));
    const chyba = vysledky.find((x) => x.status === 409).body;
    assert.deepEqual(chyba.chybi, [{ sku: 'OS-MID', dostupne: 0, pozadovano: 1 }]);
    assert.equal(await volne(f.mid), 0);
    const [{ n }] = await sql`
      SELECT count(*)::int AS n FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id
       WHERE o.shop_id = ${f.shop} AND i.sku = 'OS-MID'`;
    assert.equal(n, 1);
  });

  test('GET /api/eshop/sklad: dostupnost po rezervacích', async () => {
    const res = await api(f.klic, 'GET', '/api/eshop/sklad?sku=OS-MID,os-aka');
    assert.equal(res.status, 200);
    assert.equal(res.body.rezim, 'ostry');
    assert.deepEqual(res.body.polozky.map((p) => p.sku), ['OS-AKA', 'OS-MID']);
    assert.equal(res.body.polozky.find((p) => p.sku === 'OS-MID').dostupne, 0);
    assert.equal(res.body.polozky.find((p) => p.sku === 'OS-AKA').dostupne, await volne(f.aka));
    const vse = await api(f.klic, 'GET', '/api/eshop/sklad');
    assert.ok(vse.body.polozky.length >= 5);
    const moc = await api(f.klic, 'GET', `/api/eshop/sklad?sku=${'A'.repeat(41)}`);
    assert.equal(moc.status, 400);
  });

  test('rezervace pro kartu: prodloužení, po zaplacení, chyby', async () => {
    const cesta = (id) => `/api/eshop/objednavky/${id}/rezervace`;
    const r1 = await api(f.klic, 'POST', cesta(f.karta.v.orderId), {});
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.ok, true);
    assert.deepEqual(r1.body.rezervace, [{ sku: 'OS-AKA', mnozstvi: 2, stav: 'aktivni' }]);
    assert.ok(new Date(r1.body.drzetDo) > new Date(Date.now() + 115 * 60_000));

    const zaplaceno = await api(f.klic, 'POST', cesta(f.karta.v.orderId), { platbaPrijata: true });
    assert.equal(zaplaceno.status, 200);
    assert.equal((await api(f.klic, 'POST', cesta(f.karta.v.orderId), { platbaPrijata: 'ano' })).status, 400);
    assert.equal((await api(f.klic, 'POST', cesta('neexistuje-123'), {})).body.kod, 'nenalezeno');
    assert.equal((await api(f.klic, 'POST', cesta('spatne id!'), {})).status, 404);

    // Strop držení: objednávka starší než 24 h už nové držení nedostane.
    const stara = await objednat(obj([zbozi('OS-AKA', 4990)]));
    await sql`UPDATE sklad_objednavky SET objednavka_at = now() - interval '23 hours' WHERE order_id = ${stara.body.orderId}`;
    const vycerpano = await api(f.klic, 'POST', cesta(stara.body.orderId), {});
    assert.deepEqual([vycerpano.status, vycerpano.body.kod], [409, 'drzeni-vycerpano']);
    f.stara = stara.body;
  });

  test('změna platby: karta → dobírka přepočte součet, převod jiné objednávky, chyby', async () => {
    const cesta = (id) => `/api/eshop/objednavky/${id}/platba`;
    const id = f.stara.orderId;
    assert.equal((await api(f.klic, 'POST', cesta(id), { paymentMethod: 'cod', dobirkaKc: 101 })).status, 400, 'nad mantinel');
    assert.equal((await api(f.klic, 'POST', cesta(id), { paymentMethod: 'transfer', dobirkaKc: 49 })).status, 400);
    assert.equal((await api(f.klic, 'POST', cesta(id), { paymentMethod: 'card' })).status, 400);
    const res = await api(f.klic, 'POST', cesta(id), { paymentMethod: 'cod', dobirkaKc: 49 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { ok: true, totalPrice: 4990 + 79 + 49, status: 'Přijata', uzPrepnuto: false });
    const [o] = await sql`SELECT payment_method, status, total_price::int AS total FROM shop_orders WHERE id = ${id}`;
    assert.deepEqual([o.payment_method, o.status, o.total], ['Dobírka', 'Přijata', 5118]);
    const [p] = await sql`SELECT celkem FROM pokladna_objednavky WHERE order_id = ${id}`;
    assert.equal(p.celkem, 5118);
    const [so] = await sql`SELECT drzet_do FROM sklad_objednavky WHERE order_id = ${id}`;
    assert.equal(so.drzet_do, null, 'dobírka drží do odeslání');
    assert.deepEqual([...(await sql`SELECT stav FROM sklad_rezervace WHERE order_id = ${id} AND stav IN ('aktivni','chybi')`)].map((x) => x.stav), ['aktivni']);

    const znovu = await api(f.klic, 'POST', cesta(id), { paymentMethod: 'cod', dobirkaKc: 49 });
    assert.equal(znovu.body.uzPrepnuto, true);
    const naPrevod = await api(f.klic, 'POST', cesta(id), { paymentMethod: 'transfer' });
    assert.deepEqual([naPrevod.status, naPrevod.body.kod], [409, 'objednavka-uzavrena'], 'jen nezaplacená karta');

    // Objednávka mimo pokladnu (jiná cesta) se přes /platba neměnit nedá.
    const mimo = `TEST-POK-${r}-mimo`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price)
              VALUES (${mimo}, ${f.shop}, ${`${R}M`}, 'Čeká na platbu', 'Platba kartou', 'mimo@example.invalid', 5069)`;
    const m = await api(f.klic, 'POST', cesta(mimo), { paymentMethod: 'transfer' });
    assert.deepEqual([m.status, m.body.kod], [409, 'mimo-pokladnu']);
    assert.equal((await api(f.klic, 'POST', cesta('neexistuje-123'), { paymentMethod: 'transfer' })).body.kod, 'nenalezeno');
    // Rezervace pro objednávku, která není kartou.
    const r2 = await api(f.klic, 'POST', `/api/eshop/objednavky/${id}/rezervace`, {});
    assert.deepEqual([r2.status, r2.body.kod], [409, 'jina-platba']);
  });

  test('karta → převod: Přijata, lhůta převodu od vzniku', async () => {
    const k = await objednat(obj([zbozi('OS-SUM', 2990)]));
    assert.equal(k.status, 200);
    const res = await api(f.klic, 'POST', `/api/eshop/objednavky/${k.body.orderId}/platba`, { paymentMethod: 'transfer' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.totalPrice, 2990 + 79);
    const [so] = await sql`SELECT drzet_do, objednavka_at FROM sklad_objednavky WHERE order_id = ${k.body.orderId}`;
    assert.ok(so.drzet_do, 'převod má lhůtu');
    const dni = (new Date(so.drzet_do) - new Date(so.objednavka_at)) / 86_400_000;
    assert.ok(Math.abs(dni - 7) < 0.01, `lhůta převodu 7 dní, je ${dni}`);
  });

  test('tik dokončí kroky po commitu, které nikdo nedokončil', async () => {
    const b = obj([zbozi('OS-AKA', 4990)], { paymentMethod: 'cod', status: undefined });
    const res = await objednat(b);
    assert.equal(res.status, 200);
    // Simulace pádu po commitu: kroky nedoběhly a výpůjčka vypršela.
    await new Promise((ok) => setTimeout(ok, 300));
    await sql`
      UPDATE pokladna_objednavky SET dokonceno_at = NULL, dokoncuje_od = now() - interval '3 minutes', created_at = now() - interval '6 minutes'
       WHERE shop_id = ${f.shop} AND klic = ${b.idempotencyKey}`;
    assert.equal(await dokonciNedokoncene(sql, tichy, { jenEshopy: [f.shop] }), 1);
    const [p] = await sql`SELECT dokonceno_at FROM pokladna_objednavky WHERE shop_id = ${f.shop} AND klic = ${b.idempotencyKey}`;
    assert.ok(p.dokonceno_at);
    assert.equal(await dokonciNedokoncene(sql, tichy, { jenEshopy: [f.shop] }), 0, 'podruhé už nic');
  });
});
