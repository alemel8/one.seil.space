// Rozpad vydané objednávky zboží (etapa R1, migrace 093, rozhodnutí majitele
// 14. 12. 2026): návrh z navázaných přijatých objednávek, zbytek do skladu,
// storno před naskladněním, úprava řádků, kód TOP sdílený víc kartami,
// multipack, doplnění v tiku a kusy na cestě po kartách. Bez DATABASE_URL
// jen funkce bez databáze.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/rozpad-nakupu.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import * as S from '../src/sklad.js';
import * as R from '../src/rozpad-nakupu.js';
import { zalozObjednavkuDodavateli, zapisRadkyNakupu } from '../src/nakupni-doklady.js';
import { tikObchodu } from '../src/obchod-dorovnani.js';

const tichy = { info() {}, warn() {}, error() {} };

describe('rozpad: bez databáze', () => {
  test('kód řádku a celé kusy', () => {
    assert.equal(R.kodRadku('  dIva376 '), 'DIVA376');
    assert.equal(R.kodRadku(null), '');
    assert.equal(R.celeKusy('10.000'), 10);
    assert.equal(R.celeKusy(2.5), null);
    assert.equal(R.celeKusy(0), null);
    assert.equal(R.celeKusy(100_001), null);
  });
});

describe('rozpad: proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const RR = r.toUpperCase();
  const uklid = { shops: [], karty: [], doklady: [], vo: [], users: [], sids: [] };
  let sql;
  let n = 0;
  let minut = 600;

  const tx = (fn) => S.transakceSkladu(sql, fn);

  async function eshop() {
    const [s] = await sql`INSERT INTO shops (slug, name) VALUES (${`roz-${r}-${++n}`}, ${`Rozpad ${r}`}) RETURNING id`;
    uklid.shops.push(s.id);
    return s.id;
  }

  async function karta(shopId, { sku = null, kodDodavatele = '', pocet = 1 } = {}) {
    const k = await tx((t) => S.zalozKartu(t, { kod: `RZ-${RR}-${++n}`, nazev: `Karta ${n}`, kodDodavatele }));
    uklid.karty.push(k.id);
    const s = sku ?? `RZ-${RR}-${n}`;
    if (shopId) await tx((t) => S.pridejVazbu(t, { shopId, sku: s, kartaId: k.id, pocet }));
    return { id: k.id, kod: k.kod, sku: s };
  }

  /** Objednávka o minutu mladší než předchozí (pořadí od nejstarší). */
  async function objednavka(shopId, polozky, { status = 'Přijata' } = {}) {
    const id = `TEST-RZ-${r}-${++n}`;
    minut -= 1;
    const [o] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price, created_at)
      VALUES (${id}, ${shopId}, ${`${RR}${n}`}, ${status}, ${S.PLATBA_PREVODEM}, ${`rz-${r}@example.invalid`}, 1000, now() - make_interval(mins => ${minut}))
      RETURNING id, order_number`;
    for (const [sku, quantity, supplierCode = ''] of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price, supplier_code) VALUES (${id}, ${sku}, 'Zboží', ${quantity}, 100, ${supplierCode})`;
    }
    return o;
  }

  async function vo(shopId, polozky, objednavky, { stav = 'rozpracovana' } = {}) {
    const d = await sql.begin((t) => zalozObjednavkuDodavateli(t, {
      nazev: `Rozpad ${r}`, datum: '2026-12-14', stav, shopId,
      polozky: polozky.map(([kod, pocet]) => ({ nazev: `Řádek ${kod}`, kod, pocet, jednotka: 'ks', cena: null })),
      objednavky: objednavky.map((o) => o.id),
    }));
    uklid.vo.push(d.id);
    return d.id;
  }

  const ulozeny = async (id) => [...await sql`
    SELECT kod, sklad_polozka_id AS karta, order_id, pocet FROM nakupni_doklady_rozpad WHERE doklad_id = ${id}
     ORDER BY kod, sklad_polozka_id, order_id NULLS LAST`];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${uklid.vo})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    const doklady = (await sql`SELECT DISTINCT doklad_id FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty}) AND doklad_id IS NOT NULL`).map((x) => x.doklad_id);
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${[...new Set([...doklady, ...uklid.doklady])]})`;
    await sql`DELETE FROM obchod_problemy WHERE shop_id = ANY(${uklid.shops}) OR sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM shop_orders WHERE id LIKE ${`TEST-RZ-${r}-%`}`;
    await sql`DELETE FROM sklad_vazby WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${uklid.karty})`;
    await sql.end();
  });

  test('příklad majitele: A 4 + B 2, balení 10 → 4 do skladu; tik uloží jednou', async () => {
    const shop = await eshop();
    const k = await karta(shop, { sku: `VH-${RR}123`, kodDodavatele: `${RR}123` });
    const a = await objednavka(shop, [[k.sku, 4, `${RR}123`], ['DOPRAVA', 1]]);
    const b = await objednavka(shop, [[k.sku, 2, `${RR}123`]]);
    const id = await vo(shop, [[`${RR}123`, 10]], [b, a]);

    const navrh = await R.rozpadNakupu(sql, id);
    assert.equal(navrh.ulozeny, false, 'bez tiku jen návrh');
    assert.deepEqual(navrh.radky.map((x) => [x.kod, x.pocet, x.objednavky.map((o) => [o.cislo, o.pocet]), x.doSkladu]),
      [[`${RR}123`, 10, [[a.order_number, 4], [b.order_number, 2]], 4]]);

    const v = await tikObchodu(sql, tichy, { jenEshopy: [shop], odeslat: false });
    assert.equal(v.rozpadu, 1);
    assert.deepEqual(await ulozeny(id), [
      { kod: `${RR}123`, karta: k.id, order_id: a.id, pocet: 4 },
      { kod: `${RR}123`, karta: k.id, order_id: b.id, pocet: 2 },
      { kod: `${RR}123`, karta: k.id, order_id: null, pocet: 4 },
    ]);
    assert.equal((await tikObchodu(sql, tichy, { jenEshopy: [shop], odeslat: false })).rozpadu, 0, 'podruhé nic');

    const [naCeste] = (await R.naCesteKaret(sql, [k.id])).get(k.id);
    assert.deepEqual([naCeste.objednano, naCeste.prijato, naCeste.proObjednavky, naCeste.doSkladu, naCeste.stav], [10, 0, 6, 4, 'rozpracovana']);

    // Storno B před naskladněním: kusy jdou do zbytku samy.
    await sql`UPDATE shop_orders SET status = 'Stornována' WHERE id = ${b.id}`;
    const poStornu = await R.rozpadNakupu(sql, id);
    assert.deepEqual([poStornu.radky[0].objednavky.length, poStornu.radky[0].doSkladu, poStornu.radky[0].zaniklych], [1, 6, 1]);
    const [poStornuCesta] = (await R.naCesteKaret(sql, [k.id])).get(k.id);
    assert.deepEqual([poStornuCesta.proObjednavky, poStornuCesta.doSkladu], [4, 6]);

    // Řádek 20 ks: zbytek 14 (+ 2 zaniklé B); pak 5 ks: ubere zbytek, pak B.
    await sql.begin(async (t) => {
      await zapisRadkyNakupu(t, id, [{ nazev: 'Řádek', kod: `${RR}123`, pocet: 20, jednotka: 'ks', cena: null }]);
      await R.prepocitejZbytek(t, id);
    });
    assert.deepEqual((await ulozeny(id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [b.id, 2], [null, 14]]);
    assert.equal((await R.rozpadNakupu(sql, id)).radky[0].doSkladu, 16);
    await sql.begin(async (t) => {
      await zapisRadkyNakupu(t, id, [{ nazev: 'Řádek', kod: `${RR}123`, pocet: 5, jednotka: 'ks', cena: null }]);
      await R.prepocitejZbytek(t, id);
    });
    assert.deepEqual((await ulozeny(id)).map((x) => [x.order_id, x.pocet]), [[a.id, 4], [b.id, 1]]);

    // Řádek zmizí: rozpad řádku také.
    await sql.begin(async (t) => {
      await zapisRadkyNakupu(t, id, [{ nazev: 'Jiný', kod: 'JINY', pocet: 1, jednotka: 'ks', cena: null }]);
      await R.prepocitejZbytek(t, id);
    });
    assert.deepEqual(await ulozeny(id), []);
  });

  test('kód TOP sdílený dvěma kartami: karta z položek, zbytek bez jediné karty jen upozorní', async () => {
    const shop = await eshop();
    const top = `T${RR}1`;
    const ka = await karta(shop, { kodDodavatele: top });
    const kb = await karta(shop, { kodDodavatele: top });
    const o1 = await objednavka(shop, [[ka.sku, 2, top]]);
    const o2 = await objednavka(shop, [[kb.sku, 1, top]]);
    const id = await vo(shop, [[top, 3]], [o1, o2], { stav: 'objednana' });
    assert.deepEqual(await R.kartyKodu(sql, shop, top), [], 'kód TOP sám kartu nedá');

    const navrh = await R.navrhRozpadu(sql, { id, shop_id: shop });
    assert.deepEqual(navrh.radky.map((x) => [x.kartaId, x.orderId, x.pocet]).sort(), [[ka.id, o1.id, 2], [kb.id, o2.id, 1]].sort());
    assert.deepEqual(navrh.upozorneni, []);

    await sql.begin((t) => zapisRadkyNakupu(t, id, [{ nazev: 'TOP', kod: top, pocet: 4, jednotka: 'ks', cena: null }]));
    const sNavic = await R.navrhRozpadu(sql, { id, shop_id: shop });
    assert.equal(sNavic.radky.filter((x) => !x.orderId).length, 0);
    assert.match(sNavic.upozorneni.join(' '), /zbytek 1 ks nemá jednoznačnou skladovou kartu/);
  });

  test('multipack: SKU s vazbou na dvě karty dá kusy každé z nich', async () => {
    const shop = await eshop();
    const sku = `MC${RR}`;
    const k1 = await karta(shop, { sku });
    const k2 = await karta(shop, { sku });
    const o = await objednavka(shop, [[sku, 2]]);
    const id = await vo(shop, [[sku, 3]], [o]);
    const navrh = await R.navrhRozpadu(sql, { id, shop_id: shop });
    assert.deepEqual(navrh.radky.map((x) => [x.kartaId, x.orderId, x.pocet]).sort(),
      [[k1.id, o.id, 2], [k1.id, null, 1], [k2.id, o.id, 2], [k2.id, null, 1]].sort());
  });

  test('bez e-shopu, desetinný počet, SKU bez karty a nezaplacená objednávka', async () => {
    const shop = await eshop();
    const k = await karta(shop);
    const bezEshopu = await vo(null, [[k.kod, 5]], []);
    assert.deepEqual(await R.navrhRozpadu(sql, { id: bezEshopu, shop_id: null }), { radky: [], upozorneni: [] });

    const nezaplacena = await objednavka(shop, [[k.sku, 1]], { status: 'Čeká na platbu' });
    const o = await objednavka(shop, [[k.sku, 1], [`NEZNAME-${RR}`, 1]]);
    const id = await vo(shop, [[k.kod, 2], ['PUL', 0.5]], [nezaplacena, o]);
    const navrh = await R.navrhRozpadu(sql, { id, shop_id: shop });
    assert.deepEqual(navrh.radky.map((x) => [x.orderId, x.pocet]).sort(), [[o.id, 1], [null, 1]].sort());
    assert.match(navrh.upozorneni.join(' '), /PUL nemá celé kusy/);
    assert.match(navrh.upozorneni.join(' '), new RegExp(`SKU bez skladové karty.*NEZNAME-${RR}`));
  });

  test('přepočítat: zrušená a VO s dodávkou se nepřepočítají; doplnění přeskočí zrušenou', async () => {
    const shop = await eshop();
    const k = await karta(shop);
    const o = await objednavka(shop, [[k.sku, 2]]);
    const id = await vo(shop, [[k.kod, 2]], [o]);
    const zrusena = await vo(shop, [[k.kod, 1]], [], { stav: 'zrusena' });

    assert.deepEqual(await R.prepocitejRozpad(sql, { dokladId: zrusena }), { chyba: 'zrusena' });
    assert.equal(await R.prepocitejRozpad(sql, { dokladId: 'neni' }), null);
    assert.equal((await R.prepocitejRozpad(sql, { dokladId: id })).radku, 1);
    const [udalost] = await sql`SELECT text FROM nakupni_doklady_udalosti WHERE doklad_id = ${id} ORDER BY id DESC LIMIT 1`;
    assert.match(udalost.text, /Rozpad do objednávek a skladu přepočítán/);

    const d = await tx((t) => S.prijem(t, { radky: [{ kartaId: k.id, pocet: 2, cena: null }], nakupniDokladId: id }));
    uklid.doklady.push(d.id);
    assert.deepEqual(await R.prepocitejRozpad(sql, { dokladId: id }), { chyba: 'dodavka' });
    assert.equal((await R.rozpadNakupu(sql, id)).radky[0].prijato, 2);

    assert.equal(await R.doplnRozpady(sql, tichy, { jenEshopy: [shop] }), 0, 'zrušená ani hotová se nedoplní');
    const [z] = await sql`SELECT rozpad_at FROM nakupni_doklady WHERE id = ${zrusena}`;
    assert.equal(z.rozpad_at, null);
  });

  describe('proti serveru', () => {
    before(serverBezi);
    const VOZ = '/ucetnictvi/vydane-objednavky/zbozi';

    test('detail VO: rozpad, Přepočítat; karta skladu: objednáno do skladu', async () => {
      const [x] = await sql`
        INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
        VALUES (${`rz-${r}@example.invalid`}, 'x', 'Rz', ${r}, TRUE, TRUE) RETURNING id`;
      uklid.users.push(x.id);
      // Obchod je defaultDeny i pro správce (migrace 070).
      await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'obchod.sklad', TRUE)`;
      const { sid, cookie } = await prihlas(sql, x.id);
      uklid.sids.push(sid);
      const req = pozadavky(cookie);

      const shop = await eshop();
      const k = await karta(shop, { sku: `VH-${RR}9`, kodDodavatele: `${RR}9` });
      const a = await objednavka(shop, [[k.sku, 4, `${RR}9`]]);
      const b = await objednavka(shop, [[k.sku, 2, `${RR}9`]]);
      const id = await vo(shop, [[`${RR}9`, 10]], [a, b], { stav: 'objednana' });
      const adresa = await verejna(sql, `${VOZ}/${id}`);

      // Záložka Objednávka: Objednáno = 4 + 2 z navázaných objednávek, Skladem jen se zapnutým skladem e-shopu.
      const radekPolozek = (h) => h.slice(h.indexOf('data-objednano>'), h.indexOf('</tr>', h.indexOf('data-objednano>')));
      const naDokladu = await (await req.get(adresa)).text();
      assert.doesNotMatch(naDokladu, /id="rozpad"/, 'rozpad je na záložce Přijaté objednávky');
      assert.match(naDokladu, /<th class="num" title="[^"]+">Objednáno<\/th><th class="num" title="Sklad e-shopu je v One SEIL vypnutý[^"]*">Skladem<\/th>/);
      assert.match(radekPolozek(naDokladu), /data-objednano>6<\/td>\s*<td class="num" data-skladem>–<\/td>/);
      assert.match(naDokladu, /Přijaté objednávky <span class="tab-pocet">2<\/span>/);
      await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od, faktury_od) VALUES (${shop}, 'evidence', NOW(), '2026-12-01')
                ON CONFLICT (shop_id) DO UPDATE SET rezim = 'evidence', sledovat_od = NOW(), faktury_od = '2026-12-01'`;
      await tx((t) => S.oprava(t, { kartaId: k.id, mnozstvi: 3, poznamka: 'test Skladem' }));
      const seSkladem = await (await req.get(adresa)).text();
      assert.match(radekPolozek(seSkladem), /data-objednano>6<\/td>\s*<td class="num" data-skladem>3<\/td>/);
      assert.match(seSkladem, /Skladem = kusy na skladě One SEIL teď/);

      const html = await (await req.get(`${adresa}?tab=objednavky`)).text();
      assert.match(html, /id="rozpad"/);
      assert.match(html, /data-rozpad-navrh>návrh</, 'před tikem návrh');
      const radek = html.slice(html.indexOf(`data-rozpad-radek="${RR}9"`), html.indexOf('</tr>', html.indexOf(`data-rozpad-radek="${RR}9"`)));
      assert.match(radek, new RegExp(`4 → <a href="[^"]+">#${a.order_number}</a>, 2 → <a href="[^"]+">#${b.order_number}</a>`));
      assert.match(radek, /data-rozpad-sklad>4</);

      const res = await req.post(`${adresa}/rozpad`);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), `${adresa}?tab=objednavky&saved=rozpad#rozpad`);
      const po = await (await req.get(`${adresa}?tab=objednavky&saved=rozpad`)).text();
      assert.doesNotMatch(po, /data-rozpad-navrh/, 'uložený rozpad');
      assert.match(po, /Rozpad do objednávek a skladu přepočítán z navázaných přijatých objednávek/);

      const kartaHtml = await (await req.get(await verejna(sql, `/obchod/sklad/karty/${k.id}`))).text();
      assert.match(kartaHtml, /data-objednano-do-skladu><span class="sekundarni">Objednáno do skladu<\/span><strong>4<\/strong>/);
      assert.match(kartaHtml, /data-na-ceste="VO[^"]*"[\s\S]{0,400}Objednaná · objednáno 10 ks[\s\S]{0,80}pro objednávky 6 · do skladu 4/);
    });
  });
});
