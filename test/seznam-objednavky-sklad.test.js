// Sloupec Sklad v seznamu objednávek bez serveru a databáze (pomocník
// test/pomocnici/render.js). Zakázka z nabídky jen s prací a dopravou
// (bez_zbozi z bezZboziSql v src/expedice.js) do skladu nejde, protože sklad
// nemá co balit: seznam u ní nesmí psát „Nezaplaceno“, ať je zaplacená, nebo ne.
// E-shop bez skladu (rozhodnutí 16. 12. 2026, src/stav-skladu.js) má stavy
// K objednání, Objednáno do skladu, Připraveno k odeslání a Vyřízeno: ikona,
// tooltip, čipy, volby filtru a značky dlaždic.
//
//   node --test test/seznam-objednavky-sklad.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vykresliStranku } from './pomocnici/render.js';
import { strankovani } from '../src/strankovani.js';
import * as stavSkladu from '../src/stav-skladu.js';

const ESHOP = {
  id: 7, slug: 'dilna-test', name: 'Dílna test', active: true, barva: '#7a5', iniciala: 'D', logo: null,
  warehouse_dispatch_since: '2026-01-01', warehouse_email: '', kadence: { pristi: 'st 19:00' },
};

const objednavka = (prepis) => ({
  id: 'ord-1', shop_id: ESHOP.id, order_number: '26990001', first_name: 'Jana', last_name: 'Zákaznice',
  email: 'jana@example.invalid', total_price: 2589, payment_method: 'Bankovní převod', status: 'Přijata', stav_prehledu: 'Čeká na platbu',
  created_at: new Date('2026-12-08T09:00:00Z'), tracking_number: '', warehouse_sent_at: null,
  warehouse_hold_reason: '', sklad_stav: 'neplati', bez_zbozi: false, ...prepis,
});

function vykresli(orders, { skladCounts = {}, souhrn = {}, skladFilter = '', eshopy = [ESHOP], shop = null } = {}) {
  const zaklad = { celkem: orders.length, dnes: 0, ceka: 0, blokovano: 0 };
  return vykresliStranku('toneracek/orders', {
    orders, total: orders.length, shop, eshopy, nadpis: 'Přijaté objednávky',
    eshopPodleId: Object.fromEntries(eshopy.map((e) => [e.id, e])),
    souhrny: { celkem: { ...zaklad, ...souhrn }, ...Object.fromEntries(eshopy.map((e) => [e.id, { ...zaklad, ...souhrn }])) },
    eshopQs: '', strany: strankovani({ cesta: '/ucetnictvi/objednavky', celkem: orders.length }),
    q: '', statusFilter: '', skladFilter, statusCounts: [], stavyFiltru: [], skladCounts, stavSkladu,
    duvody: {}, expedice: [], preskoceno: 0, error: null, normalizujCisloZasilky: (v) => v || '',
    kadence: shop ? { popis: 'st a ne 19:00', pristi: null } : null, aktualniAdresa: '/ucetnictvi/objednavky',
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

// ── E-shop bez skladu a objednávky u dodavatele (src/stav-skladu.js) ──

/** Buňka Sklad řádku ord-1: { popis, barva, ikona } (ikona = má <svg>). */
async function bunkaSkladu(prepis) {
  const html = await vykresli([objednavka(prepis)]);
  const radek = html.match(/<tr data-href="\/ucetnictvi\/objednavky\/ord-1"[\s\S]*?<\/tr>/)[0];
  const span = [...radek.matchAll(/<span title="([^"]*)"(?: aria-label="[^"]*")? style="([^"]*)">([\s\S]*?)<\/span>/g)].at(-1);
  assert.ok(span, 'buňka Sklad má ikonu nebo pomlčku s tooltipem');
  return { popis: span[1], styl: span[2], ikona: span[3].includes('<svg'), radek };
}

test('stavy e-shopu bez skladu mají v seznamu vlastní ikonu, barvu a tooltip', async () => {
  const cekane = {
    k_objednani: ['Zaplaceno – zboží je potřeba objednat u dodavatele', 'var(--ton-varovani-text)'],
    objednano: ['Objednáno do skladu – čeká na zboží od dodavatele', 'var(--ton-info-text)'],
    naskladneno: ['Zboží od dodavatele dorazilo – připraveno k odeslání zákazníkovi', 'var(--ton-ok-text)'],
    vyrizeno: ['Vyřízeno', 'var(--ton-neutral-text)'],
  };
  for (const [stav, [popis, barva]] of Object.entries(cekane)) {
    const b = await bunkaSkladu({ sklad_stav: stav });
    assert.equal(b.popis, popis, `tooltip stavu ${stav}`);
    assert.ok(b.styl.includes(`color:${barva}`), `barva stavu ${stav}: ${b.styl}`);
    assert.ok(b.ikona, `stav ${stav} má ikonu`);
    assert.match(b.radek, /data-sklad=""/, `stav ${stav} do skladu poslat nejde (hromadné odeslání ho nepočítá)`);
  }
});

test('do skladu jde zaškrtnout jen Čeká na sklad a Nešlo do skladu', async () => {
  for (const stav of ['ceka', 'blokovano']) {
    const b = await bunkaSkladu({ sklad_stav: stav, warehouse_hold_reason: stav === 'blokovano' ? 'bez-vydejniho-mista' : '' });
    assert.match(b.radek, /data-sklad="1"/, `stav ${stav} jde poslat do skladu`);
  }
  for (const stav of ['odeslano', 'neplati', 'k_objednani', 'objednano', 'naskladneno', 'vyrizeno']) {
    const b = await bunkaSkladu({ sklad_stav: stav, warehouse_sent_at: stav === 'odeslano' ? new Date('2026-12-09T05:00:00Z') : null });
    assert.match(b.radek, /data-sklad=""/, `stav ${stav} do skladu nejde`);
  }
});

test('čipy nad seznamem: nové stavy skladu v pořadí, s tónem a odkazem na filtr', async () => {
  const html = await vykresli([objednavka({})], {
    skladCounts: { k_objednani: 2, objednano: 1, naskladneno: 3, ceka: 4, blokovano: 1, odeslano: 9, neplati: 5, vyrizeno: 7 },
  });
  const cipy = [...html.matchAll(/<a href="([^"]*)" class="badge-([a-z]+)" data-cip-skladu="([a-z_]+)"[\s\S]*?<strong>([^<]*)<\/strong>\s*([^<]*?)\s*<\/a>/g)]
    .map((m) => ({ href: m[1], ton: m[2], stav: m[3], n: m[4], text: m[5] }));
  assert.deepEqual(cipy.map((c) => [c.stav, c.ton, `${c.n} ${c.text}`]), [
    ['k_objednani', 'varovani', '2 k objednání'],
    ['objednano', 'info', '1 objednáno do skladu'],
    ['naskladneno', 'ok', '3 připraveno k odeslání'],
    ['ceka', 'varovani', '4 čeká na sklad'],
    ['blokovano', 'chyba', '1 nešlo do skladu'],
  ], 'odeslané, nezaplacené ani vyřízené čip nemají');
  for (const c of cipy) assert.ok(c.href.includes(`sklad=${c.stav}`), `čip ${c.stav} vede na filtr: ${c.href}`);
});

test('zvolený čip stavu skladu se pozná (aria-current)', async () => {
  const html = await vykresli([objednavka({})], { skladCounts: { objednano: 2, ceka: 1 }, skladFilter: 'objednano' });
  assert.match(html, /data-cip-skladu="objednano"\s*aria-current="true"/);
  assert.doesNotMatch(html, /data-cip-skladu="ceka"\s*aria-current/);
});

test('výběr Sklad nabízí i nové stavy, Vyřízeno a nezaplacené ne', async () => {
  const html = await vykresli([objednavka({})], { skladFilter: 'naskladneno' });
  const vyber = html.match(/<select name="sklad"[\s\S]*?<\/select>/)[0];
  const volby = [...vyber.matchAll(/<option value="([^"]*)"\s*(selected)?\s*>([^<]*)<\/option>/g)].map((m) => [m[1], m[3], Boolean(m[2])]);
  assert.deepEqual(volby, [
    ['', 'Sklad: vše', false],
    ['k_objednani', 'K objednání u dodavatele', false],
    ['objednano', 'Objednáno do skladu', false],
    ['naskladneno', 'Připraveno k odeslání', true],
    ['ceka', 'Čeká na sklad', false],
    ['blokovano', 'Nešlo do skladu', false],
    ['odeslano', 'Odesláno do skladu', false],
  ]);
});

test('výběr Sklad jednoho e-shopu nabízí jen jeho stavy, zvolený z adresy zůstane; celkový přehled všechny', async () => {
  const volbyVyberu = async (shop, skladFilter = '') => {
    const html = await vykresli([objednavka({})], { shop, skladFilter, eshopy: shop ? [shop] : [ESHOP] });
    const vyber = html.match(/<select name="sklad"[\s\S]*?<\/select>/)[0];
    return [...vyber.matchAll(/<option value="([^"]*)"\s*(selected)?\s*>([^<]*)<\/option>/g)].map((m) => m[1] + (m[2] ? '*' : ''));
  };
  const bez = { ...ESHOP, warehouse_email: '', expedice_objednavka: false };
  const sklad = { ...ESHOP, id: 9, slug: 'sklad-test', warehouse_email: 'sklad@example.invalid', expedice_objednavka: false };
  const toner = { ...ESHOP, id: 10, slug: 'toner-test', warehouse_email: 'sklad@top.example.invalid', expedice_objednavka: true };
  // Hvězdička = zvolená volba (bez filtru „Sklad: vše“).
  assert.deepEqual(await volbyVyberu(bez), ['*', 'k_objednani', 'objednano', 'naskladneno', 'odeslano'], 'bez skladu: nikdy nečeká na sklad');
  assert.deepEqual(await volbyVyberu(sklad), ['*', 'objednano', 'ceka', 'blokovano', 'odeslano'], 'vlastní sklad, přepínač vypnutý');
  assert.deepEqual(await volbyVyberu(toner), ['*', 'ceka', 'blokovano', 'odeslano'], 'sklad je dodavatel');
  assert.deepEqual(await volbyVyberu(toner, 'k_objednani'), ['', 'k_objednani*', 'ceka', 'blokovano', 'odeslano'], 'zvolený z adresy zůstane');
  assert.deepEqual(await volbyVyberu(null), ['*', 'k_objednani', 'objednano', 'naskladneno', 'ceka', 'blokovano', 'odeslano'], 'celkový přehled');
  // Řádek e-shopu bez načtených sloupců se bere jako e-shop se skladem (Toneráček se nepřepne).
  assert.deepEqual(stavSkladu.volbyFiltruSkladu({ id: 1 }).map(([v]) => v), ['', 'objednano', 'ceka', 'blokovano', 'odeslano']);
});

test('po nejistém výsledku balíku se Čeká na sklad do výběru Odeslat do skladu nepočítá; lišta řekne proč', async () => {
  const nejista = await bunkaSkladu({ sklad_stav: 'ceka', balik_nejisty: true });
  assert.match(nejista.radek, /data-sklad=""/);
  assert.match(nejista.radek, /data-balik-nejisty="1"/);
  const zadrzena = await bunkaSkladu({ sklad_stav: 'blokovano', warehouse_hold_reason: 'balik-nepodan', duvod_skladu: 'balik-nepotvrzen', balik_nejisty: true });
  assert.match(zadrzena.radek, /data-sklad=""[\s\S]*data-balik-nejisty="1"/);
  const bezNejisteho = await bunkaSkladu({ sklad_stav: 'ceka' });
  assert.match(bezNejisteho.radek, /data-sklad="1"[\s\S]*data-balik-nejisty=""/);
  // E-shop bez skladu (bez_skladu ze SQL): lišta celkového přehledu řekne, že nemá sklad.
  assert.match((await bunkaSkladu({ sklad_stav: 'k_objednani', bez_skladu: true })).radek, /data-sklad=""[\s\S]*data-bez-skladu="1"/);
  assert.match(bezNejisteho.radek, /data-bez-skladu=""/);
  const html = await vykresli([objednavka({})]);
  assert.ok(html.includes("duvody.push('čekají na podání balíku ikonou')") && html.includes("duvody.push('jejich e-shop nemá sklad')"), 'důvody na liště');
});

test('dlaždice e-shopu ukazuje k objednání, objednáno do skladu a připraveno k odeslání', async () => {
  // Dlaždice jsou jen s víc e-shopy: celkový přehled a dva e-shopy se stejným souhrnem.
  const druhy = { ...ESHOP, id: 8, slug: 'osami-test', name: 'Osami test', iniciala: 'O' };
  const html = await vykresli([objednavka({})], {
    eshopy: [ESHOP, druhy], souhrn: { k_objednani: 2, objednano: 1, naskladneno: 1234, ceka: 0, blokovano: 0 },
  });
  const znacky = [...html.matchAll(/<span class="eshop-dlazdice-znacka(?: ton-([a-z]+))?">([^<]*)<\/span>/g)].map((m) => [m[2], m[1] ?? null]);
  // Každá dlaždice: dnes, pak stavy skladu v pořadí čipů (číslo s mezerou tisíců jako jinde).
  const jedna = [['dnes 0', null], ['2 k objednání', 'varovani'], ['1 objednáno do skladu', 'info'],
    [`${(1234).toLocaleString('cs-CZ')} připraveno k odeslání`, 'ok']];
  assert.deepEqual(znacky, [...jedna, ...jedna, ...jedna]);
  assert.doesNotMatch(html, /čeká na sklad<\/span>/, 'nulové stavy značku nemají');
});

