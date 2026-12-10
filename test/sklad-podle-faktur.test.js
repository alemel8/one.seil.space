// Sklad podle faktur (migrace 072, rozhodnutí majitele 10. 12. 2026):
// karty a vazby bez katalogu, příjemka k přijaté faktuře, výdejka podle
// vystavené faktury objednávky (Evidence bez rezervací, Souběh s nimi),
// „faktury od“, opakování, neznámé SKU, záporný stav, vratka v Evidenci,
// smazaná faktura a tik dorovnání. Bez DATABASE_URL jen funkce bez databáze.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/sklad-podle-faktur.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT } from './pomocnici/server.js';
import * as S from '../src/sklad.js';
import { tikObchodu } from '../src/obchod-dorovnani.js';

const tichy = { info() {}, warn() {}, error() {} };
const NOC = new Date('2031-03-10T02:00:00+01:00');

describe('sklad podle faktur: bez databáze', () => {
  test('kód karty ze SKU nebo kódu dodavatele', () => {
    assert.equal(S.kodKarty('vh-12345'), 'VH-12345');
    assert.equal(S.kodKarty('  Příze Žluťoučká 50 g '), 'PRIZE-ZLUTOUCKA-50-G');
    assert.equal(S.kodKarty('--.abc'), 'ABC');
    assert.equal(S.kodKarty('TN-2420/XL'), 'TN-2420-XL');
    assert.equal(S.kodKarty('x'.repeat(50)).length, 40);
    assert.equal(S.kodKarty('***'), '');
  });

  test('SKU vazby: upper a trim, bez pomocných řádků', () => {
    assert.equal(S.skuVazby(' vh-1 '), 'VH-1');
    assert.equal(S.skuVazby('doprava'), '');
    assert.equal(S.skuVazby('DOBIRKA'), '');
    assert.equal(S.skuVazby(''), '');
    assert.equal(S.skuVazby('a'.repeat(101)), '');
  });

  test('rezervuje jen Souběh a Ostrý', () => {
    assert.deepEqual(['vypnuto', 'evidence', 'soubeh', 'ostry'].map(S.rezervuje), [false, false, true, true]);
  });
});

describe('sklad podle faktur: proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const R = r.toUpperCase();
  const uklid = { shops: [], karty: [], doklady: [] };
  let sql;
  let n = 0;

  const tx = (fn) => S.transakceSkladu(sql, fn);
  const stav = async (k) => (await S.stavKaret(sql, [k])).get(k);
  const tik = (shopId) => tikObchodu(sql, tichy, { jenEshopy: [shopId], odeslat: false, uklid: null, ted: NOC });
  const otevrene = (druh, predmet) => sql`
    SELECT * FROM obchod_problemy WHERE druh = ${druh} AND predmet = ${predmet} AND vyresen_at IS NULL`;

  async function eshop(rezim = 'evidence', fakturyOd = '2026-12-01') {
    const [s] = await sql`INSERT INTO shops (slug, name) VALUES (${`spf-${r}-${++n}`}, ${`Podle faktur ${r}`}) RETURNING id`;
    uklid.shops.push(s.id);
    await sql`
      INSERT INTO shop_sklad (shop_id, rezim, sledovat_od, faktury_od)
      VALUES (${s.id}, ${rezim}, CASE WHEN ${rezim} <> 'vypnuto' THEN now() - interval '1 day' END, ${fakturyOd})`;
    return s.id;
  }

  async function karta(shopId, { pocet = 1, naSklade = 0, kodDodavatele = '' } = {}) {
    const k = await tx((t) => S.zalozKartu(t, { kod: `PF-${R}-${++n}`, nazev: `Karta ${n}`, kodDodavatele }));
    uklid.karty.push(k.id);
    const sku = `PF-${R}-${n}`;
    if (shopId) await tx((t) => S.pridejVazbu(t, { shopId, sku, kartaId: k.id, pocet }));
    if (naSklade) {
      const d = await tx((t) => S.prijem(t, { radky: [{ kartaId: k.id, pocet: naSklade, cena: 10 }] }));
      uklid.doklady.push(d.id);
    }
    return { k: k.id, sku };
  }

  async function objednavka(shopId, polozky, { status = 'Přijata' } = {}) {
    const id = `TEST-PF-${r}-${++n}`;
    const [o] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price, created_at)
      VALUES (${id}, ${shopId}, ${`${R}${n}`}, ${status}, ${S.PLATBA_PREVODEM}, ${`pf-${r}@example.invalid`}, 1000, now() - interval '10 minutes')
      RETURNING id, shop_id, created_at, order_number`;
    for (const [sku, quantity] of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, ${sku}, 'Zboží', ${quantity}, 100)`;
    }
    return o;
  }

  async function faktura(orderId, shopId, { type = 'issued', datum = '2026-12-05' } = {}) {
    const id = `TEST-PF-F-${r}-${++n}`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, status, order_id, shop_id, issue_date, amount, source)
      VALUES (${id}, ${type}, ${`F${R}${n}`}, 'Nezaplacena', ${orderId}, ${shopId}, ${datum}, 100, 'eshop')`;
    return id;
  }

  async function prijata({ amount = 300, supplier = 'VLNA - HEP s.r.o.' } = {}) {
    const id = `TEST-PF-P-${r}-${++n}`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, supplier, issue_date, amount, vat_amount, total_amount)
      VALUES (${id}, 'received', ${`P${R}${n}`}, ${supplier}, '2026-12-02', ${amount}, ${amount * 0.21}, ${amount * 1.21})`;
    return id;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
  });

  after(async () => {
    if (!sql) return;
    const prefix = `TEST-PF-${r}-%`;
    await sql`DELETE FROM obchod_problemy WHERE order_id LIKE ${prefix} OR shop_id = ANY(${uklid.shops}) OR sklad_polozka_id = ANY(${uklid.karty})
                OR predmet IN (SELECT 'doklad:' || id FROM sklad_doklady WHERE faktura_id LIKE ${`TEST-PF-%-${r}-%`})`;
    await sql`DELETE FROM accounting_invoices WHERE id LIKE ${`TEST-PF-%-${r}-%`}`;
    await sql`DELETE FROM sklad_rezervace WHERE order_id LIKE ${prefix}`;
    await sql`DELETE FROM sklad_potreby WHERE order_id LIKE ${prefix}`;
    await sql`DELETE FROM sklad_objednavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_orders WHERE id LIKE ${prefix}`;
    const doklady = (await sql`
      SELECT DISTINCT doklad_id FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty}) AND doklad_id IS NOT NULL
      UNION SELECT id FROM sklad_doklady WHERE order_id LIKE ${prefix}`).map((x) => x.doklad_id);
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${[...new Set([...doklady, ...uklid.doklady])]})`;
    await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${uklid.karty})`;
    await sql.end();
  });

  test('karta a vazba: chyby, obsazený kód, vazba vyřeší neznámé SKU', async () => {
    await assert.rejects(tx((t) => S.zalozKartu(t, { kod: '***', nazev: 'X' })), { kod: 'kod' });
    await assert.rejects(tx((t) => S.zalozKartu(t, { kod: `PF-${R}-X`, nazev: ' ' })), { kod: 'nazev' });
    await assert.rejects(tx((t) => S.zalozKartu(t, { kod: `PF-${R}-X`, nazev: 'X', kodDodavatele: 'x'.repeat(61) })), { kod: 'kod-dodavatele' });
    const k = await tx((t) => S.zalozKartu(t, { kod: `pf-${r}-x`, nazev: 'Příze', kodDodavatele: ' 12345 ' }));
    uklid.karty.push(k.id);
    assert.equal(k.kod, `PF-${R}-X`);
    const [ulozena] = await sql`SELECT kod_dodavatele FROM sklad_polozky WHERE id = ${k.id}`;
    assert.equal(ulozena.kod_dodavatele, '12345');
    await assert.rejects(tx((t) => S.zalozKartu(t, { kod: `PF-${R}-X`, nazev: 'Jiná' })), { kod: 'kod-obsazeny' });

    const E = await eshop();
    await assert.rejects(tx((t) => S.pridejVazbu(t, { shopId: E, sku: 'DOPRAVA', kartaId: k.id })), { kod: 'sku' });
    await assert.rejects(tx((t) => S.pridejVazbu(t, { shopId: E, sku: 'A', kartaId: k.id, pocet: 0 })), { kod: 'pocet' });
    await sql`
      INSERT INTO obchod_problemy (druh, predmet, shop_id, text) VALUES ('neznamy-sku', ${`sku:${E}:VH-${R}`}, ${E}, 'SKU bez vazby')`;
    await tx((t) => S.pridejVazbu(t, { shopId: E, sku: ` vh-${r} `, kartaId: k.id, pocet: 2 }));
    assert.equal((await otevrene('neznamy-sku', `sku:${E}:VH-${R}`)).length, 0, 'vazba vyřešila problém');
    const [v] = await sql`SELECT sku, pocet FROM sklad_vazby WHERE shop_id = ${E} AND sklad_polozka_id = ${k.id}`;
    assert.deepEqual([v.sku, v.pocet], [`VH-${R}`, 2]);
    assert.equal(await tx((t) => S.odeberVazbu(t, { shopId: E, sku: `vh-${r}`, kartaId: k.id })), true);
    assert.equal(await tx((t) => S.odeberVazbu(t, { shopId: E, sku: `vh-${r}`, kartaId: k.id })), false);
  });

  test('příjemka k přijaté faktuře; vystavená faktura ani neexistující nejde', async () => {
    const { k } = await karta(null);
    const P = await prijata();
    const d = await tx((t) => S.prijem(t, { radky: [{ kartaId: k, pocet: 3, cena: 100 }], fakturaId: P, dodavatel: 'VLNA - HEP s.r.o.' }));
    uklid.doklady.push(d.id);
    const [ulozeny] = await sql`SELECT druh, faktura_id FROM sklad_doklady WHERE id = ${d.id}`;
    assert.deepEqual([ulozeny.druh, ulozeny.faktura_id], ['prijem', P]);
    assert.equal((await stav(k)).naSklade, 3);

    const E = await eshop();
    const o = await objednavka(E, []);
    const F = await faktura(o.id, E);
    await assert.rejects(tx((t) => S.prijem(t, { radky: [{ kartaId: k, pocet: 1 }], fakturaId: F })), { kod: 'faktura' });
    await assert.rejects(tx((t) => S.prijem(t, { radky: [{ kartaId: k, pocet: 1 }], fakturaId: 'NENI' })), { kod: 'faktura' });
  });

  test('Evidence: výdejka podle faktury bez rezervací, jednou, multipack, neznámé SKU, záporný stav', async () => {
    const E = await eshop('evidence', '2026-12-01');
    const a = await karta(E, { naSklade: 5 });
    const b = await karta(E, { pocet: 2 });
    const o = await objednavka(E, [[a.sku.toLowerCase(), 2], [b.sku, 1], ['DOPRAVA', 1], [`NEZNAME-${R}`, 1]]);
    const F = await faktura(o.id, E);

    const v = await tx((t) => S.vydejka(t, F));
    uklid.doklady.push(v.id);
    assert.match(v.cislo, /^VY\d{2}-\d{4,}$/);
    assert.equal(v.opakovani, false);
    assert.equal(v.vydano, 4, '2 ks karty A a 1 balení × 2 ks karty B');
    assert.deepEqual(v.nezname, [`NEZNAME-${R}`]);
    const [d] = await sql`SELECT druh, order_id, faktura_id, poznamka FROM sklad_doklady WHERE id = ${v.id}`;
    assert.deepEqual([d.druh, d.order_id, d.faktura_id], ['vydej', o.id, F]);
    assert.match(d.poznamka, /^Faktura F/);
    assert.equal((await stav(a.k)).naSklade, 3);
    assert.equal((await stav(b.k)).naSklade, -2);
    assert.equal((await sql`SELECT 1 FROM sklad_objednavky WHERE order_id = ${o.id}`).length, 0, 'Evidence objednávku nesleduje');
    assert.equal((await sql`SELECT 1 FROM sklad_rezervace WHERE order_id = ${o.id}`).length, 0, 'ani nerezervuje');
    const [nezname] = await otevrene('neznamy-sku', `sku:${E}:NEZNAME-${R}`);
    assert.match(nezname.text, new RegExp(`výdejka ${v.cislo}`));
    assert.equal(nezname.push, false);
    assert.equal((await otevrene('zaporny-stav', `karta:${b.k}`)).length, 1, 'záporný stav je problém, ne chyba');

    const znovu = await tx((t) => S.vydejka(t, F));
    assert.deepEqual([znovu.id, znovu.opakovani], [v.id, true]);
    const F2 = await faktura(o.id, E);
    assert.equal((await tx((t) => S.vydejka(t, F2))).opakovani, true, 'opravná faktura nevydá podruhé');
    assert.equal((await stav(a.k)).naSklade, 3);
  });

  test('výdejka nevznikne: faktura před „faktury od“, zálohová, e-shop vypnutý nebo bez skladu', async () => {
    const E = await eshop('evidence', '2026-12-01');
    const a = await karta(E, { naSklade: 1 });
    const o = await objednavka(E, [[a.sku, 1]]);
    const vydej = (id) => tx((t) => S.vydejka(t, id));
    assert.equal(await vydej('NENI'), null);
    assert.equal(await vydej(await faktura(o.id, E, { datum: '2026-11-30' })), null, 'před inventurou');
    assert.equal(await vydej(await faktura(o.id, E, { type: 'proforma' })), null, 'zálohová ne');
    const V = await eshop('vypnuto', null);
    const b = await karta(V, { naSklade: 1 });
    const ov = await objednavka(V, [[b.sku, 1]]);
    assert.equal(await vydej(await faktura(ov.id, V)), null, 'vypnutý sklad');
    assert.equal((await stav(a.k)).naSklade, 1);
    assert.equal((await stav(b.k)).naSklade, 1);
  });

  test('Evidence: vratka do výše výdejky', async () => {
    const E = await eshop();
    const a = await karta(E, { naSklade: 4 });
    const o = await objednavka(E, [[a.sku, 3]]);
    const F = await faktura(o.id, E);
    const v = await tx((t) => S.vydejka(t, F));
    uklid.doklady.push(v.id);
    assert.equal((await stav(a.k)).naSklade, 1);
    await assert.rejects(tx((t) => S.vratka(t, { orderId: o.id, polozky: [{ kartaId: a.k, pocet: 4 }] })), { kod: 'vratka-vic' });
    const d = await tx((t) => S.vratka(t, { orderId: o.id, polozky: [{ kartaId: a.k, pocet: 2 }] }));
    uklid.doklady.push(d.id);
    assert.equal((await stav(a.k)).naSklade, 3);
    await assert.rejects(tx((t) => S.vratka(t, { orderId: o.id, polozky: [{ kartaId: a.k, pocet: 2 }] })), { kod: 'vratka-vic' }, 'zbývá 1');
    const bez = await objednavka(E, [[a.sku, 1]]);
    await assert.rejects(tx((t) => S.vratka(t, { orderId: bez.id, polozky: [{ kartaId: a.k, pocet: 1 }] })), { kod: 'nesledovana' });
  });

  test('Souběh: výdejka vydá rezervace objednávky s dokladem, Vyřízena už nic', async () => {
    const E = await eshop('soubeh', '2026-12-01');
    const a = await karta(E, { naSklade: 2 });
    const o = await objednavka(E, [[a.sku, 2]]);
    await tx(async (t) => {
      await S.zamkniObjednavku(t, o.id);
      await S.zacniSledovat(t, o, 'dorovnani');
      return S.srovnejObjednavku(t, o.id);
    });
    assert.deepEqual((await stav(a.k)), { naSklade: 2, aktivni: 2, chybi: 0, dostupne: 0 });
    const F = await faktura(o.id, E);
    const v = await tx((t) => S.vydejka(t, F));
    uklid.doklady.push(v.id);
    assert.equal(v.vydano, 2);
    const pohyby = await sql`SELECT druh, mnozstvi, doklad_id, rezervace_id FROM sklad_pohyby WHERE order_id = ${o.id}`;
    assert.deepEqual(pohyby.map((h) => [h.druh, h.mnozstvi, h.doklad_id]), [['vydej', -2, v.id]]);
    assert.ok(pohyby[0].rezervace_id);
    await sql`UPDATE shop_orders SET status = ${S.STAV_VYRIZENA} WHERE id = ${o.id}`;
    await tx((t) => S.srovnejObjednavku(t, o.id));
    assert.deepEqual(await stav(a.k), { naSklade: 0, aktivni: 0, chybi: 0, dostupne: 0 }, 'Vyřízena nevydala podruhé');
  });

  test('tik: Evidence vystaví výdejky, nesleduje; smazaná faktura se přepojí nebo dá problém', async () => {
    const E = await eshop('evidence', '2026-12-01');
    const a = await karta(E, { naSklade: 10 });
    const o1 = await objednavka(E, [[a.sku, 1]]);
    const o2 = await objednavka(E, [[a.sku, 2]]);
    const F1 = await faktura(o1.id, E);
    const F2 = await faktura(o2.id, E);
    const v = await tik(E);
    assert.equal(v.vydejek, 2);
    assert.equal(v.sledovano, 0, 'Evidence nesleduje objednávky');
    assert.equal((await stav(a.k)).naSklade, 7);
    assert.equal((await tik(E)).vydejek, 0, 'podruhé nic');

    // Opravná faktura: stará zmizí, výdejka se přepojí na novou.
    const F1b = await faktura(o1.id, E);
    await sql`DELETE FROM accounting_invoices WHERE id = ${F1}`;
    // Bez náhrady: problém pro člověka.
    await sql`DELETE FROM accounting_invoices WHERE id = ${F2}`;
    await tik(E);
    const [d1] = await sql`SELECT faktura_id FROM sklad_doklady WHERE druh = 'vydej' AND order_id = ${o1.id}`;
    assert.equal(d1.faktura_id, F1b);
    const [d2] = await sql`SELECT id, cislo FROM sklad_doklady WHERE druh = 'vydej' AND order_id = ${o2.id}`;
    const [p] = await otevrene('faktura-smazana', `doklad:${d2.id}`);
    assert.match(p.text, new RegExp(`Faktura k výdejce ${d2.cislo}`));
    await sql`UPDATE obchod_problemy SET vyresen_at = now(), jak_vyreseno = 'rucne' WHERE id = ${p.id}`;
    await tik(E);
    assert.equal((await sql`SELECT 1 FROM obchod_problemy WHERE predmet = ${`doklad:${d2.id}`}`).length, 1, 'vyřešený se nevrací');
  });
});
