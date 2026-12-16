// Stav skladu po přepnutí stavu objednávky (stavSkladuPoZmene, src/expedice.js)
// nad databází v transakci, která se na konci vrátí: táž podmínka jako
// sloupec Sklad, jen s jiným stavem objednávky. Podle výsledku okno změny
// stavu na detailu řekne, jestli objednávka do skladu půjde (src/stav-objednavky.js).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/stav-skladu-po-zmene-db.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { objednavkySeStavemSkladu, stavSkladuPoZmene } from '../src/expedice.js';
import { vTransakci, volbyDb } from './pomocnici/migrace-obchod.js';

const STAVY = ['Přijata', 'Vyřízena', 'Stornována'];

test('stav skladu po přepnutí: se skladem i bez něj, zadržená, odeslaná, cizí a neexistující objednávka', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const r = `ssz${Date.now()}`;
    // Neaktivní e-shopy bez dnů expedice: automat běžícího serveru je nepošle
    // (transakce se stejně vrátí a ven nic nevidí).
    const eshop = async (klic, sklad) => (await tx`
      INSERT INTO shops (slug, name, url, active, warehouse_email, warehouse_dispatch_since, warehouse_dispatch_days)
      VALUES (${`${r}-${klic}`}, ${`Shop ${r} ${klic}`}, '', FALSE, ${sklad}, '2026-12-01', '{}')
      RETURNING *`)[0];
    const sklad = await eshop('sklad', 'sklad@example.invalid');
    const bez = await eshop('bez', '');

    let n = 0;
    const objednavka = async (shop, prepis = {}) => {
      const o = {
        status: 'Přijata', payment_method: 'Platba kartou', paid_at: null, warehouse_sent_at: null,
        warehouse_hold_reason: '', zaloha: null, ...prepis,
      };
      const id = `${r}-${++n}`;
      await tx`
        INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price,
                                 paid_at, warehouse_sent_at, warehouse_hold_reason)
        VALUES (${id}, ${shop.id}, ${id}, ${o.status}, ${o.payment_method}, 'e@example.invalid', 321,
                ${o.paid_at}, ${o.warehouse_sent_at}, ${o.warehouse_hold_reason})`;
      await tx`INSERT INTO shop_order_items (order_id, sku, name, quantity, price)
               VALUES (${id}, 'SS-1', 'Zboží', 1, 242), (${id}, 'DOPRAVA', 'Doprava', 1, 79)`;
      if (o.zaloha) {
        await tx`INSERT INTO accounting_invoices (id, type, number, order_id, shop_id, status, total_amount, currency)
                 VALUES (${`${id}-z`}, 'proforma', ${`Z${id}`}, ${id}, ${shop.id}, ${o.zaloha}, 321, 'CZK')`;
      }
      return id;
    };
    const po = (shop, id) => stavSkladuPoZmene(tx, shop, id, STAVY);
    const dnes = async (shop, id) => (await tx`
      SELECT sklad_stav FROM (${objednavkySeStavemSkladu(tx, shop, tx`WHERE o.id = ${id}`)}) x`)[0].sklad_stav;

    // E-shop se skladem.
    const zaplacena = await objednavka(sklad, { status: 'Zaplaceno', paid_at: new Date() });
    assert.equal(await dnes(sklad, zaplacena), 'ceka');
    assert.deepEqual(await po(sklad, zaplacena), { Přijata: 'neplati', Vyřízena: 'ceka', Stornována: 'neplati' },
      'karta se pro expedici počítá jen se stavem Zaplaceno nebo Vyřízena');
    assert.deepEqual(await po(sklad, await objednavka(sklad)), { Přijata: 'neplati', Vyřízena: 'ceka', Stornována: 'neplati' },
      'nezaplacená karta: Vyřízená jde do skladu');
    assert.deepEqual(await po(sklad, await objednavka(sklad, { status: 'Zaplaceno', warehouse_hold_reason: 'balik-nepodan' })),
      { Přijata: 'neplati', Vyřízena: 'blokovano', Stornována: 'neplati' }, 'důvod zadržení zůstává');
    assert.deepEqual(await po(sklad, await objednavka(sklad, { status: 'Zaplaceno', paid_at: new Date(), warehouse_sent_at: new Date() })),
      { Přijata: 'odeslano', Vyřízena: 'odeslano', Stornována: 'odeslano' }, 'odeslanou žádný stav nevrátí');
    assert.deepEqual(await po(sklad, await objednavka(sklad, { payment_method: 'Bankovní převod', zaloha: 'Zaplacena' })),
      { Přijata: 'ceka', Vyřízena: 'ceka', Stornována: 'neplati' }, 'zaplacený převod');
    assert.deepEqual(await po(sklad, await objednavka(sklad, { payment_method: 'Bankovní převod', zaloha: 'Nezaplacena' })),
      { Přijata: 'neplati', Vyřízena: 'neplati', Stornována: 'neplati' }, 'nezaplacený převod nepustí ani Vyřízená');
    assert.deepEqual(await po(sklad, await objednavka(sklad, { payment_method: 'Dobírka' })),
      { Přijata: 'ceka', Vyřízena: 'ceka', Stornována: 'neplati' }, 'dobírka se počítá jako zaplacená');

    // Jen výpočet: objednávka zůstane, jak byla.
    assert.equal(await dnes(sklad, zaplacena), 'ceka');
    assert.equal((await tx`SELECT status FROM shop_orders WHERE id = ${zaplacena}`)[0].status, 'Zaplaceno');

    // E-shop bez skladu (Dílna): Vyřízená je vyřízená, zaplacená k objednání u dodavatele.
    assert.deepEqual(await po(bez, await objednavka(bez, { status: 'Zaplaceno', paid_at: new Date() })),
      { Přijata: 'neplati', Vyřízena: 'vyrizeno', Stornována: 'neplati' });
    assert.deepEqual(await po(bez, await objednavka(bez, { payment_method: 'Dobírka' })),
      { Přijata: 'k_objednani', Vyřízena: 'vyrizeno', Stornována: 'neplati' });

    // Objednávka jiného e-shopu ani neexistující nic nevrátí.
    assert.deepEqual(await po(bez, zaplacena), {});
    assert.deepEqual(await po(sklad, `${r}-neni`), {});
  });
});
