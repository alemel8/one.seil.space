// Údaje firmy z CRM na jejích přijatých fakturách (src/udaje-dodavatele.js),
// názvy států a DIČ (src/staty.js), porovnání adres (src/adresa-sedi.js) a co
// z toho uvidí uzávěrka. Část bez databáze běží vždy, zbytek proti serveru:
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test test/udaje-dodavatele.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { adresaSedi } from '../src/adresa-sedi.js';
import { doplnDodavatele } from '../src/dodavatel-faktury.js';
import { buildPohodaXml } from '../src/pohoda.js';
import { spustitDoplneni } from '../src/ares-doplneni.js';
import { dicNaDoklad, jeCesko, kodStatu, statZDic } from '../src/staty.js';
import { chybejiciUdaje, propisUdaje } from '../src/udaje-dodavatele.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { PRESKOCIT, lokalniDatabaze, pozadavky, prihlas, serverBezi } from './pomocnici/server.js';
import { verejna, verejne } from './pomocnici/verejne.js';

const IRSKA = { dic: 'IE1234567AB', address: "70 Sir John Rogerson's Quay", city: 'Dublin 2', zip: 'D02 R296', country: 'Irsko' };
const prazdna = { supplier_dic: '', supplier_address: '', supplier_city: '', supplier_zip: '', supplier_country: 'Česká republika' };

describe('bez databáze', () => {
  test('stát z názvu i z DIČ', () => {
    for (const [nazev, kod] of [['Irsko', 'IE'], ['Ireland', 'IE'], ['ie', 'IE'], ['Česká republika', 'CZ'], ['Česko', 'CZ'], ['Slovenská republika', 'SK'],
      ['USA', 'US'], ['U.S.A.', 'US'], ['Spojené státy', 'US'], ['The Netherlands', 'NL'], ['Nizozemí', 'NL'], ['Velká Británie', 'GB'], ['EL', 'GR'],
      ['Panama', 'PA'], ['Gibraltar', 'GI'], ['ČR', 'CZ'], ['SR', 'SK'],
      ['Narnie', null], ['xx', null], ['', null], [null, null], ['constructor', null]]) {
      assert.equal(kodStatu(nazev), kod, String(nazev));
    }
    assert.equal(jeCesko('CZ'), true);
    assert.equal(jeCesko(''), false);
    for (const [dic, stat] of [['IE1234567AB', 'IE'], ['EL123456789', 'GR'], ['XI123456789', 'GB'], ['EU372000063', null], ['CZ12345678', 'CZ'], ['', null]]) {
      assert.equal(statZDic(dic), stat, dic);
    }
  });

  test('DIČ na doklad: bez mezer a velkými písmeny, nesmysl z CRM ne', () => {
    assert.equal(dicNaDoklad(' cz 123 45 678 '), 'CZ12345678');
    assert.equal(dicNaDoklad('CZ-12345678'), 'CZ12345678');
    assert.equal(dicNaDoklad('NL123456789B01'), 'NL123456789B01');
    for (const v of ['VAT IE1234567AB', 'VAT ID: IE1234567AB', 'VAT No. IE1234567AB']) assert.equal(dicNaDoklad(v), 'IE1234567AB', v);
    for (const v of ['neplátce', 'neplatce', 'Česká republika', '67FDE54D-0009', '202230489H', '12345678', 'CZ1234567', 'FV20240012', 'PF26-0012', 'EU372000063', 'VAT123456', '', null, undefined]) {
      assert.equal(dicNaDoklad(v), '', String(v));
    }
  });

  test('číslo na začátku adresy patří k ulici, číslo domu ne', () => {
    assert.equal(adresaSedi({ address: "70 Sir John Rogerson's Quay", city: 'Dublin' }, IRSKA), true, 'Dublin a Dublin 2 je totéž město');
    assert.equal(adresaSedi({ address: '4 Grand Canal Square', city: 'Dublin 2' }, IRSKA), false, 'jiná ulice, i když obě začínají číslem');
    assert.equal(adresaSedi({ address: 'Údolní 53', city: 'Brno' }, { address: 'Údolní 53/7', city: 'Brno-střed' }), true);
    for (const [a, b, sedi] of [['28. října 1168', '28. října 1168/102', true], ['1.máje 328', '1. máje 328', true], ['28. října 43', '17. listopadu 43', false], ['1168', '1168', true], ['1168', '43', false]]) {
      assert.equal(adresaSedi({ address: a }, { address: b }), sedi, `${a} × ${b}`);
    }
    for (const [a, b, sedi] of [['602 00', '60200', true], ['CZ-602 00', '602 00', true], ['d02r296', 'D02 R296', true], ['EC1V 2NX', 'SW1A 2AA', false]]) {
      assert.equal(adresaSedi({ zip: a }, { zip: b }), sedi, `${a} × ${b}`);
    }
  });

  test('doplní jen prázdné, adresu jen když sedí, stát jen u firmy z ciziny', () => {
    assert.deepEqual(chybejiciUdaje(prazdna, IRSKA), {
      supplier_dic: 'IE1234567AB', supplier_address: IRSKA.address, supplier_city: 'Dublin 2', supplier_zip: 'D02 R296', supplier_country: 'Irsko' });
    // Doklad z POHODY: chybí jen PSČ a stát.
    assert.deepEqual(chybejiciUdaje({ ...prazdna, supplier_dic: 'IE1234567AB', supplier_address: IRSKA.address, supplier_city: 'Dublin' }, IRSKA),
      { supplier_zip: 'D02 R296', supplier_country: 'Irsko' });
    // Jiná adresa i jiné DIČ zůstanou, předvyplněné Česko u firmy z ciziny ne.
    assert.deepEqual(chybejiciUdaje({ ...prazdna, supplier_dic: 'IE9999999ZZ', supplier_address: 'Jinde 1' }, IRSKA), { supplier_country: 'Irsko' });
    assert.deepEqual(chybejiciUdaje({ ...prazdna, supplier_country: 'Německo' }, IRSKA).supplier_country, undefined, 'stát vyplněný člověkem zůstane');
    const ceska = { dic: 'CZ 12345678', address: 'Údolní 53/7', city: 'Brno', zip: '602 00', country: 'Česko' };
    assert.deepEqual(chybejiciUdaje(prazdna, ceska), { supplier_dic: 'CZ12345678', supplier_address: 'Údolní 53/7', supplier_city: 'Brno', supplier_zip: '602 00' });
    assert.deepEqual(chybejiciUdaje(prazdna, { ...ceska, dic: 'neplátce', address: '', city: '' }), {}, 'nesmysl místo DIČ ani samotné PSČ na doklad nejdou');
    // Firma jen se státem a DIČ: stát dostane i doklad, který svou adresu má.
    const jenStat = { ...IRSKA, address: '', city: '', zip: '' };
    assert.deepEqual(chybejiciUdaje({ ...prazdna, supplier_address: '1 Main St' }, jenStat), { supplier_dic: 'IE1234567AB', supplier_country: 'Irsko' });
  });

  test('DIČ bez předpony nebo text místo něj se nahradí, jiné číslo ne', () => {
    const dic = (supplier_dic) => chybejiciUdaje({ ...prazdna, supplier_dic }, { dic: 'CZ12345678' }).supplier_dic;
    for (const v of ['', '  ', null, 'neplátce', 'CZ', '12345678', '123 45 678']) assert.equal(dic(v), 'CZ12345678', String(v));
    for (const v of ['87654321', 'CZ87654321', 'CZ 123 45 678']) assert.equal(dic(v), undefined, v);
  });

  test('XML: stát dodavatele z názvu, u předvyplněného Česka z DIČ', () => {
    const faktura = (prepis) => buildPohodaXml([{ id: 'x', type: 'received', number: 'F1', issue_date: '2026-12-01', amount: 20, vat_amount: 0, total_amount: 20,
      currency: 'USD', supplier: 'Dodavatel', ...prepis }], { ico: '12345678' });
    const stat = (xml) => xml.match(/<typ:country>\s*<typ:ids>([A-Z]+)</)?.[1];
    assert.equal(stat(faktura({ supplier_country: 'Irsko' })), 'IE');
    assert.equal(stat(faktura({ supplier_country: 'Česká republika', supplier_dic: 'IE1234567AB' })), 'IE');
    assert.equal(stat(faktura({ supplier_country: 'Česká republika', supplier_dic: 'CZ12345678' })), undefined);
    assert.equal(stat(faktura({ supplier_country: 'Irsko', supplier_dic: 'CZ12345678' })), 'IE', 'irská firma s českou registrací');
    const dic = (supplier_dic) => faktura({ supplier_dic }).match(/<typ:dic>([^<]*)</)?.[1];
    assert.equal(dic('IE 1234567AB'), 'IE1234567AB');
    for (const v of ['EU372000063', 'neplátce', 'GB123456789']) assert.equal(dic(v), undefined, `${v} do kontrolního hlášení nepatří`);
  });
});

// Měsíc daleko od skutečných dat i od ostatních testů.
describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const M = '2023-03';
  const DIC = `CZ${crypto.randomInt(10_000_000, 99_999_999)}`;
  let sql, api;
  const sidy = [], uzivatele = [];

  const firma = async (kod, prepis = {}) => {
    const f = { id: `ud${r}${kod}`, name: `Dodavatel ${kod} ${r}`, ...prepis };
    await sql`INSERT INTO crm_companies ${sql(f)}`;
    return f;
  };
  const faktura = async (kod, prepis = {}) => {
    const f = { id: `ud-${r}-${kod}`, type: 'received', number: `${r}${kod}`, supplier: `Dodavatel ${kod}`, issue_date: `${M}-10`, taxable_date: `${M}-10`,
      amount: 10000, vat_amount: 2100, total_amount: 12100, ...prepis };
    await sql`INSERT INTO accounting_invoices ${sql(f)}`;
    return f.id;
  };
  const nacti = async (id) => (await sql`SELECT * FROM accounting_invoices WHERE id = ${id}`)[0];
  const uloz = async (f, prepis = {}) => {
    const { id, ...udaje } = { ...f, ...prepis };
    return (await api.post(`/crm/firmy/${id}`, udaje)).headers.get('location');
  };
  const uzaverka = async () => (await api.get(`/ucetnictvi/uzaverka?mesic=${M}`)).text();
  const kontrola = (html, kod) => html.match(new RegExp(`data-kontrola="${kod}"[\\s\\S]*?</div>\\s*(?:</div>|<div class="hlaska|$)`))?.[0] ?? '';
  /** Rámeček na detailu firmy s fakturami, které mají jiné DIČ. */
  const jineDic = async (kdo, adresa) => (await (await kdo.get(adresa)).text()).match(/data-jine-dic[\s\S]*?<\/form>/)?.[0] ?? '';
  /** Správce, s `prava` obyčejný člověk; `podprojekt` ho omezí na jeho e-shop. Vrací jeho požadavky. */
  const clovek = async (prava = null, podprojekt = null) => {
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, is_admin, jen_vybrane_eshopy)
      VALUES (${`ud-${r}-${uzivatele.length}@example.invalid`}, 'x', 'Test', ${!prava}, ${Boolean(podprojekt)}) RETURNING id`;
    uzivatele.push(u.id);
    for (const [k, smi] of Object.entries(prava ?? {})) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${k}, ${smi})`;
    if (podprojekt) await dejPodprojekty(sql, u.id, [podprojekt]);
    const p = await prihlas(sql, u.id);
    sidy.push(p.sid);
    return pozadavky(p.cookie);
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    api = await clovek();
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM ares_doplneni WHERE spustil = ANY(${uzivatele})`;
    await sql`DELETE FROM accounting_invoices WHERE id LIKE ${`ud-${r}-%`}`;
    await sql`DELETE FROM crm_companies WHERE id LIKE ${`ud${r}%`}`;
    await sql`DELETE FROM session WHERE sid = ANY(${sidy})`;
    await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    await sql.end();
  });

  test('DIČ doplněné u firmy se propíše do jejích přijatých faktur a chyba v uzávěrce zmizí', async () => {
    const f = await firma('a', { ico: DIC.slice(2), address: 'Údolní 53/7', city: 'Brno', zip: '602 00' });
    const bezDic = await faktura('a1', { supplier_ico: DIC.slice(2), crm_company_id: f.id });
    const vydana = await faktura('a2', { type: 'issued', client_name: f.name, client_ico: DIC.slice(2), crm_company_id: f.id });
    const jineIco = await faktura('a3', { supplier_ico: '99999994', crm_company_id: f.id });
    const vPohode = await faktura('a4', { supplier_ico: DIC.slice(2), crm_company_id: f.id, pohoda_v_evidenci: true });
    assert.match(kontrola(await uzaverka(), 'dic-dodavatele'), new RegExp(`${r}a1`));

    assert.equal(await uloz(f, { dic: DIC }), await verejna(sql, `/crm/firmy/${f.id}?saved=1&doplneno=2`));
    assert.equal((await nacti(vPohode)).supplier_dic, DIC, 'i doklad, který už v POHODĚ je');
    const po = await nacti(bezDic);
    assert.deepEqual([po.supplier_dic, po.supplier_address, po.supplier_city, po.supplier_zip, po.supplier], [DIC, 'Údolní 53/7', 'Brno', '602 00', 'Dodavatel a1']);
    assert.equal((await nacti(vydana)).client_dic, '', 'vydaná faktura se nemění');
    assert.equal((await nacti(jineIco)).supplier_dic, '', 'faktura s jiným IČO se nemění');
    assert.doesNotMatch(kontrola(await uzaverka(), 'dic-dodavatele'), new RegExp(`${r}a1`));

    const html = await (await api.get(await verejna(sql, `/crm/firmy/${f.id}?saved=1&doplneno=2`))).text();
    assert.match(html, /Chybějící DIČ nebo adresa se doplnily do přijatých faktur: 2/);
    assert.equal(await uloz(f, { dic: DIC }), await verejna(sql, `/crm/firmy/${f.id}?saved=1`), 'podruhé není co doplnit');
  });

  test('vyúčtování odměny, které za pletařku vystavil One SEIL, se nemění: má ho v PDF; její vlastní faktura ano', async () => {
    const ico = String(crypto.randomInt(10_000_000, 99_999_999));
    const f = await firma('vy', { ico, address: 'Údolní 53/7', city: 'Brno', zip: '602 00' });
    const [vyuctovani, vlastni] = [await faktura('vy1', { supplier_ico: ico, crm_company_id: f.id }), await faktura('vy2', { supplier_ico: ico, crm_company_id: f.id })];
    for (const [i, [druh, id]] of [['vyuctovani', vyuctovani], ['faktura', vlastni]].entries()) {
      await sql`INSERT INTO pletarky_odmeny ${sql({ shop_id: 1, contact_id: `ud${r}`, pletarka_id: `ud${r}`, osloveni_id: -crypto.randomInt(1e6, 1e9) - i, poptavka_id: `ud${r}`,
        stav: 'schvalena', druh, cislo: `UD-${r}-${i}`, castka: 12100, k_vyplate: 12100, invoice_id: id })}`;
    }
    try {
      const puvodni = await nacti(vyuctovani);
      assert.equal(await uloz(f, { dic: DIC }), await verejna(sql, `/crm/firmy/${f.id}?saved=1&doplneno=1`));
      assert.deepEqual(await nacti(vyuctovani), puvodni);
      assert.equal((await nacti(vlastni)).supplier_dic, DIC);
      await sql`UPDATE accounting_invoices SET supplier_dic = 'CZ699000001' WHERE id = ${vyuctovani}`;
      assert.equal(await jineDic(api, await verejna(sql, `/crm/firmy/${f.id}`)), '', 'ani nabídka přepsat DIČ');
    } finally {
      await sql`DELETE FROM pletarky_odmeny WHERE contact_id = ${`ud${r}`}`;
    }
  });

  test('naše vlastní IČO jako dodavatel je chyba vytěžení, údaje se nedoplní', async () => {
    const [nase] = await sql`SELECT id, ico FROM company_settings LIMIT 1`;
    const f = await firma('v', { ico: DIC.slice(2), dic: DIC });
    const podleIco = await faktura('v1', { supplier_ico: DIC.slice(2), crm_company_id: f.id });
    const podleDic = await faktura('v2', { supplier_dic: DIC, supplier_country: '', crm_company_id: f.id });
    await sql`UPDATE crm_companies SET country = 'Česko' WHERE id = ${f.id}`;
    await sql`UPDATE company_settings SET ico = ${DIC.slice(2)} WHERE id = ${nase.id}`;
    try { assert.deepEqual(await propisUdaje(sql, { firmaId: f.id }), []); }
    finally { await sql`UPDATE company_settings SET ico = ${nase.ico} WHERE id = ${nase.id}`; }
    assert.deepEqual(await propisUdaje(sql, { firmaId: f.id }), [podleIco, podleDic]);
  });

  test('zahraniční dodavatel: potvrzení bez DIČ se přiřadí podle názvu, doklad z POHODY dostane PSČ a stát', async () => {
    const dic = `IE${crypto.randomInt(1_000_000, 9_999_999)}BH`;
    const f = await firma('b', { ...IRSKA, dic: '', name: `Cloud Služby ${r} Ireland Limited` });
    const potvrzeni = await faktura('b1', { supplier: `CLOUD Služby ${r} Ireland, Limited`, vat_amount: 0, amount: 12, total_amount: 12, currency: 'USD' });
    const zPohody = await faktura('b2', { supplier: 'Cloud', supplier_dic: dic, supplier_address: IRSKA.address, supplier_city: 'Dublin', pohoda_v_evidenci: true });
    const vydana = await faktura('b3', { type: 'issued', client_name: f.name });

    assert.equal(await uloz(f, { dic }), await verejna(sql, `/crm/firmy/${f.id}?saved=1&sparovano=2&doplneno=2`));
    const [a, b] = [await nacti(potvrzeni), await nacti(zPohody)];
    for (const x of [a, b]) assert.deepEqual([x.crm_company_id, x.supplier_dic, x.supplier_zip, x.supplier_country], [f.id, dic, 'D02 R296', 'Irsko']);
    assert.deepEqual([a.supplier_city, b.supplier_city], ['Dublin 2', 'Dublin'], 'vyplněné město zůstane');
    assert.equal((await nacti(vydana)).crm_company_id, null, 'vydaná se podle názvu nepáruje');

    // Další potvrzení už dostane všechno při vzniku.
    const dalsi = await faktura('b4', { supplier: f.name, vat_amount: 0, amount: 12, total_amount: 12, currency: 'USD' });
    const v = await doplnDodavatele(sql, dalsi, { nacti: async () => assert.fail('ARES se nesmí ptát') });
    assert.equal(v.firmaId, f.id);
    const d = await nacti(dalsi);
    assert.deepEqual([d.supplier_dic, d.supplier_city, d.supplier_country], [dic, 'Dublin 2', 'Irsko']);
  });

  test('stejné DIČ u dvou firem: rozhodne název; stejný název u dvou firem: nic', async () => {
    const dic = `IE${crypto.randomInt(1_000_000, 9_999_999)}CD`;
    const spravna = await firma('c1', { dic, name: `Volání ${r} Limited` });
    await firma('c2', { dic, name: `70 Nábřeží ${r}` });
    const id = await faktura('c1', { supplier: `Volání ${r} Limited`, supplier_dic: dic });
    const cizi = await faktura('c2', { supplier: 'Kdokoli', supplier_dic: dic });
    assert.equal((await doplnDodavatele(sql, id)).firmaId, spravna.id);
    await uloz(spravna);
    assert.equal((await nacti(cizi)).crm_company_id, null);
    // Americká firma bez DIČ a doklad téhož názvu od její irské dcery: adresa z USA na něj nepatří.
    const americka = await firma('c6', { name: `Hlas ${r}, PBC`, address: '548 Market Street', city: 'San Francisco', country: 'USA' });
    const irsky = await faktura('c6', { supplier: americka.name, supplier_dic: 'IE7654321AB' });
    assert.equal((await doplnDodavatele(sql, irsky)).firmaId, null);
    await uloz(americka);
    assert.deepEqual([(await nacti(irsky)).crm_company_id, (await nacti(irsky)).supplier_address], [null, '']);

    await firma('c3', { name: `Dvojče ${r} Ltd` });
    await firma('c4', { name: `dvojče ${r}, LTD.` });
    const bezUdaju = await faktura('c3', { supplier: `Dvojče ${r} Ltd` });
    assert.equal((await doplnDodavatele(sql, bezUdaju)).firmaId, null);
    // Firma s IČO se podle názvu nepáruje: jmenovců je u živnostníků víc.
    await firma('c5', { name: `Jan Test ${r}`, ico: '99999994' });
    assert.equal((await doplnDodavatele(sql, await faktura('c5', { supplier: `Jan Test ${r}` }))).firmaId, null);
  });

  test('podle názvu se přiřadí i doklad s číslem OSS nebo z cizího rejstříku, s českým IČO ne', async () => {
    const f = await firma('o', { name: `AI ${r}, LLC`, country: 'USA' });
    const jeji = { supplier: f.name, vat_amount: 0, currency: 'USD' };
    const doklady = [await faktura('o1', { ...jeji, supplier_dic: 'EU 372 041 333' }), await faktura('o2', { ...jeji, supplier_ico: '6015551' }), await faktura('o3', { ...jeji, supplier_ico: '99999994' })];
    assert.equal(await uloz(f), await verejna(sql, `/crm/firmy/${f.id}?saved=1&sparovano=2&doplneno=2`));
    const po = await Promise.all(doklady.map(nacti));
    assert.deepEqual(po.map((x) => [x.crm_company_id, x.supplier_country]), [[f.id, 'USA'], [f.id, 'USA'], [null, 'Česká republika']]);
    const nova = await faktura('o4', { ...jeji, supplier_dic: 'EU372041333' });
    assert.equal((await doplnDodavatele(sql, nova)).firmaId, f.id);
  });

  test('dodavatel opravený na faktuře i s DIČ: přejde od firmy nalezené podle názvu k té správné', async () => {
    const [spletena, prava] = [await firma('p', { name: `Mapy ${r} Limited` }), await firma('q', { name: `Sítě ${r} Limited`, dic: `IE${crypto.randomInt(1_000_000, 9_999_999)}EF` })];
    const id = await faktura('p1', { supplier: spletena.name, vat_amount: 0, amount: 12, total_amount: 12, currency: 'USD' });
    assert.equal((await doplnDodavatele(sql, id)).firmaId, spletena.id);
    await api.post(`/ucetnictvi/prijate-faktury/${id}/upravit`, { number: `${r}p1`, supplier: prava.name, supplier_dic: prava.dic, issue_date: `${M}-10`, amount: '12', vat_amount: '0', currency: 'USD' });
    assert.equal((await nacti(id)).crm_company_id, prava.id);
  });

  test('text místo DIČ nebo IČO doklad s firmou nespojí', async () => {
    const f = await firma('t', { dic: 'neplátce', ico: 'N/A', address: 'Lipová 5', city: 'Zlín' });
    const cizi = [await faktura('t1', { supplier_dic: 'neplátce' }), await faktura('t2', { supplier_ico: 'N/A' }), await faktura('t3', { supplier_dic: 'neplátce', supplier_ico: 'N/A', crm_company_id: f.id })];
    assert.equal(await uloz(f), await verejna(sql, `/crm/firmy/${f.id}?saved=1`));
    assert.deepEqual((await Promise.all(cizi.map(nacti))).map((x) => [x.crm_company_id, x.supplier_address]), [[null, ''], [null, ''], [f.id, '']]);
  });

  test('opravený stát firmy nahradí na neodeslaných dokladech ten, který z ní přišel', async () => {
    const f = await firma('s', { country: 'Irsko' });
    const jeji = { crm_company_id: f.id, supplier: f.name, supplier_country: 'Irsko' };
    const doklady = [await faktura('s1', jeji), await faktura('s2', { ...jeji, supplier_country: 'Německo' }), await faktura('s3', { ...jeji, pohoda_exported_at: new Date() })];
    for (const country of ['USA (Kalifornie)', 'USA']) {
      await uloz(f, { country });
      assert.deepEqual((await Promise.all(doklady.map(nacti))).map((x) => x.supplier_country), [country, 'Německo', 'Irsko']);
    }
  });

  test('kdo vidí jen vybrané e-shopy: údaje se propíšou jako každému, jiné DIČ na cizích fakturách ale neuvidí ani nepřepíše', async () => {
    const [{ id: shop }] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`ud-${r}`}, 'Test UD', 'https://example.invalid', TRUE) RETURNING id`;
    try {
      const { podprojekt } = await projektSEshopy(sql, { firmaId: `ud${r}p`, nazev: `Projekt ${r}`, eshopy: [shop] });
      const omezeny = await clovek({ 'crm.firmy': true }, podprojekt.get(shop));
      const f = await firma('x', { ico: String(crypto.randomInt(10_000_000, 99_999_999)) });
      const jeho = await faktura('x1', { crm_company_id: f.id, supplier_ico: f.ico, shop_id: shop });
      const cizi = await faktura('x2', { supplier_ico: f.ico });
      await faktura('x3', { crm_company_id: f.id, supplier_ico: f.ico, supplier_dic: 'CZ22222222' });
      const res = await omezeny.post(`/crm/firmy/${f.id}`, { name: f.name, ico: f.ico, dic: DIC });
      assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/${f.id}?saved=1&sparovano=1&doplneno=2`));
      assert.deepEqual([(await nacti(jeho)).supplier_dic, (await nacti(cizi)).supplier_dic, (await nacti(cizi)).crm_company_id], [DIC, DIC, f.id]);
      const adresa = await verejna(sql, `/crm/firmy/${f.id}`);
      assert.match(await jineDic(api, adresa), new RegExp(`${r}x3`));
      assert.equal(await jineDic(omezeny, adresa), '');
      assert.equal((await omezeny.post(`${adresa}/dic-do-faktur`)).status, 403);
    } finally {
      await sql`DELETE FROM accounting_invoices WHERE shop_id = ${shop}`;
      await sql`DELETE FROM crm_companies WHERE id = ${`ud${r}p`}`;
      await sql`DELETE FROM shops WHERE id = ${shop}`;
    }
  });

  test('neplatné id v adrese server neshodí', async () => {
    for (const cesta of ['', '/dic-do-faktur']) {
      const res = await api.post(`/crm/firmy/a%0d%0aX-Test:1${cesta}`, { name: 'Nikdo' });
      assert.equal(res.headers.get('x-test'), null);
      assert.ok([302, 404].includes(res.status), String(res.status));
    }
    await serverBezi();
  });

  test('skupina DPH: jediný člen v CRM dostane jen doklad se svým názvem', async () => {
    const dic = `CZ699${crypto.randomInt(100_000, 999_999)}`;
    const clen = await firma('g', { dic, ico: '99999994', name: `Banka ${r} a.s.`, address: 'Radniční 1', city: 'Praha' });
    const [jeho, jineho] = [await faktura('g1', { supplier: `Banka ${r}, a. s.`, supplier_dic: dic }), await faktura('g2', { supplier: `Leasing ${r} a.s.`, supplier_dic: dic })];
    const drive = await faktura('g4', { supplier: `Leasing ${r} a.s.`, supplier_dic: dic, crm_company_id: clen.id });
    await uloz(clen);
    assert.deepEqual([(await nacti(jeho)).crm_company_id, (await nacti(jineho)).crm_company_id], [clen.id, null]);
    assert.deepEqual([(await nacti(jeho)).supplier_address, (await nacti(drive)).supplier_address], ['Radniční 1', ''], 'adresa banky na doklad leasingu nepatří');
    const novy = await faktura('g3', { supplier: `Leasing ${r} a.s.`, supplier_dic: dic });
    assert.equal((await doplnDodavatele(sql, novy)).firmaId, null);
  });

  test('jiné DIČ se samo nepřepíše, detail firmy na něj upozorní a přepíše až tlačítko', async () => {
    const f = await firma('d', { dic: 'CZ11111111', ico: '99999994' });
    const jeji = { crm_company_id: f.id, supplier_ico: f.ico, supplier_dic: 'CZ22222222' };
    const [ceka, jineIco] = [await faktura('d1', jeji), await faktura('d3', { crm_company_id: f.id, supplier_dic: 'CZ33333333', supplier_ico: '27074358' })];
    const hotove = [await faktura('d2', { ...jeji, pohoda_exported_at: new Date() }), await faktura('d4', { ...jeji, pohoda_v_evidenci: true }), await faktura('d5', { ...jeji, status: 'Storno' })];
    await uloz(f);
    assert.equal((await nacti(ceka)).supplier_dic, 'CZ22222222');

    const adresa = await verejna(sql, `/crm/firmy/${f.id}`);
    const html = await jineDic(api, adresa);
    assert.match(html, new RegExp(`${r}d1`));
    assert.doesNotMatch(html, new RegExp(`${r}d[245]`), 'odeslaná do POHODY se už nemění, stornovaná nikam nejde');
    assert.doesNotMatch(html, new RegExp(`${r}d3`), 'faktura s jiným IČO patří jinému subjektu');
    assert.match(html, /Přepsat na CZ11111111/);

    const bezFaktur = await clovek({ 'crm.firmy': true, 'ucetnictvi.prijate-faktury': false });
    assert.equal(await jineDic(bezFaktur, adresa), '');
    assert.equal((await bezFaktur.post(`${adresa}/dic-do-faktur`)).status, 403);
    assert.equal((await nacti(ceka)).supplier_dic, 'CZ22222222');

    assert.equal((await api.post(`${adresa}/dic-do-faktur`)).headers.get('location'), `${adresa}?saved=1&prepsano=1`);
    assert.deepEqual((await Promise.all([ceka, jineIco, ...hotove].map(nacti))).map((x) => x.supplier_dic), ['CZ11111111', 'CZ33333333', 'CZ22222222', 'CZ22222222', 'CZ22222222']);
    assert.equal(await jineDic(api, adresa), '');
  });

  test('po přejmenování firmy se její údaje na doklady pod původním názvem nepropíšou', async () => {
    const f = await firma('n', { name: `Cloud ${r}, PBC` });
    const zCiziny = { crm_company_id: f.id, vat_amount: 0, amount: 12, total_amount: 12, currency: 'USD' };
    const americka = await faktura('n1', { ...zCiziny, supplier: `Cloud ${r}, PBC` });
    const irska = await faktura('n2', { ...zCiziny, supplier: `Cloud ${r} Ireland Limited` });

    // Varování vede tam, kde údaje pomůžou: na firmu, ke které doklad patří a kterou člověk smí otevřít, jinak na doklad.
    const [naFirmu, naAmerickou, naIrskou] = await verejne(sql, [`/crm/firmy/${f.id}?upravit=1`, `/ucetnictvi/prijate-faktury/${americka}`, `/ucetnictvi/prijate-faktury/${irska}`]);
    const odkazy = (html) => [...kontrola(html, 'zahranici').matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter((h) => [naFirmu, naAmerickou, naIrskou].includes(h));
    const bezFirem = await clovek({ 'crm.firmy': false });
    assert.deepEqual(odkazy(await uzaverka()), [naFirmu, naIrskou]);
    assert.deepEqual(odkazy(await (await bezFirem.get(`/ucetnictvi/uzaverka?mesic=${M}`)).text()), [naAmerickou, naIrskou]);

    await uloz(f, { ...IRSKA, name: `Cloud ${r} Ireland, Limited` });
    assert.deepEqual([(await nacti(americka)).supplier_dic, (await nacti(americka)).supplier_country], ['', 'Česká republika']);
    assert.deepEqual([(await nacti(irska)).supplier_dic, (await nacti(irska)).supplier_country], [IRSKA.dic, 'Irsko']);
    assert.deepEqual(odkazy(await uzaverka()), [naAmerickou], 'na americkou se údaje irské firmy nepropíšou');
  });

  test('hromadné doplnění z ARES propíše DIČ i do faktur', async () => {
    const ico = '27074358';
    const f = await firma('e', { ico });
    const id = await faktura('e1', { crm_company_id: f.id, supplier_ico: ico });
    const { hotovo } = await spustitDoplneni(sql, { userId: uzivatele[0], pauzaMs: 0, nacti: async (i) => {
      if (i !== ico) throw Object.assign(new Error('není'), { kod: 'nenalezeno' });
      return { udaje: { ico, name: f.name, dic: `CZ${ico}`, address: 'Údolní 1', city: 'Brno', zip: '602 00', country: 'Česká republika' }, raw: {} };
    } });
    await hotovo;
    assert.deepEqual([(await nacti(id)).supplier_dic, (await nacti(id)).supplier_city], [`CZ${ico}`, 'Brno']);
    assert.deepEqual(await propisUdaje(sql, { firmaId: f.id }), [], 'podruhé není co doplnit');
  });
});
