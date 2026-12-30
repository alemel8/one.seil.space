// Odměny pletařkám v měsíční uzávěrce pro POHODU (src/uzaverka.js,
// src/pohoda-vzor.js, src/doklad-odmeny.js). Hlídá se:
//
//  - doklad má v uzávěrce stejné XML jako ve vybraném exportu, u odměny i se
//    symbolem, pod kterým se platí, a se zkratkami z nastavení e-shopu;
//  - zkratky odměny nepřebije vzor z dřívějších dokladů a jiná faktura se je od
//    ní nenaučí;
//  - zrušená odměna v souboru není. Zrušená až po uzávěrce se ohlásí a nový doklad
//    jde do dalšího souboru, ohlásí se i opravené číslo přiřazené faktury;
//  - kontroly kvůli zaplacené odměně nic nenajdou, u faktury plátkyně bez DIČ ano;
//  - faktura plátkyně, která přišla pozdě, uplatní odpočet v měsíci uzávěrky;
//  - storno objednávky s dobropisem a zápočtem odměnu nezmění a překážky smazání
//    platí z obou stran;
//  - kdo má jen Uzávěrku, soubor stáhne, ale PDF Dokladu o odměně neotevře.
//
// Jede proti běžícímu serveru a místní databázi, ven nic neposílá, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/uzaverka-odmeny.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { S_VYUCTOVANIM, odmenyKTestu, smlouva } from './pomocnici/odmeny.js';
import { normalizujIco } from '../src/ares.js';
import { dokoncitDoklad, priraditFakturu, zrusitOdmenu } from '../src/pletarky-odmeny.js';
import { obdobiMesice, pripravUzaverku } from '../src/uzaverka.js';

// Uzávěrka bere doklady celé firmy i tři měsíce zpátky: každý test má svůj rok,
// ve kterém nikdo jiný doklady nemá.
const PRVNI_ROK = 2070;
let rok = PRVNI_ROK - 1;
const novyRok = () => ++rok;

describe('odměny v uzávěrce', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let bezZkratek; let spravce;
  const dobropisy = [];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await serverBezi();
    od = odmenyKTestu(sql);
    shop = await od.eshop({ odmeny_predkontace: '5ODM', odmeny_cleneni_dph: 'PNodm' });
    bezZkratek = await od.eshop();
    spravce = await od.clovek({ is_admin: true });
  });
  after(async () => {
    if (!sql) return;
    try {
      await sql`DELETE FROM uzaverky WHERE mesic BETWEEN ${`${PRVNI_ROK}-01-01`} AND ${`${rok}-12-31`}`;
      await sql`DELETE FROM interni_doklady WHERE id IN (SELECT doklad_id FROM interni_doklady_radky WHERE invoice_id = ANY(${dobropisy}))`;
      await sql`DELETE FROM accounting_invoices WHERE id = ANY(${dobropisy})`;
      await od?.uklid();
      await sql`DELETE FROM interni_rady WHERE druh = 'OD' AND rok BETWEEN ${PRVNI_ROK % 100} AND ${rok % 100}`;
    } finally {
      await sql.end();
    }
  });

  // ── Pomocníci ─────────────────────────────────────────────────

  const ok = (v) => { assert.equal(v.ok, true, JSON.stringify(v)); return v; };
  const kdyV = (mesic, den = 10) => new Date(`${mesic}-${String(den).padStart(2, '0')}T10:00:00Z`);
  /** IČO, které nikdo jiný nemá: předkontace se hledá v dokladech téhož dodavatele. */
  const noveIco = () => { for (;;) { const ico = normalizujIco(String(crypto.randomInt(1e7, 1e8))); if (ico) return ico; } };
  const sVyuctovanim = (ico = noveIco(), udaje = {}) => ({ profil: { ico }, udaje: { ...S_VYUCTOVANIM.udaje, ...udaje } });

  /** Zakázka se schválenou odměnou v měsíci: { x, id, cislo, vs, receipt_id, invoice_id }. */
  async function odmena(mesic, volby, { x, kde = shop } = {}) {
    const zakazka = x ?? await od.zakazka(kde, volby);
    const { id } = ok(await od.schval(zakazka, { now: kdyV(mesic) }));
    return { x: zakazka, ...await od.odmena(id) };
  }
  const zrus = async (id, mesic) => ok(await zrusitOdmenu(sql, { id, duvod: 'Špatná částka', now: kdyV(mesic, 20), posli: async () => ({ id: 'naoko' }) }));
  /** Vlastní faktura plátkyně DPH na 12 100 Kč přiřazená k odměně: { x, f }. */
  async function fakturaPlatkyne(mesic, sloupce = {}) {
    const ico = noveIco();
    const x = await od.zakazka(shop, { profil: { ico, platce_dph: true }, udaje: { narozeni: null }, osloveni: { cena_prace: 10000, ...smlouva({ cena: 10000, pletarkaPlatceDph: true }) } });
    const f = await od.faktura({
      number: `FP-${mesic}-${ico}`, supplier_number: '', supplier_ico: ico, supplier_dic: `CZ${ico}`, amount: 10000, vat_amount: 2100, total_amount: 12100, pohoda_predkontace: '5ODM',
      issue_date: `${mesic}-04`, taxable_date: `${mesic}-03`, ...sloupce,
    });
    ok(await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: kdyV(mesic) }));
    return { x, f };
  }

  /** Doklady ze souboru pro POHODU: číslo dokladu → jeho XML. */
  const rozeber = (xml) => new Map((xml.match(/<dat:dataPackItem [\s\S]*?<\/dat:dataPackItem>/g) ?? []).map((d) => [hodnota(d, /<inv:originalDocument>([^<]*)</), d]));
  const hodnota = (xml, vzor) => xml.match(vzor)?.[1] ?? null;
  const symbol = (xml) => hodnota(xml, /<inv:symVar>([^<]*)</);
  const zkratky = (xml) => [
    hodnota(xml, /<inv:accounting>\s*<typ:ids>([^<]*)<\/typ:ids>/), hodnota(xml, /<inv:classificationVAT>\s*<typ:ids>([^<]*)<\/typ:ids>/),
  ];
  /** Vytvoří uzávěrku ze stránky. Vrací { public_id, poradi, doklady }. */
  async function uzavri(mesic) {
    const res = await spravce.post('/ucetnictvi/uzaverka', { mesic });
    assert.equal(res.headers.get('location'), `/ucetnictvi/uzaverka?mesic=${mesic}&hotovo=1`);
    const [u] = await sql`SELECT public_id, poradi, xml FROM uzaverky WHERE mesic = ${`${mesic}-01`} ORDER BY poradi DESC LIMIT 1`;
    return { ...u, doklady: rozeber(u.xml) };
  }
  /** Vybrané doklady z jejich seznamů, stejně jako rozeber(). `vyber` = { agenda: [id dokladů] }. */
  async function exportuj(vyber) {
    const doklady = new Map();
    for (const [agenda, ids] of Object.entries(vyber)) {
      const res = await fetch(`${BASE}/ucetnictvi/${agenda}/pohoda-xml`, {
        method: 'POST', headers: { cookie: spravce.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(ids.map((id) => ['ids', id])),
      });
      assert.equal(res.status, 200, agenda);
      for (const [cislo, xml] of rozeber(await res.text())) doklady.set(cislo, xml);
    }
    return doklady;
  }
  /** Co najdou kontroly měsíce, který už skončil: [{ kod, odkazy }] bez textů. */
  async function kontroly(mesic) {
    const obdobi = obdobiMesice(mesic);
    const { kontroly: nalezy } = await pripravUzaverku(sql, obdobi, { now: new Date(`${obdobi.pristi}T12:00:00Z`) });
    return nalezy.map(({ uroven, kod, odkazy }) => ({ nalez: `${uroven}:${kod}`, odkazy }));
  }
  const nalezy = async (mesic) => (await kontroly(mesic)).map((k) => k.nalez);

  // ── Soubor ────────────────────────────────────────────────────

  test('Doklad o odměně, vyúčtování i běžné doklady mají v uzávěrce stejné XML jako ve vybraném exportu', async () => {
    const mesic = `${novyRok()}-02`;
    const [doklad, vyuctovani] = [await odmena(mesic), await odmena(mesic, sVyuctovanim())];
    const paragon = await od.uctenka({ number: `P-${rok}0201`, payment_method: 'Karta', receipt_date: `${mesic}-05` });
    const bezna = await od.faktura({ supplier: `Obyčejná ${od.r}`, supplier_ico: noveIco(), issue_date: `${mesic}-06` });
    const { doklady, public_id: soubor } = await uzavri(mesic);
    const vybrane = await exportuj({ uctenky: [doklad.receipt_id, paragon.id], 'prijate-faktury': [vyuctovani.invoice_id, bezna.id] });
    assert.deepEqual([...doklady.keys()].sort(), [doklad.cislo, vyuctovani.cislo, paragon.number, bezna.supplier_number].sort());
    for (const [cislo, xml] of doklady) assert.equal(xml, vybrane.get(cislo), cislo);

    // Platí se pod symbolem odměny, běžná účtenka má náhradní symbol z interního čísla.
    assert.match(doklad.vs, /^97\d+$/);
    assert.deepEqual([doklad, vyuctovani].map((o) => symbol(doklady.get(o.cislo))), [doklad.vs, vyuctovani.vs]);
    assert.match(symbol(doklady.get(paragon.number)), /^98\d+$/);
    for (const { cislo } of [doklad, vyuctovani]) assert.deepEqual(zkratky(doklady.get(cislo)), ['5ODM', 'PNodm'], cislo);

    // Jméno, částka a symbol patří k uzávěrce i bez práva na Odměny, PDF s datem narození ne.
    ok(await dokoncitDoklad(sql, doklad.id, { pdf: async () => Buffer.from(`%PDF-1.4 ${doklad.cislo}`), posli: async () => ({ id: 'naoko' }) }));
    const pdf = await verejna(sql, `/ucetnictvi/uctenky/${doklad.receipt_id}/soubor`);
    for (const [odmeny, ceka] of [[false, 404], [true, 200]]) {
      const kdo = await od.clovek({}, { 'ucetnictvi.uzaverka': true, 'ucetnictvi.uctenky': true, 'ucetnictvi.odmeny-pletarek': odmeny });
      const stazeny = await kdo.get(`/ucetnictvi/uzaverka/${soubor}/xml`);
      assert.deepEqual([stazeny.status, (await stazeny.text()).includes('Drahomíra Smyšlená')], [200, true]);
      assert.equal((await kdo.get(pdf)).status, ceka);
    }
  });

  test('zkratky odměny nepřebije vzor z dřívějších dokladů a jiná faktura se je od ní nenaučí', async () => {
    const mesic = `${novyRok()}-02`;
    const [ico, jmeno] = [noveIco(), `Vzorová Pletařka ${od.r}`];
    // Účetní zaúčtovala fakturu téže pletařky po svém. Je starší než tři měsíce, v souboru není.
    await od.faktura({ supplier: jmeno, supplier_ico: ico, issue_date: `${rok - 1}-06-01`, pohoda_predkontace: '11Fp', pohoda_cleneni_dph: 'PN11' });
    const sVzorem = await odmena(mesic, sVyuctovanim(ico, { jmeno }));
    const prazdne = await odmena(mesic, sVyuctovanim(ico, { jmeno }), { kde: bezZkratek });
    const priza = await od.faktura({ supplier: jmeno, supplier_ico: ico, issue_date: `${mesic}-25` });
    // Pletařka bez jiných dokladů a cizí faktura bez IČO, jejíž dodavatel se jmenuje podobně.
    const jina = `Jmenovkyně Smyšlená ${od.r}`;
    const jeji = await odmena(mesic, sVyuctovanim(noveIco(), { jmeno: jina }));
    const cizi = await od.faktura({ supplier: `${jina}, účetní služby`, supplier_ico: null, issue_date: `${mesic}-26` });
    const nesouvisi = await od.faktura({ supplier: `Úplně jiný dodavatel ${od.r}`, supplier_ico: noveIco(), issue_date: `${mesic}-26` });

    const { doklady } = await uzavri(mesic);
    const vybrane = await exportuj({ 'prijate-faktury': [sVzorem.invoice_id, prazdne.invoice_id, jeji.invoice_id, priza.id, cizi.id, nesouvisi.id] });
    assert.equal(doklady.size, 6);
    for (const [cislo, xml] of doklady) assert.equal(xml, vybrane.get(cislo), cislo);
    for (const { cislo } of [sVzorem, jeji]) assert.deepEqual(zkratky(doklady.get(cislo)), ['5ODM', 'PNodm'], cislo);
    assert.deepEqual(zkratky(doklady.get(prazdne.cislo)), ['11Fp', 'PN11'], 'bez zkratek v nastavení jde jako ostatní doklady téže pletařky');
    assert.deepEqual(zkratky(doklady.get(priza.supplier_number)), ['11Fp', 'PN11'], 'její jiná faktura se učí od účetní, ne od odměny');
    assert.deepEqual(zkratky(doklady.get(cizi.supplier_number)), zkratky(doklady.get(nesouvisi.supplier_number)), 'cizí dodavatel se nic nenaučil');
  });

  test('zrušená odměna: před uzávěrkou v souboru není, po ní se ohlásí a nový doklad jde do dalšího souboru', async () => {
    const mesic = `${novyRok()}-02`;
    const [prvni, druhe, treti] = [[], [], []];
    for (const volby of [{}, sVyuctovanim()]) {
      prvni.push(await odmena(mesic, volby));
      await zrus(prvni.at(-1).id, mesic);
      druhe.push(await odmena(mesic, null, { x: prvni.at(-1).x }));
    }
    const cisla = (odmeny) => odmeny.map((o) => o.cislo).sort();
    const { doklady } = await uzavri(mesic);
    assert.deepEqual([...doklady.keys()].sort(), cisla(druhe), 'jen platné');
    assert.deepEqual(await nalezy(mesic), []);

    for (const o of druhe) {
      await zrus(o.id, mesic);
      treti.push(await odmena(mesic, null, { x: o.x }));
    }
    const pristi = `${rok}-03`;
    for (const kdy of [mesic, pristi]) {
      const zmenene = (await kontroly(kdy)).find((k) => k.nalez === 'varovani:zmenene');
      assert.deepEqual(zmenene?.odkazy.map((o) => o.url).sort(), druhe.map((o) => (o.receipt_id ? `/ucetnictvi/uctenky/${o.receipt_id}` : `/ucetnictvi/prijate-faktury/${o.invoice_id}`)).sort(), kdy);
      for (const o of zmenene.odkazy) assert.match(o.popis, / \(storno\)$/);
    }
    const dalsi = await uzavri(mesic);
    assert.equal(dalsi.poradi, 2);
    assert.deepEqual([...dalsi.doklady.keys()].sort(), cisla(treti), 'jen nové, zrušené ani už odeslané ne');

    // Vlastní faktura zůstává v účetnictví i v souboru, zrušení odměny ji jen odpojí.
    const { x, f } = await fakturaPlatkyne(mesic);
    await zrus((await od.odmeny(x))[0].id, mesic);
    assert.deepEqual([...(await uzavri(mesic)).doklady.keys()], [f.number]);
  });

  test('po uzávěrce: přiřazení k odměně, platba ani Zaúčtována nic nehlásí, opravené číslo faktury a DUZP ano', async () => {
    const mesic = `${novyRok()}-02`;
    const doklad = await odmena(mesic);
    const ico = noveIco();
    const x = await od.zakazka(shop, { profil: { ico }, udaje: { narozeni: null } });
    const f = await od.faktura({ number: `F-${rok}/1`, supplier_number: '', supplier_ico: ico, issue_date: `${mesic}-04` });
    await uzavri(mesic);
    ok(await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: kdyV(mesic) }));
    await od.zaplat({ receipt_id: doklad.receipt_id }, { dne: `${mesic}-15` });
    await sql`UPDATE receipts SET status = 'Zaúčtována' WHERE id = ${doklad.receipt_id}`;
    assert.deepEqual(await nalezy(mesic), []);

    /** Uloží detail faktury, jak ho posílá stránka: zamčené částky v něm nejsou. */
    const uloz = async (zmena) => {
      const res = await spravce.post(`/ucetnictvi/prijate-faktury/${f.id}/upravit`, {
        number: f.number, supplier: 'Drahomíra Smyšlená', supplier_ico: ico, supplier_dic: '', issue_date: `${mesic}-04`, taxable_date: '', due_date: '', vat_deductible: 'on', ...zmena,
      });
      assert.match(res.headers.get('location'), /\?saved=1$/);
      return (await kontroly(mesic)).map((k) => [k.nalez, k.odkazy.map((o) => o.url)]);
    };
    const ohlasi = [['varovani:zmenene', [`/ucetnictvi/prijate-faktury/${f.id}`]]];
    assert.deepEqual(await uloz({}), [], 'uložení beze změny');
    const cislo = `F-${rok}/12`;
    assert.deepEqual(await uloz({ number: cislo }), ohlasi);
    const [{ id }] = await od.odmeny(x);
    assert.deepEqual([(await od.odmena(id)).cislo, (await od.odmena(id)).vs], [cislo, `${rok}12`], 'číslo i symbol dostane i odměna');
    assert.deepEqual(await uloz({ taxable_date: `${mesic}-02` }), ohlasi);
    assert.deepEqual(await uloz({ supplier_dic: `CZ${ico}` }), [], 'DIČ na faktuře bez DPH do hlášení nepatří');
    assert.deepEqual(await uloz({}), [], 'oprava zpátky nic nehlásí');
  });

  // ── Kontroly ──────────────────────────────────────────────────

  test('zaplacené odměny kontroly nic nenajdou; faktura plátkyně bez DIČ je chyba, bez DUZP varování', async () => {
    const mesic = `${novyRok()}-02`;
    const [doklad, vyuctovani, { f }] = [await odmena(mesic), await odmena(mesic, sVyuctovanim()), await fakturaPlatkyne(mesic)];
    await od.zaplat({ receipt_id: doklad.receipt_id }, { dne: `${mesic}-24` });
    await od.zaplat({ invoice_id: vyuctovani.invoice_id }, { dne: `${mesic}-24` });
    await od.zaplat({ invoice_id: f.id }, { dne: `${mesic}-24`, castka: 12100 });
    assert.deepEqual(await nalezy(mesic), []);
    for (const [sloupce, ceka] of [[{ supplier_dic: '' }, 'chyba:dic-dodavatele'], [{ taxable_date: null }, 'varovani:duzp']]) {
      const [puvodni] = await sql`SELECT supplier_dic, taxable_date::text AS taxable_date FROM accounting_invoices WHERE id = ${f.id}`;
      await sql`UPDATE accounting_invoices SET ${sql(sloupce)} WHERE id = ${f.id}`;
      assert.deepEqual(await nalezy(mesic), [ceka]);
      await sql`UPDATE accounting_invoices SET ${sql(puvodni)} WHERE id = ${f.id}`;
    }
    assert.deepEqual(await nalezy(mesic), []);
  });

  test('faktura plátkyně, která přišla pozdě: odpočet v měsíci uzávěrky, do hlášení její DUZP a DIČ', async () => {
    const [unor, brezen] = [`${novyRok()}-02`, `${rok}-03`];
    const { f } = await fakturaPlatkyne(brezen, { issue_date: `${brezen}-02`, taxable_date: `${unor}-26` });
    const { doklady } = await uzavri(brezen);
    const xml = doklady.get(f.number);
    assert.deepEqual([hodnota(xml, /<inv:dateTax>([^<]*)</), hodnota(xml, /<inv:dateKHDPH>([^<]*)</), hodnota(xml, /<typ:dic>([^<]*)</)],
      [`${brezen}-01`, `${unor}-26`, (await od.fakturaPodleId(f.id)).supplier_dic]);
    assert.deepEqual([hodnota(xml, /<typ:priceHigh>([^<]*)</), hodnota(xml, /<typ:priceHighVAT>([^<]*)</)], ['10000.00', '2100.00']);
  });

  // ── Dobropis a mazání ─────────────────────────────────────────

  test('storno objednávky s dobropisem a zápočtem odměnu nezmění, překážky smazání platí z obou stran', async () => {
    const mesic = `${novyRok()}-02`;
    const [doklad, vyuctovani, { x: platkyne, f: vlastni }] = [await odmena(mesic), await odmena(mesic, sVyuctovanim()), await fakturaPlatkyne(mesic)];
    const radek = async (tabulka, id) => (await sql`SELECT to_jsonb(r) AS r FROM ${sql(tabulka)} r WHERE id = ${id}`)[0].r;
    const stav = async () => Promise.all([
      radek('pletarky_odmeny', doklad.id), radek('receipts', doklad.receipt_id), radek('pletarky_odmeny', vyuctovani.id), radek('accounting_invoices', vyuctovani.invoice_id),
      radek('pletarky_odmeny', (await od.odmeny(platkyne))[0].id), radek('accounting_invoices', vlastni.id),
    ]);
    const pred = await stav();
    /** Smaže doklad z detailu, vrací kód překážky, nebo null (smazaný). */
    const smaz = async (cesta) => new URL((await spravce.post(`${cesta}/smazat`)).headers.get('location'), BASE).searchParams.get('smazatError');
    const VYDANE = '/ucetnictvi/vydane-faktury';
    const PRIJATE = '/ucetnictvi/prijate-faktury';

    // Vydaná faktura zakázky, kterou zákazník nezaplatil, a dobropis na celou.
    const vydana = await od.faktura({ type: 'issued', supplier: '', supplier_ico: null, client_name: 'Jana Zákaznice', shop_id: shop.id });
    assert.equal((await spravce.post(`${VYDANE}/${vydana.id}/dobropis`, { rozsah: 'cela', duvod: 'storno' })).status, 302);
    const [dobropis] = await sql`SELECT id, status FROM accounting_invoices WHERE opravuje_invoice_id = ${vydana.id}`;
    dobropisy.push(dobropis.id);
    assert.equal(dobropis.status, 'Zaplacena', 'započtený');

    assert.deepEqual([await smaz(`${VYDANE}/${vydana.id}`), await smaz(`${VYDANE}/${dobropis.id}`)], ['dobropis', 'zapocet']);
    assert.deepEqual([await smaz(`${PRIJATE}/${vyuctovani.invoice_id}`), await smaz(`${PRIJATE}/${vlastni.id}`)], ['odmena', 'odmena-prirazena']);
    assert.deepEqual(await stav(), pred);
    // Storno dobropisu zápočet zruší a faktura je zase nezaplacená, u odměn se nic nehne.
    assert.equal((await spravce.post(`${VYDANE}/${dobropis.id}/stav`, { status: 'Storno' })).status, 302);
    assert.equal((await od.fakturaPodleId(vydana.id)).status, 'Nezaplacena');
    assert.deepEqual(await stav(), pred);
    // Zaplacená odměna s fakturou v interním dokladu: smazat nejde kvůli odměně ani po ní, dokud ji platí banka.
    const pohyb = await od.pohyb({ amount: 12100, transaction_date: `${mesic}-24` });
    const zalozeni = await spravce.post('/ucetnictvi/interni-doklady', { pohyb: String(pohyb), radky: JSON.stringify([{ invoiceId: vlastni.id }]) });
    assert.match(zalozeni.headers.get('location'), /\?ulozeno=1$/);
    assert.equal(await smaz(`${PRIJATE}/${vlastni.id}`), 'odmena-prirazena');
    assert.deepEqual(await nalezy(mesic), [], 'pohyb rozepsaný interním dokladem v bance nechybí');
  });
});
