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
import { zalozObjednavkuDodavateli, nakupyKObjednavce, smazNakup } from '../src/nakupni-doklady.js';
import { objednavkySeStavemSkladu } from '../src/expedice.js';
import { prepocitejRozpad } from '../src/rozpad-nakupu.js';
import { kusySkladu } from '../src/sortiment-sklad.js';
import { objednatUDodavatele } from '../src/objednat-u-dodavatele.js';
import { naBaleni, pridelKarte, prevedZbytek } from '../src/plan-nakupu.js';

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

  test('R4: celá balení a přidělení skladu a zbytků od nejstarší', () => {
    assert.deepEqual([naBaleni(6, 10), naBaleni(10, 10), naBaleni(11, 10), naBaleni(3, null), naBaleni(0, 10)], [10, 10, 20, 3, 0]);
    const p = pridelKarte(
      [{ orderId: 'a', potreba: 2 }, { orderId: 'b', potreba: 3 }, { orderId: 'c', potreba: 4 }],
      { sklad: 3, zbytky: [{ voId: 'v1', kusu: 1 }, { voId: 'v2', kusu: 2 }] },
    );
    assert.deepEqual(p.get('a'), { zeSkladu: 2, zeZbytku: [], zbyva: 0 });
    assert.deepEqual(p.get('b'), { zeSkladu: 1, zeZbytku: [{ voId: 'v1', n: 1 }, { voId: 'v2', n: 1 }], zbyva: 0 });
    assert.deepEqual(p.get('c'), { zeSkladu: 0, zeZbytku: [{ voId: 'v2', n: 1 }], zbyva: 3 });
    assert.equal(pridelKarte([{ orderId: 'a', potreba: 2 }], { sklad: -5, zbytky: [] }).get('a').zbyva, 2, 'záporný sklad nic nedá');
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

    // Detail přijaté objednávky (stav skladu v src/expedice.js, výzva k Dorazilo
    // v src/stav-skladu.js) nad skutečnou dodávkou: e-shop testu je bez skladu,
    // zaplacená A čeká na zboží, dokud VO není Dodaná; výzva patří faktuře,
    // ke které tahle VO ještě nemá příjemku.
    await sql`UPDATE shops SET warehouse_dispatch_since = '2026-01-01' WHERE id = ${shop}`;
    const zaloha = `TEST-DD-Z-${r}-${++n}`;
    await sql`INSERT INTO accounting_invoices (id, type, status, order_id, shop_id) VALUES (${zaloha}, 'proforma', 'Zaplacena', ${a.id}, ${shop})`;
    uklid.faktury.push(zaloha);
    const stavSkladuA = async () => (await sql`
      SELECT x.sklad_stav FROM (${objednavkySeStavemSkladu(sql, { id: shop, warehouse_dispatch_since: '2026-01-01' }, sql`WHERE o.id = ${a.id}`)}) x`)[0].sklad_stav;
    const vyzvaA = async () => (await nakupyKObjednavce(sql, { is_admin: true, access: {} }, a.id))
      .map((x) => [x.stav, x.otevrena, x.dorazilo, x.fakturaId, x.cekaNaDorazilo]);
    assert.equal(await stavSkladuA(), 'objednano');
    assert.deepEqual(await vyzvaA(), [['objednana', true, false, f1, true]], 'nejstarší faktura bez příjemky');

    const prvni = await potvrd(f1, { [v.id]: { [`${RR}2`]: 5 } });
    assert.deepEqual(prvni.vysledky.map((x) => [x.prijato, x.vydano, x.dodana]), [[5, 5, false]]);
    assert.deepEqual([await vydanoObjednavce(a.id), await vydanoObjednavce(b.id)], [[{ karta: k.id, n: 4 }], [{ karta: k.id, n: 1 }]]);
    assert.equal(await stavVo(v.id), 'objednana');
    assert.equal(await stavSkladuA(), 'objednano', 'VO po části dodávky zůstává otevřená');
    assert.deepEqual(await vyzvaA(), [['objednana', true, true, f2, true]], 'první faktura potvrzená, výzva přejde na druhou');
    const [r2] = (await D.podkladyDodavky(sql, f2)).objednavky[0].radky;
    assert.deepEqual([r2.prijato, r2.zbyva, r2.predvyplneno], [5, 5, 5]);
    await assert.rejects(potvrd(f2, { [v.id]: { [`${RR}2`]: 6 } }), chybaKod('pocet'));

    const druha = await potvrd(f2, { [v.id]: { [`${RR}2`]: 5 } });
    assert.deepEqual(druha.vysledky.map((x) => [x.prijato, x.vydano, x.doSkladu, x.dodana]), [[5, 1, 4, true]]);
    assert.equal(await naSklade(k.id), 4);
    assert.equal(await stavVo(v.id), 'dodana');
    assert.equal(await stavSkladuA(), 'naskladneno', 'po dodávce připraveno k odeslání');
    assert.deepEqual(await vyzvaA(), [['dodana', false, true, f1, false]], 'obě faktury mají příjemku, nic nečeká');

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
    // Řádek Sklad na detailu objednávky (popisSkladuDetail v src/stav-skladu.js)
    // čte chybějící kusy z téhož problému: D jeden kus, C nic.
    assert.deepEqual(await D.chybejiciKObjednavce(sql, d.id), [{ kod: `${RR}4`, kusu: 1, vo: v2.cislo }]);
    assert.deepEqual(await D.chybejiciKObjednavce(sql, c.id), []);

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

  describe('R4: Objednat u dodavatele ze skladu One SEIL (Dílna po přepnutí)', () => {
    const spravce = { id: null };
    let shop;
    let k;
    const vazbyVo = async (voId) => (await sql`SELECT order_id FROM nakupni_doklady_objednavky WHERE doklad_id = ${voId} ORDER BY order_id`).map((x) => x.order_id);
    const radkyVo = async (voId) => [...await sql`SELECT kod, pocet::float AS pocet, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${voId} ORDER BY poradi`];
    const voObjednavky = async (orderId) => (await sql`
      SELECT d.id, d.cislo FROM nakupni_doklady_objednavky v JOIN nakupni_doklady d ON d.id = v.doklad_id
       WHERE v.order_id = ${orderId} ORDER BY d.created_at, d.id`);

    before(async () => {
      shop = await eshop();
      await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu, zdroj, prepnuto_at) VALUES (${shop}, 'dilna', 'one-seil', now())`;
      k = await karta(shop, { sku: `VH-${RR}R4`, kodDodavatele: `${RR}R4` });
      await sql`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole)
                VALUES (${shop}, ${`rec${r}R4aaaaaa`}, 'varianty', ${sql.json({ sku: k.sku, kodDodavatele: `${RR}R4`, baleniDodavatele: 10, nakupCenaDph: 121 })})`;
    });
    after(async () => {
      await sql`DELETE FROM nakupni_doklady WHERE shop_id = ${shop}`;
      await sql`DELETE FROM sortiment_eshopu WHERE shop_id = ${shop}`;
    });

    test('příklad majitele: A 4 + B 2 → řádek 10 ks, rozpad 4/2/4; C 3 ze zbytku bez nové VO; D 5 zbytek 1 + nové balení', async () => {
      const a = await objednavka(shop, [[k.sku, 4, `${RR}R4`], ['DOPRAVA', 1]]);
      const b = await objednavka(shop, [[k.sku, 2, `${RR}R4`]]);
      const v1 = await objednatUDodavatele(sql, { user: spravce, ids: [a.id, b.id] });
      assert.equal(v1.chyby.length, 0, JSON.stringify(v1.chyby));
      assert.equal(v1.zalozene.length, 1);
      const vo1 = v1.zalozene[0];
      uklid.vo.push(vo1.id);
      assert.deepEqual((await radkyVo(vo1.id)).map((x) => [x.kod, x.pocet]), [[`${RR}R4`, 10]]);
      assert.match((await radkyVo(vo1.id))[0].poznamka, /balení po 10 ks · obj\. #.* · do skladu 4 ks/);
      assert.deepEqual((await rozpad(vo1.id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [b.id, 2], [null, 4]]);
      const [d1] = await sql`SELECT text, rozpad_at, cena_s_dph FROM nakupni_doklady d LEFT JOIN LATERAL (SELECT cena_za_jednotku AS cena_s_dph FROM nakupni_doklady_polozky WHERE doklad_id = d.id LIMIT 1) x ON TRUE WHERE d.id = ${vo1.id}`;
      assert.match(d1.text, /podle skladu One SEIL/);
      assert.ok(d1.rozpad_at, 'rozpad uložený hned');
      assert.equal(Number(d1.cena_s_dph), 100, 'cena z katalogu bez DPH');

      const c = await objednavka(shop, [[k.sku, 3, `${RR}R4`]]);
      const v2 = await objednatUDodavatele(sql, { user: spravce, ids: [c.id] });
      assert.equal(v2.zalozene.length, 0, 'C kryje zbytek balení');
      assert.deepEqual(v2.vynechane.map((x) => [x.duvod, x.vo]), [['uz', vo1.cislo]]);
      assert.deepEqual((await rozpad(vo1.id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [b.id, 2], [c.id, 3], [null, 1]]);
      assert.deepEqual(await vazbyVo(vo1.id), [a.id, b.id, c.id].sort());
      const ud = (await sql`SELECT text FROM nakupni_doklady_udalosti WHERE doklad_id = ${vo1.id} ORDER BY id DESC LIMIT 1`)[0].text;
      assert.match(ud, new RegExp(`Zbytek balení ${RR}R4: 3 ks přiděleno objednávce #${c.order_number}`));

      const d = await objednavka(shop, [[k.sku, 5, `${RR}R4`]]);
      const v3 = await objednatUDodavatele(sql, { user: spravce, ids: [d.id] });
      assert.equal(v3.zalozene.length, 1);
      uklid.vo.push(v3.zalozene[0].id);
      assert.deepEqual((await rozpad(vo1.id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [b.id, 2], [c.id, 3], [d.id, 1]], 'zbytek 1 dostala D');
      assert.deepEqual((await rozpad(v3.zalozene[0].id)).map((x) => [x.order_id, x.pocet]), [[d.id, 4], [null, 6]]);
      assert.deepEqual((await voObjednavky(d.id)).map((x) => x.id), [vo1.id, v3.zalozene[0].id]);
      assert.match((await sql`SELECT text FROM nakupni_doklady WHERE id = ${v3.zalozene[0].id}`)[0].text, /část kusů dostaly ze zbytku balení na cestě: #.* 1 ks/);
    });

    test('sklad od nejstarší objednávky: starší nevybraná má přednost, vybraná dostane zbytek', async () => {
      const s2 = await eshop();
      await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu, zdroj, prepnuto_at) VALUES (${s2}, 'dilna', 'one-seil', now())`;
      const k2 = await karta(s2, { sku: `VH-${RR}S2`, kodDodavatele: `${RR}S2` });
      const pr = await tx((t) => S.prijem(t, { radky: [{ kartaId: k2.id, pocet: 3, cena: 10 }] }));
      const e = await objednavka(s2, [[k2.sku, 2, `${RR}S2`]]);
      const f = await objednavka(s2, [[k2.sku, 4, `${RR}S2`]]);
      const v = await objednatUDodavatele(sql, { user: spravce, ids: [f.id] });
      assert.equal(v.zalozene.length, 1);
      const vo = v.zalozene[0];
      // E (starší) dostane 2 ze skladu, F 1 ze skladu a 3 objedná; balení neznámé = 3.
      assert.deepEqual((await rozpad(vo.id)).map((x) => [x.order_id, x.pocet]), [[f.id, 3]]);
      assert.deepEqual((await radkyVo(vo.id)).map((x) => [x.kod, x.pocet]), [[`${RR}S2`, 3]]);
      assert.match((await radkyVo(vo.id))[0].poznamka, /neznámé balení, zkontrolujte počet/);
      assert.ok(e && pr);
      await sql`DELETE FROM nakupni_doklady WHERE shop_id = ${s2}`;
      await sql`DELETE FROM sortiment_eshopu WHERE shop_id = ${s2}`;
    });

    test('záporný stav se doplní do zbytku; zboží bez karty jak bylo objednané', async () => {
      const s3 = await eshop();
      await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu, zdroj, prepnuto_at) VALUES (${s3}, 'dilna', 'one-seil', now())`;
      const k3 = await karta(s3, { sku: `VH-${RR}S3`, kodDodavatele: `${RR}S3` });
      await sql`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole)
                VALUES (${s3}, ${`rec${r}S3aaaaaa`}, 'varianty', ${sql.json({ sku: k3.sku, baleniDodavatele: 5 })})`;
      const h = await objednavka(s3, [[k3.sku, 2, `${RR}S3`]]);
      const fh = await vydana(h.id, s3);
      await tx((t) => S.vydejka(t, fh));
      assert.equal(await naSklade(k3.id), -2);
      const g = await objednavka(s3, [[k3.sku, 1, `${RR}S3`], [`NOVE-${RR}`, 2, `NV${RR}`]]);
      const v = await objednatUDodavatele(sql, { user: spravce, ids: [g.id] });
      assert.equal(v.zalozene.length, 1);
      const vo = v.zalozene[0];
      assert.deepEqual((await rozpad(vo.id)).map((x) => [x.order_id, x.pocet]), [[g.id, 1], [null, 4]]);
      const radky = await radkyVo(vo.id);
      assert.deepEqual(radky.map((x) => [x.kod, x.pocet]), [[`${RR}S3`, 5], [`NV${RR}`, 2]]);
      assert.match(radky[0].poznamka, /doplňuje záporný stav 2 ks/);
      assert.match(radky[1].poznamka, /bez skladové karty/);
      await sql`DELETE FROM nakupni_doklady WHERE shop_id = ${s3}`;
      await sql`DELETE FROM sortiment_eshopu WHERE shop_id = ${s3}`;
    });

    test('Dílna před přepnutím a jiný e-shop: beze změny (plán webu, položky)', async () => {
      const s4 = await eshop();
      await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu) VALUES (${s4}, 'dilna')`;
      const o = await objednavka(s4, [[`X-${RR}`, 1]]);
      const v = await objednatUDodavatele(sql, { user: spravce, ids: [o.id] });
      assert.deepEqual(v.chyby.map((x) => x.kod), ['tajemstvi'], 'zdroj airtable: ptá se webu');
      await sql`DELETE FROM sortiment_eshopu WHERE shop_id = ${s4}`;
    });

    // Opravy fáze 2 po kontrole (17. 12. 2026): kód zbytku ve vazbě (migrace
    // 099), smíšená objednávka po zrušení své VO, značka „skladem“ ze skladu.
    /** Dílna po přepnutí s kartou (balení `baleni`) a zaplacenými objednávkami (dobírka) od 1. 12. 2026. */
    async function dilnaPoPrepnuti(znacka, baleni) {
      const s = await eshop();
      await sql`UPDATE shops SET warehouse_dispatch_since = '2026-12-01' WHERE id = ${s}`;
      await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu, zdroj, prepnuto_at) VALUES (${s}, 'dilna', 'one-seil', now())`;
      const kod = `${RR}${znacka}`;
      const k = await karta(s, { sku: `VH-${kod}`, kodDodavatele: kod });
      await sql`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole)
                VALUES (${s}, ${`rec${r}${znacka}aaaaaa`}, 'varianty', ${sql.json({ sku: k.sku, kodDodavatele: kod, baleniDodavatele: baleni })})`;
      const [radek] = await sql`SELECT * FROM shops WHERE id = ${s}`;
      return {
        shop: s, k, kod,
        objednavka: async (polozky) => {
          const o = await objednavka(s, polozky);
          await sql`UPDATE shop_orders SET payment_method = ${S.PLATBA_DOBIRKOU} WHERE id = ${o.id}`;
          return o;
        },
        stav: async (id) => (await sql`SELECT x.sklad_stav FROM (${objednavkySeStavemSkladu(sql, radek, sql`WHERE o.id = ${id}`)}) x`)[0].sklad_stav,
        objednat: async (ids) => {
          const v = await objednatUDodavatele(sql, { user: spravce, ids });
          uklid.vo.push(...v.zalozene.map((x) => x.id));
          return v;
        },
        uklid: async () => {
          await sql`DELETE FROM nakupni_doklady WHERE shop_id = ${s}`;
          await sql`DELETE FROM sortiment_eshopu WHERE shop_id = ${s}`;
        },
      };
    }
    const kodyVazeb = async (voId) => Object.fromEntries((await sql`
      SELECT order_id, kody_zbytku FROM nakupni_doklady_objednavky WHERE doklad_id = ${voId}`).map((x) => [x.order_id, x.kody_zbytku]));
    const smiseneVazby = async (voId) => Object.fromEntries((await sql`
      SELECT order_id, smisena FROM nakupni_doklady_objednavky WHERE doklad_id = ${voId}`).map((x) => [x.order_id, x.smisena]));
    const stavVo = (ids, stav) => sql`UPDATE nakupni_doklady SET stav = ${stav} WHERE id = ANY(${[ids].flat()}::text[])`;
    const znackaSkladem = async (orderId) => (await sql`SELECT zdroj, detail FROM objednavky_vykryte_skladem WHERE order_id = ${orderId}`)[0] ?? null;

    test('smíšená objednávka: kód zbytku ve vazbě; po zrušení své VO K objednání a nová VO; zbytek a sklad pak stačí, vazba je celá', async () => {
      const d5 = await dilnaPoPrepnuti('M5', 10);
      try {
        const a = await d5.objednavka([[d5.k.sku, 4, d5.kod]]);
        const d = await d5.objednavka([[d5.k.sku, 8, d5.kod]]);
        const [vo1] = (await d5.objednat([a.id])).zalozene;
        const v2 = await d5.objednat([d.id]);
        assert.equal(v2.zalozene.length, 1);
        const vo2 = v2.zalozene[0];
        assert.deepEqual((await rozpad(vo1.id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [d.id, 6]], 'd: 6 ze zbytku vo1');
        assert.deepEqual((await rozpad(vo2.id)).map((x) => [x.order_id, x.pocet]), [[d.id, 2], [null, 8]], 'd: 2 v nové VO');
        assert.deepEqual([await kodyVazeb(vo1.id), await kodyVazeb(vo2.id)], [{ [a.id]: [], [d.id]: [d5.kod] }, { [d.id]: [] }]);

        // Připravená až po Dodané obou VO.
        assert.equal(await d5.stav(d.id), 'objednano');
        await stavVo(vo2.id, 'dodana');
        assert.equal(await d5.stav(d.id), 'objednano', 'zbytek z vo1 ještě nedorazil');
        await stavVo(vo1.id, 'dodana');
        assert.equal(await d5.stav(d.id), 'naskladneno');
        await stavVo([vo1.id, vo2.id], 'objednana');

        // Vlastní VO zrušená: K objednání; nová akce založí VO s jejím kódem, vo1 jí dál nese jen zbytek.
        await stavVo(vo2.id, 'zrusena');
        assert.equal(await d5.stav(d.id), 'k_objednani');
        const v3 = await d5.objednat([d.id]);
        assert.deepEqual([v3.zalozene.length, v3.vynechane, v3.chyby], [1, [], []]);
        const vo3 = v3.zalozene[0];
        assert.deepEqual((await radkyVo(vo3.id)).map((x) => [x.kod, x.pocet]), [[d5.kod, 10]]);
        assert.deepEqual((await rozpad(vo3.id)).map((x) => [x.order_id, x.pocet]), [[d.id, 2], [null, 8]]);
        assert.deepEqual([await kodyVazeb(vo1.id), await kodyVazeb(vo3.id)], [{ [a.id]: [], [d.id]: [d5.kod] }, { [d.id]: [] }]);
        assert.equal(await d5.stav(d.id), 'objednano');

        // Zase zrušená a ve skladu 2 ks: zbytek na cestě a sklad stačí, vazba na vo1 je celá a objednávka ji sleduje.
        await stavVo(vo3.id, 'zrusena');
        assert.equal(await d5.stav(d.id), 'k_objednani');
        await tx((t) => S.prijem(t, { radky: [{ kartaId: d5.k.id, pocet: 2, cena: 10 }] }));
        assert.deepEqual(await d5.objednat([d.id]),
          { zalozene: [], vynechane: [{ cislo: d.order_number, duvod: 'uz', vo: vo1.cislo }], skladem: [], chyby: [] });
        assert.deepEqual(await kodyVazeb(vo1.id), { [a.id]: [], [d.id]: [] });
        assert.equal(await znackaSkladem(d.id), null, 'sleduje VO, značku nedostane');
        assert.equal(await d5.stav(d.id), 'objednano');
        await stavVo(vo1.id, 'dodana');
        assert.equal(await d5.stav(d.id), 'naskladneno');
      } finally {
        await d5.uklid();
      }
    });

    test('smíšená objednávka: zbytek jiné VO na cestě pak stačí, obě zbytkové vazby jsou celé', async () => {
      const d6 = await dilnaPoPrepnuti('M6', 10);
      try {
        const a = await d6.objednavka([[d6.k.sku, 4, d6.kod]]);
        const e = await d6.objednavka([[d6.k.sku, 8, d6.kod]]);
        const h = await d6.objednavka([[d6.k.sku, 1, d6.kod]]);
        const [vo1] = (await d6.objednat([a.id])).zalozene;
        const [vo2] = (await d6.objednat([e.id])).zalozene;       // e: 6 ze zbytku vo1, 2 ve vo2
        await stavVo(vo2.id, 'zrusena');
        const [vo3] = (await d6.objednat([h.id])).zalozene;       // h: nové balení, zbytek 9 na cestě
        assert.deepEqual((await rozpad(vo3.id)).map((x) => [x.order_id, x.pocet]), [[h.id, 1], [null, 9]]);
        assert.equal(await d6.stav(e.id), 'k_objednani');

        assert.deepEqual(await d6.objednat([e.id]),
          { zalozene: [], vynechane: [{ cislo: e.order_number, duvod: 'uz', vo: vo3.cislo }], skladem: [], chyby: [] }, 'e: 2 ze zbytku vo3');
        assert.deepEqual((await rozpad(vo3.id)).map((x) => [x.order_id, x.pocet]), [[e.id, 2], [h.id, 1], [null, 7]]);
        assert.deepEqual([(await kodyVazeb(vo1.id))[e.id], (await kodyVazeb(vo3.id))[e.id]], [[], []]);
        assert.equal(await d6.stav(e.id), 'objednano');
        await stavVo(vo1.id, 'dodana');
        assert.equal(await d6.stav(e.id), 'objednano', 'vo3 ještě nedorazila');
        await stavVo(vo3.id, 'dodana');
        assert.equal(await d6.stav(e.id), 'naskladneno');
      } finally {
        await d6.uklid();
      }
    });

    // 2. kolo oprav (F2O-RB-1): smazání vlastní rozpracované VO vezme vazbu
    // s celým zbožím kaskádou, zbytková vazba na VO zdroje platí jen díky
    // příznaku smisena (oznacSmisene) dál jen s vlastní VO.
    test('smíšená objednávka: po smazání své rozpracované VO (smazNakup) K objednání jako po zrušení, nová VO dostane chybějící kusy', async () => {
      const d8 = await dilnaPoPrepnuti('M8', 10);
      try {
        const a = await d8.objednavka([[d8.k.sku, 4, d8.kod]]);
        const d = await d8.objednavka([[d8.k.sku, 8, d8.kod]]);
        const [vo1] = (await d8.objednat([a.id])).zalozene;
        const v2 = await d8.objednat([d.id]);
        assert.equal(v2.zalozene.length, 1);
        const vo2 = v2.zalozene[0];
        assert.deepEqual((await rozpad(vo1.id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [d.id, 6]], 'd: 6 ze zbytku vo1');
        assert.deepEqual([await kodyVazeb(vo1.id), await smiseneVazby(vo1.id)], [{ [a.id]: [], [d.id]: [d8.kod] }, { [a.id]: false, [d.id]: true }],
          'd šla i do nové VO: zbytková vazba na vo1 je smíšená');
        assert.deepEqual(await smiseneVazby(vo2.id), { [d.id]: false });
        assert.equal(await d8.stav(d.id), 'objednano');

        const smaz = await smazNakup(sql, 'vydana_objednavka', vo2.id, {});
        assert.equal(smaz?.d?.cislo, vo2.cislo, 'rozpracovaná bez faktury jde smazat');
        assert.deepEqual(await kodyVazeb(vo1.id), { [a.id]: [], [d.id]: [d8.kod] }, 'zbytková vazba zůstala');
        assert.equal(await d8.stav(d.id), 'k_objednani', '2 ks vlastního balení po smazání VO nikdo neobjednal');
        await stavVo(vo1.id, 'dodana');
        assert.equal(await d8.stav(d.id), 'k_objednani', 'Dodaná vo1 nese d jen 6 z 8 ks');
        assert.equal(await d8.stav(a.id), 'naskladneno');
        await stavVo(vo1.id, 'objednana');

        // Nové Objednat: kusy z rozpadu vo1 (6) se počítají, nová VO dostane chybějící 2 ks.
        const v3 = await d8.objednat([d.id]);
        assert.deepEqual([v3.zalozene.length, v3.vynechane, v3.chyby], [1, [], []]);
        const vo3 = v3.zalozene[0];
        assert.deepEqual((await rozpad(vo3.id)).map((x) => [x.order_id, x.pocet]), [[d.id, 2], [null, 8]]);
        assert.deepEqual((await rozpad(vo1.id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [d.id, 6]], 'zbytek vo1 se znovu nepřidělil');
        assert.deepEqual([await kodyVazeb(vo1.id), (await smiseneVazby(vo1.id))[d.id]], [{ [a.id]: [], [d.id]: [d8.kod] }, true]);
        assert.equal(await d8.stav(d.id), 'objednano');
        await stavVo(vo1.id, 'dodana');
        assert.equal(await d8.stav(d.id), 'objednano', 'vo3 ještě nedorazila');
        await stavVo(vo3.id, 'dodana');
        assert.equal(await d8.stav(d.id), 'naskladneno');
      } finally {
        await d8.uklid();
      }
    });

    test('smíšená objednávka bez vlastní VO (smazaná), sklad a zbytek pak stačí: vazba na VO zdroje je celá a příznak zmizí', async () => {
      const d9 = await dilnaPoPrepnuti('M9', 10);
      try {
        const a = await d9.objednavka([[d9.k.sku, 4, d9.kod]]);
        const d = await d9.objednavka([[d9.k.sku, 8, d9.kod]]);
        const [vo1] = (await d9.objednat([a.id])).zalozene;
        const [vo2] = (await d9.objednat([d.id])).zalozene;
        await smazNakup(sql, 'vydana_objednavka', vo2.id, {});
        assert.equal(await d9.stav(d.id), 'k_objednani');
        await tx((t) => S.prijem(t, { radky: [{ kartaId: d9.k.id, pocet: 2, cena: 10 }] }));
        assert.deepEqual(await d9.objednat([d.id]),
          { zalozene: [], vynechane: [{ cislo: d.order_number, duvod: 'uz', vo: vo1.cislo }], skladem: [], chyby: [] });
        assert.deepEqual([await kodyVazeb(vo1.id), await smiseneVazby(vo1.id)], [{ [a.id]: [], [d.id]: [] }, { [a.id]: false, [d.id]: false }]);
        assert.equal(await d9.stav(d.id), 'objednano');
        await stavVo(vo1.id, 'dodana');
        assert.equal(await d9.stav(d.id), 'naskladneno');
      } finally {
        await d9.uklid();
      }
    });

    test('zboží skladem: značka ze skladu One SEIL a Připraveno k odeslání; po vyprodání skladu VO a značka pryč', async () => {
      const d7 = await dilnaPoPrepnuti('S7', 5);
      try {
        await tx((t) => S.prijem(t, { radky: [{ kartaId: d7.k.id, pocet: 3, cena: 10 }] }));
        const g = await d7.objednavka([[d7.k.sku, 2, d7.kod], ['DOPRAVA', 1]]);
        const bez = await d7.objednavka([['DOPRAVA', 1]]);
        assert.deepEqual(await d7.objednat([g.id, bez.id]), {
          zalozene: [], vynechane: [{ cislo: bez.order_number, duvod: 'nic' }], skladem: [{ id: g.id, cislo: g.order_number, shopId: d7.shop }], chyby: [],
        }, 'bez zboží značku nedostane');
        assert.deepEqual(await znackaSkladem(g.id), { zdroj: 'sklad', detail: { cislo: g.order_number, polozky: [{ sku: d7.k.sku, kusu: 2 }] } });
        assert.equal(await znackaSkladem(bez.id), null);
        assert.deepEqual([await d7.stav(g.id), await d7.stav(bez.id)], ['naskladneno', 'k_objednani']);

        // Sklad vyprodaný: další běh objedná, značka pryč; po zrušení VO je zase K objednání.
        await tx((t) => S.oprava(t, { kartaId: d7.k.id, mnozstvi: -3, poznamka: 'test: vyprodáno' }));
        const v = await d7.objednat([g.id]);
        assert.deepEqual([v.zalozene.length, v.skladem], [1, []]);
        assert.deepEqual((await rozpad(v.zalozene[0].id)).map((x) => [x.order_id, x.pocet]), [[g.id, 2], [null, 3]]);
        assert.equal(await znackaSkladem(g.id), null);
        assert.equal(await d7.stav(g.id), 'objednano');
        await stavVo(v.zalozene[0].id, 'zrusena');
        assert.equal(await d7.stav(g.id), 'k_objednani');
      } finally {
        await d7.uklid();
      }
    });

    test('prevedZbytek: nová vazba nese kód zbytku, další kód přidá, ruční vazba s celým zbožím zůstane celá', async () => {
      const s8 = await eshop();
      const kod = `${RR}P8`;
      const k8 = await karta(s8, { sku: `VH-${kod}`, kodDodavatele: kod });
      const k9 = await karta(s8, { sku: `VH-${RR}P9`, kodDodavatele: `${RR}P9` });
      const x = await objednavka(s8, [[k8.sku, 1, kod], [k9.sku, 1, `${RR}P9`]]);
      const y = await objednavka(s8, [[k8.sku, 1, kod]]);
      const v = await vo(s8, [[kod, 10], [`${RR}P9`, 10]], [y]);   // y: ručně, s celým zbožím
      await sql`INSERT INTO nakupni_doklady_rozpad (doklad_id, kod, sklad_polozka_id, order_id, pocet)
                VALUES (${v.id}, ${kod}, ${k8.id}, NULL, 10), (${v.id}, ${`${RR}P9`}, ${k9.id}, NULL, 10)`;
      await sql.begin(async (t) => {
        await prevedZbytek(t, { voId: v.id, kartaId: k8.id, orderId: x.id, n: 1, cisloObjednavky: x.order_number });
        await prevedZbytek(t, { voId: v.id, kartaId: k8.id, orderId: y.id, n: 1, cisloObjednavky: y.order_number });
      });
      assert.deepEqual(await kodyVazeb(v.id), { [x.id]: [kod], [y.id]: [] });
      await sql.begin((t) => prevedZbytek(t, { voId: v.id, kartaId: k9.id, orderId: x.id, n: 1, cisloObjednavky: x.order_number }));
      assert.deepEqual(await kodyVazeb(v.id), { [x.id]: [kod, `${RR}P9`].sort(), [y.id]: [] });
    });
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
      const voDetail = await (await req.get(await verejna(sql, `/ucetnictvi/vydane-objednavky/zbozi/${v.id}?tab=faktury`))).text();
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
