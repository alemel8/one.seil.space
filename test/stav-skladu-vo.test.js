// Stav skladu přijaté objednávky podle vydaných objednávek zboží (rozhodnutí
// majitele 16. 12. 2026): Dílna Vlněnka už nic do skladu neposílá, zboží
// objedná vydanou objednávkou a po Dorazilo ho zákazníkovi odešle sama. Stav
// počítá SQL (stavZPodminky v src/expedice.js), texty a ikony má
// src/stav-skladu.js. Hlídá hlavně tři věci: e-shop bez skladu nikdy nečeká
// na sklad, expedice nepošle skladu objednávku, na jejíž zboží se teprve
// čeká, a Toneráčku (sklad je dodavatel TOP) se nic nezmění.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/stav-skladu-vo.test.js
//
// E-shopy testu mají prázdné dny expedice (warehouse_dispatch_days '{}'),
// automat běžícího serveru je tedy sám nikdy nepošle. Běh expedice v testu
// skončí prázdný dřív, než by volal e-shop nebo Zásilkovnu.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import {
  najdiObjednavkyKExpedici, objednavkySeStavemSkladu, objednavkyVsechEshopuSeStavemSkladu, spustExpedici, zalozBeh,
} from '../src/expedice.js';
import { cisloPrijateFaktury, nakupyKObjednavce } from '../src/nakupni-doklady.js';
import { chybejiciKObjednavce } from '../src/dodavka-nakupu.js';
import { closeAll } from '../src/db.js';

const SEZNAM = '/ucetnictvi/objednavky';

describe('stav skladu podle vydaných objednávek zboží', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const RR = r.toUpperCase();
  const f = {};                     // e-shopy
  const b = {};                     // objednávky e-shopu bez skladu (Dílna)
  const s = {};                     // objednávky e-shopu s adresou skladu a vypnutým přepínačem
  const t = {};                     // objednávky e-shopu se skladem u dodavatele (Toneráček)
  const vo = {};                    // vydané objednávky zboží
  const u = {};                     // uživatelé pro server
  const uklid = { shops: [], users: [], sids: [], faktury: [], prijemky: [] };
  let sql;
  let n = 0;
  const spravce = { is_admin: true, access: {} };

  async function eshop(klic, { expediceObjednavka = false, sklad = '' } = {}) {
    const [x] = await sql`
      INSERT INTO shops (slug, name, url, active, warehouse_email, expedice_objednavka,
                         warehouse_dispatch_since, warehouse_dispatch_days)
      VALUES (${`svo-${klic}-${r}`}, ${`Stav skladu ${klic} ${r}`}, 'https://svo.example.invalid', TRUE,
              ${sklad}, ${expediceObjednavka}, '2026-01-01', '{}')
      RETURNING *`;
    uklid.shops.push(x.id);
    return x;
  }

  /** Objednávka zaplacená kartou, pokud `over` neřekne jinak; `proforma` = stav zálohovky převodu. */
  async function objednavka(shop, over = {}) {
    const o = {
      status: 'Zaplaceno', payment_method: 'Platba kartou', tracking_number: '', pickup_point_id: '123',
      warehouse_hold_reason: '', warehouse_sent_at: null, proforma: null, ...over,
    };
    const id = `TEST-SVO-${r}-${++n}`;
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, tracking_number, pickup_point_id,
                               warehouse_hold_reason, warehouse_sent_at, email, first_name, last_name, total_price,
                               created_at)
      VALUES (${id}, ${shop.id}, ${`SVO${RR}${n}`}, ${o.status}, ${o.payment_method}, ${o.tracking_number},
              ${o.pickup_point_id}, ${o.warehouse_hold_reason}, ${o.warehouse_sent_at}, ${`svo-${r}@example.invalid`},
              'Test', ${`Stav ${r}`}, 1000, now() - make_interval(mins => ${n}))`;
    if (o.proforma) {
      await sql`
        INSERT INTO accounting_invoices (id, type, status, order_id, shop_id)
        VALUES (${`TEST-SVO-P-${r}-${n}`}, 'proforma', ${o.proforma}, ${id}, ${shop.id})`;
    }
    return id;
  }

  /** Vydaná objednávka zboží ve stavu `stav`, která kryje `objednavky`. */
  async function vydana(shop, stav, objednavky) {
    const id = `svo-${r}-${++n}`;
    const cislo = `SVO${RR}-${n}`;
    await sql`
      INSERT INTO nakupni_doklady (id, druh, cislo, stav, nazev, shop_id, created_at)
      VALUES (${id}, 'vydana_objednavka', ${cislo}, ${stav}, 'Test stavu skladu', ${shop.id}, now() - make_interval(mins => ${1000 - n}))`;
    for (const orderId of objednavky) {
      await sql`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${id}, ${orderId})`;
    }
    return { id, cislo };
  }

  /**
   * Přijatá faktura přiřazená k vydaným objednávkám (karta Přijaté faktury).
   * Číslo, jak ho ukazuje aplikace: přijatá dostane při zápisu i interní číslo řady.
   */
  async function prijataFaktura(vos) {
    const id = `TEST-SVO-F-${r}-${++n}`;
    const [x] = await sql`
      INSERT INTO accounting_invoices (id, type, number, supplier, issue_date, amount, vat_amount, total_amount)
      VALUES (${id}, 'received', ${`PF${RR}${n}`}, 'Dodavatel stavu skladu', '2026-12-14', 100, 21, 121)
      RETURNING internal_number, number, supplier_number`;
    uklid.faktury.push(id);
    for (const v of vos) await sql`INSERT INTO nakupni_doklady_faktury (doklad_id, invoice_id) VALUES (${v.id}, ${id})`;
    return { id, cislo: cisloPrijateFaktury(x) };
  }

  /** Příjemka k vydané objednávce a faktuře, jakou zapíše Dorazilo (bez pohybů, stav se z ní nepočítá). */
  async function prijemka(v, faktura) {
    const [x] = await sql`
      INSERT INTO sklad_doklady (cislo, druh, nakupni_doklad_id, faktura_id)
      VALUES (${`PRSVO${RR}${++n}`}, 'prijem', ${v.id}, ${faktura.id}) RETURNING id`;
    uklid.prijemky.push(x.id);
  }

  async function uzivatel(klic, { povolit = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`svo-${klic}-${r}@example.invalid`}, 'x', 'Stav', ${`${klic} ${r}`}, TRUE, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, req: pozadavky(cookie) };
  }

  /** sklad_stav objednávek e-shopu (jako seznam jednoho e-shopu). */
  async function stavy(shop) {
    const radky = await sql`SELECT x.id, x.sklad_stav FROM (${objednavkySeStavemSkladu(sql, shop, sql`WHERE o.shop_id = ${shop.id}`)}) x`;
    return Object.fromEntries(radky.map((x) => [x.id, x.sklad_stav]));
  }
  const vybrane = async (shop, volby) => (await najdiObjednavkyKExpedici(sql, shop, volby)).map((o) => o.id);

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    f.bez = await eshop('bez');                                             // Dílna: bez adresy skladu
    f.sklad = await eshop('sklad', { sklad: 'sklad@svo.example.invalid' }); // vlastní sklad s adresou
    f.toner = await eshop('toner', { sklad: 'sklad@top.example.invalid', expediceObjednavka: true });

    // ── E-shop bez skladu ──
    b.bezVo = await objednavka(f.bez);
    b.prevod = await objednavka(f.bez, { payment_method: 'Bankovní převod', status: 'Přijata', proforma: 'Zaplacena' });
    b.staryDuvod = await objednavka(f.bez, { warehouse_hold_reason: 'balik-nepodan' });
    b.zrusena = await objednavka(f.bez);
    b.rozpracovana = await objednavka(f.bez);
    b.objednana = await objednavka(f.bez);
    b.dodanaIObjednana = await objednavka(f.bez);
    b.dodana = await objednavka(f.bez);
    b.vyrizena = await objednavka(f.bez, { status: 'Vyřízena' });
    b.nezaplacena = await objednavka(f.bez, { payment_method: 'Bankovní převod', status: 'Přijata', proforma: 'Nezaplacena' });
    b.storno = await objednavka(f.bez, { status: 'Stornována' });
    b.odeslana = await objednavka(f.bez, { warehouse_sent_at: new Date('2026-12-10T05:00:00Z') });
    b.jina = await objednavka(f.bez);   // jiná objednávka v téže dodané VO (chybějící kusy jen její)

    vo.bZrusena = await vydana(f.bez, 'zrusena', [b.zrusena]);
    vo.bRozpracovana = await vydana(f.bez, 'rozpracovana', [b.rozpracovana]);
    vo.bObjednana = await vydana(f.bez, 'objednana', [b.objednana]);
    vo.bDodana1 = await vydana(f.bez, 'dodana', [b.dodanaIObjednana]);
    vo.bObjednana2 = await vydana(f.bez, 'objednana', [b.dodanaIObjednana]);
    vo.bDodana = await vydana(f.bez, 'dodana', [b.dodana, b.jina]);
    vo.bDodanaStara = await vydana(f.bez, 'dodana', [b.dodana]);
    vo.bVyrizena = await vydana(f.bez, 'dodana', [b.vyrizena]);
    vo.bOstatni = await vydana(f.bez, 'objednana', [b.nezaplacena, b.storno, b.odeslana]);

    f.faktura = await prijataFaktura([vo.bObjednana]);
    // Dorazilo uzavřelo VO bez části zboží (potvrdDodavku v src/dodavka-nakupu.js).
    await sql`
      INSERT INTO obchod_problemy (druh, predmet, shop_id, order_id, text, detail)
      VALUES ('dodavka-chybi', ${`vo:${vo.bDodana.id}`}, ${f.bez.id}, ${b.dodana}, 'Test chybějících kusů',
              ${sql.json({ vo: vo.bDodana.cislo, faktura: 'PF-TEST', chybi: [
                { orderId: b.dodana, cislo: 'x', kod: 'KOD-A', kusu: 2 },
                { orderId: b.jina, cislo: 'y', kod: 'KOD-B', kusu: 1 },
                { orderId: b.dodana, cislo: 'x', kod: 'KOD-NULA', kusu: 0 },
              ] })})`;
    // Vyřešený problém starší VO se už neukazuje.
    await sql`
      INSERT INTO obchod_problemy (druh, predmet, shop_id, order_id, text, detail, vyresen_at, jak_vyreseno)
      VALUES ('dodavka-chybi', ${`vo:${vo.bDodanaStara.id}`}, ${f.bez.id}, ${b.dodana}, 'Vyřešeno',
              ${sql.json({ vo: vo.bDodanaStara.cislo, chybi: [{ orderId: b.dodana, cislo: 'x', kod: 'KOD-C', kusu: 5 }] })},
              now(), 'rucne')`;

    // ── E-shop s adresou skladu a vypnutým přepínačem ──
    s.objednana = await objednavka(f.sklad);
    s.rozpracovana = await objednavka(f.sklad);
    s.bezVo = await objednavka(f.sklad);
    s.dodana = await objednavka(f.sklad);
    s.zrusena = await objednavka(f.sklad);
    s.zadrzena = await objednavka(f.sklad, { warehouse_hold_reason: 'balik-nepodan' });
    s.nezaplacena = await objednavka(f.sklad, { payment_method: 'Bankovní převod', status: 'Přijata', proforma: 'Nezaplacena' });
    s.beh = await objednavka(f.sklad);
    s.prepni = await objednavka(f.sklad);
    vo.sObjednana = await vydana(f.sklad, 'objednana', [s.objednana, s.nezaplacena, s.beh]);
    vo.sRozpracovana = await vydana(f.sklad, 'rozpracovana', [s.rozpracovana]);
    vo.sDodana = await vydana(f.sklad, 'dodana', [s.dodana]);
    vo.sZrusena = await vydana(f.sklad, 'zrusena', [s.zrusena]);
    vo.sPrepni = await vydana(f.sklad, 'objednana', [s.prepni]);

    // ── Sklad je dodavatel (Toneráček) ──
    t.objednana = await objednavka(f.toner);
    t.rozpracovana = await objednavka(f.toner);
    t.bezVo = await objednavka(f.toner);
    t.nezaplacena = await objednavka(f.toner, { status: 'Přijata' });
    vo.tObjednana = await vydana(f.toner, 'objednana', [t.objednana]);
    vo.tRozpracovana = await vydana(f.toner, 'rozpracovana', [t.rozpracovana]);
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM obchod_problemy WHERE shop_id = ANY(${uklid.shops}::int[])`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${uklid.prijemky}::int[])`;
    await sql`DELETE FROM nakupni_doklady WHERE shop_id = ANY(${uklid.shops}::int[])`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.faktury}) OR shop_id = ANY(${uklid.shops}::int[])`;
    await sql`DELETE FROM warehouse_dispatches WHERE shop_id = ANY(${uklid.shops}::int[])`;
    await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${uklid.shops}::int[])`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops}::int[])`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users}::int[])`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users}::int[])`;
    await sql.end();
    // Běh expedice si může vzít sdílené spojení aplikace.
    await closeAll();
  });

  describe('e-shop bez skladu (Dílna): nikdy nečeká na sklad', () => {
    test('stav podle vydaných objednávek: k objednání, objednáno, připraveno, vyřízeno', async () => {
      const st = await stavy(f.bez);
      assert.deepEqual({
        bezVo: st[b.bezVo], prevod: st[b.prevod], staryDuvod: st[b.staryDuvod], zrusena: st[b.zrusena],
        rozpracovana: st[b.rozpracovana], objednana: st[b.objednana], dodanaIObjednana: st[b.dodanaIObjednana],
        dodana: st[b.dodana], vyrizena: st[b.vyrizena], nezaplacena: st[b.nezaplacena], storno: st[b.storno],
        odeslana: st[b.odeslana],
      }, {
        bezVo: 'k_objednani',          // zaplaceno, žádná VO
        prevod: 'k_objednani',         // převod se zaplacenou zálohovkou
        staryDuvod: 'k_objednani',     // starý důvod zadržení z expedice už nic neznamená
        zrusena: 'k_objednani',        // zrušená VO objednávku uvolní
        rozpracovana: 'objednano',
        objednana: 'objednano',
        dodanaIObjednana: 'objednano', // otevřená VO má přednost před dodanou
        dodana: 'naskladneno',
        vyrizena: 'vyrizeno',
        nezaplacena: 'neplati',        // nezaplacený převod nejde nikam, ani ve VO
        storno: 'neplati',
        odeslana: 'odeslano',          // razítko skladu vyhraje vždy
      });
      assert.equal(st[b.jina], 'naskladneno', 'v téže dodané VO');
      assert.ok(!Object.values(st).some((x) => x === 'ceka' || x === 'blokovano'), 'Čeká na sklad ani Nešlo do skladu e-shop bez skladu nemá');
    });
  });

  describe('e-shop s adresou skladu a vypnutým přepínačem: objednané čeká na zboží', () => {
    test('otevřená VO = Objednáno do skladu, dodaná a zrušená vrátí Čeká na sklad', async () => {
      const st = await stavy(f.sklad);
      assert.equal(st[s.objednana], 'objednano');
      assert.equal(st[s.rozpracovana], 'objednano');
      assert.equal(st[s.bezVo], 'ceka');
      assert.equal(st[s.dodana], 'ceka', 'zboží dorazilo, sklad ho může dostat');
      assert.equal(st[s.zrusena], 'ceka');
      assert.equal(st[s.zadrzena], 'blokovano');
      assert.equal(st[s.nezaplacena], 'neplati');
    });

    test('expedice objednanou nevybere: automat, tlačítko na detailu ani výběr', async () => {
      const vse = await vybrane(f.sklad);
      for (const id of [s.objednana, s.rozpracovana, s.beh, s.prepni, s.nezaplacena]) assert.ok(!vse.includes(id), `automat nesmí vzít ${id}`);
      for (const id of [s.bezVo, s.dodana, s.zrusena, s.zadrzena]) assert.ok(vse.includes(id), `automat vezme ${id}`);
      assert.deepEqual(await vybrane(f.sklad, { orderId: s.objednana }), [], 'tlačítko na detailu');
      assert.deepEqual(await vybrane(f.sklad, { orderIds: [s.objednana, s.rozpracovana, s.bezVo] }), [s.bezVo], 'výběr ze seznamu');
    });

    test('běh jen s objednanou skončí prázdný: žádný e-mail, žádné razítko', async () => {
      const beh = await zalozBeh(sql, { shop: f.sklad, kind: 'rucni', runDate: '2026-12-16', orderId: s.beh });
      const vysledek = await spustExpedici(sql, null, { shop: f.sklad, dispatch: beh });
      assert.equal(vysledek.status, 'prazdno');
      assert.equal(vysledek.orderCount, 0);
      const [d] = await sql`SELECT status, email_sent_at, order_count FROM warehouse_dispatches WHERE id = ${beh.id}`;
      assert.deepEqual(d, { status: 'prazdno', email_sent_at: null, order_count: 0 });
      const [o] = await sql`SELECT warehouse_sent_at, warehouse_dispatch_id, warehouse_hold_reason FROM shop_orders WHERE id = ${s.beh}`;
      assert.deepEqual(o, { warehouse_sent_at: null, warehouse_dispatch_id: null, warehouse_hold_reason: '' });
      assert.equal((await stavy(f.sklad))[s.beh], 'objednano');
    });

    test('po Dodané se objednávka vrátí do Čeká na sklad a expedice ji vezme', async () => {
      assert.deepEqual(await vybrane(f.sklad, { orderId: s.prepni }), []);
      await sql`UPDATE nakupni_doklady SET stav = 'dodana' WHERE id = ${vo.sPrepni.id}`;
      assert.equal((await stavy(f.sklad))[s.prepni], 'ceka');
      assert.deepEqual(await vybrane(f.sklad, { orderId: s.prepni }), [s.prepni]);
      assert.ok((await vybrane(f.sklad)).includes(s.prepni));
    });
  });

  describe('sklad je dodavatel (Toneráček): beze změny', () => {
    test('zaplacená objednávka v otevřené VO dál čeká na sklad a expedice ji vezme', async () => {
      const st = await stavy(f.toner);
      assert.equal(st[t.objednana], 'ceka');
      assert.equal(st[t.rozpracovana], 'ceka');
      assert.equal(st[t.bezVo], 'ceka');
      assert.equal(st[t.nezaplacena], 'neplati');
      const vse = await vybrane(f.toner);
      for (const id of [t.objednana, t.rozpracovana, t.bezVo]) assert.ok(vse.includes(id), `expedice vezme ${id}`);
      assert.ok(!vse.includes(t.nezaplacena));
      assert.deepEqual(await vybrane(f.toner, { orderId: t.objednana }), [t.objednana]);
      assert.deepEqual(await vybrane(f.toner, { orderIds: [t.objednana, t.nezaplacena] }), [t.objednana]);
    });
  });

  test('celkový přehled počítá stav stejně jako seznam jednoho e-shopu', async () => {
    const vsech = await sql`
      SELECT x.id, x.sklad_stav FROM (${objednavkyVsechEshopuSeStavemSkladu(sql, sql`WHERE o.shop_id = ANY(${uklid.shops}::int[])`)}) x`;
    const poEshopech = { ...await stavy(f.bez), ...await stavy(f.sklad), ...await stavy(f.toner) };
    assert.equal(vsech.length, Object.keys(poEshopech).length);
    assert.deepEqual(Object.fromEntries(vsech.map((x) => [x.id, x.sklad_stav])), poEshopech);
    const druhy = new Set(vsech.map((x) => x.sklad_stav));
    for (const stav of ['k_objednani', 'objednano', 'naskladneno', 'vyrizeno', 'ceka', 'blokovano', 'odeslano', 'neplati']) {
      assert.ok(druhy.has(stav), `srovnání pokrývá i stav ${stav}`);
    }
  });

  describe('podklady detailu', () => {
    test('nakupyKObjednavce: stav, otevřená, přiřazená faktura a příjemka', async () => {
      const [v] = await nakupyKObjednavce(sql, spravce, b.objednana);
      assert.deepEqual(
        { cislo: v.cislo, stav: v.stav, stavText: v.stavText, otevrena: v.otevrena, dorazilo: v.dorazilo, fakturaId: v.fakturaId, fakturaCislo: v.fakturaCislo, cekaNaDorazilo: v.cekaNaDorazilo },
        { cislo: vo.bObjednana.cislo, stav: 'objednana', stavText: 'Objednaná', otevrena: true, dorazilo: false, fakturaId: f.faktura.id, fakturaCislo: f.faktura.cislo, cekaNaDorazilo: true },
      );
      assert.ok(v.url, 'správce vidí odkaz na vydanou objednávku');

      const dve = await nakupyKObjednavce(sql, spravce, b.dodanaIObjednana);
      assert.deepEqual(dve.map((x) => [x.cislo, x.stav, x.otevrena, x.fakturaId, x.cekaNaDorazilo]), [
        [vo.bDodana1.cislo, 'dodana', false, null, false],
        [vo.bObjednana2.cislo, 'objednana', true, null, false],
      ], 'bez faktury nic nečeká, pořadí podle založení');
    });

    test('faktura s příjemkou už nečeká, přednost má ta bez příjemky', async () => {
      const druha = await prijataFaktura([vo.sObjednana]);
      await prijemka(vo.sObjednana, druha);
      let [v] = await nakupyKObjednavce(sql, spravce, s.objednana);
      assert.equal(v.dorazilo, true);
      assert.equal(v.fakturaId, druha.id);
      assert.equal(v.cekaNaDorazilo, false, 'dodávku k jediné faktuře už někdo potvrdil');

      const treti = await prijataFaktura([vo.sObjednana]);
      [v] = await nakupyKObjednavce(sql, spravce, s.objednana);
      assert.equal(v.fakturaId, treti.id, 'faktura bez příjemky je první');
      assert.equal(v.fakturaCislo, treti.cislo);
      assert.equal(v.cekaNaDorazilo, true);
    });

    test('chybějící kusy: jen otevřený problém a jen kusy této objednávky', async () => {
      assert.deepEqual(await chybejiciKObjednavce(sql, b.dodana), [{ kod: 'KOD-A', kusu: 2, vo: vo.bDodana.cislo }]);
      assert.deepEqual(await chybejiciKObjednavce(sql, b.jina), [{ kod: 'KOD-B', kusu: 1, vo: vo.bDodana.cislo }]);
      assert.deepEqual(await chybejiciKObjednavce(sql, b.objednana), []);
    });
  });

  describe('proti serveru', () => {
    const adr = (url) => verejna(sql, url);
    const re = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const naStrance = (html, ids) => ids.filter((id) => html.includes(`value="${id}"`));
    const parametry = (odkaz) => Object.fromEntries(new URL(odkaz, 'http://x').searchParams);
    const seznamBez = () => `${SEZNAM}?eshop=${f.bez.slug}`;
    const nacti = async (uziv, adresa) => {
      const res = await uziv.req.get(adresa);
      assert.equal(res.status, 200, adresa);
      return res.text();
    };

    before(async () => {
      await serverBezi();
      u.A = await uzivatel('A', { povolit: ['obchod.sklad'] });
      u.B = await uzivatel('B');   // správce bez práva Sklad (obchod.sklad je ve výchozím stavu zakázané)
    });

    test('filtr Sklad: k objednání, objednáno do skladu, připraveno k odeslání', async () => {
      const vse = Object.values(b);
      const k = await nacti(u.A, `${seznamBez()}&sklad=k_objednani`);
      assert.deepEqual(naStrance(k, vse).sort(), [b.bezVo, b.prevod, b.staryDuvod, b.zrusena].sort());
      assert.ok(k.includes('4 objednávky odpovídají filtru'));
      assert.match(k, /<option value="k_objednani" selected>K objednání u dodavatele<\/option>/);
      const o = await nacti(u.A, `${seznamBez()}&sklad=objednano`);
      assert.deepEqual(naStrance(o, vse).sort(), [b.rozpracovana, b.objednana, b.dodanaIObjednana].sort());
      const p = await nacti(u.A, `${seznamBez()}&sklad=naskladneno`);
      assert.deepEqual(naStrance(p, vse).sort(), [b.dodana, b.jina].sort());
      const v = await nacti(u.A, `${seznamBez()}&sklad=vyrizeno`);
      assert.deepEqual(naStrance(v, vse), [b.vyrizena], 'vyřízené jdou vyfiltrovat adresou, i když je výběr nenabízí');
      const c = await nacti(u.A, `${seznamBez()}&sklad=ceka`);
      assert.deepEqual(naStrance(c, vse), [], 'e-shop bez skladu na sklad nečeká');
    });

    test('čipy a tooltipy v seznamu e-shopu bez skladu', async () => {
      const html = await nacti(u.A, seznamBez());
      const cip = (stav, ton, text) => new RegExp(`class="badge-${ton}" data-cip-skladu="${stav}"[\\s\\S]*?<strong>${text}`);
      assert.match(html, cip('k_objednani', 'varovani', '4</strong> k objednání'));
      assert.match(html, cip('objednano', 'info', '3</strong> objednáno do skladu'));
      assert.match(html, cip('naskladneno', 'ok', '2</strong> připraveno k odeslání'));
      assert.doesNotMatch(html, /data-cip-skladu="(ceka|blokovano|vyrizeno|odeslano|neplati)"/);
      const radek = (id) => html.match(new RegExp(`value="${id}"[\\s\\S]*?</tr>`))[0];
      assert.match(radek(b.bezVo), /title="Zaplaceno – zboží je potřeba objednat u dodavatele"/);
      assert.match(radek(b.bezVo), /data-sklad=""/);
      assert.match(radek(b.objednana), /title="Objednáno do skladu – čeká na zboží od dodavatele"/);
      assert.match(radek(b.dodana), /title="Zboží od dodavatele dorazilo – připraveno k odeslání zákazníkovi"/);
      assert.match(radek(b.vyrizena), /title="Vyřízeno"/);
      // Hromadná lišta e-shopu bez skladu nenabízí Odeslat do skladu ani zakázané, Objednat u dodavatele ano.
      assert.ok(!html.includes('id="vyberSkladForm"') && !/<button[^>]*>\s*Odeslat do skladu/.test(html), 'bez hromadného Odeslat do skladu');
      assert.ok(html.includes('id="vyberObjednat"'));
      for (const adresa of [SEZNAM, `${SEZNAM}?eshop=${f.sklad.slug}`, `${SEZNAM}?eshop=${f.toner.slug}`]) {
        assert.ok((await nacti(u.A, adresa)).includes('id="vyberSkladForm"'), `${adresa}: hromadné Odeslat do skladu zůstává`);
      }
    });

    test('dlaždice celkového přehledu: značky nových stavů u e-shopu bez skladu', async () => {
      const html = await nacti(u.A, SEZNAM);
      const dlazdice = html.match(new RegExp(`<a href="${re(seznamBez())}" class="eshop-dlazdice-polozka"[\\s\\S]*?</a>`))?.[0] ?? '';
      const znacky = [...dlazdice.matchAll(/<span class="eshop-dlazdice-znacka(?: ton-([a-z]+))?">([^<]*)<\/span>/g)].map((m) => [m[2], m[1] ?? null]);
      assert.deepEqual(znacky.slice(1), [['4 k objednání', 'varovani'], ['3 objednáno do skladu', 'info'], ['2 připraveno k odeslání', 'ok']]);
      // E-shop s adresou skladu: objednaná, rozpracovaná a běh čekají na zboží; přepnutá na Dodanou čeká na sklad.
      const sklad = html.match(new RegExp(`<a href="${re(`${SEZNAM}?eshop=${f.sklad.slug}`)}" class="eshop-dlazdice-polozka"[\\s\\S]*?</a>`))?.[0] ?? '';
      const znackySkladu = [...sklad.matchAll(/<span class="eshop-dlazdice-znacka(?: ton-([a-z]+))?">([^<]*)<\/span>/g)].map((m) => [m[2], m[1] ?? null]);
      assert.deepEqual(znackySkladu.slice(1), [['3 objednáno do skladu', 'info'], ['4 čeká na sklad', 'varovani'], ['1 nešlo do skladu', 'chyba']]);
    });

    test('tlačítko Odeslat do skladu u objednané objednávky skončí hláškou sklad-nelze', async () => {
      const [{ n: pred }] = await sql`SELECT COUNT(*)::int AS n FROM warehouse_dispatches WHERE shop_id = ${f.sklad.id}`;
      const res = await u.A.req.post(`${SEZNAM}/${s.objednana}/expedice`);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), await adr(`${SEZNAM}/${s.objednana}?error=sklad-nelze`));
      const [{ n: po }] = await sql`SELECT COUNT(*)::int AS n FROM warehouse_dispatches WHERE shop_id = ${f.sklad.id}`;
      assert.equal(po, pred, 'žádný běh nevznikl');
      const html = await nacti(u.A, res.headers.get('location'));
      assert.ok(html.includes('Objednávku nejde odeslat do skladu – už tam je, není zaplacená, nebo čeká na zboží od dodavatele.'));
    });

    test('hromadné odeslání objednané přeskočí a řekne proč', async () => {
      const [{ n: pred }] = await sql`SELECT COUNT(*)::int AS n FROM warehouse_dispatches WHERE shop_id = ${f.sklad.id}`;
      const zpet = `${SEZNAM}?eshop=${f.sklad.slug}`;
      const res = await u.A.req.post(`${SEZNAM}/vybrane/expedice`, [['zpet', zpet], ['ids', s.objednana], ['ids', s.rozpracovana]]);
      const p = parametry(res.headers.get('location'));
      assert.equal(p.preskoceno, '2');
      assert.equal(p.error, 'vyber-nelze');
      assert.equal(p.expedice, undefined);
      const [{ n: po }] = await sql`SELECT COUNT(*)::int AS n FROM warehouse_dispatches WHERE shop_id = ${f.sklad.id}`;
      assert.equal(po, pred);
      const html = await nacti(u.A, res.headers.get('location'));
      assert.ok(html.includes('2 objednávky z výběru do skladu nešly: už jsou ve skladu, nejsou zaplacené, čekají na zboží od dodavatele, nebo e-shop nemá adresu skladu.'));
      assert.ok(html.includes('Do skladu nešlo nic: vybrané objednávky už sklad má, nejsou zaplacené, nebo čekají na zboží od dodavatele.'));
      assert.ok(html.includes('(kromě objednávek, které čekají na zboží od dodavatele). Pokračovat?'), 'potvrzení Odeslat expedici teď u e-shopu s vlastním skladem');
    });

    test('detail: K objednání bez tlačítka do skladu, s radou', async () => {
      const html = await nacti(u.A, await adr(`${SEZNAM}/${b.bezVo}`));
      assert.match(html, /data-sklad-stav="k_objednani"/);
      assert.ok(html.includes('Zaplaceno – zboží je potřeba objednat u dodavatele. Vydanou objednávku založíte v seznamu objednávek akcí Objednat u dodavatele.'));
      assert.doesNotMatch(html, /action="[^"]*\/expedice"/, 'e-shop bez skladu nemá Odeslat do skladu');
      assert.doesNotMatch(html, /data-nakupy-objednavky/, 'bez vydané objednávky není řádek U dodavatele');
    });

    test('detail: Objednáno do skladu s výzvou k Dorazilo za odkazy na VO, odkaz jen s právem Sklad', async () => {
      const adresa = await adr(`${SEZNAM}/${b.objednana}`);
      const html = await nacti(u.A, adresa);
      assert.match(html, /data-sklad-stav="objednano"/);
      assert.ok(html.includes(`Objednáno do skladu – čeká na zboží od dodavatele (${vo.bObjednana.cislo}, objednaná)`));
      const odkazVo = re(await adr(`/ucetnictvi/vydane-objednavky/zbozi/${vo.bObjednana.id}`));
      const dorazilo = `/obchod/sklad/dodavka?faktura=${encodeURIComponent(f.faktura.id)}`;
      assert.match(html, new RegExp(`data-nakupy-objednavky>\\s*<a href="${odkazVo}">${vo.bObjednana.cislo}</a>[\\s\\S]*?<div[^>]*data-vyzva-dorazilo>\\s*`
        + `<span[^>]*>Faktura dodavatele ${f.faktura.cislo} je přiřazená\\. Zkontrolujte, jestli dorazily všechny položky, a potvrďte dodávku\\.</span>\\s*`
        + `<a href="${re(dorazilo)}" class="btn btn-outline btn-sm" data-dorazilo>📦 Dorazilo</a>`));
      assert.doesNotMatch(html, /action="[^"]*\/expedice"/);
      assert.equal((await u.A.req.get(dorazilo)).status, 200, 'odkaz vede na kontrolu dodávky k faktuře');

      const bezPrava = await nacti(u.B, adresa);
      assert.ok(bezPrava.includes(`Faktura dodavatele ${f.faktura.cislo} je přiřazená.`), 'výzvu vidí i bez práva Sklad');
      assert.ok(!bezPrava.includes('data-dorazilo') && !bezPrava.includes('/obchod/sklad/dodavka'), 'odkaz na Dorazilo jen s právem Sklad');
    });

    test('detail: po potvrzené dodávce výzva zmizí', async () => {
      const druha = await prijataFaktura([vo.bRozpracovana]);
      const adresa = await adr(`${SEZNAM}/${b.rozpracovana}`);
      assert.match(await nacti(u.A, adresa), /data-vyzva-dorazilo/);
      await prijemka(vo.bRozpracovana, druha);
      const html = await nacti(u.A, adresa);
      assert.ok(html.includes(`Objednáno do skladu – čeká na zboží od dodavatele (${vo.bRozpracovana.cislo}, rozpracovaná)`));
      assert.doesNotMatch(html, /data-vyzva-dorazilo/);
    });

    test('detail: Připraveno k odeslání s chybějícími kusy, Vyřízeno', async () => {
      const html = await nacti(u.A, await adr(`${SEZNAM}/${b.dodana}`));
      assert.match(html, /data-sklad-stav="naskladneno"/);
      assert.ok(html.includes(`Zboží od dodavatele dorazilo (${vo.bDodana.cislo}, ${vo.bDodanaStara.cislo}) – připraveno k odeslání zákazníkovi.`));
      assert.match(html, /data-sklad-chybi>⚠ Při dodávce chyběly: KOD-A 2 ks\.<\/span>/);
      assert.ok(!html.includes('KOD-B') && !html.includes('KOD-C'), 'cizí kusy ani vyřešený problém');
      const vyrizena = await nacti(u.A, await adr(`${SEZNAM}/${b.vyrizena}`));
      assert.match(vyrizena, /data-sklad-stav="vyrizeno"[\s\S]{0,600}Vyřízeno\./);
      assert.doesNotMatch(vyrizena, /data-sklad-chybi/);
    });

    test('detail e-shopu s adresou skladu: objednaná bez tlačítka, čekající s ním', async () => {
      const objednana = await nacti(u.A, await adr(`${SEZNAM}/${s.rozpracovana}`));
      assert.match(objednana, /data-sklad-stav="objednano"/);
      assert.doesNotMatch(objednana, /action="[^"]*\/expedice"/);
      const ceka = await nacti(u.A, await adr(`${SEZNAM}/${s.bezVo}`));
      assert.match(ceka, /data-sklad-stav="ceka"/);
      assert.match(ceka, /action="[^"]*\/expedice"[\s\S]{0,900}Odeslat do skladu/);
      assert.ok(ceka.includes('Čeká na ruční odeslání – automat neposílá'));
    });

    test('e-shop bez skladu: nezaplacená, stornovaná a stará zaplacená objednávka sklad nezmiňují (seznam i detail)', async () => {
      // Zaplacená, ale přijatá před spuštěním expedice (warehouse_dispatch_since 1. 1. 2026): dřív „Nezaplaceno“ na detailu.
      const stara = await objednavka(f.bez, { payment_method: 'Bankovní převod', status: 'Přijata', proforma: 'Zaplacena' });
      await sql`UPDATE shop_orders SET created_at = '2025-12-20T10:00:00Z' WHERE id = ${stara}`;
      const ocekavane = {
        [b.nezaplacena]: 'Nezaplaceno – čeká na platbu',
        [b.storno]: 'Stornováno',
        [stara]: 'Přijata před spuštěním expedice – Vyřízenou ji označte ručně',
      };
      /** Text řádku Sklad na detailu bez značek. */
      const radekSkladu = (html) => (html.match(/data-sklad-stav="([a-z_]+)">([\s\S]*?)<\/dd>/) ?? [])
        .slice(1).map((x) => x.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim());
      const seznam = await nacti(u.A, seznamBez());
      for (const [id, text] of Object.entries(ocekavane)) {
        const radek = seznam.match(new RegExp(`value="${id}"[\\s\\S]*?</tr>`))?.[0] ?? '';
        assert.ok(radek.includes(`title="${text}"`), `seznam ${id}: ${text}`);
        assert.deepEqual(radekSkladu(await nacti(u.A, await adr(`${SEZNAM}/${id}`))), ['neplati', text], `detail ${id}`);
      }
      // E-shop se skladem beze změny.
      assert.deepEqual(radekSkladu(await nacti(u.A, await adr(`${SEZNAM}/${s.nezaplacena}`))), ['neplati', 'Nezaplaceno – do skladu nejde']);
    });

    test('před spuštěním expedice jen zaplacená: stará nezaplacená píše Nezaplaceno, pražská půlnoc dne spuštění (Dílna i Toneráček)', async () => {
      // Vlastní e-shopy, ať se počty ostatních testů nemění. Expedice od 1. 1. 2026 (pražská půlnoc = 31. 12. 2025 23:00 UTC).
      const dilna = await eshop('v3d');
      const toner = await eshop('v3t', { sklad: 'sklad@top.example.invalid', expediceObjednavka: true });
      const prevod = (proforma) => ({ payment_method: 'Bankovní převod', status: 'Přijata', proforma });
      const radekSkladu = (html) => (html.match(/data-sklad-stav="([a-z_]+)">([\s\S]*?)<\/dd>/) ?? [])
        .slice(1).map((x) => x.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim());
      for (const [shop, stara, nezaplaceno, zaplacenoStav] of [
        [dilna, 'Přijata před spuštěním expedice – Vyřízenou ji označte ručně', 'Nezaplaceno – čeká na platbu', 'k_objednani'],
        [toner, 'Přijata před spuštěním expedice – sklad ji dostal ručně', 'Nezaplaceno – do skladu nejde', 'ceka'],
      ]) {
        const o = {
          staraZaplacena: await objednavka(shop, prevod('Zaplacena')),
          staraNezaplacena: await objednavka(shop, prevod('Nezaplacena')),
          predPulnociZaplacena: await objednavka(shop),
          poPulnociNezaplacena: await objednavka(shop, prevod('Nezaplacena')),
          poPulnociZaplacena: await objednavka(shop),
        };
        const prijato = {
          staraZaplacena: '2025-12-20T10:00:00Z', staraNezaplacena: '2025-12-20T10:00:00Z',
          predPulnociZaplacena: '2025-12-31T22:30:00Z',   // 31. 12. 23:30 pražského času: před spuštěním
          poPulnociNezaplacena: '2025-12-31T23:30:00Z',   // 1. 1. 0:30 pražského času: den spuštění
          poPulnociZaplacena: '2025-12-31T23:30:00Z',
        };
        for (const [k, kdy] of Object.entries(prijato)) await sql`UPDATE shop_orders SET created_at = ${kdy} WHERE id = ${o[k]}`;
        const ocekavane = {
          staraZaplacena: ['neplati', true, stara],
          staraNezaplacena: ['neplati', false, nezaplaceno],
          predPulnociZaplacena: ['neplati', true, stara],
          poPulnociNezaplacena: ['neplati', false, nezaplaceno],
          poPulnociZaplacena: [zaplacenoStav, false, null],
        };
        const ids = Object.values(o);
        const jeden = await sql`SELECT x.id, x.sklad_stav, x.pred_spustenim FROM (${objednavkySeStavemSkladu(sql, shop, sql`WHERE o.id = ANY(${ids}::text[])`)}) x`;
        const vsech = await sql`SELECT x.id, x.sklad_stav, x.pred_spustenim FROM (${objednavkyVsechEshopuSeStavemSkladu(sql, sql`WHERE o.id = ANY(${ids}::text[])`)}) x`;
        for (const [nazev, radky] of [['seznam e-shopu', jeden], ['celkový přehled', vsech]]) {
          assert.deepEqual(Object.fromEntries(radky.map((x) => [Object.keys(o).find((k) => o[k] === x.id), [x.sklad_stav, x.pred_spustenim]])),
            Object.fromEntries(Object.entries(ocekavane).map(([k, [stav, pred]]) => [k, [stav, pred]])), `${shop.slug}: ${nazev}`);
        }
        const seznam = await nacti(u.A, `${SEZNAM}?eshop=${shop.slug}`);
        for (const [k, [stav, , text]] of Object.entries(ocekavane)) {
          if (!text) continue;
          const radek = seznam.match(new RegExp(`value="${o[k]}"[\\s\\S]*?</tr>`))?.[0] ?? '';
          assert.ok(radek.includes(`title="${text}"`), `${shop.slug} seznam ${k}: ${text}`);
          assert.deepEqual(radekSkladu(await nacti(u.A, await adr(`${SEZNAM}/${o[k]}`))), [stav, text], `${shop.slug} detail ${k}`);
        }
      }
    });

    test('nové stavy se jen počítají: razítko skladu ani důvod zadržení nikde nepřibyly', async () => {
      const zapsane = await sql`
        SELECT id FROM shop_orders
         WHERE shop_id = ANY(${uklid.shops}::int[]) AND (warehouse_sent_at IS NOT NULL OR warehouse_hold_reason <> '')`;
      assert.deepEqual(zapsane.map((x) => x.id).sort(), [b.odeslana, b.staryDuvod, s.zadrzena].sort());
    });
  });
});
