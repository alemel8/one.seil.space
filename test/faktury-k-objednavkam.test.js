// Přijaté faktury k vydaným objednávkám zboží (etapa E4, migrace 083,
// src/nakupni-doklady.js).
//
//  - srovnání součtů a překážka smazání (čisté funkce);
//  - nad databází: přiřazení v transakci (jednou, zrušená objednávka,
//    vydaná faktura, neexistující objednávka), odebrání, karty obou stran
//    s právy, kandidáti podle IČO a názvu, položky faktury, řetěz s fakturou
//    a příjemkou, hledání podle čísla faktury, smazání objednávky s fakturou;
//  - proti serveru: karta Přijaté faktury na detailu objednávky, karta
//    Vydané objednávky na detailu faktury, přiřazení a odebrání z obou
//    stran s právy a rozsahem, předvyplněná příjemka, značka v seznamu.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4031 \
//   SESSION_SECRET=<stejný jako server> node --test test/faktury-k-objednavkam.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  srovnaniNakupuAFaktur, prekazkaSmazaniNakupu, priradFakturuKNakupum, odeberFakturuZNakupu, fakturyKNakupu,
  nakupyKFakture, polozkyNakupu, fakturyKPrirazeni, nakupyKPrirazeni, retezNakupu, nakupPrehled, smazNakup,
} from '../src/nakupni-doklady.js';
import { closeAll } from '../src/db.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { projektSEshopy, dejPodprojekty } from './pomocnici/podprojekty.js';
import { verejna } from './pomocnici/verejne.js';

const VO = '/ucetnictvi/vydane-objednavky/zbozi';
const PF = '/ucetnictvi/prijate-faktury';

describe('srovnání objednávek a faktur', () => {
  const o = (over = {}) => ({ vidi: true, soucet: 1000, mena: 'CZK', cenySDph: false, bezCeny: 0, sdilena: false, ...over });
  const f = (over = {}) => ({ vidi: true, zaklad: 1000, celkem: 1210, mena: 'CZK', sdilena: false, ...over });

  test('bez DPH proti základu, s DPH proti celkové částce; rozdíl pod korunu sedí', () => {
    assert.deepEqual(srovnaniNakupuAFaktur({ objednavky: [o(), o({ soucet: 500.5 })], faktury: [f({ zaklad: 1501 })] }), {
      stav: 'sedi', objednavky: 1500.5, faktury: 1501, rozdil: 0.5, sDph: false, mena: 'CZK', bezCeny: 0, orientacni: false, duvod: '',
    });
    const sDph = srovnaniNakupuAFaktur({ objednavky: [o({ cenySDph: true, soucet: 1210 })], faktury: [f()] });
    assert.equal(sDph.stav, 'sedi');
    assert.equal(sDph.sDph, true);
    const vic = srovnaniNakupuAFaktur({ objednavky: [o({ bezCeny: 2 })], faktury: [f({ zaklad: 1150 }), f({ zaklad: 0.1, sdilena: true })] });
    assert.equal(vic.stav, 'rozdil');
    assert.equal(vic.rozdil, 150.1);
    assert.equal(vic.bezCeny, 2);
    assert.equal(vic.orientacni, true, 'faktura je i u jiné objednávky');
    assert.equal(srovnaniNakupuAFaktur({ objednavky: [o({ soucet: 1200 })], faktury: [f()] }).rozdil, -200);
    assert.equal(srovnaniNakupuAFaktur({ objednavky: [o({ soucet: null })], faktury: [f({ zaklad: 0 })] }).stav, 'sedi', 'bez cen je součet nula');
  });

  test('nesrovnává: chybí strana, nevidí vše, různé měny, smíšené DPH', () => {
    assert.deepEqual(srovnaniNakupuAFaktur({ objednavky: [o()], faktury: [] }), { stav: 'nelze', duvod: '' });
    assert.match(srovnaniNakupuAFaktur({ objednavky: [o(), o({ vidi: false })], faktury: [f()] }).duvod, /nevidíte/);
    assert.match(srovnaniNakupuAFaktur({ objednavky: [o()], faktury: [f({ mena: 'EUR' })] }).duvod, /měnách/);
    assert.match(srovnaniNakupuAFaktur({ objednavky: [o(), o({ cenySDph: true })], faktury: [f()] }).duvod, /s DPH a jiné bez/);
  });

  test('objednávku s fakturou smazat nejde, i rozpracovanou', () => {
    const vo = stav => ({ druh: 'vydana_objednavka', stav });
    assert.equal(prekazkaSmazaniNakupu(vo('rozpracovana'), { maFakturu: true }), 'faktura');
    assert.equal(prekazkaSmazaniNakupu(vo('rozpracovana')), null);
    assert.equal(prekazkaSmazaniNakupu(vo('objednana'), { maFakturu: true }), 'stavObjednavky');
  });
});

describe('faktury k objednávkám proti databázi a serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const d7 = String(1000000 + crypto.randomInt(8999999));
  const kod1 = `T${r}A`.toUpperCase();
  const kod2 = `T${r}B`.toUpperCase();
  const u = {};
  const f = {};
  const uklid = { users: [], sids: [], doklady: [], faktury: [], sklad: [] };
  let sql;

  async function uzivatel(klic, { admin = true, povolit = [], zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`fo-${klic}-${r}@example.invalid`}, 'x', 'Fo', ${`${klic} ${r}`}, ${admin}, TRUE) RETURNING id, is_admin`;
    uklid.users.push(x.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return {
      ...x, access: { ...Object.fromEntries(povolit.map(k => [k, true])), ...Object.fromEntries(zakazat.map(k => [k, false])) },
      cookie, req: pozadavky(cookie),
    };
  }

  /** Vydaná objednávka zboží s řádky [kod, nazev, pocet, cena]. */
  async function objednavka(pripona, { stav = 'objednana', firma = f.top, datum = '2026-12-14', radky = [] } = {}) {
    const id = `fo${r}${pripona}`;
    await sql`INSERT INTO nakupni_doklady ${sql({
      id, druh: 'vydana_objednavka', cislo: `VO${r}-${pripona}`, stav, nazev: `Zboží ${pripona} ${r}`, datum,
      shop_id: f.shop, crm_company_id: firma, mena: 'CZK',
    })}`;
    for (const [i, [kod, nazev, pocet, cena]] of radky.entries()) {
      await sql`INSERT INTO nakupni_doklady_polozky (doklad_id, poradi, nazev, kod, pocet, jednotka, cena_za_jednotku)
                VALUES (${id}, ${i}, ${nazev}, ${kod}, ${pocet}, 'ks', ${cena})`;
    }
    uklid.doklady.push(id);
    return id;
  }

  async function faktura(pripona, sloupce) {
    const id = `fo${r}f${pripona}`;
    const [i] = await sql`INSERT INTO accounting_invoices ${sql({
      id, type: 'received', number: `F${r}${pripona}`, issue_date: '2026-12-15', shop_id: f.shop, ...sloupce,
    })} RETURNING id, internal_number, number`;
    uklid.faktury.push(id);
    return { id, cislo: i.internal_number || i.number };
  }

  const vazba = async (dokladId, invoiceId) =>
    (await sql`SELECT 1 FROM nakupni_doklady_faktury WHERE doklad_id = ${dokladId} AND invoice_id = ${invoiceId}`).length === 1;
  const udalosti = async (dokladId) =>
    (await sql`SELECT text FROM nakupni_doklady_udalosti WHERE doklad_id = ${dokladId} ORDER BY id`).map(x => x.text);
  const presmerovani = (res) => res.headers.get('location') || '';
  // Detaily mají v adrese veřejné ID (src/verejne-adresy.js); stará adresa GET přesměruje.
  const adr = (url) => verejna(sql, url);

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    f.top = `fot${r}`; f.jiny = `foj${r}`;
    await sql`INSERT INTO crm_companies (id, name, ico) VALUES (${f.top}, ${`TOP ${r} s.r.o.`}, ${`0${d7}`}), (${f.jiny}, ${`Jiný ${r}`}, '')`;
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, dodavatel_crm_company_id)
      VALUES (${`fo-${r}`}, ${`Toner ${r}`}, 'https://fo.example.invalid', TRUE, ${f.top}) RETURNING id`;
    f.shop = s.id;

    u.A = await uzivatel('A', { povolit: ['obchod.sklad'] });
    u.B = await uzivatel('B', { zakazat: ['ucetnictvi.prijate-faktury'] });
    u.C = await uzivatel('C', { zakazat: ['ucetnictvi.vydane-objednavky-zbozi'] });
    u.O = await uzivatel('O', { admin: false, povolit: ['ucetnictvi.prijate-faktury', 'ucetnictvi.vydane-objednavky-zbozi'] });
    f.projektFirma = `fop${r}`;
    const { podprojekt } = await projektSEshopy(sql, { firmaId: f.projektFirma, nazev: `Projekt ${r}`, eshopy: [f.shop] });
    await dejPodprojekty(sql, u.O.id, [podprojekt.get(f.shop)]);
    await sql`UPDATE users SET jen_vybrane_eshopy = TRUE WHERE id = ${u.O.id}`;
    // Volání jádra dostávají uživatele se sloupci rozsahu (jako ze strážce v src/server.js).
    Object.assign(u.O, { jen_vybrane_eshopy: true, eshopy: [f.shop], podprojekty: [podprojekt.get(f.shop)] });

    f.vo1 = await objednavka('1', { radky: [[kod1, 'Canon CRG-737', 3, 512.4], [kod2, 'Brother TN-2421', 1, 701]] });
    f.vo2 = await objednavka('2', { stav: 'dodana', radky: [[kod1, 'Canon CRG-737', 2, 512.4], ['', 'Bez kódu', 1, 10]] });
    f.vo3 = await objednavka('3', { stav: 'zrusena', radky: [[kod1, 'Canon CRG-737', 1, 512.4]] });
    f.vo4 = await objednavka('4', { firma: f.jiny, radky: [['X1', 'Jiné zboží', 1, 100]] });
    f.vo5 = await objednavka('5', { stav: 'rozpracovana', radky: [[kod2, 'Brother TN-2421', 2, 701]] });

    // vo1 + vo2 = 2 238,20 + 1 034,80 = 3 273,00 Kč bez DPH
    f.top1 = await faktura('1', { supplier: `TOP ${r} s.r.o.`, supplier_ico: `CZ ${d7}`, supplier_number: `D${r}1`, amount: 3273, vat_amount: 687.33, total_amount: 3960.33 });
    f.bezIco = await faktura('2', { supplier: `top ${r} S.R.O. `, supplier_ico: null, amount: 1402, total_amount: 1696.42 });
    f.cizi = await faktura('3', { supplier: `Jiný ${r}`, supplier_ico: '99999999', amount: 100, total_amount: 121 });
    f.seil = await faktura('4', { supplier: `TOP ${r} s.r.o.`, supplier_ico: d7, amount: 1, total_amount: 1.21, shop_id: null });
    f.vydana = `fo${r}fv`;
    await sql`INSERT INTO accounting_invoices ${sql({ id: f.vydana, type: 'issued', number: `V${r}`, client_name: 'X', issue_date: '2026-12-15', total_amount: 1 })}`;
    uklid.faktury.push(f.vydana);

    const [karta] = await sql`INSERT INTO sklad_polozky (kod, nazev, kod_dodavatele) VALUES (${`K${r}`.toUpperCase()}, 'Canon CRG-737 karta', ${kod1.toLowerCase()}) RETURNING id, kod`;
    f.karta = karta;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${uklid.sklad})`;
    if (f.karta) await sql`DELETE FROM sklad_polozky WHERE id = ${f.karta.id}`;
    await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${uklid.doklady})`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.faktury})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`UPDATE shops SET dodavatel_crm_company_id = NULL WHERE id = ${f.shop}`;
    await sql`DELETE FROM shops WHERE id = ${f.shop}`;
    await sql`DELETE FROM crm_companies WHERE id = ANY(${[f.top, f.jiny, f.projektFirma]})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
    await closeAll();
  });

  test('přiřazení: jednou s událostí, v transakci, jen přijatá faktura a platná objednávka', async () => {
    const v = await priradFakturuKNakupum(sql, { invoiceId: f.top1.id, dokladIds: [f.vo2, f.vo1, f.vo1], uzivatelId: u.A.id });
    assert.deepEqual(v, { prirazeno: 2, faktura: { id: f.top1.id, cislo: f.top1.cislo } });
    assert.ok(await vazba(f.vo1, f.top1.id) && await vazba(f.vo2, f.top1.id));
    assert.deepEqual(await udalosti(f.vo1), [`Přiřazena přijatá faktura ${f.top1.cislo}`]);
    const [{ created_by: autor }] = await sql`SELECT created_by FROM nakupni_doklady_faktury WHERE doklad_id = ${f.vo1}`;
    assert.equal(autor, u.A.id);

    assert.equal((await priradFakturuKNakupum(sql, { invoiceId: f.top1.id, dokladIds: [f.vo1] })).prirazeno, 0, 'podruhé nic');
    assert.equal((await udalosti(f.vo1)).length, 1, 'bez další události');

    assert.deepEqual(await priradFakturuKNakupum(sql, { invoiceId: f.cizi.id, dokladIds: [f.vo4, f.vo3] }), { chyba: 'objednavkaZrusena' });
    assert.equal(await vazba(f.vo4, f.cizi.id), false, 'chyba vrátí celé přiřazení');
    assert.deepEqual(await priradFakturuKNakupum(sql, { invoiceId: f.vydana, dokladIds: [f.vo4] }), { chyba: 'fakturaNenalezena' });
    assert.deepEqual(await priradFakturuKNakupum(sql, { invoiceId: f.cizi.id, dokladIds: [f.vo4, `fo${r}nic`] }), { chyba: 'objednavkaNenalezena' });
    assert.deepEqual(await priradFakturuKNakupum(sql, { invoiceId: f.cizi.id, dokladIds: [] }), { chyba: 'vyberObjednavky' });
  });

  test('karty obou stran: částky a odkazy jen s právem, srovnání sedí, položky sečtené', async () => {
    const [fa] = await fakturyKNakupu(sql, u.A, f.vo1);
    assert.equal(fa.url, `${PF}/${f.top1.id}`);
    assert.equal(fa.zaklad, 3273);
    assert.equal(fa.cisloDodavatele, `D${r}1`);
    assert.equal(fa.sdilena, true, 'faktura je i u vo2');
    const [bezPrava] = await fakturyKNakupu(sql, u.B, f.vo1);
    assert.deepEqual([bezPrava.cislo, bezPrava.url, bezPrava.zaklad, bezPrava.cisloDodavatele], [f.top1.cislo, null, null, '']);

    const nakupy = await nakupyKFakture(sql, u.A, f.top1.id);
    assert.deepEqual(nakupy.map(n => [n.id, n.soucet, n.sdilena]), [[f.vo1, 2238.2, false], [f.vo2, 1034.8, false]]);
    assert.equal(nakupy[0].url, `${VO}/${f.vo1}`);
    const bezZbozi = await nakupyKFakture(sql, u.C, f.top1.id);
    assert.deepEqual(bezZbozi.map(n => [n.cislo, n.url, n.soucet]), [[`VO${r}-1`, null, null], [`VO${r}-2`, null, null]]);

    const s = srovnaniNakupuAFaktur({ objednavky: nakupy, faktury: [{ vidi: true, zaklad: 3273, celkem: 3960.33, mena: 'CZK' }] });
    assert.equal(s.stav, 'sedi');

    const polozky = await polozkyNakupu(sql, [f.vo1, f.vo2]);
    assert.deepEqual(polozky.map(p => [p.kod, p.pocet, p.cena, p.celkem, p.objednavky.length]), [
      ['', 1, 10, 10, 1],
      [kod1, 5, 512.4, 2562, 2],
      [kod2, 1, 701, 701, 1],
    ]);
  });

  test('kandidáti: faktury podle IČO i názvu, objednávky dodavatele bez zrušených, rozsah', async () => {
    const proVo1 = (await fakturyKPrirazeni(sql, u.A, { id: f.vo1, crm_company_id: f.top })).map(i => i.id);
    assert.ok(proVo1.includes(f.bezIco.id), 'bez IČO podle názvu');
    assert.ok(proVo1.includes(f.seil.id), 'IČO bez úvodní nuly');
    assert.ok(!proVo1.includes(f.top1.id), 'už přiřazená ne');
    assert.ok(!proVo1.includes(f.cizi.id) && !proVo1.includes(f.vydana), 'jiný dodavatel a vydaná ne');
    const proO = (await fakturyKPrirazeni(sql, u.O, { id: f.vo1, crm_company_id: f.top })).map(i => i.id);
    assert.ok(proO.includes(f.bezIco.id) && !proO.includes(f.seil.id), 'omezený nevidí fakturu SEILu');
    assert.deepEqual(await fakturyKPrirazeni(sql, u.B, { id: f.vo1, crm_company_id: f.top }), []);

    const kTop = (await nakupyKPrirazeni(sql, u.A, f.top1.id)).map(d => d.id);
    assert.deepEqual(kTop, [f.vo5], 'ne už přiřazené, zrušené ani cizího dodavatele');
    const kBezIco = await nakupyKPrirazeni(sql, u.A, f.bezIco.id);
    assert.deepEqual(kBezIco.map(d => [d.id, d.vyfakturovana]), [[f.vo5, false], [f.vo2, true], [f.vo1, true]], 'napřed bez faktury');
    assert.deepEqual(await nakupyKPrirazeni(sql, u.C, f.top1.id), []);
  });

  test('řetěz pokračuje fakturou a příjemkou, hledání podle čísla faktury', async () => {
    const [d] = await sql`INSERT INTO sklad_doklady (cislo, druh, faktura_id) VALUES (${`PR${r}`}, 'prijem', ${f.top1.id}) RETURNING id`;
    uklid.sklad.push(d.id); f.prijemka = d.id;
    const { doklady } = await retezNakupu(sql, u.A, f.vo1);
    const za = doklady.slice(doklady.findIndex(x => x.aktualni) + 1);
    assert.deepEqual(za.map(x => [x.krok, x.cislo]), [['faktura', f.top1.cislo], ['prijemka', `PR${r}`]]);
    assert.equal(za[0].url, `${PF}/${f.top1.id}`);
    assert.match(za[0].castka, /bez DPH$/);
    assert.equal(za[1].url, `/obchod/sklad/doklady/${d.id}`);
    const bezPrava = (await retezNakupu(sql, u.B, f.vo1)).doklady.find(x => x.krok === 'faktura');
    assert.deepEqual([bezPrava.url, bezPrava.castka], [null, '']);

    const nalezene = await nakupPrehled(sql, 'vydana_objednavka', { q: f.top1.cislo, uzivatel: u.A }, { zalozka: 'vse', limit: 10, offset: 0 });
    assert.deepEqual(nalezene.map(x => x.id).sort(), [f.vo1, f.vo2].sort());
    assert.equal(nalezene.find(x => x.id === f.vo1).faktur, 1);
    const podleDodavatele = await nakupPrehled(sql, 'vydana_objednavka', { q: `D${r}1`, uzivatel: u.A }, { zalozka: 'vse', limit: 10, offset: 0 });
    assert.equal(podleDodavatele.length, 2, 'i číslo dodavatele');
    await sql`DELETE FROM sklad_doklady WHERE id = ${d.id}`;
  });

  test('objednávka s fakturou nejde smazat, po odebrání ano', async () => {
    const extra = await objednavka('6', { stav: 'rozpracovana', radky: [[kod2, 'Brother', 1, 1]] });
    await priradFakturuKNakupum(sql, { invoiceId: f.cizi.id, dokladIds: [extra] });
    assert.deepEqual(await smazNakup(sql, 'vydana_objednavka', extra), { prekazka: 'faktura' });
    assert.deepEqual(await odeberFakturuZNakupu(sql, { invoiceId: f.cizi.id, dokladId: extra, uzivatelId: u.A.id }), { odebrano: true });
    assert.deepEqual((await udalosti(extra)).slice(-1), [`Odebrána přijatá faktura ${f.cizi.cislo}`]);
    assert.deepEqual(await odeberFakturuZNakupu(sql, { invoiceId: f.cizi.id, dokladId: extra }), { odebrano: false });
    assert.equal(await odeberFakturuZNakupu(sql, { invoiceId: f.cizi.id, dokladId: f.vydana }), null, 'jen vydaná objednávka');
    assert.ok((await smazNakup(sql, 'vydana_objednavka', extra)).d, 'smazáno');
  });

  describe('proti serveru', () => {
    before(serverBezi);

    test('detail objednávky: karta Přijaté faktury, srovnání, výběr, řetěz; bez práva jen číslo', async () => {
      const html = await (await u.A.req.get(await adr(`${VO}/${f.vo1}?tab=faktury`))).text();
      const karta = html.slice(html.indexOf('id="prijate-faktury"'), html.indexOf('id="navazane"'));
      assert.match(karta, new RegExp(`data-prijata-faktura="${f.top1.id}"`));
      assert.ok(karta.includes(`href="${await adr(`${PF}/${f.top1.id}`)}"`), 'odkaz na fakturu s veřejným ID');
      assert.match(karta, /data-srovnani="rozdil"/, 'faktura je i za vo2');
      assert.match(karta, /jen orientační/);
      assert.match(karta, /\+ další objednávky/);
      assert.match(karta, new RegExp(`<option value="${f.bezIco.id}"`));
      assert.doesNotMatch(karta, new RegExp(`<option value="${f.cizi.id}"`));
      assert.match(karta, /data-odebrat-fakturu/);
      assert.match(html, /data-krok="faktura"/);

      const b = await (await u.B.req.get(await adr(`${VO}/${f.vo1}?tab=faktury`))).text();
      const kartaB = b.slice(b.indexOf('id="prijate-faktury"'), b.indexOf('id="navazane"'));
      assert.match(kartaB, new RegExp(f.top1.cislo));
      assert.doesNotMatch(kartaB, new RegExp(`href="${PF}/`));
      assert.doesNotMatch(kartaB, /data-priradit-fakturu|data-odebrat-fakturu/);

      // Objednávka bez faktury: další krok řetězu odkazuje na kartu na záložce Faktury.
      const vo4 = await (await u.A.req.get(await adr(`${VO}/${f.vo4}?tab=faktury`))).text();
      assert.match(vo4, /data-dalsi="faktura"[\s\S]*href="\?tab=faktury#prijate-faktury"/);
    });

    test('přiřazení z objednávky: práva, rozsah, chyby, dvakrát, odebrání', async () => {
      assert.equal((await u.B.req.post(`${VO}/${f.vo1}/faktury`, { faktura: f.bezIco.id })).status, 403);
      assert.match(presmerovani(await u.A.req.post(`${VO}/${f.vo1}/faktury`, { faktura: '' })), /\?tab=faktury&error=vyberFaktury$/);
      assert.match(presmerovani(await u.A.req.post(`${VO}/${f.vo1}/faktury`, { faktura: f.vydana })), /error=fakturaNenalezena/);
      assert.match(presmerovani(await u.O.req.post(`${VO}/${f.vo1}/faktury`, { faktura: f.seil.id })), /error=fakturaNenalezena/, 'faktura mimo rozsah');
      assert.match(presmerovani(await u.A.req.post(`${VO}/${f.vo3}/faktury`, { faktura: f.bezIco.id })), /error=objednavkaZrusena/);

      // Omezený přes veřejné ID objednávky; návrat na veřejnou adresu.
      const vo1 = await adr(`${VO}/${f.vo1}`);
      assert.equal(presmerovani(await u.O.req.post(`${vo1}/faktury`, { faktura: f.bezIco.id })), `${vo1}?tab=faktury&saved=faktura`);
      assert.ok(await vazba(f.vo1, f.bezIco.id));
      assert.match(presmerovani(await u.A.req.post(`${VO}/${f.vo1}/faktury`, { faktura: f.bezIco.id })), /saved=fakturaUz/);

      assert.equal((await u.B.req.post(`${VO}/${f.vo1}/faktury/${f.bezIco.id}/odebrat`)).status, 403);
      assert.equal((await u.A.req.post(`${VO}/${f.vo1}/faktury/${f.vydana}/odebrat`)).status, 404);
      assert.equal(presmerovani(await u.A.req.post(`${VO}/${f.vo1}/faktury/${f.bezIco.id}/odebrat`)), `${vo1}?tab=faktury&saved=fakturaOdebrana`, 'staré id projde');
      assert.equal(await vazba(f.vo1, f.bezIco.id), false);
    });

    test('detail faktury: karta Vydané objednávky s položkami a srovnáním; bez práva zboží jen čísla', async () => {
      const html = await (await u.A.req.get(await adr(`${PF}/${f.top1.id}`))).text();
      const karta = html.slice(html.indexOf('data-vydane-objednavky'), html.indexOf('<!-- Pravý sloupec -->'));
      assert.match(karta, new RegExp(`data-vydana-objednavka="${f.vo1}"`));
      assert.match(karta, new RegExp(`data-vydana-objednavka="${f.vo2}"`));
      assert.match(karta, /data-srovnani="sedi"/);
      assert.match(karta, /data-polozky-faktury/);
      assert.match(karta, new RegExp(kod1));
      assert.match(karta, new RegExp(`data-kandidat="${f.vo5}"`));
      assert.ok(karta.includes(`href="${await adr(`${VO}/${f.vo1}`)}"`), 'odkaz na objednávku s veřejným ID');
      assert.doesNotMatch(karta, new RegExp(`data-kandidat="(${f.vo3}|${f.vo4})"`));

      const c = await (await u.C.req.get(await adr(`${PF}/${f.top1.id}`))).text();
      const kartaC = c.slice(c.indexOf('data-vydane-objednavky'), c.indexOf('<!-- Pravý sloupec -->'));
      assert.match(kartaC, new RegExp(`VO${r}-1`));
      assert.doesNotMatch(kartaC, new RegExp(`href="${VO}/`));
      assert.doesNotMatch(kartaC, /data-priradit-objednavky|data-odebrat-objednavku|data-polozka-faktury/);
      assert.match(kartaC, /data-srovnani="nelze"/);

      const bez = await (await u.C.req.get(await adr(`${PF}/${f.cizi.id}`))).text();
      assert.doesNotMatch(bez, /data-vydane-objednavky/, 'bez práva a bez objednávek karta není');
    });

    test('přiřazení z faktury: víc objednávek, práva, chyby, odebrání', async () => {
      assert.equal((await u.C.req.post(`${PF}/${f.bezIco.id}/objednavky`, { doklad: f.vo5 })).status, 403);
      assert.match(presmerovani(await u.A.req.post(`${PF}/${f.bezIco.id}/objednavky`, {})), /error=vyberObjednavky#vydane-objednavky$/);
      assert.match(presmerovani(await u.A.req.post(`${PF}/${f.bezIco.id}/objednavky`, { doklad: `fo${r}nic` })), /error=objednavkaNenalezena/);
      assert.match(presmerovani(await u.A.req.post(`${PF}/${f.bezIco.id}/objednavky`, { doklad: f.vo3 })), /error=objednavkaZrusena/);

      // Faktura přes veřejné ID, objednávky v těle interním id; návrat na veřejnou adresu.
      const pf = await adr(`${PF}/${f.bezIco.id}`);
      const res = await u.A.req.post(`${pf}/objednavky`, [['doklad', f.vo5], ['doklad', f.vo2]]);
      assert.equal(presmerovani(res), `${pf}?saved=1#vydane-objednavky`);
      assert.ok(await vazba(f.vo5, f.bezIco.id) && await vazba(f.vo2, f.bezIco.id));

      assert.equal((await u.C.req.post(`${PF}/${f.bezIco.id}/objednavky/${f.vo2}/odebrat`)).status, 403);
      assert.equal((await u.A.req.post(`${PF}/${f.bezIco.id}/objednavky/fo${r}nic/odebrat`)).status, 404);
      assert.equal(presmerovani(await u.A.req.post(`${PF}/${f.bezIco.id}/objednavky/${f.vo2}/odebrat`)), `${pf}?saved=1#vydane-objednavky`, 'staré id projde');
      assert.equal(await vazba(f.vo2, f.bezIco.id), false);

      // Smazání objednávky s fakturou routa odmítne.
      assert.match(presmerovani(await u.A.req.post(`${VO}/${f.vo5}/smazat`)), /smazatError=faktura/);
    });

    test('příjemka k faktuře: řádky z objednávek, karta podle kódu dodavatele; s příjemkou znovu ne', async () => {
      const html = await (await u.A.req.get(`/obchod/sklad/prijem?faktura=${f.top1.id}`)).text();
      assert.match(html, /data-z-objednavek/);
      assert.match(html, new RegExp(`VO${r}-1, VO${r}-2`));
      assert.match(html, new RegExp(`name="karta_0" value="${f.karta.kod} · Canon CRG-737 karta"`));
      assert.match(html, /name="pocet_0" value="5"/);
      assert.match(html, /name="cena_0" value="512,4"/);
      assert.match(html, new RegExp(`name="karta_1" value="${kod2}"`));
      assert.match(html, new RegExp(`jednoznačně najít pro kód ${kod2}`));
      assert.match(html, /bez kódu dodavatele zůstaly mimo: Bez kódu/);
      assert.match(html, new RegExp(`Faktura D${r}1, objednávky VO${r}-1, VO${r}-2`));

      const [d] = await sql`INSERT INTO sklad_doklady (cislo, druh, faktura_id) VALUES (${`PR${r}2`}, 'prijem', ${f.top1.id}) RETURNING id`;
      uklid.sklad.push(d.id);
      const znovu = await (await u.A.req.get(`/obchod/sklad/prijem?faktura=${f.top1.id}`)).text();
      assert.match(znovu, /se znovu nepředvyplnily/);
      assert.match(znovu, /name="karta_0" value=""/);
    });

    test('seznam objednávek: značka Vyfakturováno a hledání podle čísla faktury', async () => {
      const html = await (await u.A.req.get(`${VO}?tab=vse&q=${encodeURIComponent(f.top1.cislo)}`)).text();
      assert.match(html, new RegExp(`VO${r}-1`));
      assert.match(html, /data-vyfakturovano/);
      assert.doesNotMatch(html, new RegExp(`VO${r}-4`));
    });
  });
});
