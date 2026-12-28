// Ekonomika objednávky proti databázi a běžícímu serveru (migrace 096,
// src/ekonomika-objednavky.js, POST /ucetnictvi/objednavky/:id/ekonomika).
//
//  - načtení dat (nactiEkonomikuObjednavky) nad databází v transakci, která se
//    vrátí: VO bez zrušených a s rozpadem, katalog Dílny, cena vybrané
//    pletařky (i skrytá), ruční nákup s autorem, neplátce, cizí měna;
//  - volby routy (volbyEkonomiky): cenu práce pletařky vidí jen ten, kdo
//    vidí poptávku (právo Přijaté poptávky a rozsahPoptavek);
//  - GET ?tab=ekonomika: cenu práce pletařky správce bez přiřazení k systému
//    poptávek nevidí, kdo poptávky e-shopu vyřizuje ano (volby z routy);
//  - POST: bez práva k VO zboží 403, objednávka mimo rozsah e-shopu
//    i neexistující 404, uložení s přesměrováním na záložku, prázdné pole =
//    NULL, „-5“, „abc“ a chybějící pole = chyba beze změny, Uložit beze
//    změny nepřepíše autora ani čas, prázdné pole řádek nezaloží, adresa
//    s veřejným ID (action formuláře po onSend);
//  - únik ven: API e-shopů (/api/eshop i /api/toneracek) doprava_nakup nevrací;
//    část Toneráčku jen s TONERACEK_API_KEY, jinak viditelně přeskočená.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4014 \
//   SESSION_SECRET=<stejný jako server> TONERACEK_API_KEY=<stejný jako server> \
//   node --test test/ekonomika-objednavky-route.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { nactiEkonomikuObjednavky } from '../src/ekonomika-objednavky.js';
import { cenyZKatalogu } from '../src/objednat-u-dodavatele.js';
import { volbyEkonomiky } from '../src/routes/toneracek.js';
import { closeAll } from '../src/db.js';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { vTransakci, novyEshop, novyUzivatel } from './pomocnici/migrace-obchod.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';

const TONERACEK_KEY = process.env.TONERACEK_API_KEY || '';
const CESTA_VO = '/ucetnictvi/vydane-objednavky/zbozi';

describe('načtení ekonomiky nad databází', { skip: PRESKOCIT }, () => {
  after(() => closeAll());

  test('VO bez zrušených s rozpadem, katalog, pletařka, ruční nákup s autorem, neplátce', async () => {
    await vTransakci(async (tx) => {
      const r = `ek${Date.now()}`;
      const shopId = await novyEshop(tx, r);
      const autor = await novyUzivatel(tx, `${r}@example.invalid`);
      await tx`UPDATE users SET first_name = 'Jana', last_name = 'Nováková' WHERE id = ${autor}`;
      await tx`INSERT INTO sortiment_eshopu (shop_id, schema_webu) VALUES (${shopId}, 'dilna')`;
      await tx`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole)
               VALUES (${shopId}, 'recEkonomika01234', 'varianty', ${tx.json({ sku: 'MERINO-01', kodDodavatele: '5501', nakupCenaDph: 121 })})`;

      const orderId = `${r}o`;
      await tx`INSERT INTO shop_orders (id, shop_id, order_number, status, email, total_price, currency)
               VALUES (${orderId}, ${shopId}, ${r}, 'Přijata', 'e@example.invalid', 1962, 'CZK')`;
      for (const [sku, kod, ks, cena] of [['S1', '11208', 2, 242], ['MERINO-01', '5501', 1, 189], ['PRACE', '', 1, 1210], ['DOPRAVA', '', 1, 79]]) {
        await tx`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price) VALUES (${orderId}, ${sku}, ${kod}, ${sku}, ${ks}, ${cena})`;
      }

      // Dvě VO s různou cenou kódu (druhá s DPH) a rozpadem po kusu, třetí zrušená.
      const doklady = [[`${r}a`, 'objednana', false, 140], [`${r}b`, 'objednana', true, 181.5], [`${r}c`, 'zrusena', false, 999]];
      for (const [id, stav, sDph, cena] of doklady) {
        await tx`INSERT INTO nakupni_doklady ${tx({ id, druh: 'vydana_objednavka', cislo: `T${id}`, stav, nazev: 'Test', shop_id: shopId, ceny_s_dph: sDph })}`;
        await tx`INSERT INTO nakupni_doklady_polozky (doklad_id, poradi, nazev, kod, pocet, jednotka, cena_za_jednotku) VALUES (${id}, 1, 'Canon', ' 11208 ', 2, 'ks', ${cena})`;
        await tx`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${id}, ${orderId})`;
      }
      const [karta] = await tx`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`EK-${Date.now()}`}, 'Test') RETURNING id`;
      await tx`INSERT INTO nakupni_doklady_rozpad (doklad_id, kod, sklad_polozka_id, order_id, pocet)
               VALUES (${`${r}a`}, '11208', ${karta.id}, ${orderId}, 1), (${`${r}b`}, '11208', ${karta.id}, ${orderId}, 1),
                      (${`${r}b`}, '11208', ${karta.id}, NULL, 8)`;

      // Zakázka z nabídky s vybranou pletařkou.
      const kontakt = `${r}k`;
      await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt}, ${`${r}k@example.invalid`})`;
      await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shopId}, TRUE)`;
      await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${`${r}p`}, ${kontakt}, ${shopId}, '2028-12-16', 'obsluha')`;
      await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${`${r}q`}, ${`T${r}q`}, ${shopId})`;
      await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, cena_prace) VALUES (${`${r}q`}, ${`${r}p`}, 'vybrana', 800)`;
      await tx`INSERT INTO nabidky (id, cislo, poptavka_id, stav, shop_order_id) VALUES (${`${r}n`}, ${`T${r}n`}, ${`${r}q`}, 'schvalena', ${orderId})`;

      await tx`INSERT INTO ekonomika_objednavek (order_id, doprava_nakup, upravil, upraveno_at) VALUES (${orderId}, 58.50, ${autor}, '2026-12-16T22:30:00Z')`;

      const [order] = await tx`SELECT * FROM shop_orders WHERE id = ${orderId}`;
      const items = await tx`SELECT * FROM shop_order_items WHERE order_id = ${orderId} ORDER BY id`;
      const [shop] = await tx`SELECT * FROM shops WHERE id = ${shopId}`;
      const nacti = (volby) => nactiEkonomikuObjednavky(tx, { order, items, shop }, { cenyZKatalogu, ...volby });

      const e = await nacti({ smiPrace: true, cestaVo: CESTA_VO });
      assert.equal(e.lzeSpocitat, true);
      const [s1, merino] = e.zbozi.radky;
      assert.equal(s1.nakupKs, 145, '(140 + 181,50 ÷ 1,21) ÷ 2 podle rozpadu, zrušená VO se nebere');
      assert.equal(s1.zdroj.popis, `nákup z T${r}a a T${r}b`);
      assert.deepEqual(s1.zdroj.doklady.map((d) => d.url), [`${CESTA_VO}/${r}a`, `${CESTA_VO}/${r}b`]);
      assert.equal(merino.nakupKs, 100, 'katalog: nakupCenaDph 121 ÷ 1,21');
      assert.equal(merino.zdroj.druh, 'katalog');
      assert.deepEqual(e.prace, { ma: true, prodej: 1000, nakup: 800, skryto: false, znamy: true, zisk: 200 });
      assert.deepEqual([e.doprava.prodej, e.doprava.nakup, e.doprava.rucne, e.doprava.zisk], [65.29, 58.5, true, 6.79]);
      assert.deepEqual({ upravil: e.uprava.upravil, upravenoDne: e.uprava.upravenoDne }, { upravil: 'Jana Nováková', upravenoDne: '16. 12. 2026' });
      assert.ok(e.uprava.upravenoAt instanceof Date);
      assert.equal(e.vysledek.zisk, 372.99, '110 + 56,198… + 200 + 6,789…');
      assert.equal(e.vysledek.uplny, true);
      assert.equal(e.platce, true);

      // Po závazném potvrzení platí cena z něj a po pozdější dohodě ta dohodnutá, ne nabídka.
      const nakupPrace = async () => (await nacti({ smiPrace: true })).prace.nakup;
      await tx`UPDATE poptavky_pletarky SET potvrzeni = ${tx.json({ cena: 850, termin: '2027-02-01', prizeDo: '2027-01-10' })}, potvrzeno_at = NOW() WHERE poptavka_id = ${`${r}q`}`;
      assert.equal(await nakupPrace(), 850);
      await tx`UPDATE poptavky_pletarky SET zmeny = ${tx.json([{ cena: 870, termin: '2027-02-01' }, { cena: 900, termin: '2027-02-10' }])} WHERE poptavka_id = ${`${r}q`}`;
      assert.equal(await nakupPrace(), 900);
      await tx`UPDATE poptavky_pletarky SET potvrzeni = NULL, potvrzeno_at = NULL, zmeny = '[]' WHERE poptavka_id = ${`${r}q`}`;

      const bezPrava = await nacti({ smiPrace: false });
      assert.equal(bezPrava.prace.skryto, true);
      assert.equal(bezPrava.prace.nakup, null, 'cena pletařky se bez práva nevrátí');
      assert.equal(bezPrava.prace.zisk, null);
      assert.equal(bezPrava.vysledek.naklady, 448.5, 'zboží 290 + 100 a doprava 58,50, práce ne');
      assert.deepEqual(bezPrava.zbozi.radky[0].zdroj.doklady.map((d) => d.url), [null, null], 'bez cesty VO jen čísla');

      // Řádek bez autora (smazaný uživatel) a bez ruční ceny (NULL).
      await tx`UPDATE ekonomika_objednavek SET doprava_nakup = NULL, upravil = NULL WHERE order_id = ${orderId}`;
      const nula = await nacti({ smiPrace: true });
      assert.equal(nula.doprava.rucne, false);
      assert.equal(nula.doprava.nakup, 65.29);
      assert.equal(nula.uprava.upravil, '');

      await tx`UPDATE company_settings SET vat_payer = FALSE`;
      const neplatce = await nacti({ smiPrace: true });
      assert.equal(neplatce.platce, false);
      assert.equal(neplatce.vysledek.trzby, 1962);

      const eur = await nactiEkonomikuObjednavky(tx, { order: { ...order, currency: 'EUR' }, items, shop }, { cenyZKatalogu });
      assert.equal(eur.lzeSpocitat, false);
      assert.equal(eur.uprava, null);

      const bezRadku = await nactiEkonomikuObjednavky(tx, { order: { ...order, id: `${r}jina` }, items: [], shop }, { cenyZKatalogu });
      assert.equal(bezRadku.lzeSpocitat, false, 'objednávka bez položek');
      assert.equal(bezRadku.uprava, null);
    });
  });

  test('cenu práce pletařky ukáže routa jen tomu, kdo vidí poptávku (volbyEkonomiky)', async () => {
    await vTransakci(async (tx) => {
      const r = `ekp${Date.now()}`;
      const shopId = await novyEshop(tx, r);
      const orderId = `${r}o`;
      await tx`INSERT INTO shop_orders (id, shop_id, order_number, status, email, total_price, currency)
               VALUES (${orderId}, ${shopId}, ${r}, 'Přijata', 'e@example.invalid', 1210, 'CZK')`;
      await tx`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price) VALUES (${orderId}, 'PRACE', '', 'Práce', 1, 1210)`;
      const kontakt = `${r}k`;
      await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt}, ${`${r}k@example.invalid`})`;
      await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shopId}, TRUE)`;
      await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${`${r}p`}, ${kontakt}, ${shopId}, '2028-12-16', 'obsluha')`;
      await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${`${r}q`}, ${`T${r}q`}, ${shopId})`;
      await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, cena_prace) VALUES (${`${r}q`}, ${`${r}p`}, 'vybrana', 800)`;
      await tx`INSERT INTO nabidky (id, cislo, poptavka_id, stav, shop_order_id) VALUES (${`${r}n`}, ${`T${r}n`}, ${`${r}q`}, 'schvalena', ${orderId})`;

      // Uživatel tak, jak ho routa dostane (server.js: access a sloupce rozsahu).
      const kdo = async (jmeno, { admin = false, access = {} } = {}) => {
        const id = await novyUzivatel(tx, `${jmeno}-${r}@example.invalid`, { admin });
        for (const [k, v] of Object.entries(access)) await tx`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${id}, ${k}, ${v})`;
        return { id, is_admin: admin, is_active: true, access, jen_vybrane_eshopy: false, eshopy: [], podprojekty: [] };
      };
      const ciziSystem = await kdo('cizi');
      const vyrizuje = await kdo('vyrizuje');
      await tx`INSERT INTO shop_poptavky (shop_id, vyrizuje) VALUES (${shopId}, ${vyrizuje.id})`;
      const jednatel = await kdo('jednatel', { admin: true, access: { 'ucetnictvi.poptavky-vse': true } });
      const spravceBezSystemu = await kdo('spravce', { admin: true });
      const bezPrava = await kdo('bez', { access: { 'ucetnictvi.poptavky': false } });

      const [order] = await tx`SELECT * FROM shop_orders WHERE id = ${orderId}`;
      const items = await tx`SELECT * FROM shop_order_items WHERE order_id = ${orderId} ORDER BY id`;
      const [shop] = await tx`SELECT * FROM shops WHERE id = ${shopId}`;
      const prace = async (user) => (await nactiEkonomikuObjednavky(tx, { order, items, shop }, volbyEkonomiky(tx, user))).prace;

      const skryto = { ma: true, prodej: 1000, nakup: null, skryto: true, znamy: false, zisk: null };
      const videt = { ma: true, prodej: 1000, nakup: 800, skryto: false, znamy: true, zisk: 200 };
      assert.deepEqual(await prace(ciziSystem), skryto, 'právo Přijaté poptávky bez systému poptávky: cena pletařky neodejde');
      assert.deepEqual(await prace(spravceBezSystemu), skryto, 'ani správce bez Všech systémů a bez přiřazení');
      assert.deepEqual(await prace(bezPrava), skryto, 'bez práva Přijaté poptávky');
      assert.deepEqual(await prace(vyrizuje), videt, 'kdo poptávky systému vyřizuje');
      assert.deepEqual(await prace(jednatel), videt, 'Všechny systémy');
      await tx`UPDATE poptavky SET vyrizuje = ${ciziSystem.id} WHERE id = ${`${r}q`}`;
      assert.deepEqual(await prace(ciziSystem), videt, 'kdo vyřizuje tuto poptávku');
    });
  });
});

describe('POST ekonomika objednávky proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [], orders: [], poptavky: [], kontakty: [] };
  const u = {};
  const f = {};
  let sql;

  async function uzivatel(klic, { admin = false, zakazat = [], eshopy = null } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`ek-${klic}-${r}@example.invalid`}, 'x', 'Ek', ${`${klic} ${r}`}, ${admin}, TRUE, ${eshopy !== null}) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    if (eshopy) await dejPodprojekty(sql, x.id, eshopy.map((s) => f.podprojekt.get(s)));
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { id: x.id, http: pozadavky(cookie) };
  }

  async function objednavka(shopId, cislo, email) {
    const id = `tst-ek-${r}-${cislo}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, email, first_name, last_name, total_price, payment_method)
              VALUES (${id}, ${shopId}, ${cislo}, 'Přijata', ${email}, 'Jana', 'Testová', 321, 'transfer')`;
    await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price, cost_price, cost_price_vat_included)
              VALUES (${id}, 'T1', '11208', 'Toner', 2, 121, 60, FALSE), (${id}, 'DOPRAVA', '', 'Doprava', 1, 79, NULL, NULL)`;
    uklid.orders.push(id);
    return id;
  }

  const radek = async (orderId) => (await sql`SELECT doprava_nakup, upravil, upraveno_at FROM ekonomika_objednavek WHERE order_id = ${orderId}`)[0] ?? null;
  const adresa = (orderId, dotaz) => verejna(sql, `/ucetnictvi/objednavky/${orderId}?tab=ekonomika&${dotaz}`);
  const uloz = (kdo, orderId, telo) => kdo.http.post(`/ucetnictvi/objednavky/${orderId}/ekonomika`, telo);

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    const [shop] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`ek-${r}`}, ${`Ekonomika ${r}`}, 'https://ek.example.invalid', TRUE) RETURNING id`;
    const [cizi] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`ek-cizi-${r}`}, ${`Cizí ${r}`}, 'https://ek-cizi.example.invalid', TRUE) RETURNING id`;
    f.shop = shop.id; f.cizi = cizi.id;
    uklid.shops.push(shop.id, cizi.id);
    f.firma = `tst-ek-pf-${r}`;
    ({ podprojekt: f.podprojekt } = await projektSEshopy(sql, { firmaId: f.firma, nazev: `Projekt ekonomiky ${r}`, eshopy: [shop.id, cizi.id] }));
    f.klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label) VALUES (${shop.id}, ${crypto.createHash('sha256').update(f.klic).digest('hex')}, 'test')`;
    const [toneracek] = await sql`SELECT id FROM shops WHERE slug = 'toneracek'`;
    f.toneracek = toneracek?.id ?? null;

    u.A = await uzivatel('A', { admin: true });
    u.B = await uzivatel('B', { admin: true });
    u.Z = await uzivatel('Z', { admin: true, zakazat: ['ucetnictvi.vydane-objednavky-zbozi'] });
    u.O = await uzivatel('O', { eshopy: [cizi.id] });

    f.email = `ek-${r}@example.invalid`;
    f.o1 = await objednavka(shop.id, `EK1${r}`, f.email);
    f.o2 = await objednavka(shop.id, `EK2${r}`, f.email);
    if (f.toneracek) f.t1 = await objednavka(f.toneracek, `EKT${r}`, f.email);
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${uklid.orders})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM crm_companies WHERE id = ${f.firma}`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('bez práva k vydaným objednávkám zboží 403 a nic se nezapíše', async () => {
    const res = await uloz(u.Z, f.o1, { doprava_nakup: '58,50' });
    assert.equal(res.status, 403);
    assert.equal(await res.text(), 'Nemáte oprávnění k ekonomice objednávky');
    assert.equal(await radek(f.o1), null);
  });

  test('objednávka mimo rozsah e-shopu i neexistující objednávka 404', async () => {
    const mimo = await uloz(u.O, f.o1, { doprava_nakup: '58,50' });
    assert.equal(mimo.status, 404, 'strážce rozsahu odmítne objednávku cizího e-shopu');
    assert.equal(await radek(f.o1), null);
    const neni = await uloz(u.A, `tst-ek-${r}-neni`, { doprava_nakup: '58,50' });
    assert.equal(neni.status, 404);
  });

  test('uložení: přesměrování na záložku, hodnota, autor a čas', async () => {
    const res = await uloz(u.A, f.o1, { doprava_nakup: '58,50' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await adresa(f.o1, 'saved=1'), 'zpět na záložku Ekonomika s veřejným ID');
    const x = await radek(f.o1);
    assert.equal(x.doprava_nakup, '58.50');
    assert.equal(x.upravil, u.A.id);
    assert.ok(Date.now() - x.upraveno_at.getTime() < 60_000);
    f.ulozeno = x;
  });

  test('Uložit beze změny nepřepíše, kdo a kdy upravil', async () => {
    const res = await uloz(u.B, f.o1, { doprava_nakup: '58.5' });
    assert.equal(res.headers.get('location'), await adresa(f.o1, 'saved=1'));
    const x = await radek(f.o1);
    assert.equal(x.upravil, u.A.id, 'autor zůstal');
    assert.equal(x.upraveno_at.getTime(), f.ulozeno.upraveno_at.getTime(), 'čas zůstal');
  });

  test('„-5“, „abc“, příliš velká částka a chybějící pole: chyba a beze změny', async () => {
    for (const telo of [{ doprava_nakup: '-5' }, { doprava_nakup: 'abc' }, { doprava_nakup: '1000000' }, { doprava_nakup: '-0' }, {}]) {
      const res = await uloz(u.B, f.o1, telo);
      assert.equal(res.status, 302, JSON.stringify(telo));
      assert.equal(res.headers.get('location'), await adresa(f.o1, 'error=doprava-nakup&upravit=1'), JSON.stringify(telo));
    }
    const x = await radek(f.o1);
    assert.deepEqual([x.doprava_nakup, x.upravil, x.upraveno_at.getTime()], ['58.50', u.A.id, f.ulozeno.upraveno_at.getTime()]);
  });

  test('nula je platná částka, prázdné pole vrátí NULL (stejně jako prodej)', async () => {
    await uloz(u.B, f.o1, { doprava_nakup: '0' });
    assert.equal((await radek(f.o1)).doprava_nakup, '0.00');
    const res = await uloz(u.B, f.o1, { doprava_nakup: '' });
    assert.equal(res.headers.get('location'), await adresa(f.o1, 'saved=1'));
    const x = await radek(f.o1);
    assert.equal(x.doprava_nakup, null);
    assert.equal(x.upravil, u.B.id, 'kdo ruční cenu zrušil');
    const pred = x.upraveno_at.getTime();
    await uloz(u.A, f.o1, { doprava_nakup: '  ' });
    const po = await radek(f.o1);
    assert.deepEqual([po.doprava_nakup, po.upravil, po.upraveno_at.getTime()], [null, u.B.id, pred], 'prázdné podruhé nic nezmění');
  });

  test('formulář s veřejným ID v adrese (action přepíše onSend) uloží a vrátí se na veřejnou adresu', async () => {
    const detail = await verejna(sql, `/ucetnictvi/objednavky/${f.o1}`);
    assert.notEqual(detail, `/ucetnictvi/objednavky/${f.o1}`, 'objednávka má veřejné ID');
    const res = await u.A.http.post(`${detail}/ekonomika`, { doprava_nakup: '12,30' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${detail}?tab=ekonomika&saved=1`);
    const x = await radek(f.o1);
    assert.deepEqual([x.doprava_nakup, x.upravil], ['12.30', u.A.id]);
  });

  test('prázdné pole bez ručního zápisu řádek nezaloží', async () => {
    const res = await uloz(u.A, f.o2, { doprava_nakup: '' });
    assert.equal(res.headers.get('location'), await adresa(f.o2, 'saved=1'));
    assert.equal(await radek(f.o2), null);
  });

  // Zápis mimo vrácenou transakci, ať ho server vidí: zakázka z nabídky s vybranou
  // pletařkou (800 Kč), poptávky e-shopu vyřizuje B. Správce A bez přiřazení
  // k systému poptávek cenu pletařky nevidí (rozhodnutí majitele 5. 12. 2026).
  test('záložka Ekonomika: cenu práce pletařky vidí jen ten, kdo vidí poptávku', async () => {
    const id = `tst-ek-${r}-prace`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, email, first_name, last_name, total_price, payment_method)
              VALUES (${id}, ${f.shop}, ${`EKP${r}`}, 'Přijata', ${f.email}, 'Jana', 'Testová', 1210, 'transfer')`;
    uklid.orders.push(id);
    await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price) VALUES (${id}, 'PRACE', '', 'Práce', 1, 1210)`;
    uklid.kontakty.push(`${id}-k`);
    await sql`INSERT INTO crm_contacts (id, email) VALUES (${`${id}-k`}, ${`ek-k-${r}@example.invalid`})`;
    await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${`${id}-k`}, ${f.shop}, TRUE)`;
    await sql`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${`${id}-p`}, ${`${id}-k`}, ${f.shop}, '2028-12-16', 'obsluha')`;
    uklid.poptavky.push(`${id}-q`);
    await sql`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${`${id}-q`}, ${`TEK${r}q`}, ${f.shop})`;
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, cena_prace) VALUES (${`${id}-q`}, ${`${id}-p`}, 'vybrana', 800)`;
    await sql`INSERT INTO nabidky (id, cislo, poptavka_id, stav, shop_order_id) VALUES (${`${id}-n`}, ${`TEK${r}n`}, ${`${id}-q`}, 'schvalena', ${id})`;
    await sql`INSERT INTO shop_poptavky (shop_id, vyrizuje) VALUES (${f.shop}, ${u.B.id})`;

    const prace = async (kdo) => {
      const res = await kdo.http.get(await verejna(sql, `/ucetnictvi/objednavky/${id}?tab=ekonomika`));
      assert.equal(res.status, 200);
      const m = /<tr data-eko-prace>([\s\S]*?)<\/tr>/.exec(await res.text());
      assert.ok(m, 'řádek Práce pletařky');
      return m[1].replace(/\s+/g, ' ');
    };
    const spravce = await prace(u.A);
    assert.match(spravce, /prodej 1 000,00 Kč, cenu pletařky vidí jen ten, kdo vidí poptávku/);
    assert.match(spravce, /<td class="num">skryto<\/td>/);
    assert.ok(!spravce.includes('800,00'), 'cena pletařky do stránky nejde');
    const vyrizuje = await prace(u.B);
    assert.match(vyrizuje, /prodej 1 000,00 Kč − nákup 800,00 Kč/);
    assert.match(vyrizuje, /<td class="num">200,00 Kč<\/td>/);
  });

  test('detail objednávky se dál otevře (GET beze změny)', async () => {
    const res = await u.A.http.get(await verejna(sql, `/ucetnictvi/objednavky/${f.o1}`));
    assert.equal(res.status, 200);
  });

  const api = async (klic, cesta) => {
    const res = await fetch(BASE + cesta, { headers: { authorization: `Bearer ${klic}` } });
    const text = await res.text();
    assert.equal(res.status, 200, `${cesta}: ${text.slice(0, 200)}`);
    return text;
  };
  const bezEkonomiky = (text) => assert.ok(!text.includes('doprava_nakup') && !text.includes('47.11') && !text.includes('ekonomika'), text.slice(0, 200));

  test('únik ven: API e-shopů (/api/eshop) doprava_nakup nevrací', async () => {
    await sql`INSERT INTO ekonomika_objednavek (order_id, doprava_nakup, upravil) VALUES (${f.o2}, 47.11, ${u.A.id})`;
    const mail = encodeURIComponent(f.email);
    const seznam = await api(f.klic, `/api/eshop/orders?email=${mail}`);
    assert.ok(JSON.parse(seznam).orders.some((o) => o.order_number === `EK2${r}`), 'seznam vrací testovací objednávku');
    const detail = await api(f.klic, `/api/eshop/orders/by-number/EK2${r}?email=${mail}`);
    assert.equal(JSON.parse(detail).order.order_number, `EK2${r}`);
    for (const text of [seznam, detail]) bezEkonomiky(text);
  });

  // Server i test musí mít týž TONERACEK_API_KEY; bez něj se test viditelně přeskočí.
  test('únik ven: API Toneráčku (/api/toneracek) doprava_nakup nevrací', { skip: !TONERACEK_KEY && 'chybí TONERACEK_API_KEY (stejný jako server)' }, async () => {
    assert.ok(f.t1, 'v testovací databázi chybí e-shop toneracek (migrace 030)');
    await sql`INSERT INTO ekonomika_objednavek (order_id, doprava_nakup, upravil) VALUES (${f.t1}, 47.11, ${u.A.id})`;
    const mail = encodeURIComponent(f.email);
    const tDetail = await api(TONERACEK_KEY, `/api/toneracek/orders/by-number/EKT${r}?email=${mail}`);
    assert.equal(JSON.parse(tDetail).order.order_number, `EKT${r}`);
    const tSeznam = await api(TONERACEK_KEY, `/api/toneracek/orders?email=${mail}`);
    assert.ok(JSON.parse(tSeznam).orders.some((o) => o.order_number === `EKT${r}`), 'seznam vrací testovací objednávku');
    for (const text of [tDetail, tSeznam]) bezEkonomiky(text);
  });
});
