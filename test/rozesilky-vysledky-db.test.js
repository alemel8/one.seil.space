// Výsledky rozesílek (src/rozesilky-vysledky.js): která objednávka patří
// ke které rozesílce. Potřebuje databázi, server ne:
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/rozesilky-vysledky-db.test.js
//
// Vše jede v transakci, která se na konci vrátí.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { volbyDb, vTransakci, novyEshop } from './pomocnici/migrace-obchod.js';
import { OKNO_DNI, rozesilkaObjednavky, vysledekRozesilky, vysledkyRozesilek } from '../src/rozesilky-vysledky.js';

const den = (n, h = 12) => new Date(Date.UTC(2026, 11, n, h));

test('proklik má přednost, příjemci se počítá poslední e-mail v okně, storno ne', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `vys${Date.now()}`;
    const shop = await novyEshop(tx, `${r}a`);
    const cizi = await novyEshop(tx, `${r}b`);
    let n = 0;
    const rozesilka = async (shopId, prijemci) => {
      const [x] = await tx`INSERT INTO rozesilky (shop_id, segment, predmet, stav) VALUES (${shopId}, 'vsichni', ${`P${++n}`}, 'odeslana') RETURNING id, public_id`;
      for (const [email, odeslano, stav = 'odeslano'] of prijemci) {
        await tx`INSERT INTO rozesilky_prijemci (rozesilka_id, email, stav, odeslano_at) VALUES (${x.id}, ${email}, ${stav}, ${odeslano})`;
      }
      return x;
    };
    const objednavka = async (email, kdy, { castka = 100, status = 'Přijata', znacka = '', shopId = shop } = {}) => {
      const id = `${r}-${++n}`;
      await tx`INSERT INTO shop_orders (id, shop_id, order_number, status, email, total_price, created_at, utm_content_last)
               VALUES (${id}, ${shopId}, ${id}, ${status}, ${email}, ${castka}, ${kdy}, ${znacka})`;
      return id;
    };
    const prvni = await rozesilka(shop, [['jana@x.cz', den(1)], ['eva@x.cz', den(1)], ['chyba@x.cz', null, 'chyba']]);
    const druha = await rozesilka(shop, [['jana@x.cz', den(5)]]);
    const jinde = await rozesilka(cizi, [['petr@x.cz', den(5)]]);

    await objednavka(' Jana@X.cz ', den(3), { castka: 110.5 });                                   // první
    const posledni = await objednavka('jana@x.cz', den(6), { castka: 200 });                      // druhá, je novější
    const proklik = await objednavka('jana@x.cz', den(7), { castka: 300, znacka: `rozesilka-${prvni.public_id}` });
    await objednavka('nekdo@x.cz', den(8), { castka: 400, znacka: `rozesilka-${prvni.public_id}` }); // přeposlaný e-mail
    await objednavka('eva@x.cz', den(1, 11));                                                     // před odesláním
    await objednavka('eva@x.cz', den(1 + OKNO_DNI, 13));                                          // po okně
    const storno = await objednavka('eva@x.cz', den(2), { status: 'Stornována' });
    await objednavka('eva@x.cz', den(2), { status: 'Platba se nezdařila' });
    await objednavka('chyba@x.cz', den(2));                                                       // neodešlo
    const nic = await objednavka('petr@x.cz', den(6), { znacka: `test-rozesilka-${prvni.public_id}` }); // cizí e-shop a test
    await objednavka('x@x.cz', den(6), { shopId: cizi, znacka: `rozesilka-${prvni.public_id}` }); // značka jiného e-shopu

    const mapa = await vysledkyRozesilek(tx, shop);
    assert.deepEqual(mapa.get(prvni.id), { objednavek: 3, trzby: 810.5, proklik: 2, trzbyProklik: 700, prijemce: 1, trzbyPrijemce: 110.5 });
    assert.deepEqual(mapa.get(druha.id), { objednavek: 1, trzby: 200, proklik: 0, trzbyProklik: 0, prijemce: 1, trzbyPrijemce: 200 });
    assert.equal(mapa.size, 2);
    assert.equal((await vysledkyRozesilek(tx, cizi)).size, 0);

    const detail = await vysledekRozesilky(tx, { id: prvni.id, shopId: shop });
    assert.deepEqual(detail.souhrn, mapa.get(prvni.id));
    assert.deepEqual(detail.objednavky.map((o) => o.zpusob), ['proklik', 'proklik', 'prijemce']);
    assert.equal((await vysledekRozesilky(tx, { id: jinde.id, shopId: cizi })).souhrn.objednavek, 0);

    assert.deepEqual(await rozesilkaObjednavky(tx, proklik), { public_id: prvni.public_id, predmet: 'P1', zpusob: 'proklik' });
    assert.equal((await rozesilkaObjednavky(tx, posledni)).public_id, druha.public_id);
    assert.equal((await rozesilkaObjednavky(tx, storno)).public_id, prvni.public_id);
    assert.equal(await rozesilkaObjednavky(tx, nic), null);
  });
});
