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

describe('karta Objednávka na detailu poptávky', () => {
  const DILNA = sVzhledem({ id: 2, slug: 'dilnavlnenka', name: 'Dílna Vlněnka', active: true, color_primary: '#B5536B', logo_mark_url: null });
  const SEIL = sVzhledem({ id: null, slug: '', name: 'SEIL', color_primary: null, logo_mark_url: null });
  const radek = (prepis = {}) => ({
    id: 'pop1', cislo: 'POP26-0007', shop_id: 2, zdroj: 'eshop', typ: 'Upletení', nazev: 'Svetr', stav: 'nabidka_odeslana',
    jmeno: 'Jana Nováková', email: 'jana@example.invalid', telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
    zdroj_url: '', souhlas_text: '', souhlas_at: null, crm_contact_id: null, crm_company_id: null, vyrizuje: null, zhotovitel: '',
    nabidka_text: '', nabidka_plati_do: null, nabidka_odeslana_at: null, poznamka_obsluhy: '', smazat_po: null,
    shop_order_id: null, prijato_at: new Date('2026-12-01T10:00:00Z'), eshop_nazev: 'Dílna Vlněnka', eshop_slug: 'dilnavlnenka',
    eshop_aktivni: true, vyrobni_kroky: true, uchovani_mesicu: 12, kontakt_jmeno: null, kontakt_prijmeni: null,
    kontakt_email: null, crm_firma: null, objednavka_cislo: null, objednavka_stav: null, vyrizuje_jmeno: null,
    vyrizuje_prijmeni: null, vyrizuje_public_id: null, ...prepis,
  });
  const detail = ({ poptavka = {}, ...prepis } = {}) => {
    const p = radek(poptavka);
    return vykresliStranku('accounting/poptavka', {
      poptavka: p, polozky: [{ id: 1, poradi: 0, sku: 'SVETR', nazev: 'Svetr', pocet: 1, cena_za_kus: 4500, poznamka: '' }],
      soubory: [], udalosti: [], eshop: DILNA, vsechny: [DILNA], SEIL, lide: [], JAZYKY, KATEGORIE_PRILOH_POPTAVKY,
      ZDROJE_POPTAVEK, STAVY_POPISKY: STAVY_POPTAVEK, stavy: stavyProEshop({ vyrobni_kroky: true }), soucet: 4500,
      eshopLzeMenit: false, smiCrm: true, hledatKontakt: '', nalezeneKontakty: [], nelzeSmazat: null, chybaSmazani: null,
      ulozeno: null, error: null, rezimUprav: false, rezimNabidky: false, odesilatel: null, prekazkaNabidky: null,
      kartaHlasky: null, smiObjednavku: true, PREKAZKY_OBJEDNAVKY, PLATBY_OBJEDNAVKY, prekazkaObjednavky: null,
      objednavkaVychozi: vychoziUdajeObjednavky(p), ...prepis,
    });
  };
  const karta = (html) => html.slice(html.indexOf('id="objednavka"'), html.indexOf('>Historie<'));

  test('formulář předvyplněný z poptávky, povinná pole, platba a potvrzení', async () => {
    const k = karta(await detail());
    assert.ok(k.includes('action="/ucetnictvi/poptavky/pop1/objednavka"'));
    assert.match(k, /name="jmeno"[^>]*value="Jana"[^>]*required/);
    assert.match(k, /name="prijmeni"[^>]*value="Nováková"[^>]*required/);
    assert.match(k, /name="email"[^>]*value="jana@example.invalid"[^>]*required/);
    assert.match(k, /name="vydejni_misto_id"[^>]*pattern="\[0-9\]\{1,10\}"[^>]*required/);
    assert.match(k, /name="vydejni_misto_nazev"[^>]*required/);
    assert.match(k, /name="platba" value="transfer" checked/);
    assert.match(k, /name="platba" value="cod" >/);
    assert.ok(!k.includes('value="card"'), 'kartou ne');
    assert.match(k, /data-potvrdit="Vytvořit objednávku e-shopu Dílna Vlněnka na 4\s500 Kč\?"/);
    assert.ok(!k.includes(' open>'), 'formulář je sbalený');
  });

  test('překážka, chybějící právo a hotová objednávka formulář nemají', async () => {
    const prekazka = karta(await detail({ prekazkaObjednavky: 'identita' }));
    assert.ok(!prekazka.includes('/objednavka"'));
    assert.ok(prekazka.includes(PREKAZKY_OBJEDNAVKY.identita));

    const bezPrava = karta(await detail({ smiObjednavku: false }));
    assert.ok(!bezPrava.includes('/objednavka"'));
    assert.ok(bezPrava.includes('ten, kdo má přístup k Přijatým objednávkám'));

    const hotova = karta(await detail({
      poptavka: { shop_order_id: 'obj1', objednavka_cislo: '10001', objednavka_stav: 'Přijata', stav: 'objednana' },
    }));
    assert.ok(hotova.includes('href="/ucetnictvi/objednavky/obj1"'));
    assert.ok(!hotova.includes('name="platba"'));
  });

  test('chyba převodu je v kartě a formulář je rozbalený; nahoře ne', async () => {
    const html = await detail({ error: 'Vyplňte výdejní místo.', kartaHlasky: 'objednavka' });
    const k = karta(html);
    assert.ok(k.includes('⚠ Vyplňte výdejní místo.'));
    assert.ok(k.includes('<details class="pop-prevod" open>'));
    assert.equal(html.split('Vyplňte výdejní místo.').length, 2, 'hláška jen jednou');
  });
});

// ── B) s lokální databází, v procesu testu ──────────────────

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

describe('převod přes routy', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [], poptavky: [] };
  let sql; let eshop; let admin; let bezObjednavek;

  // Správce dostane Všechny systémy jako současní správci při nasazení (migrace 061).
  async function uzivatel(jmeno, { admin: jeAdmin = false, zakazat = [] } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`obj-${jmeno}-${r}@example.invalid`}, 'x', 'Test', ${jmeno}, ${jeAdmin}) RETURNING id`;
    uklid.users.push(u.id);
    for (const klic of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, FALSE)`;
    if (jeAdmin) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { ...u, req: pozadavky(cookie) };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    [eshop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`obj-route-${r}`}, ${`Routa ${r}`}, 'https://routa.example.invalid', TRUE, ${`Routa ${r}`}, 'noreply@routa.example.invalid')
      RETURNING *`;
    uklid.shops.push(eshop.id);
    await sql`
      INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
      VALUES (${`Test ${r}`}, '', ${eshop.id}, 'objednavka', ${`r${r}NNNN`}, 0, 4, TRUE)`;
    admin = await uzivatel('Spravce', { admin: true });
    bezObjednavek = await uzivatel('BezObjednavek', { zakazat: ['ucetnictvi.objednavky'] });
  });

  after(async () => {
    if (!sql) return;
    const obj = await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${uklid.shops})`;
    const ids = obj.map((o) => o.id);
    if (ids.length) {
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky}) OR shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@example.invalid`}`;
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
  });

  async function zaloz() {
    const p = await zalozPoptavku(sql, {
      shopId: eshop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Routa ${r}`, jmeno: 'Petr Routový',
      email: `petr-${r}@example.invalid`, telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [{ sku: '', nazev: 'Ponožky', pocet: 2, cenaZaKus: 350, poznamka: '' }],
    });
    uklid.poptavky.push(p.id);
    return p;
  }
  const telo = (prepis = {}) => ({ ...FORMULAR, jmeno: 'Petr', prijmeni: 'Routový', email: `petr-${r}@example.invalid`, ...prepis });

  test('převod vede na detail objednávky s odkazem zpět; nedoručitelný e-mail zálohovky je vidět', async () => {
    const p = await zaloz();
    const res = await admin.req.post(`/ucetnictvi/poptavky/${p.id}/objednavka`, telo());
    assert.equal(res.status, 302);
    const kam = res.headers.get('location');
    const [{ shop_order_id: orderId }] = await sql`SELECT shop_order_id FROM poptavky WHERE id = ${p.id}`;
    assert.ok(orderId);
    // Adresa example.invalid nemůže existovat: zálohovka vznikne, e-mail ne.
    assert.equal(kam, `/ucetnictvi/objednavky/${orderId}?prevod=zalohovkaEmail`);

    const html = await (await admin.req.get(kam)).text();
    assert.ok(html.includes(`href="/ucetnictvi/poptavky/${p.id}"`), 'odkaz na poptávku');
    assert.ok(html.includes(p.cislo));
    assert.ok(html.includes('Zálohová faktura je vystavená, ale e-mail zákazníkovi neodešel.'));
    const u = await sql`SELECT druh, text FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND druh = 'upozorneni'`;
    assert.ok(u.some((x) => x.text.includes('neodešel: Adresa nemůže existovat')));

    // Podruhé (dvojklik, zpět v prohlížeči): rovnou na tutéž objednávku.
    const znovu = await admin.req.post(`/ucetnictvi/poptavky/${p.id}/objednavka`, telo());
    assert.equal(znovu.headers.get('location'), `/ucetnictvi/objednavky/${orderId}`);

    // Neznámý kód v adrese se ignoruje.
    const cizi = await (await admin.req.get(`/ucetnictvi/objednavky/${orderId}?prevod=<b>x</b>,constructor`)).text();
    assert.ok(!cizi.includes('<b>x</b>'));
  });

  test('chyba formuláře vrátí na kartu Objednávka s hláškou, nic nevznikne', async () => {
    const p = await zaloz();
    const res = await admin.req.post(`/ucetnictvi/poptavky/${p.id}/objednavka`, telo({ vydejni_misto_id: '' }));
    assert.equal(res.headers.get('location'), `/ucetnictvi/poptavky/${p.id}?error=objednavka-misto#objednavka`);
    assert.equal((await sql`SELECT shop_order_id FROM poptavky WHERE id = ${p.id}`)[0].shop_order_id, null);
    const html = await (await admin.req.get(`/ucetnictvi/poptavky/${p.id}?error=objednavka-misto`)).text();
    const k = html.slice(html.indexOf('id="objednavka"'));
    assert.ok(k.includes('⚠ Vyplňte výdejní místo Zásilkovny'));
    assert.ok(k.includes('<details class="pop-prevod" open>'));
  });

  test('bez práva k Přijatým objednávkám: formulář chybí a routa vrátí 403', async () => {
    const p = await zaloz();
    // Poptávku vidí, protože ji vyřizuje (jinak by dostal 404 dřív než 403).
    await sql`UPDATE poptavky SET vyrizuje = ${bezObjednavek.id} WHERE id = ${p.id}`;
    const html = await (await bezObjednavek.req.get(`/ucetnictvi/poptavky/${p.id}`)).text();
    assert.ok(!html.includes(`/ucetnictvi/poptavky/${p.id}/objednavka"`));
    const res = await bezObjednavek.req.post(`/ucetnictvi/poptavky/${p.id}/objednavka`, telo());
    assert.equal(res.status, 403);
    assert.equal((await sql`SELECT shop_order_id FROM poptavky WHERE id = ${p.id}`)[0].shop_order_id, null);
  });

  test('neexistující poptávka: 404', async () => {
    const res = await admin.req.post('/ucetnictvi/poptavky/neexistuje-0000/objednavka', telo());
    assert.equal(res.status, 404);
  });
});
