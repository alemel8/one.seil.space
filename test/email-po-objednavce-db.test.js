// Automatický e-mail po objednávce (src/email-po-objednavce.js) – potřebuje
// databázi, běžící server ne:
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/email-po-objednavce-db.test.js
//
// Odeslání je podstrčené, nikam se nic neposílá. Zakládá si vlastní e-shop
// v testovací měně XTS a objednávky s náhodnou částí, po sobě uklidí.
//
// Hlídá hlavně, aby e-mail nešel k objednávce, u které zákazník nemohl
// odmítnout (před zapnutím), nešel odhlášeným, k vráceným zásilkám
// a zakázkám na míru, nešel dvakrát a stálému zákazníkovi nejvýš jednou
// za ROZESTUP_DNI dní.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  DRUH, ROZESTUP_DNI, VYCHOZI, najdiKOdeslani, nastaveniPoObjednavce, odesliPoObjednavce, prehledPoObjednavce,
  tikPoObjednavce, ulozNastaveni,
} from '../src/email-po-objednavce.js';
import { odhlasitAdresu } from '../src/rozesilky.js';
import { closeAll } from '../src/db.js';

const url = process.env.DATABASE_URL ?? '';
const PRESKOCIT = !url && 'bez DATABASE_URL';
if (url && !/@(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  throw new Error('Test zakládá a maže objednávky – pusť ho jen proti lokální databázi');
}

const r = crypto.randomBytes(4).toString('hex');
const DEN = 24 * 3600_000;
// Zapnuto 1. 10. 2026, „teď“ je úterý 10. 11. 2026 v 11:00 pražského času.
const ZAPNUTO = new Date('2026-10-01T00:00:00Z');
const NYNI = new Date('2026-11-10T10:00:00Z');
const OBSAH = { predmet: VYCHOZI.predmet, nadtitulek: VYCHOZI.nadtitulek, nadpis: VYCHOZI.nadpis, text: VYCHOZI.text };
let sql;
const uklid = { shops: [], poptavky: [] };
let poradi = 0;

async function eshop() {
  const [s] = await sql`
    INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to, odhlaseni_na_webu)
    VALUES (${`po-${r}-${uklid.shops.length}`}, ${`Po objednávce ${r}`}, 'https://dilna.example.invalid', TRUE,
            'Dílna test', 'noreply@example.invalid', 'info@example.invalid', TRUE)
    RETURNING id`;
  uklid.shops.push(s.id);
  return s.id;
}

/** Objednávka; `vytvoreno` je Date, `over` přepíše stav, e-mail a zásilku. */
async function objednavka(shopId, vytvoreno, over = {}) {
  poradi += 1;
  const o = { status: 'Vyřízena', email: `zakaznik-${r}@example.invalid`, packet: '', ...over };
  const id = `TEST-PO-${r}-${poradi}`;
  await sql`
    INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, first_name, last_name,
                             total_price, currency, packet_status, created_at)
    VALUES (${id}, ${shopId}, ${`PO${r}${poradi}`}, ${o.status}, 'Dobírka', ${o.email}, 'Jana', 'Test',
            ${300 + poradi}, 'XTS', ${o.packet}, ${vytvoreno})`;
  return id;
}

const pred = (dni) => new Date(NYNI.getTime() - dni * DEN);

function posta({ chyba = false } = {}) {
  const odeslane = [];
  const odeslat = async (zprava) => {
    if (chyba) throw new Error('Resend 500');
    odeslane.push(zprava);
    return { id: `re_${odeslane.length}`, subject: zprava.subject };
  };
  return { odeslane, odeslat };
}

const kandidati = async (shopId, now = NYNI) => (await najdiKOdeslani(sql, { now, shopId, limit: 100 })).map((k) => k.id);

describe('e-mail po objednávce nad databází', { skip: PRESKOCIT }, () => {
  before(() => {
    sql = postgres(url, { max: 3, onnotice: () => {} });
  });

  after(async () => {
    if (!sql) return;
    if (uklid.poptavky.length) await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    if (uklid.shops.length) {
      await sql`DELETE FROM emaily_po_objednavce WHERE shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    }
    await sql.end();
    await closeAll();
  });

  test('nastavení: výchozí vypnuté, zapnuto_od jen při zapnutí, kontrola dní a textu', async () => {
    const shopId = await eshop();
    const vychozi = await nastaveniPoObjednavce(sql, shopId);
    assert.equal(vychozi.zapnuto, false);
    assert.equal(vychozi.ulozeno, false);
    assert.equal(vychozi.predmet, VYCHOZI.predmet);

    const ulozene = await ulozNastaveni(sql, shopId, { zapnuto: false, dni: 30, obsah: OBSAH });
    assert.equal(ulozene.zapnuto_od, null);
    const zapnute = await ulozNastaveni(sql, shopId, { zapnuto: true, dni: 30, obsah: OBSAH }, { now: ZAPNUTO });
    assert.equal(zapnute.zapnuto_od.toISOString(), ZAPNUTO.toISOString());
    const upravene = await ulozNastaveni(sql, shopId, { zapnuto: true, dni: 45, obsah: OBSAH }, { now: NYNI });
    assert.equal(upravene.zapnuto_od.toISOString(), ZAPNUTO.toISOString(), 'úprava zapnutého zapnuto_od nemění');
    assert.equal(upravene.dni, 45);
    const vypnute = await ulozNastaveni(sql, shopId, { zapnuto: false, dni: 45, obsah: OBSAH }, { now: NYNI });
    assert.equal(vypnute.zapnuto_od.toISOString(), ZAPNUTO.toISOString());
    const znovu = await ulozNastaveni(sql, shopId, { zapnuto: true, dni: 45, obsah: OBSAH }, { now: NYNI });
    assert.equal(znovu.zapnuto_od.toISOString(), NYNI.toISOString(), 'opětovné zapnutí začíná znovu');

    await assert.rejects(ulozNastaveni(sql, shopId, { zapnuto: false, dni: 6, obsah: OBSAH }), RangeError);
    await assert.rejects(ulozNastaveni(sql, shopId, { zapnuto: false, dni: 'x', obsah: OBSAH }), RangeError);
    await assert.rejects(ulozNastaveni(sql, shopId, { zapnuto: true, dni: 30, obsah: { ...OBSAH, text: '' } }), RangeError);
    assert.equal((await ulozNastaveni(sql, shopId, { zapnuto: false, dni: 30, obsah: { ...OBSAH, text: '' } })).text, '', 'vypnutý jde uložit i bez textu');
  });

  test('web bez stránky pro odhlášení: zapnout nejde a už zapnutý e-mail neodejde', async () => {
    const shopId = await eshop();
    await ulozNastaveni(sql, shopId, { zapnuto: true, dni: 30, obsah: OBSAH }, { now: new Date('2026-09-01T00:00:00Z') });
    const obj = await objednavka(shopId, pred(31), { email: `bez-odhlaseni-${r}@example.invalid` });
    assert.deepEqual(await kandidati(shopId), [obj]);

    await sql`UPDATE shops SET odhlaseni_na_webu = FALSE WHERE id = ${shopId}`;
    assert.deepEqual(await kandidati(shopId), [], 'zapnutý e-mail bez stránky pro odhlášení nikoho nevybere');
    const { odeslane, odeslat } = posta();
    await tikPoObjednavce(null, { sql, now: NYNI, odeslat, shopId, pauzaMs: 0 });
    assert.equal(odeslane.length, 0);

    await assert.rejects(ulozNastaveni(sql, shopId, { zapnuto: true, dni: 30, obsah: OBSAH }), RangeError);
    assert.equal((await ulozNastaveni(sql, shopId, { zapnuto: false, dni: 30, obsah: OBSAH })).zapnuto, false, 'vypnout jde vždy');
  });

  test('výběr: jen Vyřízené po zapnutí, ve stáří dni až dni + 14, bez vrácených, zakázek a odhlášených', async () => {
    // Zapnuto dávno, ať okno hlídá jen stáří (hranice zapnutí je níž).
    const shopId = await eshop();
    await ulozNastaveni(sql, shopId, { zapnuto: true, dni: 30, obsah: OBSAH }, { now: new Date('2026-09-01T00:00:00Z') });
    const a = (nazev) => `${nazev}-${r}@example.invalid`;

    // Okraje okna o 0,1 dne (2,4 h), ať je nerozhodí přechod na zimní čas
    // (interval dní se v Postgresu počítá v kalendářních dnech).
    const ok = await objednavka(shopId, pred(30.1), { email: ` ${a('OK').toUpperCase()} ` });
    const nejstarsi = await objednavka(shopId, pred(43.9), { email: a('nejstarsi') });
    await objednavka(shopId, pred(29.9), { email: a('mlada') });
    await objednavka(shopId, pred(44.1), { email: a('stara') });
    await objednavka(shopId, pred(35), { email: a('prijata'), status: 'Přijata' });
    await objednavka(shopId, pred(35), { email: a('storno'), status: 'Stornována' });
    await objednavka(shopId, pred(35), { email: a('vracena'), packet: 'returned' });
    await objednavka(shopId, pred(35), { email: a('vraci-se'), packet: 'posted back' });
    const dorucena = await objednavka(shopId, pred(35), { email: a('dorucena'), packet: 'delivered' });
    await objednavka(shopId, pred(35), { email: 'bez-adresy' });
    await objednavka(shopId, pred(35), { email: a('odhlasena') });
    await odhlasitAdresu(sql, shopId, a('odhlasena'), 'pokladna');

    // Zakázka na míru: objednávka ze schválené nabídky.
    const zakazka = await objednavka(shopId, pred(35), { email: a('zakazka') });
    const poptavka = `tst-po-p-${r}`;
    await sql`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${poptavka}, ${`P${r}`}, ${shopId})`;
    uklid.poptavky.push(poptavka);
    await sql`INSERT INTO nabidky (id, cislo, poptavka_id, stav, shop_order_id) VALUES (${`tst-po-n-${r}`}, ${`N${r}`}, ${poptavka}, 'schvalena', ${zakazka})`;

    const vybrane = await kandidati(shopId);
    assert.deepEqual(vybrane.sort(), [ok, nejstarsi, dorucena].sort());
    const [k] = await najdiKOdeslani(sql, { now: NYNI, shopId, orderId: ok });
    assert.equal(k.email, a('ok'), 'adresa malými písmeny bez mezer');

    // Zapnuto uprostřed okna: objednávka těsně před zapnutím nejde, těsně po ano.
    const pozde = await eshop();
    const zapnutoPozde = pred(36);
    await ulozNastaveni(sql, pozde, { zapnuto: true, dni: 30, obsah: OBSAH }, { now: zapnutoPozde });
    await objednavka(pozde, new Date(zapnutoPozde.getTime() - 1000), { email: a('pred-zapnutim') });
    const poZapnuti = await objednavka(pozde, new Date(zapnutoPozde.getTime() + 1000), { email: a('po-zapnuti') });
    assert.deepEqual(await kandidati(pozde), [poZapnuti]);

    // Jiný e-shop bez zapnutí nic.
    const vypnuty = await eshop();
    await objednavka(vypnuty, pred(30));
    assert.deepEqual(await kandidati(vypnuty), []);
    await ulozNastaveni(sql, vypnuty, { zapnuto: false, dni: 30, obsah: OBSAH }, { now: ZAPNUTO });
    assert.deepEqual(await kandidati(vypnuty), [], 'uložené, ale vypnuté');
  });

  test('odeslání: zápis do deníku, podruhé nic, stálý zákazník jednou za 60 dní', async () => {
    const shopId = await eshop();
    await ulozNastaveni(sql, shopId, { zapnuto: true, dni: 30, obsah: OBSAH }, { now: ZAPNUTO });
    const adresa = `stala-${r}@example.invalid`;
    const prvni = await objednavka(shopId, pred(36), { email: adresa });
    const druha = await objednavka(shopId, pred(32), { email: adresa.toUpperCase() });

    const p = posta();
    const v = await tikPoObjednavce(null, { sql, now: NYNI, odeslat: p.odeslat, shopId, pauzaMs: 0 });
    assert.deepEqual(v, { kandidatu: 2, odeslane: [`PO${r}${poradi - 1}`] });
    assert.equal(p.odeslane.length, 1, 'dvě objednávky téže adresy = jeden e-mail');
    const z = p.odeslane[0];
    assert.equal(z.to, adresa);
    assert.equal(z.subject, VYCHOZI.predmet);
    assert.match(z.html, /e-shopu Po objednávce [0-9a-f]+ jednou po nákupu/);
    assert.match(z.odhlasitPost, /^https:\/\/dilna\.example\.invalid\/api\/odhlaseni\?t=[A-Za-z0-9_-]{32}$/);
    assert.match(z.html, /href="mailto:info@example\.invalid\?subject=M%C5%AFj%20v%C3%BDtvor"/);

    const denik = await sql`SELECT order_id, email, stav, resend_id, created_at FROM emaily_po_objednavce WHERE shop_id = ${shopId}`;
    assert.equal(denik.length, 1);
    assert.equal(denik[0].order_id, prvni);
    assert.equal(denik[0].stav, 'odeslano');
    assert.equal(denik[0].resend_id, 're_1');
    assert.equal(denik[0].created_at.toISOString(), NYNI.toISOString());

    assert.deepEqual(await kandidati(shopId), [], 'druhá objednávka čeká na rozestup');
    assert.deepEqual(await odesliPoObjednavce(sql, { id: prvni, shop_id: shopId, email: adresa }, { now: NYNI, odeslat: p.odeslat }), { vysledek: 'preskoceno' });
    assert.deepEqual(await kandidati(shopId, new Date(NYNI.getTime() + 13 * DEN)), [], 'ještě v okně, ale do 60 dní');

    // Po 60 dnech by druhá objednávka už byla mimo okno; nová objednávka po rozestupu projde.
    const pozdeji = new Date(NYNI.getTime() + (ROZESTUP_DNI + 1) * DEN);
    const treti = await objednavka(shopId, new Date(pozdeji.getTime() - 31 * DEN), { email: adresa });
    assert.deepEqual(await kandidati(shopId, pozdeji), [treti]);
    assert.ok(!(await kandidati(shopId, pozdeji)).includes(druha));
  });

  test('chyba odeslání se zapíše a znovu nezkouší', async () => {
    const shopId = await eshop();
    await ulozNastaveni(sql, shopId, { zapnuto: true, dni: 30, obsah: OBSAH }, { now: ZAPNUTO });
    const id = await objednavka(shopId, pred(31), { email: `chyba-${r}@example.invalid` });
    const [k] = await najdiKOdeslani(sql, { now: NYNI, shopId });
    assert.deepEqual(await odesliPoObjednavce(sql, k, { now: NYNI, odeslat: posta({ chyba: true }).odeslat }), { vysledek: 'chyba', chyba: 'Resend 500' });
    const [d] = await sql`SELECT stav, chyba FROM emaily_po_objednavce WHERE order_id = ${id}`;
    assert.deepEqual({ ...d }, { stav: 'chyba', chyba: 'Resend 500' });
    assert.deepEqual(await kandidati(shopId), []);
    // Chyba nepočítá do rozestupu: jiná objednávka téže adresy projde.
    const dalsi = await objednavka(shopId, pred(30.5), { email: `chyba-${r}@example.invalid` });
    assert.deepEqual(await kandidati(shopId), [dalsi]);

    const prehled = await prehledPoObjednavce(sql, shopId, { now: NYNI });
    assert.equal(prehled.chyb, 1);
    assert.equal(prehled.odeslano, 0);
    assert.equal(prehled.posledni[0].order_number, `PO${r}${poradi - 1}`);
  });

  test('dvě odeslání téže adresy najednou pošlou jeden e-mail', async () => {
    const shopId = await eshop();
    await ulozNastaveni(sql, shopId, { zapnuto: true, dni: 30, obsah: OBSAH }, { now: ZAPNUTO });
    const adresa = `soubeh-${r}@example.invalid`;
    await objednavka(shopId, pred(33), { email: adresa });
    await objednavka(shopId, pred(34), { email: adresa });
    const k = await najdiKOdeslani(sql, { now: NYNI, shopId });
    assert.equal(k.length, 2);
    const p = posta();
    const pomale = async (z) => { await new Promise((res) => setTimeout(res, 30)); return p.odeslat(z); };
    const vysledky = await Promise.all(k.map((x) => odesliPoObjednavce(sql, x, { now: NYNI, odeslat: pomale })));
    assert.deepEqual(vysledky.map((v) => v.vysledek).sort(), ['odeslano', 'preskoceno']);
    assert.equal(p.odeslane.length, 1);
  });

  test('mimo 9 až 20 hodin plánovač nic nedělá', async () => {
    const v = await tikPoObjednavce(null, { sql, now: new Date('2026-11-10T21:00:00Z'), odeslat: posta().odeslat, pauzaMs: 0 });
    assert.deepEqual(v, { preskoceno: 'mimo-cas' });
    assert.equal(DRUH, 'po_objednavce');
  });
});
