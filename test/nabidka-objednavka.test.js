// Zákazník schválil vydanou nabídku (src/nabidky-objednavka.js).
//
// Část A jde bez serveru a databáze: údaje z formuláře, předvyplnění ze
// snímku nabídky, režim a upozornění schválení a karta na detailu nabídky.
// Část B s lokální databází v procesu testu: překážky, schválení převodem
// i dobírkou (objednávka z řádků nabídky, kód dodavatele z poslední
// objednávky, poznámka, poptávka Objednaná bez lhůty mazání, sourozenci
// Zrušení, CRM, zálohovka i se SHOP_SENDS_PAYMENT_EMAIL), povinné potvrzení
// po úpravě odeslané nabídky, zábor odesílání, souběhy (dvojí schválení,
// sourozenci, schválení s odesláním a se založením nabídky, zálohovka
// dvakrát) a zaznamenání schválení bez e-shopu. Část C proti běžícímu
// serveru: routa, právo, rozsah a návrat na nabídku.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4022 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/nabidka-objednavka.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { vykresliStranku } from './pomocnici/render.js';
import {
  PLATBY_OBJEDNAVKY, PREKAZKY_SCHVALENI, prekazkaSchvaleni, rezimSchvaleni, schvalitNabidku, udajeObjednavkyZFormulare,
  upozorneniSchvaleni, vychoziUdajeObjednavky, vystavZalohovou, zaznamenatSchvaleni,
} from '../src/nabidky-objednavka.js';
import { odeslatNabidku } from '../src/nabidky-odeslani.js';
import { zalozNabidku } from '../src/nabidky.js';
import { issueProformaForOrder } from '../src/routes/eshop-api.js';
import { zalozPoptavku } from '../src/poptavky.js';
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
  });

  test('chyby: jméno i příjmení, e-mail, IČO, výdejní místo, platba, délka', () => {
    const kod = (prepis) => udajeObjednavkyZFormulare({ ...FORMULAR, ...prepis }).chyba;
    assert.equal(kod({ prijmeni: '' }), 'jmeno', 'Zásilkovna bez příjmení balík nepřijme');
    assert.equal(kod({ email: 'jana@' }), 'email');
    assert.equal(kod({ ico: '12345678' }), 'ico');
    assert.equal(kod({ vydejni_misto_id: 'Z-BOX 12' }), 'misto');
    assert.equal(kod({ vydejni_misto_nazev: '' }), 'misto');
    assert.equal(kod({ platba: 'card' }), 'platba', 'kartou se platí v pokladně e-shopu');
    assert.equal(kod({ platba: '__proto__' }), 'platba');
    assert.equal(kod({ mesto: 'x'.repeat(101) }), 'dlouhe');
    assert.equal(kod({ platba: 'cod' }), undefined);
  });

  test('předvyplnění ze snímku nabídky: jméno se dělí, e-mail místo jména se nebere', () => {
    const o = vychoziUdajeObjednavky({ jmeno: 'Petr van Dijk', email: 'petr@example.invalid', telefon: '603', firma: 'Hotel', ico: '27931811' });
    assert.deepEqual([o.jmeno, o.prijmeni, o.email, o.ico, o.platba], ['Petr', 'van Dijk', 'petr@example.invalid', '27931811', 'transfer']);
    assert.equal(vychoziUdajeObjednavky({ jmeno: 'x@example.invalid' }).jmeno, '');
  });

  test('režim: aktivní e-shop objednávka, bez e-shopu nebo neaktivní jen zaznamenat', () => {
    assert.equal(rezimSchvaleni({ id: 1, active: true }), 'objednavka');
    assert.equal(rezimSchvaleni({ id: 1, active: false }), 'zaznamenat');
    assert.equal(rezimSchvaleni(null), 'zaznamenat');
  });

  test('jiná schválená nabídka téže poptávky schválení zastaví (druhá ruční faktura)', async () => {
    const n = { id: 'n2', stav: 'rozpracovana', odesila_od: null };
    const p = { shop_order_id: null };
    assert.equal(await prekazkaSchvaleni(n, p, [], null, [{ id: 'n1', stav: 'schvalena' }, n]), 'schvalena');
    assert.equal(await prekazkaSchvaleni(n, p, [], null, [{ id: 'n1', stav: 'zrusena' }, n]), null);
    assert.ok(PREKAZKY_SCHVALENI.schvalena);
  });

  test('upozornění: neodeslaná, po platnosti, změna od odeslání', () => {
    const radky = [{ sku: 'A', nazev: 'A', pocet: 1, cena_za_kus: 100 }];
    const snimek = { radky: [{ sku: 'A', nazev: 'A', pocet: 1, cena: 100 }], soucet: 100 };
    assert.deepEqual(upozorneniSchvaleni({ stav: 'rozpracovana' }, radky, null, '2026-12-07'), { neodeslana: true, poPlatnosti: false, zmena: false });
    assert.deepEqual(upozorneniSchvaleni({ stav: 'odeslana', plati_do: '2026-12-06' }, radky, snimek, '2026-12-07'), { neodeslana: false, poPlatnosti: true, zmena: false });
    assert.deepEqual(upozorneniSchvaleni({ stav: 'odeslana', plati_do: null }, [{ ...radky[0], cena_za_kus: 120 }], snimek, '2026-12-07'),
      { neodeslana: false, poPlatnosti: false, zmena: true });
  });
});

describe('karta Rozhodnutí zákazníka', () => {
  const N = { id: 'n1', cislo: 'Q26-0001', stav: 'odeslana', shop_id: 2, poptavka_id: 'p1', poptavka_cislo: 'POP26-0001', email: 'a@b.cz' };
  const vykresli = (schvaleni, prepis = {}) => vykresliStranku('../includes/schvaleni-nabidky', {
    schvaleni, n: { ...N, ...prepis }, url: '/ucetnictvi/vydane-nabidky/n1', e: { name: 'Dílna' },
    kc: (x) => `${x} Kč`, soucet: 4589, polozky: [{}, {}], PLATBY_OBJEDNAVKY, PREKAZKY_SCHVALENI,
  });

  test('objednávka: formulář s předvyplněnými údaji, bez varování a bez souhlasu', async () => {
    const html = await vykresli({ rezim: 'objednavka', prekazka: null, upozorneni: {}, udaje: vychoziUdajeObjednavky({ jmeno: 'Jana Nová', email: 'j@x.cz' }) });
    assert.match(html, /data-schvaleni="objednavka"/);
    assert.ok(html.includes('action="/ucetnictvi/vydane-nabidky/n1/schvalit"'));
    assert.match(html, /name="jmeno"[^>]*value="Jana"/);
    assert.doesNotMatch(html, /data-schvaleni-varovani|name="souhlas"/);
  });

  test('změna po odeslání: varování a povinný souhlas; zaznamenat bez formuláře zákazníka', async () => {
    const html = await vykresli({ rezim: 'objednavka', prekazka: null, upozorneni: { zmena: true }, udaje: {} });
    assert.match(html, /data-schvaleni-varovani/);
    assert.match(html, /name="souhlas" value="1" required/);
    const seil = await vykresli({ rezim: 'zaznamenat', prekazka: null, upozorneni: { neodeslana: true }, udaje: {} }, { shop_id: null });
    assert.ok(seil.includes('Zaznamenat schválení'));
    assert.ok(seil.includes('Nabídka je bez e-shopu (SEIL)'));
    assert.ok(seil.includes('Nabídka zákazníkovi zatím neodešla'));
    assert.doesNotMatch(seil, /name="jmeno"/);
  });

  test('s překážkou jen důvod', async () => {
    const html = await vykresli({ rezim: 'objednavka', prekazka: 'identita', upozorneni: {}, udaje: {} });
    assert.ok(html.includes(PREKAZKY_SCHVALENI.identita));
    assert.doesNotMatch(html, /<form/);
  });
});

// ── B) s lokální databází, v procesu testu ──────────────────

describe('schválení nabídky', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { shops: [], poptavky: [], kontakty: [] };
  let sql; let eshop; let bezIdentity; let neaktivni;
  const log = { chyby: [], info() {}, warn() {}, error(o, zprava) { this.chyby.push({ ...o, zprava }); } };

  // Doména bez RESEND_API_KEY skončí v [DEV EMAIL], nikam neodejde.
  const email = (kdo) => `${kdo}-${r}@schvaleni-test.cz`;
  /** Poptávka a k ní nabídka (řádky z košíku); vrací { p, n }. */
  async function zaloz(prepis = {}) {
    const { stavNabidky, ...pole } = prepis;
    const p = await zalozPoptavku(sql, {
      shopId: eshop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Schválení ${r}`, jmeno: 'Jana Schválená',
      email: email('jana'), telefon: '777 000 111', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [
        { sku: 'Prize-1', nazev: 'Příze Merino', pocet: 1, cenaZaKus: 4500, poznamka: 'šedá' },
        { sku: 'DOPRAVA', nazev: 'Doprava', pocet: 1, cenaZaKus: 89, poznamka: '' },
      ],
      ...pole,
    });
    uklid.poptavky.push(p.id);
    const z = await zalozNabidku(sql, p.id);
    if (stavNabidky) await sql`UPDATE nabidky SET stav = ${stavNabidky} WHERE id = ${z.id}`;
    return { p, n: z };
  }
  const udaje = (prepis = {}) => udajeObjednavkyZFormulare({ ...FORMULAR, email: email('jana'), ...prepis }).udaje;
  const poptavka = async (id) => (await sql`SELECT * FROM poptavky WHERE id = ${id}`)[0];
  const nabidka = async (id) => (await sql`SELECT * FROM nabidky WHERE id = ${id}`)[0];
  const objednavka = async (id) => (await sql`SELECT * FROM shop_orders WHERE id = ${id}`)[0];
  const udalostiNabidky = (id) => sql`SELECT druh, text, detail FROM nabidky_udalosti WHERE nabidka_id = ${id} ORDER BY created_at, id`;
  const udalostiPoptavky = (id) => sql`SELECT druh, text, detail FROM poptavky_udalosti WHERE poptavka_id = ${id} ORDER BY created_at, id`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    const shops = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to) VALUES
        (${`sch-ok-${r}`}, ${`Obchod ${r}`}, 'https://obchod.example.invalid', TRUE, ${`Obchod ${r}`}, 'noreply@obchod.example.invalid', 'ahoj@obchod.example.invalid'),
        (${`sch-bez-${r}`}, ${`Bez identity ${r}`}, 'https://bez.example.invalid', TRUE, '', '', ''),
        (${`sch-neakt-${r}`}, ${`Neaktivní ${r}`}, 'https://neakt.example.invalid', FALSE, ${`Neaktivní ${r}`}, 'noreply@neakt.example.invalid', '')
      RETURNING *`;
    [eshop, bezIdentity, neaktivni] = shops;
    uklid.shops.push(...shops.map((s) => s.id));
    // Vlastní řada objednávek: bez ní by první objednávka byla 10001 a záložní
    // číslo zálohovky ZF-<rok>-10001 by se mohlo srazit s jinou v databázi.
    await sql`
      INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
      VALUES (${`Test ${r}`}, '', ${eshop.id}, 'objednavka', ${`s${r}NNNN`}, 0, 4, TRUE)`;
    // Starší objednávka e-shopu s kódem dodavatele příze (SKU jinou velikostí písmen).
    const [stara] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price, created_at)
      VALUES (${`stara${r}`}, ${eshop.id}, ${`stara${r}`}, 'Vyřízena', 'Bankovní převod', ${email('stara')}, 100, NOW() - interval '30 days')
      RETURNING id`;
    await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price)
              VALUES (${stara.id}, 'PRIZE-1', 'DOD-777', 'Příze Merino', 1, 100)`;
  });

  after(async () => {
    delete process.env.SHOP_SENDS_PAYMENT_EMAIL;
    if (!sql) return;
    const obj = await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${uklid.shops})`;
    const ids = obj.map((o) => o.id);
    if (ids.length) {
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky}) OR shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky}) OR shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty}) OR email LIKE ${`%-${r}@schvaleni-test.cz`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
    await closeAll();
    await closeBrowser(); // PDF zálohovky drží prohlížeč, jinak by proces testu neskončil
  });

  test('překážky: bez identity, uzavřená, poptávka s objednávkou, zábor odesílání, neexistující', async () => {
    const bez = await zaloz({ shopId: bezIdentity.id });
    assert.deepEqual(await schvalitNabidku(sql, bez.n.id, udaje(), { log }), { chyba: 'identita' });
    const zrusena = await zaloz({ stavNabidky: 'zrusena' });
    assert.deepEqual(await schvalitNabidku(sql, zrusena.n.id, udaje(), { log }), { chyba: 'stav' });
    const zabor = await zaloz();
    await sql`UPDATE nabidky SET odesila_od = NOW() WHERE id = ${zabor.n.id}`;
    assert.deepEqual(await schvalitNabidku(sql, zabor.n.id, udaje(), { log }), { chyba: 'odesilaSe' }, 'během odesílání ne');
    const neakt = await zaloz({ shopId: neaktivni.id });
    assert.deepEqual(await schvalitNabidku(sql, neakt.n.id, udaje(), { log }), { chyba: 'rezim' }, 'neaktivní e-shop jen zaznamenat');
    assert.deepEqual(await schvalitNabidku(sql, 'neexistuje-0000', udaje(), { log }), { nenalezena: true });
    assert.equal((await poptavka(bez.p.id)).shop_order_id, null);
  });

  test('převodem: objednávka z řádků nabídky s kódem dodavatele, poptávka Objednaná, sourozenec Zrušený, zálohovka odejde', async () => {
    process.env.SHOP_SENDS_PAYMENT_EMAIL = '1';
    const { p, n } = await zaloz({ smazatPo: '2027-06-30' });
    const sourozenec = await zalozNabidku(sql, p.id);
    await sql`UPDATE nabidky_polozky SET cena_za_kus = 4600 WHERE nabidka_id = ${sourozenec.id} AND sku = 'Prize-1'`;

    const v = await schvalitNabidku(sql, n.id, udaje({ ico: '27931811' }), { log });
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.deepEqual(v.upozorneni, []);

    const o = await objednavka(v.orderId);
    assert.equal(o.shop_id, eshop.id);
    assert.equal(o.status, 'Přijata');
    assert.equal(o.payment_method, 'Bankovní převod');
    assert.equal(Number(o.total_price), 4589);
    assert.deepEqual([o.first_name, o.last_name, o.email, o.ic], ['Jana', 'Nováková', email('jana'), '27931811']);
    assert.equal(o.notes, `Z nabídky ${n.cislo} (poptávka ${p.cislo}).`);
    assert.match(v.orderNumber, new RegExp(`^s${r}0001$`), 'číslo z řady e-shopu');
    const polozky = await sql`SELECT sku, supplier_code, name, quantity, price FROM shop_order_items WHERE order_id = ${o.id} ORDER BY id`;
    assert.deepEqual(polozky.map((x) => [x.sku, x.supplier_code, x.name, x.quantity, Number(x.price)]),
      [['Prize-1', 'DOD-777', 'Příze Merino', 1, 4500], ['DOPRAVA', '', 'Doprava', 1, 89]], 'kód dodavatele z poslední objednávky téhož SKU');

    const nPo = await nabidka(n.id);
    assert.equal(nPo.stav, 'schvalena');
    assert.equal(nPo.shop_order_id, o.id);
    assert.ok(nPo.rozhodnuto_at);
    assert.equal((await nabidka(sourozenec.id)).stav, 'zrusena', 'otevřený sourozenec zrušen');

    const po = await poptavka(p.id);
    assert.equal(po.shop_order_id, o.id);
    assert.equal(po.stav, 'objednana');
    assert.equal(po.smazat_po, null, 'lhůtu teď řídí objednávka');
    assert.ok(o.crm_contact_id);
    uklid.kontakty.push(o.crm_contact_id);

    const [zf] = await sql`SELECT id, number, total_amount FROM accounting_invoices WHERE order_id = ${o.id} AND type = 'proforma'`;
    assert.ok(zf, 'zálohová faktura vystavená');
    assert.equal(Number(zf.total_amount), 4589);
    const un = await udalostiNabidky(n.id);
    assert.ok(un.some((x) => x.druh === 'rozhodnuti' && x.text.includes(`vytvořena objednávka #${v.orderNumber}`)
      && x.text.includes('nabídka zákazníkovi neodešla')), 'schváleno s upozorněním, že neodešla');
    assert.ok(un.some((x) => x.text === `Zálohová faktura ${zf.number} odeslána na ${email('jana')}`), 'e-mail se zálohovkou odešel i s přepínačem');
    const up = await udalostiPoptavky(p.id);
    assert.ok(up.some((x) => x.druh === 'objednavka' && x.text.startsWith(`Zákazník schválil nabídku ${n.cislo}, vytvořena objednávka`)));
    assert.ok(up.some((x) => x.druh === 'stav' && x.detail.na === 'objednana'));
    assert.ok((await udalostiNabidky(sourozenec.id)).some((x) => x.text.includes(`Zákazník schválil jinou nabídku (${n.cislo})`)));

    // Zálohovka podruhé (tlačítko na kartě řetězu) nic nezdvojí.
    assert.equal(await vystavZalohovou(sql, log, { nabidkaId: n.id, orderId: o.id, orderNumber: v.orderNumber, email: email('jana') }), 'uz');
    assert.equal((await sql`SELECT 1 FROM accounting_invoices WHERE order_id = ${o.id} AND type = 'proforma'`).length, 1);
  });

  test('dobírkou: bez zálohovky', async () => {
    const { n } = await zaloz({ email: email('dobirka') });
    const v = await schvalitNabidku(sql, n.id, udaje({ platba: 'cod', email: email('dobirka') }), { log });
    assert.equal(v.ok, true);
    const o = await objednavka(v.orderId);
    assert.equal(o.payment_method, 'Dobírka');
    assert.equal((await sql`SELECT 1 FROM accounting_invoices WHERE order_id = ${o.id}`).length, 0);
    uklid.kontakty.push(o.crm_contact_id);
  });

  test('po úpravě odeslané nabídky chce schválení potvrzení zákazníka', async () => {
    const { n } = await zaloz({ email: email('zmena') });
    assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });
    await sql`UPDATE nabidky_polozky SET cena_za_kus = 4000 WHERE nabidka_id = ${n.id} AND sku = 'Prize-1'`;
    const u = udaje({ platba: 'cod', email: email('zmena') });
    assert.deepEqual(await schvalitNabidku(sql, n.id, u, { log }), { chyba: 'potvrzeni' });
    const v = await schvalitNabidku(sql, n.id, u, { log, potvrzeno: true });
    assert.equal(v.ok, true);
    assert.equal(Number((await objednavka(v.orderId)).total_price), 4089, 'objednávka z aktuálních řádků');
    assert.ok((await udalostiNabidky(n.id)).some((x) => x.druh === 'rozhodnuti' && x.text.includes('zákazník souhlasí s aktuálními položkami a cenou')));
  });

  test('souběh: dvojí schválení i dva sourozenci dají jednu objednávku a žádnou otevřenou nabídku', async () => {
    const { p, n } = await zaloz({ email: email('dvojklik') });
    const u = udaje({ platba: 'cod', email: email('dvojklik') });
    const vysledky = await Promise.all([schvalitNabidku(sql, n.id, u, { log }), schvalitNabidku(sql, n.id, u, { log })]);
    assert.equal(vysledky.filter((v) => v.ok).length, 1);
    assert.equal(vysledky.filter((v) => v.chyba === 'stav').length, 1);

    const druha = await zaloz({ email: email('sourozenci') });
    const s2 = await zalozNabidku(sql, druha.p.id);
    const u2 = udaje({ platba: 'cod', email: email('sourozenci') });
    const oba = await Promise.all([schvalitNabidku(sql, druha.n.id, u2, { log }), schvalitNabidku(sql, s2.id, u2, { log })]);
    assert.equal(oba.filter((v) => v.ok).length, 1);
    assert.deepEqual(oba.filter((v) => !v.ok).map((v) => v.chyba), ['stav'], 'druhý najde svou nabídku zrušenou');
    const stavy = (await sql`SELECT stav FROM nabidky WHERE poptavka_id = ${druha.p.id} ORDER BY stav`).map((x) => x.stav);
    assert.deepEqual(stavy, ['schvalena', 'zrusena']);
    assert.equal((await sql`SELECT 1 FROM shop_orders WHERE notes LIKE ${`%(poptávka ${druha.p.cislo}).`}`).length, 1);
    assert.equal((await sql`SELECT 1 FROM shop_orders WHERE notes LIKE ${`%(poptávka ${p.cislo}).`}`).length, 1);
  });

  test('souběh se odesláním a se založením nabídky: žádný deadlock, pod Objednanou nic otevřeného', async () => {
    const { p, n } = await zaloz({ email: email('soubeh') });
    const u = udaje({ platba: 'cod', email: email('soubeh') });
    const [schvaleni, odeslani, zalozeni] = await Promise.all([
      schvalitNabidku(sql, n.id, u, { log }),
      odeslatNabidku(sql, n.id),
      zalozNabidku(sql, p.id).catch((err) => ({ chyba: err.message })),
    ]);
    assert.ok(schvaleni.ok || schvaleni.chyba === 'odesilaSe', JSON.stringify(schvaleni));
    assert.ok(odeslani.ok || ['stav', 'brzy'].includes(odeslani.chyba), JSON.stringify(odeslani));
    assert.ok(zalozeni, 'založení doběhlo');
    const pop = await poptavka(p.id);
    if (pop.stav === 'objednana') {
      const otevrene = await sql`SELECT 1 FROM nabidky WHERE poptavka_id = ${p.id} AND stav IN ('rozpracovana', 'odeslana')`;
      assert.equal(otevrene.length, 0, 'pod Objednanou poptávkou žádná otevřená nabídka');
    }
  });

  test('bez e-shopu (SEIL) a u neaktivního e-shopu jen Schválená, poptávka bez lhůty mazání', async () => {
    const seil = await zaloz({ shopId: null });
    assert.deepEqual(await schvalitNabidku(sql, seil.n.id, udaje(), { log }), { chyba: 'rezim' });
    assert.deepEqual(await zaznamenatSchvaleni(sql, seil.n.id, { log }), { ok: true });
    const n = await nabidka(seil.n.id);
    assert.equal(n.stav, 'schvalena');
    assert.equal(n.shop_order_id, null);
    const p = await poptavka(seil.p.id);
    assert.equal(p.smazat_po, null);
    assert.equal(p.shop_order_id, null);
    assert.ok((await udalostiNabidky(n.id)).some((x) => x.text.includes('fakturu je potřeba vystavit ručně')));
    // Schválená nabídka SEIL objednávku nemá: další nabídka k poptávce by vedla k druhé faktuře.
    assert.deepEqual(await zalozNabidku(sql, seil.p.id), { chyba: 'schvalena' });

    const neakt = await zaloz({ shopId: neaktivni.id });
    assert.deepEqual(await zaznamenatSchvaleni(sql, neakt.n.id, { log }), { ok: true });
    const aktivni = await zaloz();
    assert.deepEqual(await zaznamenatSchvaleni(sql, aktivni.n.id, { log }), { chyba: 'rezim' }, 'u aktivního e-shopu vzniká objednávka');
  });

  test('přepínač bez poslatVzdy zálohovku jen vystaví (chování API beze změny)', async () => {
    process.env.SHOP_SENDS_PAYMENT_EMAIL = '1';
    const { n } = await zaloz({ email: email('api') });
    const v = await schvalitNabidku(sql, n.id, udaje({ platba: 'cod', email: email('api') }), { log });
    const z = await issueProformaForOrder(sql, log, v.orderId);
    assert.ok(z.proforma);
    assert.equal(z.odeslano, false);
    assert.equal(z.chyba, null);
  });
});

// ── C) proti serveru ────────────────────────────────────────

describe('schválení přes routu', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], poptavky: [], shops: [] };
  let sql; let shop; let koordinatorka; let cizi;

  async function uzivatel(klic, zakazat = []) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`sch-${klic}-${r}@example.invalid`}, 'x', 'Sch', ${`${klic} ${r}`}, FALSE, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, req: pozadavky(cookie) };
  }

  async function nabidkaKSchvaleni(pripona) {
    const id = `sch${r}${pripona}`;
    await sql`INSERT INTO poptavky (id, cislo, shop_id, zdroj, jmeno, email, prijato_at, smazat_po)
              VALUES (${id}, ${`SCH${r}-${pripona}`}, ${shop.id}, 'rucne', 'Jana Routová', ${`jana-${pripona}-${r}@schvaleni-test.cz`}, NOW(), CURRENT_DATE + 30)`;
    await sql`INSERT INTO poptavky_polozky (poptavka_id, poradi, sku, nazev, pocet, cena_za_kus) VALUES (${id}, 0, '', 'Svetr', 1, 4500)`;
    uklid.poptavky.push(id);
    const n = await zalozNabidku(sql, id);
    return { pid: id, nid: n.id };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`sch-r-${r}`}, ${`Routa ${r}`}, 'https://routa.example.invalid', TRUE, ${`Routa ${r}`}, 'noreply@routa.example.invalid', 'ahoj@routa.example.invalid')
      RETURNING *`;
    uklid.shops.push(shop.id);
    await sql`INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
              VALUES (${`Routa ${r}`}, '', ${shop.id}, 'objednavka', ${`r${r}NNNN`}, 0, 4, TRUE)`;
    // Koordinátorka: Vydané nabídky a Přijaté poptávky ano, Přijaté objednávky ne;
    // přiřazená k systému, ať nabídky vidí.
    koordinatorka = await uzivatel('K', ['ucetnictvi.objednavky']);
    await sql`INSERT INTO shop_poptavky (shop_id, uchovani_mesicu, vyrizuje) VALUES (${shop.id}, 12, ${koordinatorka.id})
              ON CONFLICT (shop_id) DO UPDATE SET vyrizuje = EXCLUDED.vyrizuje`;
    cizi = await uzivatel('C');
  });

  after(async () => {
    if (!sql) return;
    const obj = await sql`SELECT id FROM shop_orders WHERE shop_id = ${shop?.id ?? 0}`;
    const ids = obj.map((o) => o.id);
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    if (ids.length) {
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@schvaleni-test.cz`}`;
    await sql`DELETE FROM shop_poptavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  const formular = (prepis = {}) => new URLSearchParams({ ...FORMULAR, platba: 'cod', ...prepis });

  test('detail ukáže formulář schválení s předvyplněným jménem', async () => {
    const { nid } = await nabidkaKSchvaleni('d');
    const html = await (await koordinatorka.req.get(`/ucetnictvi/vydane-nabidky/${nid}`)).text();
    assert.match(html, /data-schvaleni="objednavka"/);
    assert.match(html, /name="prijmeni"[^>]*value="Routová"/);
  });

  test('koordinátorka bez Přijatých objednávek schválí a vrátí se na nabídku s výsledkem', async () => {
    const { nid } = await nabidkaKSchvaleni('k');
    const res = await koordinatorka.req.post(`/ucetnictvi/vydane-nabidky/${nid}/schvalit`, formular());
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `/ucetnictvi/vydane-nabidky/${nid}?saved=schvalena#rozhodnuti`);
    const html = await (await koordinatorka.req.get(res.headers.get('location'))).text();
    assert.match(html, /data-rozhodnuti="schvalena"/);
    assert.ok(html.includes('Zákazník schválil, objednávka je vytvořená'));
    assert.equal((await sql`SELECT stav FROM nabidky WHERE id = ${nid}`)[0].stav, 'schvalena');
  });

  test('chyba formuláře vrátí kód a otevřenou kartu; mimo rozsah 404', async () => {
    const { nid } = await nabidkaKSchvaleni('ch');
    const res = await koordinatorka.req.post(`/ucetnictvi/vydane-nabidky/${nid}/schvalit`, formular({ vydejni_misto_id: '' }));
    assert.equal(res.headers.get('location'), `/ucetnictvi/vydane-nabidky/${nid}?error=schvaleni-misto#rozhodnuti`);
    const html = await (await koordinatorka.req.get(res.headers.get('location'))).text();
    assert.match(html, /<details class="pop-prevod" data-schvaleni="objednavka" open>/);
    assert.equal((await cizi.req.post(`/ucetnictvi/vydane-nabidky/${nid}/schvalit`, formular())).status, 404);
    assert.equal((await sql`SELECT stav FROM nabidky WHERE id = ${nid}`)[0].stav, 'rozpracovana');
  });
});
