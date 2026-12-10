// Jádro skladu (src/sklad.js) na úrovni funkcí proti lokální databázi:
// řádky tabulky událostí návrhu (storno, návrat ze storna, Vyřízena,
// vratka i částečná, smazání, lhůty karty a převodu, priority, first-fit,
// příjem s rozpočtem nákladů, inventura se značkou, oprava, záporný stav,
// neznámé SKU, multipack) a souběh posledního kusu. Stav objednávky se tu
// zapisuje přímo do shop_orders; skutečné cesty (admin, vyřízení, API) zkouší
// test dorovnání. Bez DATABASE_URL běží jen statické testy.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/sklad-jadro.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT } from './pomocnici/server.js';
import * as S from '../src/sklad.js';

const zdroj = (soubor) => readFileSync(new URL(`../src/${soubor}`, import.meta.url), 'utf8');

/** Těla všech `sql.begin(` / `tx.begin(` v souboru (párování závorek). */
function blokyTransakci(text) {
  const bloky = [];
  const vzor = /\b\w+\.begin\(/g;
  let m;
  while ((m = vzor.exec(text))) {
    let hloubka = 0;
    let i = m.index + m[0].length - 1;
    for (; i < text.length; i++) {
      if (text[i] === '(') hloubka++;
      else if (text[i] === ')' && --hloubka === 0) break;
    }
    bloky.push(text.slice(m.index, i + 1));
  }
  return bloky;
}

describe('sklad: statické pojistky', () => {
  const NOVE = ['sklad.js', 'katalog.js', 'katalog-fotky.js', 'obchod-upozorneni.js', 'obchod-dorovnani.js', 'obchod-objednavka.js',
    'routes/obchod-katalog.js', 'routes/obchod-sklad.js', 'routes/obchod-nastaveni.js', 'routes/eshop-obchod-api.js'];

  test('jádro skladu ani katalog neimportují push.js', () => {
    for (const s of ['sklad.js', 'katalog.js']) {
      assert.doesNotMatch(zdroj(s), /from ['"]\.\/push\.js['"]/, s);
    }
  });

  test('uvnitř transakcí nových souborů není push, síť, e-mail, sharp ani getDb()', () => {
    for (const s of NOVE) {
      const bloky = blokyTransakci(zdroj(s));
      for (const b of bloky) {
        assert.doesNotMatch(b, /sendPush|\bfetch\(|sendInvoiceEmail|sharp|getDb\(/, `${s}: ${b.slice(0, 80)}`);
      }
    }
    assert.ok(blokyTransakci(zdroj('sklad.js')).length >= 1);
  });

  test('každá transakce nových souborů nastaví limity', () => {
    for (const s of NOVE) {
      for (const b of blokyTransakci(zdroj(s))) assert.match(b, /limityTransakce\(/, `${s}: ${b.slice(0, 80)}`);
    }
  });

  test('rozpočet vedlejších nákladů sedí na haléř', () => {
    assert.deepEqual(S.rozpocitejNaklady(100, [1, 1, 1]), [3334, 3333, 3333]);
    assert.deepEqual(S.rozpocitejNaklady(100, [100, 200, 300]), [1667, 3333, 5000]);
    assert.deepEqual(S.rozpocitejNaklady(0, [1, 2]), [0, 0]);
    assert.deepEqual(S.rozpocitejNaklady(50, [0, 0]), [0, 0]);
    const podily = S.rozpocitejNaklady(99.99, [7, 13, 1, 0, 29]);
    assert.equal(podily.reduce((a, b) => a + b, 0), 9999);
    assert.equal(podily[3], 0);
  });
});

describe('sklad: jádro proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const R = r.toUpperCase();
  const uklid = { shops: [], karty: [], doklady: [] };
  let sql;
  let n = 0;

  const tx = (fn) => S.transakceSkladu(sql, fn);
  const srovnej = (id, volby) => tx((t) => S.srovnejObjednavku(t, id, volby));
  const sleduj = (o) => tx(async (t) => {
    await S.zamkniObjednavku(t, o.id);
    await S.zacniSledovat(t, o, 'dorovnani');
    return S.srovnejObjednavku(t, o.id);
  });
  const rez = (id) => sql`
    SELECT id, sklad_polozka_id, kolo, mnozstvi, vraceno, stav, uvolneno_duvod FROM sklad_rezervace
     WHERE order_id = ${id} ORDER BY sklad_polozka_id, kolo`;
  const stavy = async (id) => (await rez(id)).map((x) => [x.kolo, x.mnozstvi, x.stav]);
  const stav = async (k) => (await S.stavKaret(sql, [k])).get(k);
  const so = async (id) => (await sql`SELECT * FROM sklad_objednavky WHERE order_id = ${id}`)[0];
  const problemy = (predmet) => sql`
    SELECT druh, push, vyresen_at, jak_vyreseno, text FROM obchod_problemy WHERE predmet = ${predmet} ORDER BY id`;
  const otevrene = async (predmet) => (await problemy(predmet)).filter((p) => !p.vyresen_at);
  const pohybyObjednavky = (id) => sql`SELECT druh, mnozstvi FROM sklad_pohyby WHERE order_id = ${id} ORDER BY id`;
  const nastav = (id, zmena) => sql`UPDATE shop_orders SET ${sql(zmena)}, modified_at = NOW() WHERE id = ${id}`;

  async function eshop(rezim = 'ostry') {
    const [s] = await sql`INSERT INTO shops (slug, name) VALUES (${`sk-${r}-${++n}`}, ${`Sklad test ${r}`}) RETURNING id`;
    uklid.shops.push(s.id);
    await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od) VALUES (${s.id}, ${rezim}, now() - interval '1 day')`;
    return s.id;
  }

  /** Karta s vazbou SKU (× počet) a s počáteční zásobou z příjemky. */
  async function zbozi(shopId, naSklade = 0, { pocet = 1, nazev = 'Sada Aka' } = {}) {
    const [k] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`T${R}-${++n}`}, ${nazev}) RETURNING id`;
    uklid.karty.push(k.id);
    const sku = `SK-${R}-${n}`;
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id, pocet) VALUES (${shopId}, ${sku}, ${k.id}, ${pocet})`;
    if (naSklade) await naskladni(k.id, naSklade);
    return { k: k.id, sku };
  }

  async function naskladni(k, pocet, cena = null) {
    const d = await tx((t) => S.prijem(t, { radky: [{ kartaId: k, pocet, cena }] }));
    uklid.doklady.push(d.id);
    return d;
  }

  async function objednavka(shopId, polozky, { status = 'Přijata', platba = S.PLATBA_PREVODEM, paidAt = null, predMin = 0 } = {}) {
    const cislo = `${R}${++n}`;
    const id = `TEST-SK-${r}-${n}`;
    const [o] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price, paid_at, created_at)
      VALUES (${id}, ${shopId}, ${cislo}, ${status}, ${platba}, ${`sk-${r}@example.invalid`}, 1000, ${paidAt},
              now() - make_interval(mins => ${predMin}))
      RETURNING id, shop_id, created_at, order_number`;
    for (const [sku, quantity] of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, ${sku}, 'Zboží', ${quantity}, 1000)`;
    }
    return o;
  }

  async function vratka(orderId, kartaId, pocet, klic = null) {
    const d = await tx((t) => S.vratka(t, { orderId, polozky: [{ kartaId, pocet }], klic }));
    uklid.doklady.push(d.id);
    return d;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
  });

  after(async () => {
    if (!sql) return;
    const prefix = `TEST-SK-${r}-%`;
    await sql`DELETE FROM obchod_problemy WHERE order_id LIKE ${prefix} OR shop_id = ANY(${uklid.shops}) OR sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM accounting_invoices WHERE order_id LIKE ${prefix}`;
    await sql`DELETE FROM sklad_objednavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_orders WHERE id LIKE ${prefix}`;
    const doklady = (await sql`SELECT DISTINCT doklad_id FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty}) AND doklad_id IS NOT NULL`).map((x) => x.doklad_id);
    await sql`DELETE FROM sklad_inventury_radky WHERE sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${[...new Set([...doklady, ...uklid.doklady])]})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${uklid.karty})`;
    await sql.end();
  });

  test('storno uvolní kus čekající objednávce, návrat ze storna zůstane nekrytý (scénář poroty)', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 1);
    const X = await objednavka(E, [[sku, 1]], { predMin: 5 });
    await sleduj(X);
    assert.deepEqual(await stavy(X.id), [[1, 1, 'aktivni']]);

    const Y = await objednavka(E, [[sku, 1]]);
    await sleduj(Y);
    const [ry] = await rez(Y.id);
    assert.equal(ry.stav, 'chybi');
    const [py] = await otevrene(`rez:${ry.id}`);
    assert.equal(py.druh, 'nekryta-rezervace');
    assert.equal(py.push, true, 'ostrý režim posílá upozornění');
    assert.match(py.text, new RegExp(`Objednávka #${Y.order_number} nemá krytou položku Sada Aka \\(1 ks\\), kusy drží #${X.order_number}`));
    assert.deepEqual(await stav(k), { naSklade: 1, aktivni: 1, chybi: 1, dostupne: 0 });

    await nastav(X.id, { status: 'Stornována' });
    assert.equal((await srovnej(X.id)).cil, 'ZAVRIT');
    assert.deepEqual((await rez(X.id)).map((x) => [x.stav, x.uvolneno_duvod]), [['uvolnena', 'storno']]);
    assert.deepEqual(await stavy(Y.id), [[1, 1, 'aktivni']], 'uvolněný kus dostala čekající objednávka');
    const [vyresen] = await problemy(`rez:${ry.id}`);
    assert.ok(vyresen.vyresen_at);
    assert.equal(vyresen.jak_vyreseno, 'automaticky');

    await nastav(X.id, { status: 'Přijata' });
    await srovnej(X.id);
    const [rx] = await rez(X.id);
    assert.deepEqual([rx.kolo, rx.stav, rx.uvolneno_duvod], [1, 'chybi', null], 'uvolněný řádek se znovu otevřel');
    const [px] = await otevrene(`rez:${rx.id}`);
    assert.match(px.text, new RegExp(`kusy drží #${Y.order_number}`));
    assert.deepEqual(await stav(k), { naSklade: 1, aktivni: 1, chybi: 1, dostupne: 0 });
  });

  test('Vyřízena vydá jednou; storno po výdeji → vratka → návrat ze storna → nové kolo; kniha = regál', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 1);
    const X = await objednavka(E, [[sku, 1]], { predMin: 5 });
    await sleduj(X);
    await nastav(X.id, { status: S.STAV_VYRIZENA });
    await srovnej(X.id);
    await srovnej(X.id);
    const [r1] = await rez(X.id);
    assert.equal(r1.stav, 'vydana');
    const [vydej] = await sql`SELECT mnozstvi, idempotentni_klic FROM sklad_pohyby WHERE order_id = ${X.id}`;
    assert.deepEqual([vydej.mnozstvi, vydej.idempotentni_klic], [-1, `vydej:rez:${r1.id}`]);
    assert.equal((await pohybyObjednavky(X.id)).length, 1, 'opakované srovnání nevydá znovu');
    assert.equal((await stav(k)).naSklade, 0);

    await nastav(X.id, { status: 'Stornována' });
    await srovnej(X.id);
    const [storno] = await otevrene(`obj:${X.id}`);
    assert.equal(storno.druh, 'storno-po-vydeji');
    assert.equal(storno.push, true);

    const d = await vratka(X.id, k, 1);
    assert.match(d.cislo, /^VR\d{2}-\d{4,}$/);
    assert.equal((await rez(X.id))[0].vraceno, 1);
    assert.equal((await stav(k)).naSklade, 1);
    const [vyresen] = await problemy(`obj:${X.id}`);
    assert.equal(vyresen.jak_vyreseno, 'vratka');

    await nastav(X.id, { status: 'Přijata' });
    await srovnej(X.id);
    assert.deepEqual(await stavy(X.id), [[1, 1, 'vydana'], [2, 1, 'aktivni']], 'kolo 2 drží vrácený kus');

    const Y = await objednavka(E, [[sku, 1]]);
    await sleduj(Y);
    assert.deepEqual(await stavy(Y.id), [[1, 1, 'chybi']], 'poslední kus drží kolo 2 objednávky X');

    await nastav(X.id, { status: S.STAV_VYRIZENA });
    await srovnej(X.id);
    assert.deepEqual(await stavy(X.id), [[1, 1, 'vydana'], [2, 1, 'vydana']]);
    assert.deepEqual((await pohybyObjednavky(X.id)).map((p) => [p.druh, p.mnozstvi]), [['vydej', -1], ['vratka', 1], ['vydej', -1]]);
    assert.deepEqual(await stav(k), { naSklade: 0, aktivni: 0, chybi: 1, dostupne: 0 }, 'kniha: 1 − 1 + 1 − 1');
  });

  test('Stornována → vratka → rovnou Vyřízena: nové kolo se hned vydá', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 1);
    const X = await objednavka(E, [[sku, 1]]);
    await sleduj(X);
    await nastav(X.id, { status: S.STAV_VYRIZENA });
    await srovnej(X.id);
    await nastav(X.id, { status: S.STAV_STORNOVANA });
    await srovnej(X.id);
    await vratka(X.id, k, 1);
    await nastav(X.id, { status: S.STAV_VYRIZENA });
    await srovnej(X.id);
    assert.deepEqual(await stavy(X.id), [[1, 1, 'vydana'], [2, 1, 'vydana']]);
    assert.equal((await stav(k)).naSklade, 0);
  });

  test('částečná vratka u Vyřízena nové kolo nedělá; storno-po-vydeji se vyřeší až po vrácení všeho', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 2);
    const X = await objednavka(E, [[sku, 2]]);
    await sleduj(X);
    await nastav(X.id, { status: S.STAV_VYRIZENA });
    await srovnej(X.id);
    await vratka(X.id, k, 1);
    await srovnej(X.id);
    assert.deepEqual((await rez(X.id)).map((x) => [x.kolo, x.mnozstvi, x.vraceno, x.stav]), [[1, 2, 1, 'vydana']], 'odstoupení se znovu nevydává');
    assert.equal((await stav(k)).naSklade, 1);

    await nastav(X.id, { status: S.STAV_STORNOVANA });
    await srovnej(X.id);
    assert.match((await otevrene(`obj:${X.id}`))[0].text, /zboží už odešlo \(1 ks\)/);
    await assert.rejects(vratka(X.id, k, 2), (e) => e.kod === 'vratka-vic' && e.detail.lze === 1);
    const klic = `vratka-${r}-${n}`;
    const d = await vratka(X.id, k, 1, klic);
    assert.equal((await otevrene(`obj:${X.id}`)).length, 0);
    const znovu = await vratka(X.id, k, 1, klic);
    assert.deepEqual([znovu.id, znovu.opakovani], [d.id, true], 'stejný klíč vrátí tentýž doklad');
    assert.equal((await stav(k)).naSklade, 2);
  });

  test('smazaná objednávka uvolní jako storno a srovná se jednou', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 1);
    const X = await objednavka(E, [[sku, 1]]);
    await sleduj(X);
    await sql`DELETE FROM shop_orders WHERE id = ${X.id}`;
    assert.deepEqual(await srovnej(X.id).then((v) => [v.cil, v.prechod]), ['ZAVRIT', true]);
    assert.deepEqual((await rez(X.id)).map((x) => [x.stav, x.uvolneno_duvod]), [['uvolnena', 'smazana']]);
    assert.equal((await so(X.id)).videny_stav, S.STAV_SMAZANA);
    assert.equal((await srovnej(X.id)).prechod, false);
    assert.equal((await stav(k)).dostupne, 1);
  });

  test('návrat z Vyřízena zásobu nemění a dá informační problém', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 1);
    const X = await objednavka(E, [[sku, 1]]);
    await sleduj(X);
    await nastav(X.id, { status: S.STAV_VYRIZENA });
    await srovnej(X.id);
    await nastav(X.id, { status: 'Přijata' });
    await srovnej(X.id);
    assert.deepEqual(await stavy(X.id), [[1, 1, 'vydana']]);
    const [p] = await otevrene(`obj:${X.id}`);
    assert.deepEqual([p.druh, p.push], ['vracena-z-vyrizene', false]);
    assert.equal((await stav(k)).naSklade, 0);
  });

  test('Odesláno vydá hned a pozdější Vyřízena už nic nevydá', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 2);
    const X = await objednavka(E, [[sku, 2]], { platba: S.PLATBA_DOBIRKOU });
    await sleduj(X);
    assert.equal((await so(X.id)).drzet_do, null, 'dobírka nemá lhůtu');
    const v = await tx((t) => S.vydejObjednavky(t, X.id));
    assert.deepEqual(v, { vydano: 2, nekrytych: 0 });
    await nastav(X.id, { status: S.STAV_VYRIZENA });
    await srovnej(X.id);
    assert.deepEqual((await pohybyObjednavky(X.id)).map((p) => p.mnozstvi), [-2]);
    assert.equal((await stav(k)).naSklade, 0);
    await assert.rejects(tx((t) => S.vydejObjednavky(t, `TEST-SK-${r}-neni`)), (e) => e.kod === 'nesledovana');
  });

  test('karta: lhůta uvolní, další srovnání nic nemění, platba po lhůtě bez zboží dá problém, obnova vrátí', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 1);
    const X = await objednavka(E, [[sku, 1]], { platba: S.PLATBA_KARTOU, status: 'Čeká na platbu', predMin: 10 });
    await sleduj(X);
    const s0 = await so(X.id);
    assert.equal(s0.drzet_do.getTime(), new Date(X.created_at).getTime() + 120 * 60_000, 'výchozí lhůta 120 min od vzniku');
    assert.deepEqual(await stavy(X.id), [[1, 1, 'aktivni']]);

    await sql`UPDATE sklad_objednavky SET drzet_do = now() - interval '1 minute' WHERE order_id = ${X.id}`;
    assert.equal((await srovnej(X.id)).cil, 'LHUTA');
    assert.deepEqual((await rez(X.id)).map((x) => [x.stav, x.uvolneno_duvod]), [['uvolnena', 'lhuta']]);
    const s1 = await so(X.id);
    assert.deepEqual([s1.uvolneno_lhutou, s1.drzet_do], [true, null]);
    assert.equal((await srovnej(X.id)).cil, 'LHUTA_TRVA');

    const Y = await objednavka(E, [[sku, 1]]);
    await sleduj(Y);
    assert.deepEqual(await stavy(Y.id), [[1, 1, 'aktivni']], 'kus po lhůtě koupil další');

    await nastav(X.id, { status: 'Zaplaceno', paid_at: new Date() });
    assert.equal((await srovnej(X.id)).cil, 'DRZET');
    const [rx] = await rez(X.id);
    assert.equal(rx.stav, 'chybi');
    const [p] = await otevrene(`rez:${rx.id}`);
    assert.deepEqual([p.druh, p.push], ['zaplaceno-bez-zbozi', true]);
    const s2 = await so(X.id);
    assert.deepEqual([s2.uvolneno_lhutou, s2.drzet_do], [false, null]);

    // Obnova přes endpoint rezervace (obnovit) u jiné nezaplacené karty.
    const { k: k2, sku: sku2 } = await zbozi(E, 1);
    const Z = await objednavka(E, [[sku2, 1]], { platba: S.PLATBA_KARTOU, status: 'Přijata' });
    await sleduj(Z);
    await sql`UPDATE sklad_objednavky SET drzet_do = now() - interval '1 minute' WHERE order_id = ${Z.id}`;
    await srovnej(Z.id);
    assert.equal((await srovnej(Z.id)).cil, 'LHUTA_TRVA', 'ruční Přijata u nezaplacené karty lhůtu nezruší');
    await sql`UPDATE sklad_objednavky SET drzet_do = now() + interval '30 minutes' WHERE order_id = ${Z.id}`;
    assert.equal((await srovnej(Z.id, { obnovit: true })).cil, 'DRZET');
    assert.deepEqual(await stavy(Z.id), [[1, 1, 'aktivni']]);
    assert.equal((await so(Z.id)).uvolneno_lhutou, false);
    assert.equal((await stav(k2)).dostupne, 0);
    assert.equal((await stav(k)).chybi, 1);
  });

  test('převod: po lhůtě uvolní, zaplacená zálohovka obnoví; nový převod drží 7 dní', async () => {
    const E = await eshop();
    const { sku } = await zbozi(E, 2);
    const X = await objednavka(E, [[sku, 1]], { predMin: 8 * 24 * 60 });
    assert.equal((await sleduj(X)).cil, 'LHUTA');
    assert.deepEqual(await stavy(X.id), [], 'po lhůtě nic nedrží');
    assert.equal((await so(X.id)).uvolneno_lhutou, true);

    await sql`
      INSERT INTO accounting_invoices (id, type, status, order_id, shop_id)
      VALUES (${`${X.id}-ZF`}, 'proforma', 'Zaplacena', ${X.id}, ${E})`;
    assert.equal((await srovnej(X.id)).cil, 'DRZET');
    assert.deepEqual(await stavy(X.id), [[1, 1, 'aktivni']]);
    assert.equal((await so(X.id)).drzet_do, null);

    const Y = await objednavka(E, [[sku, 1]]);
    await sleduj(Y);
    assert.equal((await so(Y.id)).drzet_do.getTime(), new Date(Y.created_at).getTime() + 7 * 86_400_000);
  });

  test('priority: o kus přijde nejdřív nezaplacený převod, příjem dostane nejdřív zaplacený', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 2);
    const A = await objednavka(E, [[sku, 1]], { predMin: 3 });
    const B = await objednavka(E, [[sku, 1]], { platba: S.PLATBA_KARTOU, paidAt: new Date(), status: 'Zaplaceno', predMin: 2 });
    const C = await objednavka(E, [[sku, 1]], { platba: S.PLATBA_KARTOU, paidAt: new Date(), status: 'Zaplaceno', predMin: 1 });
    for (const o of [A, B, C]) await sleduj(o);
    assert.deepEqual([...(await stavy(A.id)), ...(await stavy(B.id)), ...(await stavy(C.id))].map((x) => x[2]), ['aktivni', 'aktivni', 'chybi']);

    const op = await tx((t) => S.oprava(t, { kartaId: k, mnozstvi: -1, poznamka: 'Rozbitý kus' }));
    uklid.doklady.push(op.id);
    assert.match(op.cislo, /^OP\d{2}-/);
    assert.deepEqual([(await stavy(A.id))[0][2], (await stavy(B.id))[0][2]], ['chybi', 'aktivni'], 'nezaplacený převod přišel o kus');

    await naskladni(k, 1);
    assert.deepEqual([(await stavy(A.id))[0][2], (await stavy(C.id))[0][2]], ['chybi', 'aktivni'], 'příjem dostal zaplacený');
    const [rc] = await rez(C.id);
    assert.equal((await otevrene(`rez:${rc.id}`)).length, 0, 'problém zaplaceného se vyřešil');
    const [ra] = await rez(A.id);
    assert.equal((await otevrene(`rez:${ra.id}`))[0].druh, 'nekryta-rezervace');
    assert.deepEqual(await stav(k), { naSklade: 2, aktivni: 2, chybi: 1, dostupne: 0 });
    await assert.rejects(tx((t) => S.oprava(t, { kartaId: k, mnozstvi: 1, poznamka: '  ' })), (e) => e.kod === 'duvod');
  });

  test('first-fit: malá objednávka neuvízne za velkou', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 2);
    const velka = await objednavka(E, [[sku, 3]], { predMin: 2 });
    const mala = await objednavka(E, [[sku, 1]]);
    await sleduj(velka);
    await sleduj(mala);
    assert.deepEqual(await stavy(velka.id), [[1, 3, 'chybi']]);
    assert.deepEqual(await stavy(mala.id), [[1, 1, 'aktivni']]);
    assert.equal((await stav(k)).aktivni, 1);
  });

  test('příjem: rozpočet vedlejších nákladů, cena se 4 místy, poslední cena, opakování se stejným klíčem', async () => {
    const E = await eshop();
    const a = await zbozi(E);
    const b = await zbozi(E);
    const c = await zbozi(E);
    const klic = `prijem-${r}-${n}`;
    const d = await tx((t) => S.prijem(t, {
      radky: [{ kartaId: a.k, pocet: 1, cena: 100 }, { kartaId: b.k, pocet: 1, cena: 200 }, { kartaId: c.k, pocet: 3, cena: 100 }],
      vedlejsiNaklady: 100, dodavatel: 'Test dodavatel', klic,
    }));
    uklid.doklady.push(d.id);
    assert.match(d.cislo, /^PR\d{2}-\d{4,}$/);
    assert.deepEqual(d.podilyKc, [16.67, 33.33, 50]);
    assert.equal(d.podilyKc.reduce((x, y) => x + y, 0).toFixed(2), '100.00');
    assert.deepEqual(d.ceny, [116.67, 233.33, 116.6667]);
    assert.equal(await S.posledniNakupniCena(sql, c.k), 116.6667);
    const [doklad] = await sql`SELECT druh, dodavatel, vedlejsi_naklady FROM sklad_doklady WHERE id = ${d.id}`;
    assert.deepEqual([doklad.druh, doklad.dodavatel, Number(doklad.vedlejsi_naklady)], ['prijem', 'Test dodavatel', 100]);

    const znovu = await tx((t) => S.prijem(t, { radky: [{ kartaId: a.k, pocet: 1, cena: 100 }], klic }));
    assert.deepEqual([znovu.id, znovu.opakovani], [d.id, true]);
    assert.equal((await stav(a.k)).naSklade, 1, 'opakování nic nepřidalo');

    await naskladni(a.k, 2, 90);
    assert.equal(await S.posledniNakupniCena(sql, a.k), 90);
    await assert.rejects(tx((t) => S.prijem(t, { radky: [{ kartaId: a.k, pocet: 1, cena: null }], vedlejsiNaklady: 10 })), (e) => e.kod === 'vedlejsi-bez-cen');
    await assert.rejects(tx((t) => S.prijem(t, { radky: [{ kartaId: 2_000_000_000, pocet: 1 }] })), (e) => e.kod === 'karta');
    await assert.rejects(tx((t) => S.prijem(t, { radky: [{ kartaId: a.k, pocet: 0 }] })), (e) => e.kod === 'pocet');
  });

  test('inventura: zaškrtnutý balík se vydá, rozdíl bez dvojího odečtu; změna mezi náhledem a zaúčtováním odmítne', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 3);
    const X = await objednavka(E, [[sku, 1]]);
    await sleduj(X);
    const [rx] = await rez(X.id);
    const z1 = (await S.znackyKaret(sql, [k])).get(k);

    const Y = await objednavka(E, [[sku, 1]]);
    await sleduj(Y);
    await assert.rejects(
      tx((t) => S.inventura(t, { radky: [{ kartaId: k, napocitano: 2, znacka: z1, odeslane: [rx.id] }] })),
      (e) => e.kod === 'inventura-zmena' && e.detail.karty[0] === k,
    );
    assert.equal((await rez(X.id))[0].stav, 'aktivni', 'odmítnutá inventura nic nevydala');

    const z2 = (await S.znackyKaret(sql, [k])).get(k);
    assert.notEqual(z2, z1);
    const d = await tx((t) => S.inventura(t, { radky: [{ kartaId: k, napocitano: 2, znacka: z2, odeslane: [rx.id] }] }));
    uklid.doklady.push(d.id);
    assert.match(d.cislo, /^IV\d{2}-/);
    assert.deepEqual(d.rozdily, [{ kartaId: k, rozdil: 0, vydano: 1 }], 'napočítané 2 = 3 − 1 odeslaný');
    const [radek] = await sql`SELECT na_sklade_pred, vydano_odeslane, napocitano FROM sklad_inventury_radky WHERE doklad_id = ${d.id}`;
    assert.deepEqual(radek, { na_sklade_pred: 3, vydano_odeslane: 1, napocitano: 2 });
    assert.equal((await rez(X.id))[0].stav, 'vydana');

    await nastav(X.id, { status: S.STAV_VYRIZENA });
    await srovnej(X.id);
    assert.equal((await pohybyObjednavky(X.id)).length, 1, 'Vyřízena po inventuře už nevydá');
    assert.deepEqual(await stav(k), { naSklade: 2, aktivni: 1, chybi: 0, dostupne: 1 });
  });

  test('inventura pod rezervace: nekrytá je nezaplacená objednávka a jde push', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 2);
    const A = await objednavka(E, [[sku, 1]], { predMin: 2 });
    const B = await objednavka(E, [[sku, 1]], { platba: S.PLATBA_DOBIRKOU, predMin: 1 });
    await sleduj(A);
    await sleduj(B);
    const z = (await S.znackyKaret(sql, [k])).get(k);
    const d = await tx((t) => S.inventura(t, { radky: [{ kartaId: k, napocitano: 1, znacka: z }] }));
    uklid.doklady.push(d.id);
    assert.deepEqual(d.rozdily, [{ kartaId: k, rozdil: -1, vydano: 0 }]);
    assert.deepEqual([(await stavy(A.id))[0][2], (await stavy(B.id))[0][2]], ['chybi', 'aktivni'], 'dobírka má přednost před převodem');
    const [ra] = await rez(A.id);
    assert.equal((await otevrene(`rez:${ra.id}`))[0].push, true);
  });

  test('záporný stav dá problém a příjem ho vyřeší', async () => {
    const E = await eshop();
    const { k } = await zbozi(E);
    const op = await tx((t) => S.oprava(t, { kartaId: k, mnozstvi: -2, poznamka: 'Překlep v příjmu' }));
    uklid.doklady.push(op.id);
    const [p] = await otevrene(`karta:${k}`);
    assert.deepEqual([p.druh, p.push], ['zaporny-stav', true]);
    assert.match(p.text, /\(-2 ks\)/);
    await naskladni(k, 2);
    assert.equal((await otevrene(`karta:${k}`)).length, 0);
  });

  test('neznámé SKU dá problém, pomocné řádky se přeskočí, multipack počítá kusy', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 5, { pocet: 2 });
    assert.equal((await S.dostupnostSku(sql, E)).get(sku), 2, '⌊5 / 2⌋');
    const X = await objednavka(E, [[sku, 1], [`NEZNAMY-${R}`, 1], ['DOPRAVA', 1], ['dobirka', 1]]);
    await sleduj(X);
    assert.deepEqual([...await sql`SELECT sklad_polozka_id, pocet FROM sklad_potreby WHERE order_id = ${X.id}`], [{ sklad_polozka_id: k, pocet: 2 }]);
    assert.deepEqual(await stavy(X.id), [[1, 2, 'aktivni']]);
    const [p] = await otevrene(`sku:${E}:NEZNAMY-${R}`);
    assert.deepEqual([p.druh, p.push], ['neznamy-sku', true]);
    assert.equal((await S.dostupnostSku(sql, E, [sku])).get(sku), 1);
  });

  test('souběh: režim souběh upozornění neposílá', async () => {
    const E = await eshop('soubeh');
    const { sku } = await zbozi(E, 0);
    const X = await objednavka(E, [[sku, 1]]);
    await sleduj(X);
    const [rx] = await rez(X.id);
    assert.equal((await otevrene(`rez:${rx.id}`))[0].push, false);
  });

  test('deset souběžných objednávek posledního kusu: kus má právě jedna', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 1);
    const objednavky = [];
    for (let i = 0; i < 10; i++) objednavky.push(await objednavka(E, [[sku, 1]]));
    await Promise.all(objednavky.map((o) => sleduj(o)));
    const radky = await sql`SELECT stav FROM sklad_rezervace WHERE sklad_polozka_id = ${k}`;
    assert.equal(radky.filter((x) => x.stav === 'aktivni').length, 1);
    assert.equal(radky.filter((x) => x.stav === 'chybi').length, 9);
    assert.deepEqual(await stav(k), { naSklade: 1, aktivni: 1, chybi: 9, dostupne: 0 });
  });

  test('příjem a srovnání téže karty souběžně neuváznou', async () => {
    const E = await eshop();
    const { k, sku } = await zbozi(E, 0);
    const objednavky = [];
    for (let i = 0; i < 6; i++) objednavky.push(await objednavka(E, [[sku, 1]]));
    await Promise.all(objednavky.map((o) => sleduj(o)));
    await Promise.all([
      ...objednavky.map((o) => srovnej(o.id)),
      naskladni(k, 2), naskladni(k, 2), naskladni(k, 1),
    ]);
    assert.deepEqual(await stav(k), { naSklade: 5, aktivni: 5, chybi: 1, dostupne: 0 });
  });

  test('overKryti: porušené krytí transakci vrátí', async () => {
    const E = await eshop();
    const { k } = await zbozi(E, 0);
    const id = `TEST-SK-${r}-kryti`;
    await assert.rejects(tx(async (t) => {
      await t`INSERT INTO sklad_objednavky (order_id, shop_id, zdroj, objednavka_at) VALUES (${id}, ${E}, 'dorovnani', now())`;
      await t`INSERT INTO sklad_rezervace (order_id, sklad_polozka_id, mnozstvi, stav) VALUES (${id}, ${k}, 1, 'aktivni')`;
      await S.overKryti(t, [k]);
    }), (e) => e instanceof S.ChybaSkladu && e.kod === 'kryti');
    assert.equal((await sql`SELECT 1 FROM sklad_objednavky WHERE order_id = ${id}`).length, 0);
  });
});
