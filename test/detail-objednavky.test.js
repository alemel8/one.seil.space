// Detail přijaté objednávky se záložkami (požadavek majitele 16. 12. 2026):
// Základní informace, Ekonomika (jen s právem k vydaným objednávkám zboží),
// Doklady, Poznámka; balík a výběr stavu v záhlaví, hlášky nad záložkami.
//
//  - čisté funkce src/detail-objednavky.js (záložky, adresa se záložkou,
//    co se načítá jen kvůli jedné záložce);
//  - proti serveru: pruh záložek s aria-current, každá karta na své záložce,
//    hlášky na každé záložce, výběr stavu s otázkou u každé volby (texty
//    src/stav-objednavky.js) i s větami o expedici u e-shopu se skladem,
//    u karty bez potvrzené platby po nejistém výsledku balíku rada podat
//    balík ikonou až po vyřízení, Ekonomika jen s právem, přesměrování na záložku (stav, poznámka,
//    zálohová i běžná faktura) s veřejným ID, stav platby stornované
//    objednávky, Zrušit označení jen se skladem, potvrzení a připomínka
//    platby na své záložce, bez confirm(), bez dlouhé pomlčky a bez
//    vnořených formulářů;
//  - storno s vydanou fakturou: okno nabídne e-mail i dobropis (skryté pole
//    zapne až skript), hláška o nevystaveném dobropisu nad záložkami;
//  - v prohlížeči: změna stavu s rozepsaným nákupem dopravy („Ukládám…“,
//    bez dotazu prohlížeče), záhlaví na tabletu, dlouhý e-mail na telefonu,
//    okno storna se dvěma zaškrtávátky a odeslaný (nebo odškrtnutý) dobropis.
//
// E-shopy se skladem jsou nastavené tak, aby je automat běžícího serveru
// (tikExpedice) nikdy neposlal: dny '{}', zítřejší den ve 23:59, neaktivní.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/detail-objednavky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { zkontrolujDetail } from './pomocnici/render.js';
import {
  VYCHOZI_ZALOZKA, ZALOZKY_OBJEDNAVKY, adresaObjednavky, potrebyZalozky, zalozkaObjednavky, zalozkyObjednavky,
} from '../src/detail-objednavky.js';
import { kadenceEshopu, prazskyCas, pristiExpedice } from '../src/expedice.js';

describe('záložky a adresa detailu (src/detail-objednavky.js)', () => {
  test('pořadí a popisky, Ekonomika jen s právem', () => {
    assert.deepEqual(ZALOZKY_OBJEDNAVKY.map(([k, p]) => [k, p]),
      [['zakladni', 'Základní informace'], ['ekonomika', 'Ekonomika'], ['doklady', 'Doklady'], ['poznamka', 'Poznámka']]);
    assert.equal(VYCHOZI_ZALOZKA, 'zakladni');
    assert.deepEqual(zalozkyObjednavky().map(([k]) => k), ['zakladni', 'doklady', 'poznamka']);
    assert.deepEqual(zalozkyObjednavky({ ekonomika: true }).map(([k]) => k), ['zakladni', 'ekonomika', 'doklady', 'poznamka']);
  });

  test('neznámá, nedostupná i podvržená záložka je Základní informace', () => {
    const bez = zalozkyObjednavky();
    assert.equal(zalozkaObjednavky('doklady', bez), 'doklady');
    assert.equal(zalozkaObjednavky('ekonomika', bez), 'zakladni', 'bez práva');
    assert.equal(zalozkaObjednavky('ekonomika'), 'ekonomika', 'výchozí seznam zná všechny');
    for (const x of [undefined, null, '', '<script>', 'constructor', '__proto__', ['doklady', 'poznamka'], 'DOKLADY']) {
      assert.equal(zalozkaObjednavky(x, bez), 'zakladni', String(x));
    }
  });

  test('adresa: výchozí záložka bez tab, další parametry za ní, id zakódované', () => {
    assert.equal(adresaObjednavky('o1'), '/ucetnictvi/objednavky/o1');
    assert.equal(adresaObjednavky('o1', 'zakladni', 'saved=1'), '/ucetnictvi/objednavky/o1?saved=1');
    assert.equal(adresaObjednavky('o1', 'doklady'), '/ucetnictvi/objednavky/o1?tab=doklady');
    assert.equal(adresaObjednavky('o1', 'doklady', 'error=proforma-nezaplacena'), '/ucetnictvi/objednavky/o1?tab=doklady&error=proforma-nezaplacena');
    assert.equal(adresaObjednavky('o1', 'ekonomika', 'error=doprava-nakup', 'upravit=1'), '/ucetnictvi/objednavky/o1?tab=ekonomika&error=doprava-nakup&upravit=1');
    assert.equal(adresaObjednavky('o1', '<script>', 'balik=podano'), '/ucetnictvi/objednavky/o1?balik=podano');
    assert.equal(adresaObjednavky('a/b c', 'poznamka'), '/ucetnictvi/objednavky/a%2Fb%20c?tab=poznamka');
  });

  test('co se načítá jen kvůli jedné záložce: karty jen na své, řetěz dokladů i s ?prevod=', () => {
    const nic = { sklad: false, potvrzeniPlatby: false, ekonomika: false, pripominka: false, retez: false };
    assert.deepEqual(potrebyZalozky('zakladni'), { ...nic, sklad: true, potvrzeniPlatby: true });
    assert.deepEqual(potrebyZalozky('ekonomika'), { ...nic, ekonomika: true });
    assert.deepEqual(potrebyZalozky('doklady'), { ...nic, pripominka: true, retez: true });
    assert.deepEqual(potrebyZalozky('poznamka'), nic);
    assert.deepEqual(potrebyZalozky('<script>'), potrebyZalozky('zakladni'), 'neznámá záložka = Základní informace');
    // Výsledek schválení nabídky je hláška nad pruhem: řetěz je potřeba na každé záložce.
    for (const tab of ['zakladni', 'ekonomika', 'poznamka']) assert.equal(potrebyZalozky(tab, { prevod: 'ok' }).retez, true, tab);
    for (const prevod of ['', '  ', undefined, null]) assert.equal(potrebyZalozky('poznamka', { prevod }).retez, false, String(prevod));
    assert.equal(potrebyZalozky('poznamka', { prevod: ['ok', 'crm'] }).retez, true, 'pole z ?prevod=a&prevod=b');
  });

  // Na telefonu je ikona balíku pod nadpisem a výběr stavu přes celou šířku,
  // vpravo nahoře je avatar: texty míří „v záhlaví“. Komentáře šablony se nevykreslí.
  test('texty šablony detailu neodkazují „vpravo nahoře“', () => {
    const sablona = fs.readFileSync(new URL('../views/pages/toneracek/order-detail.ejs', import.meta.url), 'utf8')
      .replace(/<%#[\s\S]*?%>/g, '').replace(/<!--[\s\S]*?-->/g, '');
    assert.doesNotMatch(sablona, /vpravo nahoře/i);
    for (const text of ['Podáte ho ikonou balíku v záhlaví.', 'Stav můžete přepnout i ručně v záhlaví.', 'na <strong>Vyřízena</strong> (v záhlaví)', 'na Vyřízena (v záhlaví).']) {
      assert.ok(sablona.includes(text), text);
    }
  });
});

describe('detail přijaté objednávky proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [], orders: [], invoices: [], poptavky: [] };
  const u = {};
  const f = {};
  let sql;

  async function uzivatel(klic, { zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`det-${klic}-${r}@example.invalid`}, 'x', 'Detail', ${`${klic} ${r}`}, TRUE, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { id: x.id, http: pozadavky(cookie), cookie };
  }

  /** E-shop pro test; se skladem (`sklad` = adresa) tak, aby ho automat serveru neposlal. */
  async function eshop(klic, { sklad = '', active = true, dny = '{}', cas = '06:00' } = {}) {
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address,
                         warehouse_email, warehouse_dispatch_since, warehouse_dispatch_days, warehouse_dispatch_time)
      VALUES (${`det-${klic}-${r}`}, ${`Detail ${klic} ${r}`}, 'https://det.example.invalid', ${active}, 'Detail', 'noreply@det.example.invalid',
              ${sklad}, '2026-12-01', ${dny}, ${cas})
      RETURNING *`;
    uklid.shops.push(shop.id);
    return shop;
  }

  async function objednavka(klic, prepis = {}) {
    const o = {
      id: `tst-det-${r}-${klic}`, order_number: `D${r}${klic}`, status: 'Přijata', payment_method: 'Platba kartou',
      email: `det-${klic}-${r}@example.invalid`, paid_at: null, shop: f.shop, warehouse_sent_at: null, warehouse_hold_reason: '',
      polozky: [['DT-1', 'Testovací příze', 2, 121], ['DOPRAVA', 'Doprava', 1, 79]], ...prepis,
    };
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, first_name, last_name,
                               address, city, zip, shipping_method, total_price, paid_at, warehouse_sent_at, warehouse_hold_reason)
      VALUES (${o.id}, ${o.shop}, ${o.order_number}, ${o.status}, ${o.payment_method}, ${o.email}, 'Jana', 'Detailová',
              'Lipová 1', 'Brno', '60200', 'Zásilkovna', 321, ${o.paid_at}, ${o.warehouse_sent_at}, ${o.warehouse_hold_reason})`;
    for (const [sku, nazev, ks, cena] of o.polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${o.id}, ${sku}, ${nazev}, ${ks}, ${cena})`;
    }
    uklid.orders.push(o.id);
    return o;
  }

  async function zalohova(o, stav) {
    const id = crypto.randomUUID();
    await sql`INSERT INTO accounting_invoices (id, type, number, order_id, shop_id, status, total_amount, currency)
              VALUES (${id}, 'proforma', ${`ZDT${o.order_number}`}, ${o.id}, ${o.shop}, ${stav}, 321, 'CZK')`;
    uklid.invoices.push(id);
    return id;
  }

  /** Vydaná faktura k objednávce (storno pak nabídne dobropis na zbytek, src/dobropisy.js). */
  async function vydana(o, stav) {
    const id = crypto.randomUUID();
    await sql`INSERT INTO accounting_invoices (id, type, number, order_id, shop_id, status, total_amount, currency)
              VALUES (${id}, 'issued', ${`FDT${o.order_number}`}, ${o.id}, ${o.shop}, ${stav}, 321, 'CZK')`;
    uklid.invoices.push(id);
    return id;
  }

  /** Objednávka ze schválené nabídky (poptávka a nabídka s shop_order_id), případně zakázka na míru. */
  async function nabidka(o, { naMiru = false, doruceni = 'zakaznik' } = {}) {
    const id = `tst-det-${r}-${o.order_number}`;
    await sql`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${`${id}-q`}, ${`TQ${o.order_number}`}, ${o.shop})`;
    uklid.poptavky.push(`${id}-q`);
    const prijemce = doruceni === 'prijemce';
    await sql`INSERT INTO nabidky (id, cislo, poptavka_id, stav, shop_order_id, na_miru, doruceni, prijemce_jmeno, prijemce_prijmeni, prijemce_telefon)
              VALUES (${`${id}-n`}, ${`TN${o.order_number}`}, ${`${id}-q`}, 'schvalena', ${o.id}, ${naMiru}, ${doruceni},
                      ${prijemce ? 'Petra' : ''}, ${prijemce ? 'Pletařová' : ''}, ${prijemce ? '+420777000111' : ''})`;
  }

  const detail = (o, dotaz = '') => verejna(sql, `/ucetnictvi/objednavky/${o.id}${dotaz}`);
  const html = async (kdo, o, dotaz = '') => {
    const res = await kdo.http.get(await detail(o, dotaz));
    assert.equal(res.status, 200, `detail ${dotaz}`);
    return res.text();
  };
  /** Volby výběru stavu jako mapa podle hodnoty. */
  const volbyPodle = async (o) => Object.fromEntries(volby(vyber(await html(u.A, o)).html).map((x) => [x.value, x]));
  /** Řádek Platba v kartě Platba a doprava: [způsob, stav platby]. */
  const platba = (t) => {
    const m = /<dd data-stav-platby>\s*([^<]+?)\s*<span class="obj-pod">([^<]*)<\/span>/.exec(t);
    assert.ok(m, 'řádek Platba se stavem');
    return [m[1], m[2]];
  };
  /** Pruh záložek: [[popisek, odkaz, aktivní]]. */
  const zalozky = (t) => {
    const pruh = /<nav class="tabs" aria-label="Sekce objednávky">([\s\S]*?)<\/nav>/.exec(t);
    assert.ok(pruh, 'pruh záložek');
    return [...pruh[1].matchAll(/<a href="([^"]+)" class="tab( active)?"( aria-current="page")?>([^<]+)<\/a>/g)]
      .map((m) => [m[4], m[1].replaceAll('&amp;', '&'), Boolean(m[2] && m[3])]);
  };
  const aktivni = (t) => zalozky(t).filter(([, , a]) => a).map(([p]) => p);
  const karty = (t) => [...t.matchAll(/<h2 class="obj-nadpis"[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1]);
  const vyber = (t) => {
    const m = /<form method="post" action="([^"]+)" class="obj-stav" autocomplete="off" data-stav-objednavky>([\s\S]*?)<\/form>/.exec(t);
    assert.ok(m, 'výběr stavu v záhlaví');
    return { action: m[1], html: m[2] };
  };
  const volby = (formular) => [...formular.matchAll(/<option ([^>]*)>([^<]*)<\/option>/g)].map(([, atributy, popisek]) => {
    const a = Object.fromEntries([...atributy.matchAll(/([a-z-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? true]));
    return { ...a, popisek };
  });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    // E-shop bez adresy skladu (jako Dílna): do skladu nic neposílá.
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`det-${r}`}, ${`Detail ${r}`}, 'https://det.example.invalid', TRUE, 'Detail', 'noreply@det.example.invalid')
      RETURNING id`;
    f.shop = shop.id;
    uklid.shops.push(shop.id);

    u.A = await uzivatel('A');
    u.Z = await uzivatel('Z', { zakazat: ['ucetnictvi.vydane-objednavky-zbozi'] });

    f.karta = await objednavka('k', { status: 'Zaplaceno', paid_at: new Date('2026-12-16T09:00:00Z') });
    f.prevod = await objednavka('p', { payment_method: 'Bankovní převod' });
    f.zalohova = await zalohova(f.prevod, 'Nezaplacena');
    f.bezZalohy = await objednavka('b', { payment_method: 'Bankovní převod' });
    f.bezEmailu = await objednavka('e', { payment_method: 'Dobírka', email: '' });
    f.storno = await objednavka('s');
    // Storno s vydanou fakturou: okno nabídne i dobropis; bez e-mailu jen dobropis; stornovaná faktura nic.
    f.sFakturou = await objednavka('sf', { status: 'Zaplaceno', paid_at: new Date('2026-12-16T09:00:00Z') });
    await vydana(f.sFakturou, 'Zaplacena');
    f.sFakturouBezEmailu = await objednavka('sfe', { payment_method: 'Dobírka', email: '' });
    await vydana(f.sFakturouBezEmailu, 'Nezaplacena');
    f.sFakturouStorno = await objednavka('sfs');
    await vydana(f.sFakturouStorno, 'Storno');

    // Stornované: na platbu se nečeká, zaplacená zůstane zaplacená.
    f.stornoKarta = await objednavka('sk', { status: 'Stornována' });
    f.stornoKartaPlacena = await objednavka('skp', { status: 'Stornována', paid_at: new Date('2026-12-16T09:00:00Z') });
    f.stornoPrevod = await objednavka('sp', { status: 'Stornována', payment_method: 'Bankovní převod' });
    await zalohova(f.stornoPrevod, 'Nezaplacena');
    f.stornoPrevodPlaceny = await objednavka('spz', { status: 'Stornována', payment_method: 'Bankovní převod' });
    await zalohova(f.stornoPrevodPlaceny, 'Zaplacena');
    f.stornoDobirka = await objednavka('sd', { status: 'Stornována', payment_method: 'Dobírka' });

    // E-shopy se skladem: ručně (bez dnů), zítřejší den ve 23:59 (dnes mimo okno automatu), neaktivní.
    const sklad = `sklad-${r}@example.invalid`;
    f.zitra = (prazskyCas(new Date()).den % 7) + 1;
    f.rucne = await eshop('rucne', { sklad, dny: '{}' });
    f.terminovy = await eshop('termin', { sklad, dny: `{${f.zitra}}`, cas: '23:59' });
    f.neaktivni = await eshop('neakt', { sklad, active: false, dny: '{1,2,3,4,5,6,7}' });
    const odeslano = new Date('2026-12-15T09:00:00Z');
    f.wCeka = await objednavka('wc', { shop: f.terminovy.id, status: 'Zaplaceno', paid_at: new Date('2026-12-16T09:00:00Z') });
    f.wNeplati = await objednavka('wn', { shop: f.terminovy.id });
    f.wZadrzena = await objednavka('wz', { shop: f.terminovy.id, warehouse_hold_reason: 'balik-nepodan' });
    f.wOdeslana = await objednavka('wo', { shop: f.terminovy.id, status: 'Zaplaceno', paid_at: odeslano, warehouse_sent_at: odeslano });
    f.wZrusit = await objednavka('wx', { shop: f.terminovy.id, status: 'Zaplaceno', paid_at: odeslano, warehouse_sent_at: odeslano });
    f.wRucne = await objednavka('wr', { shop: f.rucne.id });
    f.wNeaktivni = await objednavka('wa', { shop: f.neaktivni.id, status: 'Čeká na platbu' });
    // E-shop bez skladu (Dílna) s odeslanou objednávkou z doby, kdy sklad měl.
    f.dilnaOdeslana = await objednavka('do', { status: 'Zaplaceno', paid_at: odeslano, warehouse_sent_at: odeslano });

    // Objednávky ze schválené nabídky s nezaplacenou zálohovou: bez skladu, se skladem, bez zboží.
    f.nabidkaDilna = await objednavka('nd', { payment_method: 'Bankovní převod' });
    await zalohova(f.nabidkaDilna, 'Nezaplacena');
    await nabidka(f.nabidkaDilna);
    f.nabidkaSklad = await objednavka('ns', { shop: f.terminovy.id, payment_method: 'Bankovní převod' });
    await zalohova(f.nabidkaSklad, 'Nezaplacena');
    await nabidka(f.nabidkaSklad);
    f.nabidkaPrace = await objednavka('np', { payment_method: 'Bankovní převod', polozky: [['PRACE', 'Pletení', 1, 1210], ['DOPRAVA', 'Doprava', 1, 79]] });
    await zalohova(f.nabidkaPrace, 'Nezaplacena');
    await nabidka(f.nabidkaPrace);

    // Zaplacené ze schválené nabídky, zboží je skladem a balík zatím není: zakázka na míru
    // (balík zákazníkovi u e-shopu s výrobními kroky a balík pletařce) a nabídka jen se zbožím.
    const placena = { status: 'Zaplaceno', paid_at: new Date('2026-12-16T09:00:00Z') };
    const PRACE = [['DT-1', 'Testovací příze', 2, 121], ['PRACE', 'Práce pletařky', 1, 968]];
    f.sKroky = await eshop('kroky');
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${f.sKroky.id}, TRUE)`;
    f.miru = await objednavka('nm', { ...placena, polozky: PRACE, shop: f.sKroky.id });
    await nabidka(f.miru, { naMiru: true });
    f.miruPletarce = await objednavka('nmp', { ...placena, polozky: PRACE });
    await nabidka(f.miruPletarce, { naMiru: true, doruceni: 'prijemce' });
    f.zbozi = await objednavka('nz', placena);
    await nabidka(f.zbozi);
    // Zakázky na míru jen s prací: hotový kus jede k zákazníkovi v balíku objednávky.
    const JEN_PRACE = [['PRACE', 'Pletení', 1, 1210]];
    f.miruPrace = await objednavka('nmw', { ...placena, polozky: JEN_PRACE, shop: f.sKroky.id });
    await nabidka(f.miruPrace, { naMiru: true });
    f.miruDobirka = await objednavka('nmd', { payment_method: 'Dobírka', polozky: JEN_PRACE, shop: f.sKroky.id });
    await nabidka(f.miruDobirka, { naMiru: true });
    for (const o of [f.miru, f.miruPletarce, f.zbozi]) {
      await sql`UPDATE shop_orders SET pickup_point_id = '1234', pickup_point_name = 'Brno, trafika' WHERE id = ${o.id}`;
      await sql`INSERT INTO objednavky_vykryte_skladem (order_id, zdroj, created_at) VALUES (${o.id}, 'plan-webu', '2026-12-16T09:30:00Z')`;
    }

    // Potvrzení platby a připomínka u převodu (smažou se kaskádou s objednávkou a zálohovou).
    // U f.prevod je zálohová teď nezaplacená (jako po zrušeném spárování), u f.prevodZaplaceny zaplacená.
    await sql`INSERT INTO potvrzeni_plateb (order_id, shop_id, email, stav, odeslano_at)
              VALUES (${f.prevod.id}, ${f.shop}, ${f.prevod.email}, 'odeslano', '2026-12-16T09:00:00Z')`;
    f.prevodZaplaceny = await objednavka('pz', { payment_method: 'Bankovní převod' });
    await zalohova(f.prevodZaplaceny, 'Zaplacena');
    await sql`INSERT INTO potvrzeni_plateb (order_id, shop_id, email, stav, odeslano_at)
              VALUES (${f.prevodZaplaceny.id}, ${f.shop}, ${f.prevodZaplaceny.email}, 'odeslano', '2026-12-16T09:00:00Z')`;
    await sql`INSERT INTO invoice_emails (invoice_id, kind, email, status, sent_at)
              VALUES (${f.zalohova}, 'upominka', ${f.prevod.email}, 'odeslano', '2026-12-16T10:00:00Z')`;

    // Prohlížeč: rozepsaný nákup dopravy a dlouhý e-mail bez místa pro zalomení.
    f.upravy = await objednavka('u');
    // Bez pomlček: za pomlčkou by prohlížeč zalomil i bez overflow-wrap.
    f.dlouhyEmail = await objednavka('le', { email: `velmidlouhyemailbezmistaprozalomeni${r}@prilisdlouhadomenatestu.example.invalid` });
  });

  after(async () => {
    if (!sql) return;
    const orders = uklid.orders.length ? uklid.orders : [''];
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.invoices}) OR order_id = ANY(${orders})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${orders})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('pruh záložek: pořadí, aria-current, výchozí Základní informace, karty každá na své záložce', async () => {
    const zaklad = await detail(f.karta);
    const ocekavane = (aktivniKlic) => [
      ['Základní informace', zaklad, aktivniKlic === 'zakladni'],
      ['Ekonomika', `${zaklad}?tab=ekonomika`, aktivniKlic === 'ekonomika'],
      ['Doklady', `${zaklad}?tab=doklady`, aktivniKlic === 'doklady'],
      ['Poznámka', `${zaklad}?tab=poznamka`, aktivniKlic === 'poznamka'],
    ];

    const z = await html(u.A, f.karta);
    assert.deepEqual(zalozky(z), ocekavane('zakladni'), 'odkazy záložek s veřejným ID');
    assert.deepEqual(karty(z), ['Zákazník', 'Položky objednávky', 'Platba a doprava', 'Informace']);
    assert.ok(z.indexOf('<div class="detail" data-rezim="zobrazeni">') < z.indexOf('<div class="page-header">'), 'obal režimu kolem celé stránky');
    assert.match(z, /<dl class="obj-souhrn">\s*<div><dt>Doprava<\/dt><dd>Zásilkovna<\/dd><\/div>\s*<div><dt>Platba<\/dt><dd>Platba kartou<\/dd><\/div>\s*<div class="obj-celkem"><dt>Celkem<\/dt><dd[^>]*>321,00 Kč<\/dd><\/div>/);
    assert.match(z, /data-stav-platby>\s*Platba kartou\s*<span class="obj-pod">Zaplaceno 16\. 12\. 2026 10:00:00<\/span>/);
    assert.match(z, /data-sklad-stav="k_objednani"/, 'řádek Sklad na Základních informacích');
    assert.ok(!z.includes('id="ekonomika"') && !z.includes('name="notes"') && !z.includes('Stáhnout PDF'));
    assert.ok(!z.includes('Štítek PDF'), 'štítek jen ikonou v záhlaví');

    const d = await html(u.A, f.karta, '?tab=doklady');
    assert.deepEqual(zalozky(d), ocekavane('doklady'));
    assert.deepEqual(karty(d), ['Faktura']);
    assert.ok(d.includes('Faktura se vystaví automaticky po přepnutí stavu objednávky na Vyřízena (v záhlaví).'));
    assert.doesNotMatch(d, /vpravo nahoře/, 'na telefonu je výběr pod nadpisem, ne vpravo');

    const p = await html(u.A, f.karta, '?tab=poznamka');
    assert.deepEqual(zalozky(p), ocekavane('poznamka'));
    assert.deepEqual(karty(p), ['Interní poznámka']);
    assert.ok(p.includes(`action="${zaklad}/poznamka"`) && p.includes('name="notes"'));

    const e = await html(u.A, f.karta, '?tab=ekonomika');
    assert.deepEqual(zalozky(e), ocekavane('ekonomika'));
    assert.deepEqual(karty(e), []);
    assert.ok(e.includes('id="ekonomika"'), 'karty ekonomiky');

    for (const [tab, t] of [['zakladni', z], ['doklady', d], ['poznamka', p], ['ekonomika', e]]) {
      // Tužka na Ekonomice a u položek na Základních informacích (když úprava jde).
      const uprava = tab === 'ekonomika' ? 'formEkonomika' : t.includes('id="formPolozky"') ? 'formPolozky' : undefined;
      if (uprava === 'formPolozky') assert.deepEqual(aktivni(t), ['Základní informace']);
      zkontrolujDetail(t, { formular: uprava });
      assert.doesNotMatch(t, /\bconfirm\(/, `${tab}: žádný systémový confirm()`);
      assert.doesNotMatch(t, /\u2014/, `${tab}: žádná dlouhá pomlčka`);
      assert.ok(t.includes(`<input type="hidden" name="tab" value="${tab}">`), `${tab}: výběr stavu vrátí na záložku`);
    }
  });

  test('Doklady: zálohová faktura a připomínka platby, Základní informace jen stav platby', async () => {
    const d = await html(u.A, f.prevod, '?tab=doklady');
    assert.ok(d.includes(`/ucetnictvi/vydane-faktury/${f.zalohova}`) || d.includes('/ucetnictvi/vydane-faktury/'), 'odkaz na zálohovou');
    assert.ok(d.includes('📄 Stáhnout zálohovou fakturu'));
    assert.ok(d.includes('Po přijetí platby (párování s bankovní transakcí) bude možné objednávku vyřídit a vystavit běžnou fakturu.'));
    const z = await html(u.A, f.prevod);
    assert.match(z, /data-stav-platby>\s*Bankovní převod\s*<span class="obj-pod">Čeká na platbu zálohové faktury<\/span>\s*<span class="obj-pod">Zálohová faktura <a href="[^"]+"[^>]*>ZDT/);
    assert.ok(!z.includes('Stáhnout zálohovou fakturu'), 'karta Faktura jen na Dokladech');
    const b = await html(u.A, f.bezZalohy, '?tab=doklady');
    assert.ok(b.includes(`action="${await detail(f.bezZalohy)}/generovat-zalohovou-fakturu"`));
    const dob = await html(u.A, f.bezEmailu);
    assert.match(dob, /data-stav-platby>\s*Dobírka\s*<span class="obj-pod">Zákazník platí při převzetí zásilky\.<\/span>/);
  });

  test('hlášky nad pruhem záložek na každé záložce', async () => {
    for (const tab of ['', 'ekonomika', 'doklady', 'poznamka']) {
      const pred = tab ? `?tab=${tab}&` : '?';
      for (const [dotaz, text] of [
        ['saved=1', '<div class="hlaska hlaska-ok" role="status" data-hlaska>✓ Uloženo</div>'],
        ['error=proforma-nezaplacena', 'Nejprve musí být uhrazena zálohová faktura.'],
        ['error=sklad-email', 'E-shop nemá vyplněnou adresu skladu'],
        ['error=sklad-nelze', 'Objednávku nejde odeslat do skladu'],
        ['error=expedice-bezi', 'Expedice do skladu právě běží'],
      ]) {
        const t = await html(u.A, f.prevod, `${pred}${dotaz}`);
        const kde = t.indexOf(text);
        assert.ok(kde > 0, `${tab || 'zakladni'} ${dotaz}`);
        assert.ok(kde < t.indexOf('<nav class="tabs"'), `${tab || 'zakladni'} ${dotaz}: nad záložkami`);
        assert.ok(kde > t.indexOf('<div class="page-header">'), 'pod záhlavím');
      }
    }
  });

  test('záhlaví: ikona balíku a výběr stavu, otázka u každé volby, e-mail o stornu jako volba okna', async () => {
    const zaklad = await detail(f.karta);
    const t = await html(u.A, f.karta);
    assert.doesNotMatch(t, /<h1[^>]*>Objednávka #[^<]+<\/h1>\s*<span class="badge badge-/, 'stav už není odznak u nadpisu');
    assert.ok(!t.includes('>Stav objednávky<') && !t.includes('Uložit stav') && !t.includes('Nový stav'), 'karta Stav objednávky zmizela');
    assert.match(t, /<div class="page-header-akce">\s*<div class="obj-balik" data-balik="nelze">[\s\S]*?<\/div>\s*<form method="post" action="[^"]+\/stav" class="obj-stav"/, 'balík a pak stav');

    const v = vyber(t);
    assert.equal(v.action, `${zaklad}/stav`);
    assert.ok(v.html.includes('<input type="checkbox" name="send_email" value="on" checked hidden aria-label="Poslat zákazníkovi e-mail o stornu">'));
    assert.match(v.html, /<select name="status" class="stav-vyber badge-[a-z]+" aria-label="Stav objednávky" data-potvrdit-zmenu>/);
    assert.match(v.html, /<noscript><button type="submit" class="btn btn-outline">Změnit stav<\/button><\/noscript>/);
    const cislo = f.karta.order_number;
    assert.deepEqual(volby(v.html), [
      { value: 'Zaplaceno', selected: true, disabled: true, popisek: 'Zaplaceno' },
      {
        // Platbu ohlásil web (paid_at): podání balíku ji bere i po přepnutí, e-shop bez skladu expedici nemá.
        value: 'Přijata', 'data-potvrdit': 'Zákazníkovi se nic nepošle.',
        'data-potvrdit-nadpis': `Přepnout objednávku #${cislo} na Přijata?`, 'data-potvrdit-ano': 'Přepnout', popisek: 'Přijata',
      },
      {
        value: 'Vyřízena', 'data-potvrdit': 'Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.',
        'data-potvrdit-nadpis': `Vyřídit objednávku #${cislo}?`, 'data-potvrdit-ano': 'Vyřídit', popisek: 'Vyřízena',
      },
      {
        // Zaplaceno kartou a bez faktury: storno nabídne doklad k přijaté platbě a dobropis.
        value: 'Stornována', 'data-potvrdit': 'Objednávka je zaplacená a nemá fakturu. Zaškrtnutá volba vystaví daňový doklad k přijaté platbě a hned dobropis, DPH se tak vyrovná. Peníze pak vraťte zákazníkovi, postup se otevře po uložení.', 'data-potvrdit-nadpis': `Stornovat objednávku #${cislo}?`, 'data-potvrdit-ano': 'Stornovat',
        'data-potvrdit-nebezpecne': true, 'data-potvrdit-volba': 'send_email dobropis', popisek: 'Stornována',
      },
    ]);

    // Nezaplacený převod: Vyřízena vypnutá s důvodem.
    const prevod = volby(vyber(await html(u.A, f.prevod)).html);
    assert.deepEqual(prevod.find((x) => x.value === 'Vyřízena'), { value: 'Vyřízena', disabled: true, popisek: 'Vyřízena (čeká na platbu)' });
    assert.deepEqual(prevod.find((x) => x.value === 'Přijata'), { value: 'Přijata', selected: true, popisek: 'Čeká na platbu' });
    const zaplaceny = (await html(u.A, f.prevodZaplaceny));
    assert.match(zaplaceny, /class="stav-vyber badge-ok"/);
    assert.deepEqual(volby(vyber(zaplaceny).html).find((x) => x.value === 'Přijata'), { value: 'Přijata', selected: true, popisek: 'Zaplaceno' });

    // Bez e-mailu: okno storna nemá zaškrtávátko, formulář skryté pole taky ne.
    const bez = vyber(await html(u.A, f.bezEmailu));
    assert.ok(!bez.html.includes('name="send_email"'));
    const storno = volby(bez.html).find((x) => x.value === 'Stornována');
    assert.equal(storno['data-potvrdit'], 'Objednávka nemá e-mail, zákazníkovi se nic nepošle.');
    assert.equal(storno['data-potvrdit-volba'], undefined);
    assert.equal(volby(bez.html).find((x) => x.value === 'Vyřízena')['data-potvrdit'],
      'Vystaví se faktura. Objednávka nemá e-mail, zákazníkovi se nic nepošle. Faktura bude nezaplacená, zákazník platí při převzetí.');
  });

  test('storno s vydanou fakturou: okno nabídne e-mail i dobropis, skryté pole jen se skriptem, chyba dobropisu nad záložkami', async () => {
    const cislo = `FDT${f.sFakturou.order_number}`;
    const t = await html(u.A, f.sFakturou);
    const v = vyber(t);
    // Bez skriptu je pole vypnuté (formulář ho neodešle), skript hned za ním ho zapne.
    const pole = /<input type="checkbox" name="dobropis" value="on" checked disabled hidden data-dobropis-pri-stornu\s+aria-label="([^"]*)">\s*<script>document\.currentScript\.previousElementSibling\.disabled = false;<\/script>/.exec(v.html);
    assert.ok(pole, 'skryté pole dobropisu a skript, který ho zapne');
    assert.equal(pole[1], `Vystavit dobropis k faktuře ${cislo} na 321,00 CZK`);
    const storno = volby(v.html).find((x) => x.value === 'Stornována');
    assert.equal(storno['data-potvrdit-volba'], 'send_email dobropis');
    assert.equal(storno['data-potvrdit'], `Faktura ${cislo} zůstane, storno ji samo nezruší. Zaškrtnutý dobropis ji opraví`
      + ' a po uložení se otevře s postupem vrácení peněz, s odesláním e-mailu ho zákazník dostane hned.'
      + ' Jen část vrátíte dobropisem z detailu faktury.');
    assert.equal(volby(v.html).find((x) => x.value === 'Vyřízena')['data-potvrdit-volba'], undefined, 'dobropis jen u storna');

    // Bez e-mailu jen dobropis.
    const bez = vyber(await html(u.A, f.sFakturouBezEmailu));
    assert.ok(!bez.html.includes('name="send_email"'));
    assert.ok(bez.html.includes('data-dobropis-pri-stornu'));
    const stornoBez = volby(bez.html).find((x) => x.value === 'Stornována');
    assert.equal(stornoBez['data-potvrdit-volba'], 'dobropis');
    assert.ok(stornoBez['data-potvrdit'].startsWith('Objednávka nemá e-mail, zákazníkovi se nic nepošle. Faktura '));
    assert.ok(!stornoBez['data-potvrdit'].includes('s odesláním e-mailu'));

    // Stornovaná faktura a nezaplacená objednávka bez faktury: dobropis se nenabízí.
    for (const o of [f.sFakturouStorno, f.prevod]) {
      const x = vyber(await html(u.A, o));
      assert.ok(!x.html.includes('name="dobropis"'), o.order_number);
      assert.equal(volby(x.html).find((y) => y.value === 'Stornována')['data-potvrdit-volba'], 'send_email', o.order_number);
    }

    // Chyba dobropisu po stornu: hláška nad pruhem s odkazem na detail faktury, neznámý kód nic.
    const chyba = await html(u.A, f.sFakturou, '?tab=poznamka&dobropis=rada');
    const [idFaktury] = (await sql`SELECT id FROM accounting_invoices WHERE order_id = ${f.sFakturou.id} AND type = 'issued'`).map((x) => x.id);
    assert.ok(chyba.includes('<div class="hlaska hlaska-chyba" role="alert" data-chyba-dobropisu>'));
    assert.ok(chyba.includes('Objednávka je stornovaná, ale dobropis se nevystavil: Řada dobropisů není aktivní.'));
    const odkaz = await verejna(sql, `/ucetnictvi/vydane-faktury/${idFaktury}/dobropis?duvod=storno`);
    assert.notEqual(odkaz, `/ucetnictvi/vydane-faktury/${idFaktury}/dobropis?duvod=storno`, 'odkaz s veřejným ID');
    assert.ok(chyba.includes(`<a href="${odkaz.replaceAll('&', '&amp;')}">detailu faktury</a>`), odkaz);
    assert.ok(chyba.indexOf('data-chyba-dobropisu') < chyba.indexOf('aria-label="Sekce objednávky"'), 'nad pruhem záložek');
    for (const kod of ['neznamy', 'constructor', '__proto__', '<b>']) {
      assert.ok(!(await html(u.A, f.sFakturou, `?dobropis=${encodeURIComponent(kod)}`)).includes('data-chyba-dobropisu'), kod);
    }
  });

  test('karta bez potvrzené platby po nejistém výsledku: ikona šedá, okno Vyřízena radí podat balík ikonou až po vyřízení', async () => {
    // Ikona kartu bez potvrzené platby nepodá (nezaplaceno), vyřízení tu překážku nemá,
    // ale po nejistém výsledku balík nežádá. Rada „Nejdřív zvolte Zpět“ a podat balík ikonou by nešla splnit.
    const o = await objednavka('kn');
    await sql`UPDATE shop_orders SET pickup_point_id = '12345', pickup_point_name = 'Brno, trafika U Lípy' WHERE id = ${o.id}`;
    await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
              VALUES (${o.id}, 1, 'nejiste', 'Balík se nepodařilo podat', NOW() - INTERVAL '1 hour', 'automat')`;
    const pred = await html(u.A, o);
    assert.match(pred, /<div class="obj-balik" data-balik="nelze">/, 'ikona nezaplacenou kartu nepodá');
    const vyrizeni = volby(vyber(pred).html).find((x) => x.value === 'Vyřízena');
    assert.equal(vyrizeni['data-potvrdit'], 'Balík se nepodá: web e-shopu ho minule nepotvrdil a zásilka mohla v Zásilkovně vzniknout.'
      + ' Vystaví se faktura a zákazník ji dostane e-mailem bez sledovacího čísla zásilky.'
      + ' Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.'
      + ' Ikonou balík podáte až po vyřízení (teď je ikona vypnutá).'
      + ' Platba kartou zatím není potvrzená, faktura se přesto vystaví jako zaplacená.');
    assert.doesNotMatch(vyrizeni['data-potvrdit'], /zvolte Zpět/);

    // Vyřízení web nevolá (záznam beze změny), objednávka je vyřízená s fakturou a bez čísla zásilky.
    const res = await u.A.http.post(`/ucetnictvi/objednavky/${o.id}/stav`, { status: 'Vyřízena' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await detail(o, '?balik=vyrizena-nejiste'));
    const [stav] = await sql`SELECT status, tracking_number FROM shop_orders WHERE id = ${o.id}`;
    assert.deepEqual([stav.status, stav.tracking_number], ['Vyřízena', '']);
    assert.equal((await sql`SELECT id FROM accounting_invoices WHERE order_id = ${o.id} AND type = 'issued'`).length, 1, 'faktura vznikla');
    const [b] = await sql`SELECT pokusu, kod FROM podani_baliku WHERE order_id = ${o.id}`;
    assert.deepEqual([b.pokusu, b.kod], [1, 'nejiste'], 'vyřízení web nevolalo');

    // Vyřízená karta se počítá jako zaplacená: ikona teď balík podá, jak okno radilo.
    assert.match(await html(u.A, o), /<div class="obj-balik" data-balik="podat">/);
  });

  test('Ekonomika jen s právem: bez něj záložka chybí, ?tab=ekonomika ukáže Základní informace, POST 403', async () => {
    const t = await html(u.Z, f.karta, '?tab=ekonomika');
    assert.deepEqual(zalozky(t).map(([p]) => p), ['Základní informace', 'Doklady', 'Poznámka']);
    assert.deepEqual(aktivni(t), ['Základní informace']);
    assert.ok(!t.includes('id="ekonomika"') && !t.includes('formEkonomika'));
    assert.ok(t.includes('<input type="hidden" name="tab" value="zakladni">'));
    assert.match(t, /data-rezim="zobrazeni"/);
    assert.ok(!(await html(u.Z, f.karta, '?tab=ekonomika&upravit=1')).includes('formEkonomika'), 'bez práva úpravy Ekonomiky ne (jen položky, test/uprava-objednavky.test.js)');
    assert.equal((await u.Z.http.post(`/ucetnictvi/objednavky/${f.karta.id}/ekonomika`, { doprava_nakup: '50' })).status, 403);
    assert.deepEqual(aktivni(await html(u.A, f.karta, '?tab=constructor')), ['Základní informace'], 'neznámá záložka');
    assert.match(await html(u.A, f.karta, '?tab=ekonomika&upravit=1'), /<div class="detail" data-rezim="upravy">/, 'úpravy jen na Ekonomice');
    assert.match(await html(u.A, f.karta, '?tab=doklady&upravit=1'), /<div class="detail" data-rezim="zobrazeni">/);
  });

  test('přesměrování drží záložku: stav, poznámka, zálohová i běžná faktura, s veřejným ID', async () => {
    const kam = (o, dotaz = '') => detail(o, dotaz);

    let res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Stornována', tab: 'poznamka' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await kam(f.storno, '?tab=poznamka'));
    assert.equal((await sql`SELECT status FROM shop_orders WHERE id = ${f.storno.id}`)[0].status, 'Stornována');
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Přijata', tab: 'zakladni' });
    assert.equal(res.headers.get('location'), await kam(f.storno), 'výchozí záložka do adresy nejde');
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Přijata', tab: '<script>' });
    assert.equal(res.headers.get('location'), await kam(f.storno));
    res = await u.Z.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Přijata', tab: 'ekonomika' });
    assert.equal(res.headers.get('location'), await kam(f.storno), 'bez práva se na Ekonomiku nevrací');
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Přijata', tab: 'ekonomika' });
    assert.equal(res.headers.get('location'), await kam(f.storno, '?tab=ekonomika'));

    // Nezaplacený převod: vyřízení odmítne, zpět na záložku s chybou.
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.prevod.id}/stav`, { status: 'Vyřízena', tab: 'doklady' });
    assert.equal(res.headers.get('location'), await kam(f.prevod, '?tab=doklady&error=proforma-nezaplacena'));
    assert.equal((await sql`SELECT status FROM shop_orders WHERE id = ${f.prevod.id}`)[0].status, 'Přijata');
    const chyba = await u.A.http.get(res.headers.get('location'));
    assert.ok((await chyba.text()).includes('Nejprve musí být uhrazena zálohová faktura.'));

    // Poznámka: na záložku Poznámka s hláškou.
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/poznamka`, { notes: `poznámka ${r}` });
    assert.equal(res.headers.get('location'), await kam(f.storno, '?tab=poznamka&saved=1'));
    const poznamka = await (await u.A.http.get(res.headers.get('location'))).text();
    assert.ok(poznamka.includes('data-hlaska>✓ Uloženo') && poznamka.includes(`>poznámka ${r}</textarea>`));
    assert.deepEqual(aktivni(poznamka), ['Poznámka']);

    // Zálohová faktura (už existuje, nic nevznikne) a běžná faktura bez zaplacené zálohové: na Doklady.
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.prevod.id}/generovat-zalohovou-fakturu`);
    assert.equal(res.headers.get('location'), await kam(f.prevod, '?tab=doklady'));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM accounting_invoices WHERE order_id = ${f.prevod.id} AND type = 'proforma'`)[0].n, 1);
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.bezZalohy.id}/generovat-fakturu`);
    assert.equal(res.headers.get('location'), await kam(f.bezZalohy, '?tab=doklady&error=proforma-nezaplacena'));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM accounting_invoices WHERE order_id = ${f.bezZalohy.id}`)[0].n, 0);

    // Veřejná adresa v POST projde stejně.
    const verejny = await kam(f.storno);
    res = await u.A.http.post(`${verejny}/stav`, { status: 'Přijata', tab: 'doklady' });
    assert.equal(res.headers.get('location'), `${verejny}?tab=doklady`);
  });

  test('stav platby: stornovaná objednávka platbu nečeká, zaplacená zůstane zaplacená', async () => {
    const storno = 'Objednávka je stornovaná, platba se nečeká.';
    assert.deepEqual(platba(await html(u.A, f.stornoKarta)), ['Platba kartou', storno]);
    assert.deepEqual(platba(await html(u.A, f.stornoKartaPlacena)), ['Platba kartou', 'Zaplaceno 16. 12. 2026 10:00:00']);
    assert.deepEqual(platba(await html(u.A, f.stornoPrevod)), ['Bankovní převod', storno]);
    assert.deepEqual(platba(await html(u.A, f.stornoPrevodPlaceny)), ['Bankovní převod', 'Zaplaceno']);
    assert.deepEqual(platba(await html(u.A, f.stornoDobirka)), ['Dobírka', storno]);
    // Bez storna beze změny.
    assert.deepEqual(platba(await html(u.A, f.prevod)), ['Bankovní převod', 'Čeká na platbu zálohové faktury']);
    assert.deepEqual(platba(await html(u.A, f.bezEmailu)), ['Dobírka', 'Zákazník platí při převzetí zásilky.']);
    assert.deepEqual(platba(await html(u.A, f.bezZalohy)), ['Bankovní převod', 'Zálohová faktura zatím není vystavená.']);
  });

  test('řádek Sklad: Zrušit označení jen u e-shopu se skladem, dobírka bez skladu není „Zaplaceno“', async () => {
    const dilna = await html(u.A, f.dilnaOdeslana);
    assert.match(dilna, /data-sklad-stav="odeslano"/);
    assert.ok(!dilna.includes('Zrušit označení'), 'bez skladu jen historie odeslání, bez akce');
    assert.ok(!dilna.includes(`action="${await detail(f.dilnaOdeslana)}/sklad"`));
    const sklad = await html(u.A, f.wZrusit);
    assert.ok(sklad.includes('Zrušit označení') && sklad.includes(`action="${await detail(f.wZrusit)}/sklad"`), 'se skladem akce zůstává');

    // Routa totéž: bez skladu 400 a značka zůstane, se skladem zpět na Základní informace.
    let res = await u.A.http.post(`/ucetnictvi/objednavky/${f.dilnaOdeslana.id}/sklad`, { akce: 'zrusit' });
    assert.equal(res.status, 400);
    assert.equal(await res.text(), 'E-shop do skladu neposílá, značku odeslání nejde zrušit.');
    assert.notEqual((await sql`SELECT warehouse_sent_at FROM shop_orders WHERE id = ${f.dilnaOdeslana.id}`)[0].warehouse_sent_at, null);
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.wZrusit.id}/sklad`, { akce: 'zrusit' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await detail(f.wZrusit, '?saved=1'));
    assert.equal((await sql`SELECT warehouse_sent_at FROM shop_orders WHERE id = ${f.wZrusit.id}`)[0].warehouse_sent_at, null);

    // Nezaplacená dobírka bez skladu: k objednání u dodavatele, ale ne „Zaplaceno“.
    const dob = await html(u.A, f.bezEmailu);
    assert.match(dob, /data-sklad-stav="k_objednani"/);
    assert.ok(dob.includes('Dobírka – zboží je potřeba objednat u dodavatele.'));
    assert.ok(!dob.includes('Zaplaceno – zboží'));
    assert.ok((await html(u.A, f.karta)).includes('Zaplaceno – zboží je potřeba objednat u dodavatele.'), 'zaplacená karta beze změny');
  });

  test('výběr stavu u e-shopu se skladem: věta o expedici podle stavu skladu po přepnutí', async () => {
    const pristi = pristiExpedice(kadenceEshopu(f.terminovy));
    assert.ok(pristi, 'e-shop se zítřejší expedicí má termín');
    const VETY_SKLADU = /Do skladu|Sklad ji dostal|Příští expedice|z expedice do skladu/;
    const konci = (volba, veta, popis) => assert.ok(String(volba?.['data-potvrdit']).endsWith(veta), `${popis}: „${volba?.['data-potvrdit']}“`);
    const bez = (volba, popis) => assert.doesNotMatch(String(volba?.['data-potvrdit'] ?? ''), VETY_SKLADU, popis);

    // Čeká na expedici (zaplacená karta).
    let v = await volbyPodle(f.wCeka);
    konci(v['Vyřízena'], ' Vyřízení ji z expedice do skladu nevyřadí.', 'ceka → Vyřízena');
    konci(v['Stornována'], 'Do skladu už nepůjde.', 'ceka → Stornována');
    konci(v['Přijata'], 'Platba kartou se pak pro expedici do skladu nepočítá jako zaplacená, pro podání balíku ano. Do skladu pak nepůjde.', 'ceka → Přijata');

    // Nezaplacená karta: Vyřízená se pro expedici počítá jako zaplacená.
    v = await volbyPodle(f.wNeplati);
    konci(v['Vyřízena'], ` Do skladu pak půjde v příští expedici (${pristi}).`, 'neplati → Vyřízena');
    bez(v['Stornována'], 'neplati → Stornována');

    // Po přepnutí ji expedice zadrží znovu (důvod z minula zůstává).
    v = await volbyPodle(f.wZadrzena);
    konci(v['Vyřízena'], ` Příští expedice (${pristi}) ji zkusí poslat znovu, minule ji zadržela.`, 'blokovano → Vyřízena');

    // Sklad ji už má: storno mu nikdo neoznámí, ostatní volby bez vět o skladu.
    v = await volbyPodle(f.wOdeslana);
    konci(v['Stornována'], 'Sklad ji dostal 15. 12. 2026, storno mu dejte vědět sami.', 'odeslano → Stornována');
    bez(v['Vyřízena'], 'odeslano → Vyřízena');
    bez(v['Přijata'], 'odeslano → Přijata');

    // Bez dnů expedice i neaktivní e-shop: automat neposílá.
    konci((await volbyPodle(f.wRucne))['Vyřízena'], ' Do skladu ji pak půjde poslat ručně, automat neposílá.', 'bez dnů');
    v = await volbyPodle(f.wNeaktivni);
    konci(v['Vyřízena'], ' Do skladu ji pak půjde poslat ručně, automat neposílá.', 'neaktivní e-shop');
    assert.ok(!v['Vyřízena']['data-potvrdit'].includes('příští expedici'));

    // E-shop bez skladu: žádná věta o skladu u žádné volby, ani u objednávky z doby, kdy sklad měl.
    for (const o of [f.karta, f.prevod, f.bezEmailu, f.dilnaOdeslana]) {
      for (const x of Object.values(await volbyPodle(o))) bez(x, `${o.order_number} ${x.value}`);
    }
  });

  test('Doklady u objednávky z nabídky: poslední věta podle skladu, bez zboží žádná', async () => {
    const zacatek = 'Objednávka je ze schválené nabídky: hned po zaplacení zálohové faktury se vystaví a zákazníkovi odešle konečná faktura s datem plnění v den platby.';
    const veta = async (o) => {
      const m = /<p [^>]*data-faktura-po-zaplaceni>([^<]*)<\/p>/.exec(await html(u.A, o, '?tab=doklady'));
      assert.ok(m, `${o.order_number}: věta o faktuře po zaplacení`);
      return m[1];
    };
    assert.equal(await veta(f.nabidkaDilna), `${zacatek} Zboží u dodavatele objednáte až potom.`);
    assert.equal(await veta(f.nabidkaSklad), `${zacatek} Do skladu objednávka půjde až potom.`);
    assert.equal(await veta(f.nabidkaPrace), zacatek, 'jen práce a doprava: nic se neobjednává ani neposílá');
  });

  test('zakázka na míru: příze jde pletařce, balík zákazníkovi až po přepnutí poptávky', async () => {
    const skladem = 'Zboží je skladem (zjištěno při Objednat u dodavatele 16. 12. v 10:30) – ';
    const IKONOU = ['podat', 'Zatím nepodaný. Podáte ho ikonou balíku v záhlaví.'];
    for (const [popis, o, kam, [stavBaliku, balik], eshop] of [
      ['na míru, balík zákazníkovi', f.miru, 'příze jde pletařce', ['nelze', 'Balík se podá, až poptávku přepnete na Poslat zákazníkovi.'], f.sKroky.slug],
      ['na míru, balík s přízí pletařce', f.miruPletarce, 'příze jde pletařce', IKONOU, `det-${r}`],
      ['nabídka jen se zbožím', f.zbozi, 'připraveno k odeslání zákazníkovi', IKONOU, `det-${r}`],
    ]) {
      const seznam = await (await u.A.http.get(`/ucetnictvi/objednavky?eshop=${eshop}`)).text();
      const t = await html(u.A, o);
      const radek = (atribut) => new RegExp(`<dd[^>]* ${atribut}>([\\s\\S]*?)</dd>`).exec(t)?.[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      assert.equal(radek('data-sklad-stav="naskladneno"'), `${skladem}${kam}.`, `${popis}: řádek Sklad`);
      assert.equal(radek(`data-balik-stav="${stavBaliku}"`), balik, `${popis}: řádek Balík`);
      // Bublina ikony ve sloupci Sklad seznamu objednávek.
      const vSeznamu = seznam.slice(seznam.indexOf(`class="radek-odkaz">${o.order_number}<`)).split('</tr>')[0];
      assert.ok(vSeznamu.includes(`${skladem}${kam}`), `${popis}: seznam objednávek`);
    }
  });

  test('zakázka na míru se vyřídí sama, až dopravce převezme balík s hotovým kusem: detail, seznam i okno storna', async () => {
    const cisty = (t) => t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const cti = async (o) => {
      const t = await html(u.A, o);
      const radek = (atribut) => cisty(new RegExp(`<dd[^>]* ${atribut}[^>]*>([\\s\\S]*?)</dd>`).exec(t)?.[1] ?? '');
      const storno = volby(vyber(t).html).find((x) => x.value === 'Stornována')?.['data-potvrdit'] ?? '';
      return { vyrizeni: radek('data-vyrizeni-sledovani'), sklad: radek('data-sklad-stav'), storno };
    };
    const SAMA = 'Jakmile Zásilkovna převezme balík s hotovým kusem, objednávka se vyřídí sama';
    const RUCNE = 'Stav můžete přepnout i ručně v záhlaví.';
    const SKLAD = 'Bez zboží (jen práce nebo doprava), vyřídí se sama, až Zásilkovna převezme balík s hotovým kusem';
    const SKLAD_RUCNE = 'Bez zboží (jen práce nebo doprava), Vyřízenou ji označte ručně';

    assert.equal((await cti(f.miru)).vyrizeni, `${SAMA}. ${RUCNE}`, 'se zbožím');
    const prace = await cti(f.miruPrace);
    assert.deepEqual([prace.vyrizeni, prace.sklad], [`${SAMA}. ${RUCNE}`, SKLAD], 'jen práce');
    assert.doesNotMatch(prace.storno, /převzetí/, 'balík ještě není');
    assert.equal((await cti(f.miruDobirka)).vyrizeni, `${SAMA} a zákazník dostane e-mail s fakturou. ${RUCNE}`, 'dobírka: faktura vznikne až vyřízením');
    for (const [popis, o] of [['balík s přízí pletařce', f.miruPletarce], ['nabídka jen se zbožím', f.zbozi], ['práce, ale ne na míru', f.nabidkaPrace]]) {
      assert.equal((await cti(o)).vyrizeni, '', popis);
    }
    assert.equal((await cti(f.nabidkaPrace)).sklad, SKLAD_RUCNE, 'práce, ale ne na míru');

    // Bublina ve sloupci Sklad seznamu objednávek.
    const vSeznamu = async (o) => {
      const t = await (await u.A.http.get(`/ucetnictvi/objednavky?eshop=${f.sKroky.slug}`)).text();
      return t.slice(t.indexOf(`class="radek-odkaz">${o.order_number}<`)).split('</tr>')[0];
    };
    assert.ok((await vSeznamu(f.miruPrace)).includes(`title="${SKLAD}"`), 'seznam');

    // Zrušenou poptávku ani kus předaný mimo balík (bez čísla zásilky) převzetí nevyřídí, nikde se to neslibuje.
    const stavPoptavky = (o, stav) => sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${`tst-det-${r}-${o.order_number}-q`}`;
    const FAKTURA_SAMA = 'Faktura se vystaví a odešle zákazníkovi sama, jakmile Zásilkovna převezme zásilku.';
    assert.ok((await html(u.A, f.miruDobirka, '?tab=doklady')).includes(FAKTURA_SAMA), 'dobírka čeká na balík');
    for (const [stav, sklad] of [
      ['zrusena', 'Bez zboží (jen práce nebo doprava), poptávka je zrušená, stornujte i objednávku'],
      ['odeslana_zakaznikovi', SKLAD_RUCNE], ['hotova', SKLAD_RUCNE],
    ]) {
      for (const o of [f.miruPrace, f.miruDobirka]) {
        await stavPoptavky(o, stav);
        const t = await cti(o);
        assert.deepEqual([t.vyrizeni, t.sklad], ['', sklad], `${stav}: ${o.order_number}`);
        assert.ok((await vSeznamu(o)).includes(`title="${sklad}"`), `${stav}: seznam`);
      }
      assert.ok(!(await html(u.A, f.miruDobirka, '?tab=doklady')).includes(FAKTURA_SAMA), `${stav}: Doklady`);
    }

    // S číslem zásilky storno řekne, že ji převzetí už nevyřídí.
    await sql`UPDATE shop_orders SET tracking_number = 'Z1234567890' WHERE id = ${f.miruPrace.id}`;
    const sBalikem = await cti(f.miruPrace);
    assert.match(sBalikem.storno, /Po převzetí zásilky se už sama nevyřídí\./);
    assert.deepEqual([sBalikem.vyrizeni, sBalikem.sklad], [`${SAMA}. ${RUCNE}`, SKLAD], 'Hotová, kus jede v balíku');
    // Dávno doručený balík ji už nevyřídí a tu, kterou automat vyřídil a člověk vrátil, taky ne.
    await sql`UPDATE shop_orders SET doruceno_at = NOW() - INTERVAL '61 days' WHERE id = ${f.miruPrace.id}`;
    const davno = await cti(f.miruPrace);
    assert.deepEqual([davno.vyrizeni, davno.sklad], ['', SKLAD_RUCNE], 'doručená před víc než 60 dny');
    await sql`UPDATE shop_orders SET doruceno_at = NOW(), auto_fulfilled_at = '2026-12-16T09:00:00Z' WHERE id = ${f.miruPrace.id}`;
    const vracena = await cti(f.miruPrace);
    assert.match(vracena.vyrizeni, /^Vyřízena automaticky 16\. 12\. 2026/);
    assert.equal(vracena.sklad, SKLAD_RUCNE);
    assert.doesNotMatch(vracena.storno, /převzetí/);
    assert.ok((await vSeznamu(f.miruPrace)).includes(`title="${SKLAD_RUCNE}"`), 'seznam');
  });

  test('potvrzení platby jen na Základních informacích, připomínka a řetěz dokladů na Dokladech', async () => {
    // Zálohová teď nezaplacená (zrušené spárování): řádek varuje, nevypadá jako zaplacená objednávka.
    const potvrzeni = `color:var(--ton-varovani-text);margin:8px 0 0;" data-potvrzeni-platby>Potvrzení platby odesláno 16. 12. 2026 na ${f.prevod.email}, zálohová faktura ale teď zaplacená není.</p>`;
    const pripominka = `data-pripominka-platby>Připomínka platby odeslána 16. 12. 2026 na ${f.prevod.email}.</p>`;
    const z = await html(u.A, f.prevod);
    assert.ok(z.includes(potvrzeni), 'Základní informace');
    assert.ok((await html(u.A, f.prevodZaplaceny)).includes(
      `color:var(--ton-ok-text);margin:8px 0 0;" data-potvrzeni-platby>Potvrzení platby odesláno 16. 12. 2026 na ${f.prevodZaplaceny.email}.</p>`), 'zaplacená zálohová');
    assert.ok(!z.includes('data-pripominka-platby'));
    const d = await html(u.A, f.prevod, '?tab=doklady');
    assert.ok(d.includes(pripominka), 'Doklady');
    for (const [tab, t] of [['doklady', d], ['poznamka', await html(u.A, f.prevod, '?tab=poznamka')], ['ekonomika', await html(u.A, f.prevod, '?tab=ekonomika')]]) {
      assert.ok(!t.includes('data-potvrzeni-platby'), `${tab}: bez potvrzení platby`);
    }

    // Řetěz dokladů: karta jen na Dokladech, výsledek schválení (?prevod=) na každé záložce.
    assert.ok((await html(u.A, f.nabidkaDilna, '?tab=doklady')).includes('id="navazane"'));
    const hlaska = 'Objednávka vytvořena ze schválené nabídky.';
    for (const dotaz of ['?prevod=ok', '?tab=poznamka&prevod=ok', '?tab=ekonomika&prevod=ok', '?tab=doklady&prevod=ok']) {
      const t = await html(u.A, f.nabidkaDilna, dotaz);
      assert.ok(t.includes(hlaska), `${dotaz}: hláška`);
      assert.equal(t.includes('id="navazane"'), dotaz.includes('doklady'), `${dotaz}: karta řetězu jen na Dokladech`);
    }
    assert.ok(!(await html(u.A, f.nabidkaDilna, '?tab=poznamka')).includes(hlaska));
    assert.ok(!(await html(u.A, f.prevod, '?prevod=ok')).includes(hlaska), 'bez nabídky hláška k objednávce nepatří');
  });

  // Dotazy jen pro jednu záložku (potrebyZalozky): tabulka zamčená v jiné
  // transakci zdrží jen záložku, která z ní čte; ostatní odpoví hned.
  test('potvrzení platby, připomínka a řetěz dokladů se načítají jen na své záložce', async () => {
    const zamky = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    const otevri = (o, dotaz, signal) => fetch(BASE + dotaz, { headers: { cookie: u.A.cookie }, redirect: 'manual', signal });
    try {
      for (const [tabulka, o, pomale, rychle] of [
        ['potvrzeni_plateb', f.prevod, '', ['?tab=doklady', '?tab=poznamka', '?tab=ekonomika']],
        ['invoice_emails', f.prevod, '?tab=doklady', ['', '?tab=poznamka', '?tab=ekonomika']],
        ['poptavky', f.nabidkaDilna, '?tab=poznamka&prevod=ok', ['', '?tab=poznamka', '?tab=ekonomika']],
      ]) {
        const adresa = await detail(o);
        let pustit;
        const drzet = new Promise((res) => { pustit = res; });
        let zamceno;
        const zamcenoP = new Promise((res) => { zamceno = res; });
        const transakce = zamky.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '5s'`;
          await tx.unsafe(`LOCK TABLE ${tabulka} IN ACCESS EXCLUSIVE MODE`);
          zamceno();
          await drzet;
        });
        await zamcenoP;
        try {
          for (const dotaz of rychle) {
            const res = await otevri(o, adresa + dotaz, AbortSignal.timeout(4000));
            assert.equal(res.status, 200, `${tabulka}: ${dotaz || 'Základní informace'} z tabulky nečte`);
          }
          const ceka = otevri(o, adresa + pomale, AbortSignal.timeout(15000));
          const vyhral = await Promise.race([ceka.then(() => 'odpoved'), new Promise((res) => setTimeout(() => res('ceka'), 800))]);
          assert.equal(vyhral, 'ceka', `${tabulka}: ${pomale || 'Základní informace'} z tabulky čte`);
          pustit();
          await transakce;
          assert.equal((await ceka).status, 200);
        } finally {
          pustit();
          await transakce.catch(() => {});
        }
      }
    } finally {
      await zamky.end();
    }
  });

  test('změna stavu bez JavaScriptu: bez stavu beze změny zpět na záložku, neznámý stav 400', async () => {
    const stav = async () => (await sql`SELECT status FROM shop_orders WHERE id = ${f.karta.id}`)[0].status;
    const pred = await stav();
    let res = await u.A.http.post(`/ucetnictvi/objednavky/${f.karta.id}/stav`, { tab: 'doklady' });
    assert.equal(res.status, 302, 'stav z e-shopu je vypnutá volba, formulář ho neodešle');
    assert.equal(res.headers.get('location'), await detail(f.karta, '?tab=doklady'));
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.karta.id}/stav`, { status: '', tab: 'zakladni' });
    assert.equal(res.headers.get('location'), await detail(f.karta));
    res = await u.Z.http.post(`/ucetnictvi/objednavky/${f.karta.id}/stav`, { tab: 'ekonomika' });
    assert.equal(res.headers.get('location'), await detail(f.karta), 'bez práva ani tady na Ekonomiku');
    for (const status of ['Zaplaceno', 'Nesmysl']) {
      res = await u.A.http.post(`/ucetnictvi/objednavky/${f.karta.id}/stav`, { status, tab: 'doklady' });
      assert.equal(res.status, 400, status);
      assert.equal(await res.text(), 'Neplatný stav');
    }
    assert.equal(await stav(), pred, 'stav se nezměnil');
  });

  test('dlouhé údaje v kartách se zalomí (overflow-wrap)', async () => {
    assert.match(await html(u.A, f.dlouhyEmail), /\.obj-udaje dd \{ margin: 0; overflow-wrap: anywhere; \}/);
  });

  // Prohlížeč: rozepsaný nákup dopravy a změna stavu (okno to řekne, prohlížeč
  // se pak neptá, výběr během odeslání ukazuje „Ukládám…“), záhlaví na tabletu
  // a dlouhý e-mail na telefonu.
  test('v prohlížeči: změna stavu s rozepsanými úpravami, záhlaví na 820 px, e-mail na 390 px', async () => {
    const browser = await puppeteer.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const chyby = [];
      const dotazy = [];
      page.on('pageerror', (e) => chyby.push(e.message));
      page.on('dialog', async (d) => { dotazy.push(d.type()); await d.dismiss(); });
      await page.setViewport({ width: 1366, height: 900 });
      await page.setCookie({ name: 'sessionId', value: u.A.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
      // POST změny stavu o chvíli zdržet, ať je vidět stav během odeslání.
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/stav')) setTimeout(() => req.continue(), 1500);
        else req.continue();
      });
      const zvol = async (text) => {
        await page.click('form.obj-stav .vyber');
        await page.waitForSelector('.vyber-panel:not([hidden])');
        await page.evaluate((t) => [...document.querySelectorAll('.vyber-panel .vyber-volba')].find((x) => x.textContent.trim() === t).click(), text);
        await page.waitForFunction(() => document.querySelector('dialog.potvrzeni')?.open);
      };

      await page.goto(`${BASE}${await detail(f.upravy, '?tab=ekonomika&upravit=1')}`, { waitUntil: 'networkidle0' });
      await page.click('input[name="doprava_nakup"]', { clickCount: 3 });
      await page.keyboard.type('55');
      await zvol('Stornována');
      const okno = await page.evaluate(() => {
        const o = document.querySelector('dialog.potvrzeni');
        return {
          text: o.querySelector('.potvrzeni-text').hidden ? null : o.querySelector('.potvrzeni-text').textContent,
          popis: o.getAttribute('aria-describedby'),
          volba: document.getElementById('potvrzeniVolba')?.textContent,
        };
      });
      assert.ok(okno.text?.endsWith('Rozepsané úpravy se neuloží.'), `okno řekne, že se úpravy ztratí: ${okno.text}`);
      assert.equal(okno.popis, 'potvrzeniText potvrzeniVolba');
      assert.equal(okno.volba, 'Poslat zákazníkovi e-mail o stornu');

      // Stav během odeslání zapíše stránka sama do konzole: evaluate z testu
      // během čekající navigace umí viset do jejího konce. Bez vypnutí výběru
      // zápis nepřijde vůbec, test pak po 10 s skončí chybou, ne visí.
      const behem = Promise.race([
        new Promise((hotovo) => page.on('console', (m) => {
          if (m.text().startsWith('BEHEM ')) hotovo(JSON.parse(m.text().slice('BEHEM '.length)));
        })),
        new Promise((hotovo) => setTimeout(() => hotovo('výběr se nevypnul'), 10000)),
      ]);
      await page.evaluate(() => {
        const s = document.querySelector('form.obj-stav select');
        new MutationObserver((_, pozorovatel) => {
          if (!s.disabled) return;
          pozorovatel.disconnect();
          setTimeout(() => {
            const obal = s.closest('.vyber');
            console.log('BEHEM ' + JSON.stringify({
              hodnota: s.value, popisek: s.selectedOptions[0].label, ovladani: obal.querySelector('.vyber-text').textContent,
              vypnute: obal.getAttribute('aria-disabled'), busy: s.form.getAttribute('aria-busy'),
            }));
          }, 50);
        }).observe(s, { attributes: true, attributeFilter: ['disabled'] });
      });
      const odchod = page.waitForNavigation({ waitUntil: 'networkidle0' });
      await page.click('dialog.potvrzeni .potvrzeni-tlacitka .btn:last-child');
      assert.deepEqual(await behem, { hodnota: 'Stornována', popisek: 'Ukládám…', ovladani: 'Ukládám…', vypnute: 'true', busy: 'true' });
      await odchod;
      assert.deepEqual(dotazy, [], 'prohlížeč se na odchod neptal');
      assert.equal(new URL(page.url()).search, '?tab=ekonomika', 'zpět na Ekonomiku');
      assert.equal((await sql`SELECT status FROM shop_orders WHERE id = ${f.upravy.id}`)[0].status, 'Stornována');
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM ekonomika_objednavek WHERE order_id = ${f.upravy.id}`)[0].n, 0, 'rozepsaný nákup se neuložil');
      assert.equal(await page.evaluate(() => document.querySelector('form.obj-stav select').disabled), false, 'nová stránka má výběr zapnutý');

      // Tablet na výšku (obsah vedle menu): ikona balíku a výběr stavu na jednom řádku.
      await page.setViewport({ width: 820, height: 1000 });
      await page.goto(`${BASE}${await detail(f.karta)}`, { waitUntil: 'networkidle0' });
      const zahlavi = await page.evaluate(() => {
        const b = document.querySelector('.page-header-akce > .obj-balik').getBoundingClientRect();
        const s = document.querySelector('.page-header-akce > .obj-stav').getBoundingClientRect();
        return { stred: Math.abs((b.top + b.bottom) / 2 - (s.top + s.bottom) / 2), vedle: s.left >= b.right, preteka: document.documentElement.scrollWidth > innerWidth };
      });
      assert.ok(zahlavi.stred < 2 && zahlavi.vedle, `balík a stav vedle sebe: ${JSON.stringify(zahlavi)}`);
      assert.equal(zahlavi.preteka, false);

      // Telefon: dlouhý e-mail se zalomí uvnitř karty Zákazník.
      await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
      await page.goto(`${BASE}${await detail(f.dlouhyEmail)}`, { waitUntil: 'networkidle0' });
      const email = await page.evaluate(() => {
        const a = document.querySelector('a[href^="mailto:"]');
        const karta = a.closest('.card').getBoundingClientRect();
        const r = a.getBoundingClientRect();
        return { pravy: Math.round(r.right), karta: Math.round(karta.right), radku: a.getClientRects().length };
      });
      assert.ok(email.pravy <= email.karta, `e-mail končí v kartě: ${JSON.stringify(email)}`);
      assert.ok(email.radku > 1, 'e-mail se zalomil');
      assert.deepEqual(chyby, []);
    } finally {
      await browser.close();
    }
  });

  test('v prohlížeči: okno storna s e-mailem i dobropisem, odškrtnutý dobropis se neodešle', async () => {
    const browser = await puppeteer.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const chyby = [];
      const odeslano = [];
      page.on('pageerror', (e) => chyby.push(e.message));
      page.on('dialog', async (d) => { chyby.push(`dotaz prohlížeče: ${d.type()}`); await d.dismiss(); });
      await page.setViewport({ width: 1366, height: 900 });
      await page.setCookie({ name: 'sessionId', value: u.A.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
      // Odeslání změny stavu zachytit a odpovědět místo serveru: dobropis ani storno nevznikne.
      await page.setRequestInterception(true);
      page.on('request', async (req) => {
        if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/stav')) {
          odeslano.push(new URLSearchParams(req.postData() ?? await req.fetchPostData() ?? ''));
          req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!DOCTYPE html><title>ok</title><p>zachyceno</p>' });
        } else req.continue();
      });
      const zvol = async (text) => {
        await page.click('form.obj-stav .vyber');
        await page.waitForSelector('.vyber-panel:not([hidden])');
        await page.evaluate((t) => [...document.querySelectorAll('.vyber-panel .vyber-volba')].find((x) => x.textContent.trim() === t).click(), text);
        await page.waitForFunction(() => document.querySelector('dialog.potvrzeni')?.open);
      };
      const okno = () => page.evaluate(() => {
        const o = document.querySelector('dialog.potvrzeni');
        return {
          popis: o.getAttribute('aria-describedby'),
          volby: [...o.querySelectorAll('label.potvrzeni-volba')].filter((l) => !l.hidden)
            .map((l) => [l.querySelector('span').id, l.querySelector('span').textContent, l.querySelector('input').checked]),
          poradi: [...o.querySelectorAll('label.potvrzeni-volba, .potvrzeni-tlacitka')].map((x) => x.className),
        };
      });
      const adresa = `${BASE}${await detail(f.sFakturou)}`;
      const cislo = `FDT${f.sFakturou.order_number}`;
      const obeVolby = [
        ['potvrzeniVolba', 'Poslat zákazníkovi e-mail o stornu', true],
        ['potvrzeniVolba2', `Vystavit dobropis k faktuře ${cislo} na 321,00 CZK`, true],
      ];

      await page.goto(adresa, { waitUntil: 'networkidle0' });
      assert.equal(await page.evaluate(() => document.querySelector('[data-dobropis-pri-stornu]').disabled), false, 'skript pole zapnul');
      await zvol('Stornována');
      assert.deepEqual(await okno(), {
        popis: 'potvrzeniText potvrzeniVolba potvrzeniVolba2', volby: obeVolby,
        poradi: ['potvrzeni-volba', 'potvrzeni-volba', 'potvrzeni-tlacitka'],
      });
      // Zpět: nic se neodešle, výběr se vrátí. Okno jiné volby už dobropis nemá.
      await page.click('dialog.potvrzeni .potvrzeni-tlacitka .btn:first-child');
      await page.waitForFunction(() => !document.querySelector('dialog.potvrzeni').open);
      assert.equal(await page.evaluate(() => document.querySelector('form.obj-stav select').value), 'Zaplaceno');
      await zvol('Přijata');
      assert.deepEqual((await okno()).volby, [], 'Přijata bez zaškrtávátek');
      assert.equal((await okno()).popis, 'potvrzeniText');
      await page.click('dialog.potvrzeni .potvrzeni-tlacitka .btn:first-child');
      await page.waitForFunction(() => !document.querySelector('dialog.potvrzeni').open);
      // Znovu storno: zase přesně dvě volby (žádná zdvojená), odškrtnout dobropis a potvrdit.
      await zvol('Stornována');
      assert.deepEqual((await okno()).volby, obeVolby);
      await page.click('#potvrzeniVolba2');
      assert.deepEqual((await okno()).volby[1], [...obeVolby[1].slice(0, 2), false]);
      let odchod = page.waitForNavigation({ waitUntil: 'load' });
      await page.click('dialog.potvrzeni .potvrzeni-tlacitka .btn:last-child');
      await odchod;
      assert.equal(odeslano.length, 1);
      assert.equal(odeslano[0].get('status'), 'Stornována');
      assert.equal(odeslano[0].get('send_email'), 'on');
      assert.equal(odeslano[0].has('dobropis'), false, 'odškrtnutý dobropis se neodešle');

      // Výchozí stav: e-mail i dobropis zaškrtnuté a odeslané.
      await page.goto(adresa, { waitUntil: 'networkidle0' });
      await zvol('Stornována');
      assert.deepEqual((await okno()).volby, obeVolby);
      odchod = page.waitForNavigation({ waitUntil: 'load' });
      await page.click('dialog.potvrzeni .potvrzeni-tlacitka .btn:last-child');
      await odchod;
      assert.equal(odeslano.length, 2);
      assert.equal(odeslano[1].get('status'), 'Stornována');
      assert.equal(odeslano[1].get('send_email'), 'on');
      assert.equal(odeslano[1].get('dobropis'), 'on');

      // Bez e-mailu: v okně jen dobropis jako první volba.
      await page.goto(`${BASE}${await detail(f.sFakturouBezEmailu)}`, { waitUntil: 'networkidle0' });
      await zvol('Stornována');
      assert.deepEqual(await okno(), {
        popis: 'potvrzeniText potvrzeniVolba',
        volby: [['potvrzeniVolba', `Vystavit dobropis k faktuře FDT${f.sFakturouBezEmailu.order_number} na 321,00 CZK`, true]],
        poradi: ['potvrzeni-volba', 'potvrzeni-tlacitka'],
      });
      await page.click('dialog.potvrzeni .potvrzeni-tlacitka .btn:first-child');

      // Zachycené odeslání nic nezměnilo.
      assert.equal((await sql`SELECT status FROM shop_orders WHERE id = ${f.sFakturou.id}`)[0].status, 'Zaplaceno');
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM accounting_invoices WHERE order_id = ${f.sFakturou.id}`)[0].n, 1);
      assert.deepEqual(chyby, []);
    } finally {
      await browser.close();
    }
  });
});
