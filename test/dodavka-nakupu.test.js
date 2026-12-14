// Kontrola dodávky Dorazilo k přijaté faktuře (etapa R2, rozhodnutí
// majitele 14. 12. 2026): příjem po každé faktuře, výdej objednávkám od
// nejstarší, zbytek do skladu, uzavření se zkrácením (nejdřív zbytek, pak
// nejmladší objednávka), storno před dodávkou, jedna faktura pro dvě VO,
// kód TOP sdílený víc kartami (Toneráček: stav zůstane 0) a výdejka, která
// kusy z dodávky nevydá podruhé. Bez DATABASE_URL jen čistá funkce.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/dodavka-nakupu.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import * as S from '../src/sklad.js';
import * as D from '../src/dodavka-nakupu.js';
import { zalozObjednavkuDodavateli } from '../src/nakupni-doklady.js';
import { prepocitejRozpad } from '../src/rozpad-nakupu.js';
import { kusySkladu } from '../src/sortiment-sklad.js';

describe('dodávka: bez databáze', () => {
  test('rozdělení kusů: od nejstarší, nejvýš rozpad a potřeba, zbytek do skladu', () => {
    const { vydat, doSkladu } = D.rozdelKusy(10, [
      { orderId: 'a', zbyva: 4, potreba: 4 },
      { orderId: 'b', zbyva: 2, potreba: 1 },
      { orderId: 'c', zbyva: 3, potreba: 3 },
    ]);
    assert.deepEqual([...vydat], [['a', 4], ['b', 1], ['c', 3]]);
    assert.equal(doSkladu, 2);
    assert.deepEqual([...D.rozdelKusy(3, [{ orderId: 'a', zbyva: 4, potreba: 4 }]).vydat], [['a', 3]]);
    assert.equal(D.rozdelKusy(0, [{ orderId: 'a', zbyva: 4, potreba: 4 }]).vydat.size, 0);
    assert.equal(D.klicDodavky('vo1', 'f1'), 'dodavka:vo1:f1');
  });
});

describe('dodávka: proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const RR = r.toUpperCase();
  const uklid = { shops: [], karty: [], vo: [], faktury: [], users: [], sids: [] };
  let sql;
  let n = 0;
  let minut = 600;

  const tx = (fn) => S.transakceSkladu(sql, fn);

  async function eshop(rezim = 'evidence') {
    const [s] = await sql`INSERT INTO shops (slug, name) VALUES (${`dod-${r}-${++n}`}, ${`Dodávka ${r}`}) RETURNING id`;
    uklid.shops.push(s.id);
    await sql`
      INSERT INTO shop_sklad (shop_id, rezim, sledovat_od, faktury_od)
      VALUES (${s.id}, ${rezim}, CASE WHEN ${rezim} <> 'vypnuto' THEN now() - interval '1 day' END, '2026-12-01')`;
    return s.id;
  }

  async function karta(shopId, { sku = null, kodDodavatele = '' } = {}) {
    const k = await tx((t) => S.zalozKartu(t, { kod: `DD-${RR}-${++n}`, nazev: `Karta ${n}`, kodDodavatele }));
    uklid.karty.push(k.id);
    const s = sku ?? `DD-${RR}-${n}`;
    if (shopId) await tx((t) => S.pridejVazbu(t, { shopId, sku: s, kartaId: k.id }));
    return { id: k.id, kod: k.kod, sku: s };
  }

  /** Objednávka o minutu mladší než předchozí. Položky [sku, kusů, kód dodavatele]. */
  async function objednavka(shopId, polozky, { status = 'Přijata' } = {}) {
    const id = `TEST-DD-${r}-${++n}`;
    minut -= 1;
    const [o] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price, created_at)
      VALUES (${id}, ${shopId}, ${`${RR}${n}`}, ${status}, ${S.PLATBA_PREVODEM}, ${`dd-${r}@example.invalid`}, 1000, now() - make_interval(mins => ${minut}))
      RETURNING id, order_number`;
    for (const [sku, quantity, supplierCode = ''] of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price, supplier_code) VALUES (${id}, ${sku}, 'Zboží', ${quantity}, 100, ${supplierCode})`;
    }
    return o;
  }

  async function vo(shopId, polozky, objednavky, { stav = 'objednana', cena = null } = {}) {
    const d = await sql.begin((t) => zalozObjednavkuDodavateli(t, {
      nazev: `Dodávka ${r}`, datum: '2026-12-14', stav, shopId,
      polozky: polozky.map(([kod, pocet]) => ({ nazev: `Řádek ${kod}`, kod, pocet, jednotka: 'ks', cena })),
      objednavky: objednavky.map((o) => o.id),
    }));
    uklid.vo.push(d.id);
    const [x] = await sql`SELECT id, cislo FROM nakupni_doklady WHERE id = ${d.id}`;
    return x;
  }

  /** Přijatá faktura přiřazená k VO. */
  async function prijata(vos, { supplier = 'VLNA - HEP s.r.o.' } = {}) {
    const id = `TEST-DD-P-${r}-${++n}`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, supplier, issue_date, amount, vat_amount, total_amount)
      VALUES (${id}, 'received', ${`P${RR}${n}`}, ${supplier}, '2026-12-14', 1000, 210, 1210)`;
    uklid.faktury.push(id);
    for (const v of vos) await sql`INSERT INTO nakupni_doklady_faktury (doklad_id, invoice_id) VALUES (${v.id}, ${id})`;
    return id;
  }

  async function vydana(orderId, shopId) {
    const id = `TEST-DD-F-${r}-${++n}`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, status, order_id, shop_id, issue_date, amount, source)
      VALUES (${id}, 'issued', ${`V${RR}${n}`}, 'Nezaplacena', ${orderId}, ${shopId}, '2026-12-14', 100, 'eshop')`;
    uklid.faktury.push(id);
    return id;
  }

  const potvrd = (fakturaId, dodano, volby = {}) => D.potvrdDodavku(sql, {
    fakturaId,
    dodano: new Map(Object.entries(dodano).map(([voId, kody]) => [voId, new Map(Object.entries(kody))])),
    ...volby,
  });
  const naSklade = async (kartaId) => (await S.stavKaret(sql, [kartaId])).get(kartaId).naSklade;
  const vydanoObjednavce = async (orderId) => [...await sql`
    SELECT sklad_polozka_id AS karta, (-SUM(mnozstvi))::int AS n FROM sklad_pohyby
     WHERE order_id = ${orderId} AND druh = 'vydej' GROUP BY 1 ORDER BY 1`];
  const rozpad = async (voId) => [...await sql`
    SELECT kod, sklad_polozka_id AS karta, order_id, pocet FROM nakupni_doklady_rozpad WHERE doklad_id = ${voId}
     ORDER BY kod, sklad_polozka_id, order_id NULLS LAST`];
  const stavVo = async (voId) => (await sql`SELECT stav FROM nakupni_doklady WHERE id = ${voId}`)[0].stav;
  const chybaKod = (kod) => (err) => err instanceof D.ChybaDodavky && err.kod === kod;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    const doklady = (await sql`SELECT DISTINCT doklad_id FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty}) AND doklad_id IS NOT NULL`).map((x) => x.doklad_id);
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${doklady}) OR faktura_id = ANY(${uklid.faktury}) OR nakupni_doklad_id = ANY(${uklid.vo})`;
    await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${uklid.vo})`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.faktury})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql`DELETE FROM obchod_problemy WHERE shop_id = ANY(${uklid.shops}) OR sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM shop_orders WHERE id LIKE ${`TEST-DD-${r}-%`}`;
    await sql`DELETE FROM sklad_vazby WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${uklid.karty})`;
    await sql.end();
  });

  test('příklad majitele: A 4 + B 2, dorazí 10 → sklad +4, objednávky dostanou své; výdejka nic nepřidá', async () => {
    const shop = await eshop();
    const k = await karta(shop, { sku: `VH-${RR}1`, kodDodavatele: `${RR}1` });
    const a = await objednavka(shop, [[k.sku, 4, `${RR}1`]]);
    const b = await objednavka(shop, [[k.sku, 2, `${RR}1`]]);
    const v = await vo(shop, [[`${RR}1`, 10]], [a, b], { cena: 50 });
    const f = await prijata([v]);

    const podklady = await D.podkladyDodavky(sql, f);
    assert.equal(podklady.objednavky.length, 1);
    const [radek] = podklady.objednavky[0].radky;
    assert.deepEqual([radek.kod, radek.zbyva, radek.predvyplneno, radek.cenaZaKus], [`${RR}1`, 10, 10, 50]);
    assert.deepEqual(radek.objednavky.map((o) => [o.cislo, o.pocet]), [[a.order_number, 4], [b.order_number, 2]]);

    const { vysledky } = await potvrd(f, { [v.id]: { [`${RR}1`]: 10 } }, { vedlejsi: 100 });
    assert.deepEqual(vysledky.map((x) => [x.prijato, x.vydano, x.doSkladu, x.dodana]), [[10, 6, 4, true]]);
    assert.equal(await naSklade(k.id), 4);
    assert.deepEqual(await vydanoObjednavce(a.id), [{ karta: k.id, n: 4 }]);
    assert.deepEqual(await vydanoObjednavce(b.id), [{ karta: k.id, n: 2 }]);
    assert.equal(await stavVo(v.id), 'dodana');
    assert.deepEqual(await rozpad(v.id), [
      { kod: `${RR}1`, karta: k.id, order_id: a.id, pocet: 4 },
      { kod: `${RR}1`, karta: k.id, order_id: b.id, pocet: 2 },
      { kod: `${RR}1`, karta: k.id, order_id: null, pocet: 4 },
    ]);
    const [pr] = await sql`SELECT d.cislo, d.nakupni_doklad_id, d.faktura_id, h.nakupni_cena FROM sklad_doklady d JOIN sklad_pohyby h ON h.doklad_id = d.id AND h.druh = 'prijem' WHERE d.idempotentni_klic = ${D.klicDodavky(v.id, f)}`;
    assert.deepEqual([pr.nakupni_doklad_id, pr.faktura_id, Number(pr.nakupni_cena)], [v.id, f, 60], 'cena + podíl vedlejších nákladů');
    const udalosti = (await sql`SELECT text FROM nakupni_doklady_udalosti WHERE doklad_id = ${v.id} ORDER BY id`).map((x) => x.text);
    assert.ok(udalosti.some((t) => /Dorazilo k faktuře .*přijato 10 ks .*objednávkám vydáno 6 ks, do skladu 4 ks/.test(t)), udalosti.join(' | '));
    assert.ok(udalosti.some((t) => /Objednaná → Dodaná \(kontrola dodávky/.test(t)));

    // Druhé potvrzení téže faktury nic nepřidá.
    const znovu = await potvrd(f, { [v.id]: { [`${RR}1`]: 10 } });
    assert.deepEqual(znovu.vysledky.map((x) => x.opakovani), [true]);
    assert.equal(await naSklade(k.id), 4);
    assert.equal((await D.podkladyDodavky(sql, f)).objednavky[0].hotova.cislo, pr.cislo);

    // Výdejka k faktuře objednávky A kusy z dodávky nevydá podruhé.
    const fva = await vydana(a.id, shop);
    const vy = await tx((t) => S.vydejka(t, fva));
    assert.equal(vy.vydano, 0);
    assert.equal(await naSklade(k.id), 4);
  });

  test('po částech: 5 z 10 čeká, druhá faktura doplní; objednávka ze skladu výdejkou', async () => {
    const shop = await eshop();
    const k = await karta(shop, { sku: `VH-${RR}2`, kodDodavatele: `${RR}2` });
    const a = await objednavka(shop, [[k.sku, 4, `${RR}2`]]);
    const b = await objednavka(shop, [[k.sku, 2, `${RR}2`]]);
    const v = await vo(shop, [[`${RR}2`, 10]], [a, b]);
    const f1 = await prijata([v]);
    const f2 = await prijata([v]);

    const prvni = await potvrd(f1, { [v.id]: { [`${RR}2`]: 5 } });
    assert.deepEqual(prvni.vysledky.map((x) => [x.prijato, x.vydano, x.dodana]), [[5, 5, false]]);
    assert.deepEqual([await vydanoObjednavce(a.id), await vydanoObjednavce(b.id)], [[{ karta: k.id, n: 4 }], [{ karta: k.id, n: 1 }]]);
    assert.equal(await stavVo(v.id), 'objednana');
    const [r2] = (await D.podkladyDodavky(sql, f2)).objednavky[0].radky;
    assert.deepEqual([r2.prijato, r2.zbyva, r2.predvyplneno], [5, 5, 5]);
    await assert.rejects(potvrd(f2, { [v.id]: { [`${RR}2`]: 6 } }), chybaKod('pocet'));

    const druha = await potvrd(f2, { [v.id]: { [`${RR}2`]: 5 } });
    assert.deepEqual(druha.vysledky.map((x) => [x.prijato, x.vydano, x.doSkladu, x.dodana]), [[5, 1, 4, true]]);
    assert.equal(await naSklade(k.id), 4);
    assert.equal(await stavVo(v.id), 'dodana');

    // Objednávka D bez VO: kryje ji sklad, výdejka vydá 3.
    const d = await objednavka(shop, [[k.sku, 3, `${RR}2`]]);
    const fvd = await vydana(d.id, shop);
    const vy = await tx((t) => S.vydejka(t, fvd));
    assert.equal(vy.vydano, 3);
    assert.equal(await naSklade(k.id), 1);
  });

  test('zbytek nedorazí: 8 z 10 ubere zbytek; 5 z 10 pak nejmladší objednávce a vznikne problém', async () => {
    const shop = await eshop();
    const k = await karta(shop, { sku: `VH-${RR}3`, kodDodavatele: `${RR}3` });
    const a = await objednavka(shop, [[k.sku, 4, `${RR}3`]]);
    const b = await objednavka(shop, [[k.sku, 2, `${RR}3`]]);
    const v1 = await vo(shop, [[`${RR}3`, 10]], [a, b]);
    const f1 = await prijata([v1]);
    const osm = await potvrd(f1, { [v1.id]: { [`${RR}3`]: 8 } }, { uzavrit: new Set([v1.id]) });
    assert.deepEqual(osm.vysledky.map((x) => [x.vydano, x.doSkladu, x.dodana, x.chybi.length]), [[6, 2, true, 0]]);
    assert.deepEqual((await rozpad(v1.id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [b.id, 2], [null, 2]]);
    assert.equal(await naSklade(k.id), 2);

    const k2 = await karta(shop, { sku: `VH-${RR}4`, kodDodavatele: `${RR}4` });
    const c = await objednavka(shop, [[k2.sku, 4, `${RR}4`]]);
    const d = await objednavka(shop, [[k2.sku, 2, `${RR}4`]]);
    const v2 = await vo(shop, [[`${RR}4`, 10]], [c, d]);
    const f2 = await prijata([v2]);
    const pet = await potvrd(f2, { [v2.id]: { [`${RR}4`]: 5 } }, { uzavrit: new Set([v2.id]) });
    assert.deepEqual(pet.vysledky.map((x) => [x.vydano, x.doSkladu, x.dodana]), [[5, 0, true]]);
    assert.deepEqual(pet.vysledky[0].chybi.map((x) => [x.cislo, x.kusu]), [[d.order_number, 1]]);
    assert.deepEqual((await rozpad(v2.id)).map((x) => [x.order_id, x.pocet]), [[c.id, 4], [d.id, 1]]);
    const [p] = await sql`SELECT druh, order_id, text FROM obchod_problemy WHERE predmet = ${`vo:${v2.id}`} AND vyresen_at IS NULL`;
    assert.equal(p.druh, 'dodavka-chybi');
    assert.equal(p.order_id, d.id);
    assert.match(p.text, new RegExp(`Chybí: #${d.order_number} 1 ks ${RR}4`));
    assert.equal(await naSklade(k2.id), 0);

    // Výdejka D: chybějící kus už rozpad nekryje, vydá se ze skladu (stav jde do minusu a ukáže problém).
    const fvd = await vydana(d.id, shop);
    const vy = await tx((t) => S.vydejka(t, fvd));
    assert.equal(vy.vydano, 1);
  });

  test('storno před dodávkou: kusy stornované objednávky zůstanou ve skladu', async () => {
    const shop = await eshop();
    const k = await karta(shop, { sku: `VH-${RR}5`, kodDodavatele: `${RR}5` });
    const a = await objednavka(shop, [[k.sku, 4, `${RR}5`]]);
    const b = await objednavka(shop, [[k.sku, 2, `${RR}5`]]);
    const v = await vo(shop, [[`${RR}5`, 10]], [a, b]);
    const f = await prijata([v]);
    await sql`UPDATE shop_orders SET status = 'Stornována' WHERE id = ${b.id}`;
    const { vysledky } = await potvrd(f, { [v.id]: { [`${RR}5`]: 10 } });
    assert.deepEqual(vysledky.map((x) => [x.vydano, x.doSkladu, x.chybi.length]), [[4, 6, 0]]);
    assert.deepEqual(await vydanoObjednavce(b.id), []);
    assert.deepEqual((await rozpad(v.id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [null, 6]]);
    assert.equal(await naSklade(k.id), 6);
  });

  test('jedna faktura pro dvě VO se stejnou objednávkou: každá VO svou příjemku, nic dvakrát', async () => {
    const shop = await eshop();
    const k = await karta(shop, { sku: `VH-${RR}6`, kodDodavatele: `${RR}6` });
    const a = await objednavka(shop, [[k.sku, 4, `${RR}6`]]);
    const v1 = await vo(shop, [[`${RR}6`, 3]], [a]);
    const v2 = await vo(shop, [[`${RR}6`, 3]], [a]);
    const f = await prijata([v1, v2]);
    const { vysledky } = await potvrd(f, { [v1.id]: { [`${RR}6`]: 3 }, [v2.id]: { [`${RR}6`]: 3 } });
    assert.equal(vysledky.length, 2);
    assert.equal(vysledky.reduce((s, x) => s + x.vydano, 0), 4, 'objednávka dostane jen své 4 kusy');
    assert.deepEqual(await vydanoObjednavce(a.id), [{ karta: k.id, n: 4 }]);
    assert.equal(await naSklade(k.id), 2);
    assert.equal((await sql`SELECT count(*)::int AS n FROM sklad_doklady WHERE faktura_id = ${f} AND druh = 'prijem'`)[0].n, 2);
  });

  test('Toneráček: kód TOP pro víc karet, karty podle objednávek, stav zůstane 0', async () => {
    const shop = await eshop();
    const top = `TOP${RR}`;
    const k1 = await karta(shop, { kodDodavatele: top });
    const k2 = await karta(shop, { kodDodavatele: top });
    const a = await objednavka(shop, [[k1.sku, 1, top]]);
    const b = await objednavka(shop, [[k2.sku, 2, top]]);
    const v = await vo(shop, [[top, 3]], [a, b]);
    const f = await prijata([v], { supplier: 'TOP Distribution s.r.o.' });
    const [radek] = (await D.podkladyDodavky(sql, f)).objednavky[0].radky;
    assert.equal(radek.znamaKarta, false);
    assert.deepEqual(radek.karty.map((x) => x.kartaId).sort(), [k1.id, k2.id].sort());

    const { vysledky } = await potvrd(f, { [v.id]: { [top]: 3 } });
    assert.deepEqual(vysledky.map((x) => [x.prijato, x.vydano, x.doSkladu, x.dodana]), [[3, 3, 0, true]]);
    assert.deepEqual([await naSklade(k1.id), await naSklade(k2.id)], [0, 0]);
    assert.deepEqual(await vydanoObjednavce(a.id), [{ karta: k1.id, n: 1 }]);
    assert.deepEqual(await vydanoObjednavce(b.id), [{ karta: k2.id, n: 2 }]);
  });

  test('Skladem pro web Dílny: krytí z VO a zbytek na cestě (R3)', async () => {
    const shop = await eshop();
    const k = await karta(shop, { sku: `VH-${RR}9`, kodDodavatele: `${RR}9` });
    const skladem = async (volby) => (await kusySkladu(sql, shop, '2026-12-01', volby)).get(k.sku);
    const a = await objednavka(shop, [[k.sku, 4, `${RR}9`]]);
    const b = await objednavka(shop, [[k.sku, 2, `${RR}9`]]);
    assert.equal(await skladem(), 0, 'bez VO: prodané kusy nejsou');
    const v = await vo(shop, [[`${RR}9`, 10]], [a, b], { stav: 'rozpracovana' });
    assert.equal(await skladem(), 0, 'rozpad ještě neuložený');
    await prepocitejRozpad(sql, { dokladId: v.id });
    assert.equal(await skladem(), 0, 'rozpracovaná VO: objednávky kryté, zbytek ještě není na cestě');
    await sql`UPDATE nakupni_doklady SET stav = 'objednana' WHERE id = ${v.id}`;
    assert.equal(await skladem(), 4, 'objednaná VO: zbytek 4 na cestě je Skladem');

    const f1 = await prijata([v]);
    await potvrd(f1, { [v.id]: { [`${RR}9`]: 5 } });
    assert.equal(await naSklade(k.id), 0);
    assert.equal(await skladem(), 4, 'po 5 z 10: objednávky mají 5, zbytek pořád na cestě');

    const c = await objednavka(shop, [[k.sku, 3, `${RR}9`]]);
    assert.equal(await skladem(), 1, 'nová objednávka bez VO bere ze zbytku');
    assert.equal(await skladem({ bezObjednavky: c.id }), 4);

    const f2 = await prijata([v]);
    await potvrd(f2, { [v.id]: { [`${RR}9`]: 5 } });
    assert.equal(await stavVo(v.id), 'dodana');
    assert.equal(await naSklade(k.id), 4);
    assert.equal(await skladem(), 1, 'po dodávce: 4 ve skladu minus objednávka C');
  });

  test('chyby: faktura bez VO, nic k naskladnění, řádek bez karty', async () => {
    const shop = await eshop();
    const bez = await prijata([]);
    await assert.rejects(potvrd(bez, {}), chybaKod('bezObjednavek'));
    await assert.rejects(potvrd('neni', {}), chybaKod('faktura'));
    const k = await karta(shop, { sku: `VH-${RR}7`, kodDodavatele: `${RR}7` });
    const a = await objednavka(shop, [[k.sku, 1, `${RR}7`]]);
    const v = await vo(shop, [[`${RR}7`, 1], [`NIKDE-${RR}`, 2]], [a]);
    const f = await prijata([v]);
    await assert.rejects(potvrd(f, { [v.id]: { [`${RR}7`]: 0 } }), chybaKod('nic'));
    await assert.rejects(potvrd(f, { [v.id]: { [`NIKDE-${RR}`]: 1 } }), chybaKod('karta'));
    assert.equal(await naSklade(k.id), 0, 'chyba nic nezapsala');
    const [bezKarty] = (await D.podkladyDodavky(sql, f)).objednavky[0].radky.filter((x) => x.kod === `NIKDE-${RR}`);
    assert.equal(bezKarty.karty.length, 0);
  });

  describe('proti serveru', () => {
    before(serverBezi);

    test('formulář Dorazilo, potvrzení, tlačítko na faktuře a upozornění v příjemce', async () => {
      const [x] = await sql`
        INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
        VALUES (${`dd-${r}@example.invalid`}, 'x', 'Dd', ${r}, TRUE, TRUE) RETURNING id`;
      uklid.users.push(x.id);
      await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'obchod.sklad', TRUE)`;
      const { sid, cookie } = await prihlas(sql, x.id);
      uklid.sids.push(sid);
      const req = pozadavky(cookie);

      const shop = await eshop();
      const k = await karta(shop, { sku: `VH-${RR}8`, kodDodavatele: `${RR}8` });
      const a = await objednavka(shop, [[k.sku, 4, `${RR}8`]]);
      const v = await vo(shop, [[`${RR}8`, 10]], [a]);
      const f = await prijata([v]);

      const detail = await (await req.get(await verejna(sql, `/ucetnictvi/prijate-faktury/${f}`))).text();
      assert.match(detail, /data-dorazilo/);
      assert.match(detail, /Naskladnit ručně/);
      const prijem = await (await req.get(`/obchod/sklad/prijem?faktura=${f}`)).text();
      assert.match(prijem, /data-hlaska-dorazilo/);
      const voDetail = await (await req.get(await verejna(sql, `/ucetnictvi/vydane-objednavky/zbozi/${v.id}`))).text();
      assert.match(voDetail, /data-dorazilo-faktury/);

      const html = await (await req.get(`/obchod/sklad/dodavka?faktura=${f}`)).text();
      assert.match(html, new RegExp(`data-dodavka-vo="${v.cislo}"`));
      assert.match(html, /name="n_0_0" value="10"/);
      assert.match(html, new RegExp(`4 → #${a.order_number}`));

      const spatne = await req.post('/obchod/sklad/dodavka', { faktura: f, vo_0: v.id, kod_0_0: `${RR}8`, n_0_0: '11' });
      assert.equal(spatne.status, 200);
      assert.match(await spatne.text(), /Počet kusů musí být celé číslo/);

      const res = await req.post('/obchod/sklad/dodavka', { faktura: f, vo_0: v.id, kod_0_0: `${RR}8`, n_0_0: '10', uzavrit_0: '0' });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), `/obchod/sklad/dodavka?faktura=${encodeURIComponent(f)}&saved=dodavka`);
      const po = await (await req.get(res.headers.get('location'))).text();
      assert.match(po, /Dodávka potvrzena/);
      assert.match(po, /data-dodavka-hotova/);
      assert.equal(await naSklade(k.id), 6);

      const znovu = await req.post('/obchod/sklad/dodavka', { faktura: f, vo_0: v.id, kod_0_0: `${RR}8`, n_0_0: '10' });
      assert.match(znovu.headers.get('location') || '', /saved=opakovani/);
      assert.equal((await req.get('/obchod/sklad/dodavka?faktura=neni')).status, 404);

      // Uzavření bez části zboží: problém se odkazem na VO v záložce Problémy.
      const b = await objednavka(shop, [[k.sku, 3, `${RR}8`]]);
      const v2 = await vo(shop, [[`${RR}8`, 3]], [b]);
      const f2 = await prijata([v2]);
      const zavreno = await req.post('/obchod/sklad/dodavka', { faktura: f2, vo_0: v2.id, kod_0_0: `${RR}8`, n_0_0: '1', uzavrit_0: '1' });
      assert.equal(zavreno.status, 302);
      const problemy = await (await req.get('/obchod/sklad?tab=problemy')).text();
      const li = problemy.slice(problemy.indexOf('data-problem="dodavka-chybi"'));
      assert.match(li.slice(0, 2000), new RegExp(`Chybí: #${b.order_number} 2 ks ${RR}8`));
      assert.match(li.slice(0, 2000), /data-problem-vo/);
    });
  });
});
