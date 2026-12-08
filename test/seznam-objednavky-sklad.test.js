// Sloupec Sklad v seznamu objednávek bez serveru a databáze (pomocník
// test/pomocnici/render.js). Zakázka z nabídky jen s prací a dopravou
// (bez_zbozi z bezZboziSql v src/expedice.js) do skladu nejde, protože sklad
// nemá co balit: seznam u ní nesmí psát „Nezaplaceno“, ať je zaplacená, nebo ne.
//
//   node --test test/seznam-objednavky-sklad.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vykresliStranku } from './pomocnici/render.js';
import { strankovani } from '../src/strankovani.js';

const ESHOP = {
  id: 7, slug: 'dilna-test', name: 'Dílna test', active: true, barva: '#7a5', iniciala: 'D', logo: null,
  warehouse_dispatch_since: '2026-01-01', warehouse_email: '', kadence: { pristi: 'st 19:00' },
};

const objednavka = (prepis) => ({
  id: 'ord-1', shop_id: ESHOP.id, order_number: '26990001', first_name: 'Jana', last_name: 'Zákaznice',
  email: 'jana@example.invalid', total_price: 2589, payment_method: 'Bankovní převod', status: 'Přijata',
  created_at: new Date('2026-12-08T09:00:00Z'), tracking_number: '', warehouse_sent_at: null,
  warehouse_hold_reason: '', sklad_stav: 'neplati', bez_zbozi: false, ...prepis,
});

function vykresli(orders) {
  return vykresliStranku('toneracek/orders', {
    orders, total: orders.length, shop: null, eshopy: [ESHOP], nadpis: 'Přijaté objednávky',
    eshopPodleId: { [ESHOP.id]: ESHOP },
    souhrny: { celkem: { celkem: orders.length, dnes: 0, ceka: 0, blokovano: 0 }, [ESHOP.id]: { celkem: orders.length, dnes: 0, ceka: 0, blokovano: 0 } },
    eshopQs: '', strany: strankovani({ cesta: '/ucetnictvi/objednavky', celkem: orders.length }),
    q: '', statusFilter: '', skladFilter: '', statusCounts: [], ORDER_STATUSES: [], skladCounts: {},
    duvody: {}, expedice: [], preskoceno: 0, error: null, normalizujCisloZasilky: (v) => v || '',
    kadence: null, aktualniAdresa: '/ucetnictvi/objednavky',
  });
}

/** Text tooltipu sloupce Sklad (title= u ikony nebo pomlčky) pro jedinou objednávku. */
async function popisSkladu(prepis) {
  const html = await vykresli([objednavka(prepis)]);
  const radek = html.match(/<tr data-href="\/ucetnictvi\/objednavky\/ord-1"[\s\S]*?<\/tr>/);
  assert.ok(radek, 'řádek objednávky je v tabulce');
  const bunky = [...radek[0].matchAll(/title="([^"]*)"/g)].map((m) => m[1]);
  return bunky.at(-1);
}

test('zakázka bez zboží: místo „Nezaplaceno“ vysvětlí, proč do skladu nejde, a co udělat', async () => {
  const popis = await popisSkladu({ bez_zbozi: true });
  assert.equal(popis, 'Bez zboží (jen práce nebo doprava) – do skladu nejde, Vyřízenou ji označte ručně');
});

test('vyřízená zakázka bez zboží už nevyzývá k označení Vyřízenou', async () => {
  const popis = await popisSkladu({ bez_zbozi: true, status: 'Vyřízena' });
  assert.equal(popis, 'Bez zboží (jen práce nebo doprava) – do skladu nejde');
});

test('nezaplacená objednávka se zbožím píše dál „Nezaplaceno“', async () => {
  assert.equal(await popisSkladu({}), 'Nezaplaceno – do skladu nejde');
});

test('stornovaná zakázka bez zboží je hlavně stornovaná', async () => {
  assert.equal(await popisSkladu({ bez_zbozi: true, status: 'Stornována' }), 'Stornováno – do skladu nejde');
});
