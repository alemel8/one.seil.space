// Skladem u položek přijaté objednávky, odznak „Objednávka kompletní“
// a filtr seznamu podle produktu (požadavek majitele 21. 12. 2026,
// src/skladem-objednavky.js).
//
//  - čisté funkce: pokrytí karet (volno po starších, kryté vydanou
//    objednávkou jen po dodání, záporný sklad) a popis položek (multipack,
//    položka bez karty, pomocné řádky, tóny a řádek pod číslem);
//  - nad databází: pořadí od nejstarší, nezaplacená až za všemi živými,
//    storno sklad nedrží, Vyřízená, Stornovaná, s výdejkou a e-shop bez
//    skladu bez sloupce, vydaná objednávka před a po Dorazilo, multipack;
//  - proti serveru: odznak a sloupec na detailu, bez nich u e-shopu bez
//    skladu, filtr podle názvu, SKU a kódu dodavatele (i % doslova).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/skladem-objednavky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { pokrytiKaret, popisPolozek, sklademKObjednavce, jeZbozi } from '../src/skladem-objednavky.js';
import { closeAll } from '../src/db.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';

const SEZNAM = '/ucetnictvi/objednavky';

describe('pokrytí karet (čistá funkce)', () => {
  const karta = (x) => ({ potreba: 0, kryto: 0, dorazilo: 0, sklad: 0, starsi: 0, ...x });

  test('volno po starších objednávkách, nejméně 0', () => {
    const p = pokrytiKaret(new Map([
      [1, karta({ potreba: 2, sklad: 5, starsi: 3 })],
      [2, karta({ potreba: 2, sklad: 5, starsi: 4 })],
      [3, karta({ potreba: 1, sklad: 2, starsi: 9 })],
    ]));
    assert.deepEqual(p.get(1), { volno: 2, dorazilo: 0, ceka: 0, starsi: 3, hotovo: 2, pokryta: true });
    assert.deepEqual(p.get(2), { volno: 1, dorazilo: 0, ceka: 0, starsi: 4, hotovo: 1, pokryta: false });
    assert.deepEqual(p.get(3), { volno: 0, dorazilo: 0, ceka: 0, starsi: 2, hotovo: 0, pokryta: false }, 'starší vzaly jen to, co bylo');
  });

  test('záporný sklad je nula, ne dluh', () => {
    const p = pokrytiKaret(new Map([[1, karta({ potreba: 1, sklad: -3 })]]));
    assert.deepEqual(p.get(1), { volno: 0, dorazilo: 0, ceka: 0, starsi: 0, hotovo: 0, pokryta: false });
  });

  test('kryté vydanou objednávkou: nedorazilé ze skladu nebere, dorazilé jsou její', () => {
    const p = pokrytiKaret(new Map([
      [1, karta({ potreba: 3, kryto: 3, sklad: 10 })],
      [2, karta({ potreba: 3, kryto: 3, dorazilo: 3 })],
      [3, karta({ potreba: 3, kryto: 2, dorazilo: 2, sklad: 1 })],
      [4, karta({ potreba: 3, kryto: 5, dorazilo: 4 })],
    ]));
    assert.equal(p.get(1).pokryta, false, 'volný sklad za nedorazilou VO nezaskočí');
    assert.deepEqual([p.get(1).ceka, p.get(1).hotovo, p.get(1).volno], [3, 0, 10]);
    assert.deepEqual([p.get(2).pokryta, p.get(2).ceka, p.get(2).hotovo], [true, 0, 3]);
    assert.deepEqual([p.get(3).pokryta, p.get(3).hotovo], [true, 3], 'dorazilé + zbytek ze skladu');
    assert.deepEqual([p.get(4).pokryta, p.get(4).ceka, p.get(4).dorazilo], [true, 0, 3], 'krytí nad potřebu se ořízne');
  });
});

describe('popis položek (čistá funkce)', () => {
  const pokryti = pokrytiKaret(new Map([
    [1, { potreba: 2, kryto: 0, dorazilo: 0, sklad: 7, starsi: 0 }],
    [2, { potreba: 2, kryto: 0, dorazilo: 0, sklad: 3, starsi: 2 }],
    [3, { potreba: 2, kryto: 2, dorazilo: 0, sklad: 4, starsi: 0 }],
  ]));
  const vazby = new Map([
    ['A', [{ karta: 1, pocet: 1, kod: 'KA' }]],
    ['B', [{ karta: 2, pocet: 1, kod: 'KB' }]],
    ['C', [{ karta: 3, pocet: 1, kod: 'KC' }]],
    ['BAL', [{ karta: 1, pocet: 2, kod: 'KA' }]],
  ]);
  const naSklade = new Map([[1, 7], [2, 3], [3, 4]]);

  test('pomocné řádky a nulové počty nejsou zboží', () => {
    assert.equal(jeZbozi({ sku: 'doprava ', quantity: 1 }), false);
    assert.equal(jeZbozi({ sku: 'PRACE', quantity: 1 }), false);
    assert.equal(jeZbozi({ sku: 'A', quantity: 0 }), false);
    assert.equal(jeZbozi({ sku: '', quantity: 1 }), true, 'bez SKU je zboží, které sklad nezná');
  });

  test('pokrytá, nepokrytá kvůli starším a kvůli dodávce, multipack', () => {
    const v = popisPolozek([
      { id: 1, sku: 'a', quantity: 2 },
      { id: 2, sku: 'B', quantity: 2 },
      { id: 3, sku: 'C', quantity: 2 },
      { id: 4, sku: 'BAL', quantity: 1 },
      { id: 5, sku: 'DOPRAVA', quantity: 1 },
    ], { vazby, pokryti, naSklade, starsiCisla: new Map([[2, ['111', '222']]]) });
    assert.equal(v.kompletni, false);
    assert.equal(v.polozky.has(5), false, 'doprava bez sloupce');
    assert.deepEqual(v.polozky.get(1), { kusu: 7, ton: 'ok', pod: '', titulek: 'Na skladě 7 ks.' });
    assert.deepEqual(v.polozky.get(2), {
      kusu: 1, ton: 'varovani', pod: '2 ks drží starší objednávky',
      titulek: 'Na skladě 3 ks, 2 ks drží starší objednávky. Starší objednávky: #111, #222.',
    });
    assert.deepEqual(v.polozky.get(3), {
      kusu: 4, ton: 'varovani', pod: '2 ks čeká na dodávku',
      titulek: 'Na skladě 4 ks, 2 ks čeká na dodávku od dodavatele.',
    });
    assert.deepEqual(v.polozky.get(4), { kusu: 3, ton: 'ok', pod: '', titulek: 'KA (2 ks v balení): na skladě 7 ks.' });
  });

  test('položka bez karty kompletnost vyloučí, jen pomocné řádky nejsou kompletní', () => {
    const v = popisPolozek([{ id: 1, sku: 'A', quantity: 1 }, { id: 2, sku: 'NEZNAMY', quantity: 1 }], { vazby, pokryti, naSklade });
    assert.equal(v.kompletni, false);
    assert.deepEqual(v.polozky.get(2), {
      kusu: null, ton: 'chyba', pod: 'bez skladové karty', titulek: 'SKU NEZNAMY nemá vazbu na skladovou kartu, sklad ho nepočítá.',
    });
    assert.equal(popisPolozek([{ id: 1, sku: 'A', quantity: 2 }], { vazby, pokryti, naSklade }).kompletni, true);
    assert.equal(popisPolozek([{ id: 1, sku: 'DOPRAVA', quantity: 1 }], { vazby, pokryti, naSklade }).kompletni, false);
  });
});

describe('skladem u objednávky nad databází a na detailu', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const R = r.toUpperCase();
  const k = {};      // karty
  const o = {};      // objednávky
  const uklid = { users: [], sids: [], shops: [], karty: [], doklady: [] };
  let sql;
  let req;
  let shop;
  let bezSkladu;
  let n = 0;

  async function karta(kod, stav) {
    const [x] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`SO${R}${kod}`}, ${`Karta ${kod} ${r}`}) RETURNING id`;
    uklid.karty.push(x.id);
    if (stav) {
      const [d] = await sql`INSERT INTO sklad_doklady (cislo, druh, poznamka) VALUES (${`OPSO${R}${++n}`}, 'oprava', 'test') RETURNING id`;
      uklid.doklady.push(d.id);
      await sql`INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id) VALUES (${x.id}, 'oprava', ${stav}, ${d.id})`;
    }
    return x.id;
  }

  /** Objednávka `minut` minut stará s položkami [{ sku, quantity, name?, supplier_code? }]. */
  async function objednavka(s, minut, polozky, { status = 'Zaplaceno' } = {}) {
    const id = `TEST-SO-${r}-${++n}`;
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, first_name, last_name, total_price, created_at)
      VALUES (${id}, ${s.id}, ${`SO${R}${n}`}, ${status}, 'Platba kartou', ${`so-${r}@example.invalid`}, 'Test', ${`Skladem ${r}`}, 100,
              now() - make_interval(mins => ${minut}))`;
    for (const p of polozky) {
      await sql`
        INSERT INTO shop_order_items (order_id, sku, name, quantity, price, supplier_code)
        VALUES (${id}, ${p.sku}, ${p.name ?? `Zboží ${p.sku}`}, ${p.quantity}, 10, ${p.supplier_code ?? ''})`;
    }
    const [x] = await sql`SELECT * FROM shop_orders WHERE id = ${id}`;
    return x;
  }

  const spocitej = async (order, s = shop) => sklademKObjednavce(sql, {
    shop: s, order, items: await sql`SELECT * FROM shop_order_items WHERE order_id = ${order.id} ORDER BY id`,
  });
  const polozka = async (order, sku) => (await sql`SELECT id FROM shop_order_items WHERE order_id = ${order.id} AND sku = ${sku}`)[0].id;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, warehouse_email, expedice_objednavka, warehouse_dispatch_days)
      VALUES (${`so-${r}`}, ${`Skladem ${r}`}, 'https://so.example.invalid', TRUE, '', FALSE, '{}') RETURNING *`;
    [bezSkladu] = await sql`
      INSERT INTO shops (slug, name, url, active, warehouse_dispatch_days)
      VALUES (${`so-b-${r}`}, ${`Bez skladu ${r}`}, 'https://so.example.invalid', TRUE, '{}') RETURNING *`;
    uklid.shops.push(shop.id, bezSkladu.id);
    // Faktury od včerejška: objednávky testu jsou v okně 30 dní a bez staré faktury.
    await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od, faktury_od) VALUES (${shop.id}, 'evidence', now(), (now() - interval '1 day')::date)`;

    k.A = await karta('A', 5);
    k.B = await karta('B', 1);
    k.C = await karta('C', 0);
    k.D = await karta('D', 3);
    k.E = await karta('E', 4);
    for (const [sku, kartaId, pocet] of [['VH-A', k.A, 1], ['VH-B', k.B, 1], ['VH-C', k.C, 1], ['BAL-D', k.D, 2], ['VH-E', k.E, 1]]) {
      await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id, pocet) VALUES (${shop.id}, ${sku}, ${kartaId}, ${pocet})`;
    }

    // Karta A (5 ks): storno a nezaplacená nic nedrží, pak od nejstarší 2 + 3, nejmladší nic.
    o.storno = await objednavka(shop, 100, [{ sku: 'VH-A', quantity: 5 }], { status: 'Stornována' });
    o.nezaplacena = await objednavka(shop, 90, [{ sku: 'VH-A', quantity: 1 }], { status: 'Čeká na platbu' });
    o.prvni = await objednavka(shop, 80, [{ sku: 'VH-A', quantity: 2, name: `Merino ${r} smetanová`, supplier_code: `KD${R}1` }, { sku: 'DOPRAVA', quantity: 1 }]);
    o.druha = await objednavka(shop, 70, [{ sku: 'VH-A', quantity: 3 }, { sku: 'vh-b ', quantity: 1 }]);
    o.treti = await objednavka(shop, 60, [{ sku: 'VH-A', quantity: 1 }]);
    // Karta C (0 ks) kryje vydaná objednávka, multipack D, položka bez karty.
    o.vo = await objednavka(shop, 50, [{ sku: 'VH-C', quantity: 2 }]);
    o.balik = await objednavka(shop, 40, [{ sku: 'BAL-D', quantity: 1 }]);
    o.neznamy = await objednavka(shop, 30, [{ sku: 'VH-E', quantity: 1 }, { sku: `NEZ-${R}`, quantity: 1, name: `Neznámá 100% ${r}` }]);
    o.vyrizena = await objednavka(shop, 20, [{ sku: 'VH-E', quantity: 1 }], { status: 'Vyřízena' });
    o.vydejka = await objednavka(shop, 10, [{ sku: 'VH-E', quantity: 1 }]);
    o.bez = await objednavka(bezSkladu, 10, [{ sku: 'VH-A', quantity: 1 }]);

    o.voDoklad = `so-${r}-vo`;
    await sql`
      INSERT INTO nakupni_doklady (id, druh, cislo, stav, nazev, shop_id, rozpad_at)
      VALUES (${o.voDoklad}, 'vydana_objednavka', ${`VOSO${R}`}, 'objednana', 'Test skladem', ${shop.id}, now())`;
    await sql`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${o.voDoklad}, ${o.vo.id})`;
    await sql`INSERT INTO nakupni_doklady_rozpad (doklad_id, kod, sklad_polozka_id, order_id, pocet) VALUES (${o.voDoklad}, 'C', ${k.C}, ${o.vo.id}, 2)`;
    // Výdejka k faktuře vystavené dnes (po „faktury od“, src/sklad.js vydejka).
    await sql`
      INSERT INTO accounting_invoices (id, type, status, order_id, shop_id, issue_date)
      VALUES (${`TEST-SO-F-${r}`}, 'issued', 'Zaplacena', ${o.vydejka.id}, ${shop.id}, CURRENT_DATE)`;
    const [vy] = await sql`
      INSERT INTO sklad_doklady (cislo, druh, order_id, faktura_id)
      VALUES (${`VYSO${R}`}, 'vydej', ${o.vydejka.id}, ${`TEST-SO-F-${r}`}) RETURNING id`;
    uklid.doklady.push(vy.id);

    const [u] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`so-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    uklid.users.push(u.id);
    const p = await prihlas(sql, u.id);
    uklid.sids.push(p.sid);
    req = pozadavky(p.cookie);
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM nakupni_doklady WHERE shop_id = ANY(${uklid.shops}::int[])`;
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty}::int[])`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${uklid.doklady}::int[])`;
    await sql`DELETE FROM accounting_invoices WHERE id = ${`TEST-SO-F-${r}`}`;
    await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${uklid.shops}::int[])`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops}::int[])`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${uklid.karty}::int[])`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
    await closeAll();
  });

  test('od nejstarší: první a druhá kompletní, třetí ne, starší jmenovitě', async () => {
    const prvni = await spocitej(o.prvni);
    assert.equal(prvni.kompletni, true);
    assert.deepEqual(prvni.polozky.get(await polozka(o.prvni, 'VH-A')), { kusu: 5, ton: 'ok', pod: '', titulek: 'Na skladě 5 ks.' });
    assert.equal(prvni.polozky.size, 1, 'doprava bez sloupce');

    const druha = await spocitej(o.druha);
    assert.equal(druha.kompletni, true, 'SKU s malými písmeny a mezerou najde vazbu');
    assert.deepEqual([...druha.polozky.values()].map((x) => [x.kusu, x.ton]), [[3, 'ok'], [1, 'ok']]);

    const treti = await spocitej(o.treti);
    assert.equal(treti.kompletni, false);
    assert.deepEqual(treti.polozky.get(await polozka(o.treti, 'VH-A')), {
      kusu: 0, ton: 'chyba', pod: '5 ks drží starší objednávky',
      titulek: `Na skladě 5 ks, 5 ks drží starší objednávky. Starší objednávky: #${o.prvni.order_number}, #${o.druha.order_number}.`,
    });
  });

  test('nezaplacená je za všemi živými, storno nic nedrží', async () => {
    const v = await spocitej(o.nezaplacena);
    assert.equal(v.kompletni, false);
    const x = v.polozky.get(await polozka(o.nezaplacena, 'VH-A'));
    assert.deepEqual([x.kusu, x.ton], [0, 'chyba']);
    assert.ok(x.titulek.includes(`#${o.treti.order_number}`) === false, 'třetí už na kus nedosáhla');
  });

  test('vydaná objednávka: před Dorazilo čeká, po něm kompletní', async () => {
    let v = await spocitej(o.vo);
    assert.equal(v.kompletni, false);
    assert.deepEqual(v.polozky.get(await polozka(o.vo, 'VH-C')), {
      kusu: 0, ton: 'chyba', pod: '2 ks čeká na dodávku', titulek: 'Na skladě 0 ks, 2 ks čeká na dodávku od dodavatele.',
    });
    // Dorazilo: příjem z VO a hned výdej objednávce (potvrdDodavku v src/dodavka-nakupu.js).
    const [d] = await sql`INSERT INTO sklad_doklady (cislo, druh, nakupni_doklad_id) VALUES (${`PRSO${R}`}, 'prijem', ${o.voDoklad}) RETURNING id`;
    uklid.doklady.push(d.id);
    await sql`INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id) VALUES (${k.C}, 'prijem', 2, ${d.id})`;
    await sql`INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id, order_id) VALUES (${k.C}, 'vydej', -2, ${d.id}, ${o.vo.id})`;
    v = await spocitej(o.vo);
    assert.equal(v.kompletni, true);
    assert.deepEqual(v.polozky.get(await polozka(o.vo, 'VH-C')), {
      kusu: 2, ton: 'ok', pod: '', titulek: 'Na skladě 0 ks, 2 ks dorazilo pro tuto objednávku od dodavatele.',
    });
  });

  test('multipack po baleních, položka bez karty kompletnost vyloučí', async () => {
    const b = await spocitej(o.balik);
    assert.equal(b.kompletni, true);
    assert.deepEqual([...b.polozky.values()].map((x) => [x.kusu, x.ton]), [[1, 'ok']], '3 ks karty = 1 balení po 2');
    const z = await spocitej(o.neznamy);
    assert.equal(z.kompletni, false);
    assert.deepEqual([...z.polozky.values()].map((x) => [x.kusu, x.ton, x.pod]), [[4, 'ok', ''], [null, 'chyba', 'bez skladové karty']]);
  });

  test('bez sloupce: Vyřízená, Stornovaná, s výdejkou, e-shop bez skladu, vypnutý sklad', async () => {
    assert.equal(await spocitej(o.vyrizena), null);
    assert.equal(await spocitej(o.storno), null);
    assert.equal(await spocitej(o.vydejka), null);
    assert.equal(await spocitej(o.bez, bezSkladu), null);
    await sql`UPDATE shop_sklad SET rezim = 'vypnuto' WHERE shop_id = ${shop.id}`;
    try {
      assert.equal(await spocitej(o.prvni), null);
    } finally {
      await sql`UPDATE shop_sklad SET rezim = 'evidence' WHERE shop_id = ${shop.id}`;
    }
  });

  describe('proti serveru', () => {
    before(serverBezi);
    const detail = (order) => `${SEZNAM}/${order.public_id}`;
    const cisla = (html) => [...html.matchAll(/class="radek-odkaz">(SO[0-9A-F]+\d+)</g)].map((m) => m[1]).sort();

    test('detail: odznak a zelené Skladem u kompletní, bez odznaku u nekompletní', async () => {
      let res = await req.get(detail(o.prvni));
      assert.equal(res.status, 200);
      let html = await res.text();
      assert.match(html, /data-kompletni[^>]*>[\s\S]*?Objednávka kompletní/);
      assert.match(html, />Skladem<\/th>/);
      assert.match(html, /data-skladem="ok" title="Na skladě 5 ks\."[\s\S]*?5 ks<\/span>/);
      assert.match(html, /zboží je celé skladem, objednávat nic není potřeba/, 'řádek Sklad neradí objednávat');
      // Odznak je v záhlaví na každé záložce.
      res = await req.get(detail(o.prvni) + '?tab=poznamka');
      assert.match(await res.text(), /Objednávka kompletní/);

      html = await (await req.get(detail(o.treti))).text();
      assert.doesNotMatch(html, /Objednávka kompletní/);
      assert.match(html, /data-skladem="chyba"[\s\S]*?0 ks<\/span>[\s\S]*?5 ks drží starší objednávky/);
      assert.match(html, /zboží je potřeba objednat u dodavatele/);
    });

    test('zakázka na míru: odznak kompletní nenabízí vyskladnění, příze jde pletařce', async () => {
      const id = `TEST-SO-Q-${r}`;
      await sql`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${id}, ${`SOQ${R}`}, ${shop.id})`;
      await sql`INSERT INTO nabidky (id, cislo, poptavka_id, stav, shop_order_id, na_miru)
                VALUES (${`${id}-n`}, ${`SON${R}`}, ${id}, 'schvalena', ${o.prvni.id}, TRUE)`;
      const titulek = async () => /data-kompletni title="([^"]*)"/.exec(await (await req.get(detail(o.prvni))).text())?.[1];
      try {
        assert.equal(await titulek(), 'Všechno zboží objednávky je v interním skladu. Příze jde pletařce.');
        await sql`UPDATE nabidky SET na_miru = FALSE WHERE poptavka_id = ${id}`;
        assert.equal(await titulek(), 'Všechno zboží objednávky je v interním skladu, objednávku jde rovnou vyskladnit.');
      } finally {
        await sql`DELETE FROM poptavky WHERE id = ${id}`;
      }
    });

    test('detail bez skladu: e-shop bez skladu a vyřízená bez sloupce i odznaku', async () => {
      for (const order of [o.bez, o.vyrizena]) {
        const html = await (await req.get(detail(order))).text();
        assert.doesNotMatch(html, /Objednávka kompletní/);
        assert.doesNotMatch(html, />Skladem<\/th>/);
      }
    });

    test('seznam: filtr podle názvu, SKU a kódu dodavatele, % doslova, pole ve formuláři', async () => {
      const seznam = async (dotaz) => {
        const res = await req.get(`${SEZNAM}?eshop=${shop.slug}&${dotaz}`);
        assert.equal(res.status, 200, dotaz);
        return res.text();
      };
      let html = await seznam(`produkt=${encodeURIComponent(`merino ${r}`)}`);
      assert.deepEqual(cisla(html), [o.prvni.order_number]);
      assert.match(html, new RegExp(`name="produkt" value="merino ${r}"`));
      assert.match(html, /Zrušit filtr/);

      html = await seznam('produkt=vh-a');
      assert.deepEqual(cisla(html), [o.storno, o.nezaplacena, o.prvni, o.druha, o.treti].map((x) => x.order_number).sort());

      html = await seznam(`produkt=${encodeURIComponent(`kd${R}1`)}`);
      assert.deepEqual(cisla(html), [o.prvni.order_number], 'kód dodavatele');

      html = await seznam(`produkt=${encodeURIComponent('100%')}`);
      assert.deepEqual(cisla(html), [o.neznamy.order_number], '% je znak, ne zástupný symbol');
      html = await seznam(`produkt=${encodeURIComponent('%')}&status=Zaplaceno`);
      assert.deepEqual(cisla(html), [o.neznamy.order_number], 's jiným filtrem dohromady');

      html = await seznam(`produkt=${encodeURIComponent(`nic-${r}`)}`);
      assert.deepEqual(cisla(html), []);
    });
  });
});
