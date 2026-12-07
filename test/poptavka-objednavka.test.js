// Převod poptávky na Přijatou objednávku e-shopu (src/poptavky-objednavka.js).
//
// Část A jde bez serveru a databáze: údaje z formuláře, předvyplnění
// z poptávky a karta Objednávka na detailu. Část B s lokální databází
// v procesu testu: překážky, převod převodem i dobírkou (objednávka, řádky,
// číslo, stav poptávky jen dopředu, historie, CRM, zálohovka i se
// SHOP_SENDS_PAYMENT_EMAIL), přednost kontaktu z poptávky a dvojklik.
// Část C proti běžícímu serveru: routa, právo, chyba formuláře a odkaz
// z detailu objednávky zpět na poptávku.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/poptavka-objednavka.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { vykresliStranku } from './pomocnici/render.js';
import {
  PLATBY_OBJEDNAVKY, PREKAZKY_OBJEDNAVKY, objednavkaZPoptavky, prekazkaObjednavky, udajeObjednavkyZFormulare,
  vychoziUdajeObjednavky,
} from '../src/poptavky-objednavka.js';
import { issueProformaForOrder } from '../src/routes/eshop-api.js';
import { STAVY_POPTAVEK, KATEGORIE_PRILOH_POPTAVKY, ZDROJE_POPTAVEK, stavyProEshop, zalozPoptavku } from '../src/poptavky.js';
import { JAZYKY } from '../src/routes/poptavky.js';
import { sVzhledem } from '../src/eshop-vzhled.js';
import { closeAll } from '../src/db.js';
import { closeBrowser } from '../src/pdf.js';

// Odeslání v procesu testu nesmí nikdy dojít do Resendu.
delete process.env.RESEND_API_KEY;

const FORMULAR = {
  jmeno: 'Jana', prijmeni: 'Nováková', firma: '', ico: '', dic: '', email: 'jana@example.invalid', telefon: '777 123 456',
  ulice: 'Dlouhá 1', mesto: 'Brno', psc: '602 00', stat: '', vydejni_misto_id: '12345', vydejni_misto_nazev: 'Brno, Dlouhá 1 (trafika)',
  platba: 'transfer',
};

// ── A) bez serveru ──────────────────────────────────────────

describe('údaje objednávky z formuláře', () => {
  test('platné údaje: IČO po kontrole, DIČ bez mezer, stát výchozí', () => {
    const { udaje, chyba } = udajeObjednavkyZFormulare({ ...FORMULAR, ico: '279 31 811', dic: 'cz 27931811' });
    assert.equal(chyba, undefined);
    assert.equal(udaje.ico, '27931811');
    assert.equal(udaje.dic, 'CZ27931811');
    assert.equal(udaje.stat, 'Česká republika');
    assert.equal(udaje.platba, 'transfer');
    assert.equal(udaje.vydejni_misto_id, '12345');
  });

  test('chyby: jméno i příjmení, e-mail, IČO, výdejní místo, platba, délka', () => {
    const kod = (prepis) => udajeObjednavkyZFormulare({ ...FORMULAR, ...prepis }).chyba;
    assert.equal(kod({ prijmeni: '' }), 'jmeno', 'Zásilkovna bez příjmení balík nepřijme');
    assert.equal(kod({ jmeno: ' ' }), 'jmeno');
    assert.equal(kod({ email: '' }), 'email');
    assert.equal(kod({ email: 'jana@' }), 'email');
    assert.equal(kod({ ico: '12345678' }), 'ico');
    assert.equal(kod({ vydejni_misto_id: '' }), 'misto');
    assert.equal(kod({ vydejni_misto_id: 'Z-BOX 12' }), 'misto');
    assert.equal(kod({ vydejni_misto_nazev: '' }), 'misto');
    assert.equal(kod({ platba: 'card' }), 'platba', 'kartou se platí v pokladně e-shopu');
    assert.equal(kod({ platba: '__proto__' }), 'platba');
    assert.equal(kod({ platba: 'constructor' }), 'platba');
    assert.equal(kod({ mesto: 'x'.repeat(101) }), 'dlouhe');
    assert.equal(kod({ platba: 'cod' }), undefined);
  });

  test('opakované pole bere první hodnotu, řídicí znaky pryč', () => {
    const { udaje } = udajeObjednavkyZFormulare({ ...FORMULAR, jmeno: ['Jana', 'Petr'], mesto: 'Br\u0000no\n' });
    assert.equal(udaje.jmeno, 'Jana');
    assert.equal(udaje.mesto, 'Brno');
  });

  test('předvyplnění z poptávky: jméno se dělí na první slovo a zbytek, e-mail místo jména se nebere', () => {
    const p = { jmeno: 'Petr van Dijk', email: 'petr@example.invalid', telefon: '603', firma: 'Hotel', ico: '27931811' };
    const o = vychoziUdajeObjednavky(p);
    assert.equal(o.jmeno, 'Petr');
    assert.equal(o.prijmeni, 'van Dijk');
    assert.equal(o.email, 'petr@example.invalid');
    assert.equal(o.ico, '27931811');
    assert.equal(o.platba, 'transfer');
    assert.equal(o.stat, 'Česká republika');
    assert.deepEqual([vychoziUdajeObjednavky({ jmeno: 'x@example.invalid' }).jmeno, vychoziUdajeObjednavky({}).prijmeni], ['', '']);
  });
});

describe('převod poptávky na objednávku', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { shops: [], poptavky: [], kontakty: [] };
  let sql; let eshop; let bezIdentity; let neaktivni;
  const log = { chyby: [], info() {}, warn() {}, error(o, zprava) { this.chyby.push({ ...o, zprava }); } };

  // Doména bez RESEND_API_KEY skončí v [DEV EMAIL], nikam neodejde.
  const email = (kdo) => `${kdo}-${r}@objednavka-test.cz`;
  async function zaloz(prepis = {}) {
    const p = await zalozPoptavku(sql, {
      shopId: eshop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Převod ${r}`, jmeno: 'Jana Převodová',
      email: email('jana'), telefon: '777 000 111', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [
        { sku: 'SVETR', nazev: 'Svetr na míru', pocet: 1, cenaZaKus: 4500, poznamka: 'šedý' },
        { sku: 'DOPRAVA', nazev: 'Doprava', pocet: 1, cenaZaKus: 89, poznamka: '' },
      ],
      ...prepis,
    });
    uklid.poptavky.push(p.id);
    return p;
  }
  const udaje = (prepis = {}) => udajeObjednavkyZFormulare({ ...FORMULAR, email: email('jana'), ...prepis }).udaje;
  const poptavka = async (id) => (await sql`SELECT * FROM poptavky WHERE id = ${id}`)[0];
  const objednavka = async (id) => (await sql`SELECT * FROM shop_orders WHERE id = ${id}`)[0];
  const udalosti = (id) => sql`SELECT druh, text, detail FROM poptavky_udalosti WHERE poptavka_id = ${id} ORDER BY created_at, id`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    const shops = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to) VALUES
        (${`obj-ok-${r}`}, ${`Obchod ${r}`}, 'https://obchod.example.invalid', TRUE, ${`Obchod ${r}`}, 'noreply@obchod.example.invalid', 'ahoj@obchod.example.invalid'),
        (${`obj-bez-${r}`}, ${`Bez identity ${r}`}, 'https://bez.example.invalid', TRUE, '', '', ''),
        (${`obj-neakt-${r}`}, ${`Neaktivní ${r}`}, 'https://neakt.example.invalid', FALSE, ${`Neaktivní ${r}`}, 'noreply@neakt.example.invalid', '')
      RETURNING *`;
    [eshop, bezIdentity, neaktivni] = shops;
    uklid.shops.push(...shops.map((s) => s.id));
    // Vlastní řada objednávek: bez ní by první objednávka byla 10001 a záložní
    // číslo zálohovky ZF-<rok>-10001 by se mohlo srazit s jinou v databázi.
    await sql`
      INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
      VALUES (${`Test ${r}`}, '', ${eshop.id}, 'objednavka', ${`t${r}NNNN`}, 0, 4, TRUE)`;
  });

  after(async () => {
    delete process.env.SHOP_SENDS_PAYMENT_EMAIL;
    if (!sql) return;
    const obj = await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${uklid.shops})`;
    const ids = obj.map((o) => o.id);
    if (ids.length) {
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky}) OR shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty}) OR email LIKE ${`%-${r}@objednavka-test.cz`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
    await closeAll();
    await closeBrowser(); // PDF zálohovky drží prohlížeč, jinak by proces testu neskončil
  });

  test('překážky: bez e-shopu, zrušená, bez řádků, neaktivní e-shop, bez identity', async () => {
    const polozky = [{ nazev: 'x', pocet: 1, cena_za_kus: 1 }];
    assert.equal(await prekazkaObjednavky({ shop_id: null }, polozky, null), 'eshop');
    assert.equal(await prekazkaObjednavky({ shop_id: eshop.id, stav: 'zrusena' }, polozky, eshop), 'zrusena');
    assert.equal(await prekazkaObjednavky({ shop_id: eshop.id }, [], eshop), 'radky');
    assert.equal(await prekazkaObjednavky({ shop_id: neaktivni.id }, polozky, neaktivni), 'neaktivni');
    assert.equal(await prekazkaObjednavky({ shop_id: bezIdentity.id }, polozky, bezIdentity), 'identita');
    assert.equal(await prekazkaObjednavky({ shop_id: eshop.id, shop_order_id: 'x' }, polozky, eshop), 'objednavka');
    assert.equal(await prekazkaObjednavky({ shop_id: eshop.id, stav: 'nova' }, polozky, eshop), null);

    const p = await zaloz({ shopId: bezIdentity.id });
    assert.deepEqual(await objednavkaZPoptavky(sql, p.id, udaje(), { log }), { chyba: 'identita' });
    assert.equal((await poptavka(p.id)).shop_order_id, null);
    assert.deepEqual(await objednavkaZPoptavky(sql, 'neexistuje-0000', udaje(), { log }), { nenalezena: true });
  });

  test('převodem: objednávka z řádků nabídky, poptávka Objednaná, CRM, zálohovka odejde i se SHOP_SENDS_PAYMENT_EMAIL', async () => {
    process.env.SHOP_SENDS_PAYMENT_EMAIL = '1';
    const p = await zaloz({ smazatPo: '2027-06-30' });
    await sql`UPDATE poptavky SET stav = 'nabidka_odeslana' WHERE id = ${p.id}`;

    const v = await objednavkaZPoptavky(sql, p.id, udaje({ ico: '27931811', firma: '' }), { log });
    assert.equal(v.ok, true);
    assert.deepEqual(v.upozorneni, []);

    const o = await objednavka(v.orderId);
    assert.equal(o.shop_id, eshop.id);
    assert.equal(o.order_number, v.orderNumber);
    assert.equal(o.status, 'Přijata');
    assert.equal(o.payment_method, 'Bankovní převod');
    assert.equal(o.shipping_method, 'Zásilkovna');
    assert.equal(Number(o.total_price), 4589);
    assert.deepEqual([o.first_name, o.last_name, o.email, o.ic], ['Jana', 'Nováková', email('jana'), '27931811']);
    assert.deepEqual([o.shipping_first_name, o.shipping_last_name, o.shipping_phone], ['Jana', 'Nováková', '777 123 456'], 'balík jde na zákazníka');
    assert.deepEqual([o.pickup_point_id, o.pickup_point_name], ['12345', 'Brno, Dlouhá 1 (trafika)']);
    assert.equal(o.notes, `Z poptávky ${p.cislo}.`);
    const polozky = await sql`SELECT sku, name, quantity, price FROM shop_order_items WHERE order_id = ${o.id} ORDER BY id`;
    assert.deepEqual(polozky.map((x) => [x.sku, x.name, x.quantity, Number(x.price)]),
      [['SVETR', 'Svetr na míru', 1, 4500], ['DOPRAVA', 'Doprava', 1, 89]]);

    const po = await poptavka(p.id);
    assert.equal(po.shop_order_id, o.id);
    assert.equal(po.stav, 'objednana');
    assert.equal(po.smazat_po, null, 'lhůtu teď řídí objednávka');

    // CRM: nový kontakt podle e-mailu objednávky, přiřazený k objednávce i poptávce.
    assert.ok(o.crm_contact_id);
    uklid.kontakty.push(o.crm_contact_id);
    assert.equal(po.crm_contact_id, o.crm_contact_id);
    const [vazba] = await sql`SELECT is_registered FROM crm_contact_shops WHERE contact_id = ${o.crm_contact_id} AND shop_id = ${eshop.id}`;
    assert.equal(vazba?.is_registered, false);

    const [zf] = await sql`SELECT id, number, total_amount, crm_contact_id FROM accounting_invoices WHERE order_id = ${o.id} AND type = 'proforma'`;
    assert.ok(zf, 'zálohová faktura vystavená');
    assert.equal(Number(zf.total_amount), 4589);
    assert.equal(zf.crm_contact_id, o.crm_contact_id, 'zálohovka už nese kontakt');

    const u = await udalosti(p.id);
    assert.ok(u.some((x) => x.druh === 'objednavka' && x.text.startsWith(`Vytvořena objednávka #${v.orderNumber} (Bankovní převod, `)
      && /4\s589 Kč\)$/.test(x.text)));
    assert.match(v.orderNumber, new RegExp(`^t${r}0001$`), 'číslo z řady e-shopu');
    assert.ok(u.some((x) => x.druh === 'stav' && x.detail.z === 'nabidka_odeslana' && x.detail.na === 'objednana'));
    assert.ok(u.some((x) => x.druh === 'kontakt'));
    assert.ok(u.some((x) => x.druh === 'objednavka' && x.text === `Zálohová faktura ${zf.number} odeslána na ${email('jana')}`),
      'e-mail se zálohovkou odešel, přestože přepínač e-shopu je zapnutý');
  });

  test('dobírkou: bez zálohovky; přepínač bez poslatVzdy zálohovku jen vystaví', async () => {
    process.env.SHOP_SENDS_PAYMENT_EMAIL = '1';
    const p = await zaloz({ email: email('dobirka') });
    const v = await objednavkaZPoptavky(sql, p.id, udaje({ platba: 'cod', email: email('dobirka') }), { log });
    assert.equal(v.ok, true);
    const o = await objednavka(v.orderId);
    assert.equal(o.payment_method, 'Dobírka');
    assert.equal((await sql`SELECT 1 FROM accounting_invoices WHERE order_id = ${o.id}`).length, 0);
    uklid.kontakty.push(o.crm_contact_id);

    // Chování API se nemění: se zapnutým přepínačem zálohovka vznikne, ale e-mail nejde.
    const z = await issueProformaForOrder(sql, log, o.id);
    assert.ok(z.proforma);
    assert.equal(z.odeslano, false);
    assert.equal(z.chyba, null);
  });

  test('kontakt přiřazený k poptávce má přednost před e-mailem objednávky; stav jen dopředu', async () => {
    const [k] = await sql`
      INSERT INTO crm_contacts (id, first_name, last_name, email, source)
      VALUES (${`kon${r}`}, 'Eva', 'Přiřazená', ${email('eva')}, 'test') RETURNING id`;
    uklid.kontakty.push(k.id);
    const p = await zaloz({ email: email('jina') });
    await sql`UPDATE poptavky SET crm_contact_id = ${k.id}, stav = 'hotova' WHERE id = ${p.id}`;

    const v = await objednavkaZPoptavky(sql, p.id, udaje({ email: email('jina') }), { log });
    assert.equal(v.ok, true);
    const o = await objednavka(v.orderId);
    assert.equal(o.crm_contact_id, k.id);
    assert.equal((await sql`SELECT 1 FROM crm_contacts WHERE email = ${email('jina')}`).length, 0, 'nový kontakt nevznikl');
    assert.equal((await poptavka(p.id)).stav, 'hotova', 'z Hotové zpátky na Objednanou ne');
  });

  test('dvojklik: dva souběžné převody založí jednu objednávku, druhý ji najde', async () => {
    const p = await zaloz({ email: email('dvojklik') });
    const u = udaje({ platba: 'cod', email: email('dvojklik') });
    const vysledky = await Promise.all([objednavkaZPoptavky(sql, p.id, u, { log }), objednavkaZPoptavky(sql, p.id, u, { log })]);
    const ok = vysledky.filter((v) => v.ok);
    const znovu = vysledky.filter((v) => v.chyba === 'objednavka');
    assert.equal(ok.length, 1);
    assert.equal(znovu.length, 1);
    assert.equal(znovu[0].orderId, ok[0].orderId);
    assert.equal((await sql`SELECT 1 FROM shop_orders WHERE notes = ${`Z poptávky ${p.cislo}.`}`).length, 1);
    assert.equal((await udalosti(p.id)).filter((x) => x.text.startsWith('Vytvořena objednávka')).length, 1);
  });
});

// ── C) proti serveru ────────────────────────────────────────

// Karta Objednávka na detailu poptávky a routa POST …/objednavka zanikly s etapou 2a
// (Vydané nabídky): objednávka vzniká schválením nabídky, test přejde do
// test/nabidka-objednavka.test.js.
