// Doklad k odměně pletařky v účetnictví: co s ním jde a co ne (src/doklad-odmeny.js,
// routy účtenek, přijatých faktur a souborů). Hlídá se:
//
//  - Doklad o odměně a vyúčtování vystavil systém a má je i pletařka. Z účetnictví
//    na nich jde jen předkontace, členění DPH, poznámka a u platné účtenky stav,
//    i když formulář pošle všechno. Smazat ani vyměnit PDF nejde, ani po zrušení;
//  - přiřazenou fakturu a doklad z Už vyplaceno jde upravit, ale ne smazat,
//    stornovat ani jim změnit částku nebo měnu, dokud u odměny jsou. Opravené
//    číslo vlastní faktury dostane i nezaplacená odměna, platí se podle něj;
//  - doklad, který odměnou není, se chová jako dřív;
//  - u faktury, která k odměně přiřazená není, se detail zeptá, jestli nejde o tutéž
//    práci, když pletařka s jejím IČO odměnu v posledních 60 dnech dostala. Jen toho,
//    kdo na odměny smí;
//  - PDF Dokladu o odměně (datum narození, adresa) otevře jen ten, kdo má právo
//    na Odměny pletařkám, a bez něj na něj nevede ani odkaz;
//  - soubor z Google Disku ani ze schránky faktur se do vyúčtování nedostane
//    a k projektu ho nikdo nepřiřadí. Kopie Dokladu o odměně druhý náklad nezaloží
//    a faktura pletařky s jiným číslem se nepřipojí k cizí jen podle dne a částky;
//  - úprava, stav a smazání počkají na přiřazení dokladu a vidí ho. Zámek drží
//    v testu druhé spojení.
//
// Jede proti běžícímu serveru a místní databázi, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/odmena-ochrana-dokladu.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { behem } from './pomocnici/soubeh.js';
import { verejna } from './pomocnici/verejne.js';
import { ICO, NOW, S_VYUCTOVANIM, den, odmenyKTestu, smlouva } from './pomocnici/odmeny.js';
import { MEDIA_DIR } from '../src/attachments.js';
import { importujSoubor } from '../src/gdrive-import.js';
import { zalozInterniDoklad, zrusInterniDoklad } from '../src/interni-doklady.js';
import { dokoncitDoklad, priraditFakturu, uzVyplaceno, zapsatPlatbu, zrusitOdmenu } from '../src/pletarky-odmeny.js';
import { zpracujPrilohu } from '../src/schranka-dokladu.js';

const UCTENKY = '/ucetnictvi/uctenky';
const PRIJATE = '/ucetnictvi/prijate-faktury';
const NAS = 'Doklad patří k odměně pletařky. Změnit ho jde v Účetnictví → Odměny pletařkám.';
const PRIRAZENY = 'Doklad patří k odměně pletařky. Nejdřív ho odpojte v Účetnictví → Odměny pletařkám.';
const PRAVO = 'ucetnictvi.odmeny-pletarek';

// Všechno, co formuláře posílají, a u dokladu o odměně navíc to, co smí.
const UCTENKA_JINAK = {
  number: 'PŘEPSÁNO', vendor: 'Někdo jiný', vendor_ico: '11111111', amount: '1', vat_amount: '2', total_amount: '3', currency: 'EUR',
  receipt_date: '2020-01-01', category: 'Provoz', payment_method: 'Hotovost', vat_deductible: 'on',
};
const UCTENKA_SMI = { account_debit: '518100', account_credit: '379100', notes: 'Poznámka účetní', status: 'Zaúčtována' };
const FAKTURA_JINAK = {
  number: 'PŘEPSÁNO', supplier: 'Někdo jiný', supplier_ico: '11111111', supplier_dic: 'CZ11111111', supplier_address: 'Jinde 1', supplier_city: 'Jinde',
  supplier_zip: '11111', supplier_country: 'Slovensko', amount: '1', vat_amount: '2', total_amount: '3', currency: 'EUR',
  issue_date: '2020-01-01', due_date: '2020-01-02', vat_deductible: 'on',
};
const FAKTURA_SMI = { pohoda_predkontace: '5Oo', pohoda_cleneni_dph: 'UN', account_debit: '518100', account_credit: '321100', notes: 'Poznámka účetní' };

describe('doklad k odměně v účetnictví', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let spravce; let bezPrava; let sPravem;
  const soubory = [];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await serverBezi();
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    spravce = await od.clovek({ is_admin: true }, { 'ucetnictvi.prijate-faktury-mazani': true });
    const doklady = { 'ucetnictvi.uctenky': true, 'ucetnictvi.prijate-faktury': true };
    bezPrava = await od.clovek({}, doklady);
    sPravem = await od.clovek({}, { ...doklady, [PRAVO]: true });
  });
  after(async () => {
    if (!sql) return;
    await od?.uklid();
    await sql.end();
    for (const s of soubory) await unlink(path.join(MEDIA_DIR, s)).catch(() => {});
  });

  // ── Doklady ───────────────────────────────────────────────────

  /** Schválená odměna s dokladem, který vystavil systém, i s PDF: { x, odmena, id (dokladu) }. */
  async function nasDoklad(volby) {
    const x = await od.zakazka(shop, volby);
    const { id: odmena } = await od.schval(x);
    const pdf = async () => Buffer.from(`%PDF-1.4 doklad ${odmena}`);
    assert.equal((await dokoncitDoklad(sql, odmena, { pdf, posli: async () => ({ id: 'naoko' }) })).ok, true);
    const o = await od.odmena(odmena);
    return { x, odmena, id: o.receipt_id ?? o.invoice_id };
  }
  const dokladOOdmene = () => nasDoklad();
  const vyuctovani = () => nasDoklad(S_VYUCTOVANIM);

  /** Vlastní faktura pletařky přiřazená k odměně: { x, odmena, id }. */
  async function vlastniFaktura(sloupce) {
    const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
    const f = await od.faktura(sloupce);
    const v = await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW });
    assert.equal(v.ok, true, JSON.stringify(v));
    return { x, odmena: v.id, id: f.id };
  }
  /** Starší doklad připojený přes Už vyplaceno, faktura je zaplacená: { x, odmena, id }. */
  async function vyplacenoDriv(druh, sloupce) {
    const x = await od.zakazka(shop);
    const d = await od[druh]({ ...(druh === 'faktura' ? { status: 'Zaplacena', paid_date: den(-3) } : {}), ...sloupce });
    const v = await uzVyplaceno(sql, {
      osloveniId: x.o, [druh === 'uctenka' ? 'receiptId' : 'invoiceId']: d.id, castka: 800, kVyplate: 800, vyplacenoDne: den(-3), now: NOW,
    });
    assert.equal(v.ok, true, JSON.stringify(v));
    return { x, odmena: v.id, id: d.id };
  }

  /** Číslo faktury, které nikdo jiný nemá, a symbol, který z něj vyjde. */
  const noveCislo = () => { const vs = String(randomInt(1e9, 9e9)); return { cislo: `FV-${vs.slice(0, 4)}/${vs.slice(4)}`, vs }; };
  /** Číslo a symbol, podle kterých se odměna platí. */
  const platiSe = async (odmena) => { const { cislo, vs } = await od.odmena(odmena); return { cislo, vs }; };
  /** Formulář detailu s jiným číslem faktury, zbytek beze změny. Částky formulář přiřazené faktury neposílá. */
  async function sCislem(id, cislo, navic = {}) {
    const { supplier, supplier_ico: ico, issue_date: vystaveno, due_date: splatnost } = await radek(id);
    return { number: cislo, supplier, supplier_ico: ico, issue_date: vystaveno, due_date: splatnost, vat_deductible: 'on', ...navic };
  }

  /** Celý řádek dokladu, časy jako text s mikrosekundami. */
  const radek = async (id) => (typeof id === 'number'
    ? await sql`SELECT to_jsonb(d) AS r FROM receipts d WHERE id = ${id}`
    : await sql`SELECT to_jsonb(d) AS r FROM accounting_invoices d WHERE id = ${id}`)[0]?.r;
  /** Které sloupce se od `pred` změnily (mimo čas úpravy) a na co. */
  async function zmeneno(id, pred) {
    const po = await radek(id);
    return Object.fromEntries(Object.entries(po).filter(([k, v]) => !['updated_at', 'modified_at'].includes(k) && JSON.stringify(v) !== JSON.stringify(pred[k])));
  }
  const cesta = (id) => `${typeof id === 'number' ? UCTENKY : PRIJATE}/${id}`;
  const adresa = (id, dotaz) => verejna(sql, `${cesta(id)}${dotaz}`);

  // ── Požadavky ─────────────────────────────────────────────────

  /** Formulář, jak ho posílá stránka (Accept: text/html); bez `html` jako jiný klient, se `soubor` multipart. */
  const uloz = (id, telo, { html = true, soubor = null, kdo = spravce } = {}) => {
    const hlavicky = { cookie: kdo.cookie, ...(html ? { accept: 'text/html' } : { accept: 'application/json' }) };
    let body = new URLSearchParams(telo);
    if (soubor) {
      body = new FormData();
      for (const [k, v] of Object.entries(telo)) body.append(k, v);
      body.append('attachment', new Blob([soubor], { type: 'application/pdf' }), 'podvrzeny.pdf');
    }
    return fetch(`${BASE}${cesta(id)}/upravit`, { method: 'POST', redirect: 'manual', headers: hlavicky, body });
  };
  const nahraj = (id, obsah = pdf('jiný')) => {
    const body = new FormData();
    body.append('file', new Blob([obsah], { type: 'application/pdf' }), 'jiny.pdf');
    return fetch(`${BASE}${cesta(id)}/priloha`, { method: 'POST', redirect: 'manual', headers: { cookie: spravce.cookie }, body });
  };
  const stav = (id, status) => spravce.post(`${cesta(id)}/stav`, { status, redirect_to: cesta(id) });
  const smaz = (id) => spravce.post(`${cesta(id)}/smazat`);
  const kam = (res) => res.headers.get('location');
  const stranka = async (kdo, url) => (await kdo.get(await verejna(sql, url))).text();
  /** PDF s obsahem, který ukládá jen tenhle test. */
  const pdf = (popis) => `%PDF-1.4 ${popis} ${od.r}`;
  const naDisku = async () => readdir(MEDIA_DIR).catch(() => []);
  /** Které soubory s tímhle obsahem na disku přibyly od `pred`. Do téže složky ukládají i ostatní testy. */
  async function pribylo(pred, obsah) {
    const nove = (await naDisku()).filter((s) => !pred.includes(s));
    const prectene = await Promise.all(nove.map(async (s) => [s, await readFile(path.join(MEDIA_DIR, s), 'utf8').catch(() => '')]));
    return prectene.filter(([, o]) => o === obsah).map(([s]) => s);
  }

  // ── Doklad o odměně (účtenka) ─────────────────────────────────

  describe('Doklad o odměně', () => {
    test('uložení zapíše jen předkontaci, členění DPH, poznámku a stav, ať formulář pošle cokoli', async () => {
      const { id } = await dokladOOdmene();
      const pred = await radek(id);
      const res = await uloz(id, { ...UCTENKA_JINAK, ...UCTENKA_SMI, pohoda_cleneni_dph: ' UN ' });
      assert.equal(kam(res), await adresa(id, '?saved=1'));
      assert.deepEqual(await zmeneno(id, pred), { ...UCTENKA_SMI, pohoda_cleneni_dph: 'UN' });
    });

    test('formulář zamčená pole neposílá: bez data projde a co nepřišlo, zůstane', async () => {
      const { id } = await dokladOOdmene();
      await uloz(id, UCTENKA_SMI);
      const pred = await radek(id);
      const json = await uloz(id, { pohoda_cleneni_dph: 'x'.repeat(30) }, { html: false });
      assert.deepEqual([json.status, await json.json()], [200, { id }]);
      assert.deepEqual(await zmeneno(id, pred), { pohoda_cleneni_dph: 'x'.repeat(19) });
      assert.equal(kam(await uloz(id, { notes: '' })), await adresa(id, '?saved=1'));
      assert.deepEqual(await zmeneno(id, pred), { notes: null, pohoda_cleneni_dph: 'x'.repeat(19) });
    });

    test('Storno ani jiný stav uložením nejde a nezapíše se nic', async () => {
      const { id } = await dokladOOdmene();
      const pred = await radek(id);
      for (const status of ['Storno', 'Zaplacena', '']) {
        const res = await uloz(id, { ...UCTENKA_SMI, status });
        assert.equal(kam(res), await adresa(id, '?error=odmena&upravit=1'), status);
        const json = await uloz(id, { ...UCTENKA_SMI, status }, { html: false });
        assert.deepEqual([json.status, await json.json()], [409, { error: NAS }], status);
      }
      assert.deepEqual(await zmeneno(id, pred), {});
      assert.ok((await stranka(spravce, `${cesta(id)}?error=odmena&upravit=1`)).includes(`⚠ ${NAS}`));
    });

    test('stav v seznamu: Zaúčtována a zpátky ano, Storno ani jiný text ne', async () => {
      const { id } = await dokladOOdmene();
      for (const status of ['Zaúčtována', 'Nezaúčtována']) {
        assert.equal(kam(await stav(id, status)), await adresa(id, ''));
        assert.equal((await radek(id)).status, status);
      }
      const pred = await radek(id);
      for (const status of ['Storno', 'Zaplacena', 'cokoli', ' Zaúčtována']) assert.equal(kam(await stav(id, status)), await adresa(id, '?error=odmena'), status);
      const dvakrat = await fetch(`${BASE}${cesta(id)}/stav`, {
        method: 'POST', redirect: 'manual', headers: { cookie: spravce.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ status: ['Storno'] }),
      });
      assert.equal(kam(dvakrat), await adresa(id, '?error=odmena'));
      assert.deepEqual(await zmeneno(id, pred), {});
    });

    test('PDF nejde vyměnit ani přes úpravy, ani tlačítkem, a po odmítnutém souboru na disku nic nezbude', async () => {
      const { id } = await dokladOOdmene();
      const pred = await radek(id);
      const predtim = await naDisku();
      assert.ok(existsSync(path.join(MEDIA_DIR, pred.attachment_path)));
      const res = await uloz(id, { notes: 'S podvrženým souborem' }, { soubor: pdf('podvržený') });
      assert.equal(kam(res), await adresa(id, '?saved=1'));
      const nahrane = await nahraj(id);
      assert.deepEqual([nahrane.status, await nahrane.json()], [409, { error: NAS }]);
      assert.deepEqual(await zmeneno(id, pred), { notes: 'S podvrženým souborem' });
      for (const obsah of ['podvržený', 'jiný']) assert.deepEqual(await pribylo(predtim, pdf(obsah)), []);
      assert.ok(existsSync(path.join(MEDIA_DIR, pred.attachment_path)));
    });

    test('PDF zmizelo z disku: detail pošle do Odměn, u ostatních dokladů chce nahrát nové', async () => {
      const PDF_ZNOVU = 'PDF jde vytvořit znovu v Účetnictví → Odměny pletařkám.';
      const chybi = { attachment_path: `chybi-${od.r}.pdf`, attachment_mime: 'application/pdf' };
      const nase = [await dokladOOdmene(), await vyuctovani()];
      for (const { id } of nase) await unlink(path.join(MEDIA_DIR, (await radek(id)).attachment_path));
      for (const { id } of [...nase, await od.uctenka(chybi), await od.faktura(chybi)]) {
        const html = await stranka(sPravem, cesta(id));
        assert.ok(html.includes('Doklad chybí.'), id);
        const jeNas = nase.some((d) => d.id === id);
        assert.deepEqual([html.includes(PDF_ZNOVU), html.includes('Nahrajte jej prosím znovu')], [jeNas, !jeNas], id);
      }
    });

    test('smazat nejde a doklad i soubor zůstanou', async () => {
      const { id } = await dokladOOdmene();
      const pred = await radek(id);
      assert.equal(kam(await smaz(id)), await adresa(id, '?error=odmena'));
      assert.deepEqual(await zmeneno(id, pred), {});
      assert.ok(existsSync(path.join(MEDIA_DIR, pred.attachment_path)));
    });

    test('zrušený je zamčený dál: jen předkontace, členění DPH a poznámka, Storno mu nikdo nevezme', async () => {
      const { id, odmena } = await dokladOOdmene();
      assert.equal((await zrusitOdmenu(sql, { id: odmena, duvod: 'Omyl', now: NOW, posli: async () => ({ id: 'naoko' }) })).ok, true);
      const pred = await radek(id);
      assert.equal(pred.status, 'Storno');
      const res = await uloz(id, { ...UCTENKA_JINAK, ...UCTENKA_SMI, pohoda_cleneni_dph: 'UN' });
      assert.equal(kam(res), await adresa(id, '?saved=1'));
      const { status, ...bezStavu } = UCTENKA_SMI;
      const poznamky = { ...bezStavu, pohoda_cleneni_dph: 'UN' };
      assert.deepEqual(await zmeneno(id, pred), poznamky);
      assert.equal(kam(await stav(id, 'Nezaúčtována')), await adresa(id, '?error=odmena'));
      assert.equal(kam(await stav(id, status)), await adresa(id, '?error=odmena'));
      assert.equal(kam(await smaz(id)), await adresa(id, '?error=odmena'));
      assert.equal((await nahraj(id)).status, 409);
      assert.deepEqual(await zmeneno(id, pred), poznamky);
    });

    test('PDF jen s právem na Odměny pletařkám, i zrušeného; bez něj na něj nevede odkaz', async () => {
      const { id, odmena } = await dokladOOdmene();
      const { attachment_path: soubor, internal_number: cislo } = await radek(id);
      const seznam = `${UCTENKY}?q=${encodeURIComponent(cislo)}`;
      const odkaz = await adresa(id, '/soubor');
      for (const kolo of ['platný', 'zrušený']) {
        const bez = await bezPrava.get(odkaz);
        assert.deepEqual([bez.status, await bez.text()], [404, 'Soubor nenalezen.'], kolo);
        // Stará adresa podle jména souboru jen přesměruje na tutéž, kde právo rozhodne.
        assert.equal(kam(await bezPrava.get(`/doklady/soubor/${soubor}`)), odkaz, kolo);
        const s = await sPravem.get(odkaz);
        assert.deepEqual([s.status, s.headers.get('content-type'), await s.text()], [200, 'application/pdf', `%PDF-1.4 doklad ${odmena}`], kolo);
        assert.equal((await spravce.get(odkaz)).status, 404, 'ani správce bez uloženého práva');

        for (const url of [cesta(id), seznam]) {
          const htmlBez = await stranka(bezPrava, url);
          assert.ok(htmlBez.includes(cislo), url);
          assert.ok(!htmlBez.includes('/soubor') && !htmlBez.includes(soubor), `${kolo} ${url}`);
          assert.ok((await stranka(sPravem, url)).includes(`href="${odkaz}"`), `${kolo} ${url}`);
        }
        assert.ok((await stranka(bezPrava, cesta(id))).includes('Doklad o odměně otevře jen ten, kdo má právo na Odměny pletařkám.'));
        await zrusitOdmenu(sql, { id: odmena, duvod: 'Omyl', now: NOW, posli: async () => ({ id: 'naoko' }) });
      }
    });

    test('export CSV: jméno pletařky je v jedné buňce a není vzorec, ostatní řádky beze změny', async () => {
      const { id } = await dokladOOdmene();
      await sql`UPDATE receipts SET vendor = ${'=HYPERLINK("http://priklad.invalid/","Jana"), DiS.'} WHERE id = ${id}`;
      const jina = await od.uctenka({ vendor: '=Obchod, s.r.o.' });
      const radky = (await (await spravce.get(`${UCTENKY}/export.csv`)).text()).split('\n');
      const zacina = (d, jmeno) => radky.some((r) => r.startsWith(`${d.id},${d.number},${jmeno},,800.00,`));
      assert.ok(zacina(await radek(id), `"'=HYPERLINK(""http://priklad.invalid/"",""Jana""), DiS."`));
      assert.ok(zacina(jina, '=Obchod, s.r.o.'), 'ostatní jako dřív');
    });

    test('detail zamčená pole jen ukáže, v seznamu nejde smazat ani stornovat', async () => {
      const { id, odmena } = await dokladOOdmene();
      const { internal_number: cislo } = await radek(id);
      const vstupy = (html) => [...html.matchAll(/<(?:input|select|textarea)[^>]* name="(\w+)"/g)].map((m) => m[1]);
      const radekSeznamu = async () => (await stranka(sPravem, `${UCTENKY}?q=${encodeURIComponent(cislo)}`)).split('<tbody>')[1].split('</tbody>')[0];

      let html = await stranka(sPravem, `${cesta(id)}?upravit=1`);
      assert.deepEqual(vstupy(html.split('id="formUctenka"')[1].split('</form>')[0]), ['status', 'notes', 'account_debit', 'account_credit', 'pohoda_cleneni_dph']);
      assert.ok(html.includes(`<div class="hlaska hlaska-info">${NAS}</div>`));
      assert.ok(html.includes('OD') && html.includes('Drahomíra Smyšlená'), 'zamčené hodnoty jsou vidět');
      for (const nic of ['/smazat"', '/priloha"', '<option value="Storno"', 'function rdUhrada']) assert.ok(!html.includes(nic), nic);
      let seznam = await radekSeznamu();
      assert.ok(!seznam.includes('/smazat"') && !seznam.includes('value="Storno"'));
      assert.match(seznam, /<select name="status"[\s\S]*Zaúčtována/);

      await zrusitOdmenu(sql, { id: odmena, duvod: 'Omyl', now: NOW, posli: async () => ({ id: 'naoko' }) });
      html = await stranka(sPravem, `${cesta(id)}?upravit=1`);
      assert.deepEqual(vstupy(html.split('id="formUctenka"')[1].split('</form>')[0]), ['notes', 'account_debit', 'account_credit', 'pohoda_cleneni_dph']);
      seznam = await radekSeznamu();
      assert.ok(!seznam.includes('<select') && !seznam.includes('/smazat"') && seznam.includes('Storno'));
    });
  });

  // ── Vyúčtování (přijatá faktura) ──────────────────────────────

  describe('vyúčtování', () => {
    test('uložení zapíše jen předkontaci, členění DPH a poznámku a dodavatele v CRM nehledá', async () => {
      const { id } = await vyuctovani();
      const pred = await radek(id);
      const firem = async () => (await sql`SELECT COUNT(*)::int AS n FROM crm_companies WHERE name IN (${pred.supplier}, ${FAKTURA_JINAK.supplier})`)[0].n;
      const pocet = await firem();
      // Firma s jejím IČO v CRM je: kdyby ji uložení hledalo, faktura by se k ní přiřadila.
      const firma = `odmd${od.r}`;
      await sql`INSERT INTO crm_companies (id, name, ico) VALUES (${firma}, ${`Dodavatel ${od.r}`}, ${ICO})`;
      try {
        const res = await uloz(id, { ...FAKTURA_JINAK, ...FAKTURA_SMI, project_id: '', shop_id: '' });
        assert.equal(kam(res), await adresa(id, '?saved=1'));
        assert.deepEqual(await zmeneno(id, pred), FAKTURA_SMI);
      } finally {
        await sql`DELETE FROM crm_companies WHERE id = ${firma}`;
      }
      assert.equal(await firem(), pocet);

      // Zamčená pole formulář neposílá, bez dat projde a co nepřišlo, zůstane.
      const dal = await radek(id);
      assert.equal(kam(await uloz(id, { notes: '' })), await adresa(id, '?saved=1'));
      assert.deepEqual(await zmeneno(id, dal), { notes: '' });
    });

    test('stav je úhrada, ručně nejde žádný; příloha ani smazání taky ne', async () => {
      const { id } = await vyuctovani();
      const pred = await radek(id);
      const predtim = await naDisku();
      for (const status of ['Nezaplacena', 'Zaplacena', 'Storno']) assert.equal(kam(await stav(id, status)), await adresa(id, '?error=odmena'), status);
      const nahrane = await nahraj(id);
      assert.deepEqual([nahrane.status, await nahrane.json()], [409, { error: NAS }]);
      assert.equal(kam(await smaz(id)), await adresa(id, '?smazatError=odmena'));
      assert.ok((await stranka(spravce, `${cesta(id)}?smazatError=odmena`)).includes(NAS));
      assert.deepEqual(await zmeneno(id, pred), {});
      assert.deepEqual(await pribylo(predtim, pdf('jiný')), []);
      assert.ok(existsSync(path.join(MEDIA_DIR, pred.attachment_path)));
    });

    test('zrušené: PDF, částka i Storno zůstanou, smazat nejde', async () => {
      const { id, odmena } = await vyuctovani();
      assert.equal((await zrusitOdmenu(sql, { id: odmena, duvod: 'Omyl', now: NOW, posli: async () => ({ id: 'naoko' }) })).ok, true);
      const pred = await radek(id);
      assert.equal(pred.status, 'Storno');
      assert.equal(kam(await stav(id, 'Nezaplacena')), await adresa(id, '?error=odmena'));
      assert.equal(kam(await smaz(id)), await adresa(id, '?smazatError=odmena'));
      assert.equal((await nahraj(id)).status, 409);
      await uloz(id, { ...FAKTURA_JINAK, ...FAKTURA_SMI });
      assert.deepEqual(await zmeneno(id, pred), FAKTURA_SMI);
    });

    test('PDF v Přijatých fakturách zvláštní právo nechce', async () => {
      const { id, odmena } = await vyuctovani();
      const res = await bezPrava.get(await adresa(id, '/soubor'));
      assert.deepEqual([res.status, await res.text()], [200, `%PDF-1.4 doklad ${odmena}`]);
    });

    test('interní doklad ho jen zaplatí a po zrušení zase ne, stornované do něj nejde', async () => {
      const { id, odmena } = await vyuctovani();
      const pred = await radek(id);
      const pohyb = await od.zaplat({}, { dne: den(2) });
      const { id: doklad } = await zalozInterniDoklad(sql, { txId: pohyb, radky: [{ invoiceId: id }] });
      try {
        assert.deepEqual(await zmeneno(id, pred), { status: 'Zaplacena', paid_date: den(2), bank_transaction_id: pohyb });
        assert.deepEqual(await zrusitOdmenu(sql, { id: odmena, duvod: 'Omyl', now: NOW }), { chyba: 'konflikt', duvod: 'zaplacena' });
        assert.deepEqual(await zrusInterniDoklad(sql, { id: doklad }), { zrusen: true });
        assert.deepEqual(await zmeneno(id, pred), {});
        assert.equal((await zrusitOdmenu(sql, { id: odmena, duvod: 'Omyl', now: NOW, posli: async () => ({ id: 'naoko' }) })).ok, true);
        await assert.rejects(zalozInterniDoklad(sql, { txId: pohyb, radky: [{ invoiceId: id }] }), (e) => e.kod === 'storno');
        assert.deepEqual(await zmeneno(id, pred), { status: 'Storno' });
      } finally {
        await sql`DELETE FROM interni_doklady_radky WHERE doklad_id = ${doklad}`;
        await sql`DELETE FROM interni_doklady WHERE id = ${doklad}`;
      }
    });

    test('detail zamčená pole jen ukáže, v seznamu je stav bez výběru', async () => {
      const { id } = await vyuctovani();
      const { number: cislo } = await radek(id);
      const html = await stranka(spravce, `${cesta(id)}?upravit=1`);
      const vstupy = [...html.matchAll(/<(?:input|select|textarea)[^>]* name="(\w+)"[^>]* form="formFaktura"/g)].map((m) => m[1]);
      assert.deepEqual(vstupy.sort(), ['account_credit', 'account_debit', 'notes', 'pohoda_cleneni_dph', 'pohoda_predkontace']);
      assert.ok(html.includes(`<div class="hlaska hlaska-info">${NAS}</div>`));
      for (const nic of ['/smazat"', '/priloha"', 'modalStatus']) assert.ok(!html.includes(nic), nic);
      const seznam = (await stranka(spravce, `${PRIJATE}?q=${encodeURIComponent(cislo)}`)).split('<tbody>')[1].split('</tbody>')[0];
      assert.ok(seznam.includes('Nezaplacena') && !seznam.includes('<select'));
    });
  });

  // ── Faktura pletařky bez odměny ───────────────────────────────

  test('faktura, která k odměně přiřazená není: detail se zeptá, jestli nejde o tutéž práci', async () => {
    const ico = String(randomInt(1e7, 1e8));
    const PREDCISLI = 'Tahle pletařka už má odměnu';
    const otazka = async (id, kdo = sPravem) => {
      const [, html] = (await stranka(kdo, cesta(id))).match(/data-odmena-dodavatele>([\s\S]*?)<\/div>/) ?? [];
      return html && [html.replace(/<[^>]*>/g, ''), html.match(/href="([^"]*)"/)[1]];
    };
    const prvni = await od.zakazka(shop);
    const druha = await od.zakazka(shop, { pl: prvni.pl, osloveni: smlouva({ cena: 950 }) });
    const [o1, o2] = [await od.schval(prvni), await od.schval(druha, { castka: 950 })];
    await sql`UPDATE pletarky SET ico = ${ico} WHERE id = ${prvni.pl.id}`;
    const ceka = (x, o) => [`${PREDCISLI} ${o.cislo} za zakázku ${x.p.cislo}. Nejde o tutéž práci? Otevřít odměnu`, `/ucetnictvi/odmeny-pletarek/${o.publicId}`];

    const stejna = await od.faktura({ supplier_ico: `CZ ${ico.slice(0, 3)} ${ico.slice(3)}` });
    const jina = await od.faktura({ supplier_ico: ico, amount: 500, total_amount: 500 });
    assert.deepEqual(await otazka(stejna.id), ceka(prvni, o1), 'odměna na stejnou částku má přednost');
    assert.deepEqual(await otazka(jina.id), ceka(druha, o2), 'jinak poslední');
    assert.equal((await sPravem.get(ceka(prvni, o1)[1])).status, 200);
    for (const kdo of [bezPrava, spravce]) {
      const html = await stranka(kdo, cesta(stejna.id));
      assert.ok(html.includes(stejna.number) && !html.includes(PREDCISLI) && !html.includes(o1.cislo) && !html.includes(o1.publicId));
    }

    for (const [popis, sloupce] of [['cizí IČO', { supplier_ico: String(randomInt(1e7, 1e8)) }], ['bez IČO', { supplier_ico: null }], ['stornovaná', { supplier_ico: ico, status: 'Storno' }]]) {
      assert.equal(await otazka((await od.faktura(sloupce)).id), undefined, popis);
    }
    // Faktura přiřazená k odměně se neptá, druhá od téže pletařky ano.
    const treti = await od.zakazka(shop, { pl: prvni.pl });
    const v = await priraditFakturu(sql, { osloveniId: treti.o, invoiceId: stejna.id, now: NOW });
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.equal(await otazka(stejna.id), undefined);
    assert.deepEqual(await otazka((await od.faktura({ supplier_ico: ico })).id), ceka(treti, v));

    // Zrušená odměna ani starší než 60 dnů se nepočítá.
    await sql`UPDATE pletarky_odmeny SET schvaleno_at = NOW() - INTERVAL '61 days' WHERE pletarka_id = ${prvni.pl.id}`;
    assert.equal(await otazka(jina.id), undefined);
    await sql`UPDATE pletarky_odmeny SET schvaleno_at = NOW() - INTERVAL '59 days' WHERE id = ${o1.id}`;
    assert.deepEqual(await otazka(jina.id), ceka(prvni, o1));
    assert.equal((await zrusitOdmenu(sql, { id: o1.id, duvod: 'Omyl', now: NOW, posli: async () => ({ id: 'naoko' }) })).ok, true);
    assert.equal(await otazka(jina.id), undefined);
  });

  // ── Přiřazený doklad ──────────────────────────────────────────

  describe('přiřazený doklad', () => {
    test('vlastní faktura: částka, DPH, celkem ani měna se nezmění a neuloží se ani zbytek', async () => {
      const { id } = await vlastniFaktura();
      const pred = await radek(id);
      const beze = { number: pred.number, supplier: pred.supplier, supplier_ico: pred.supplier_ico, issue_date: pred.issue_date, due_date: pred.due_date, vat_deductible: 'on' };
      const castky = { amount: '800', vat_amount: '0', total_amount: '800', currency: 'CZK' };
      for (const [pole, hodnota] of [['amount', '799.99'], ['vat_amount', '0.01'], ['total_amount', '801'], ['currency', 'EUR']]) {
        const res = await uloz(id, { ...beze, ...castky, [pole]: hodnota, notes: 'Nemá se uložit' });
        assert.equal(kam(res), await adresa(id, '?error=odmena-prirazena&upravit=1'), pole);
      }
      assert.deepEqual(await zmeneno(id, pred), {});
      assert.ok((await stranka(spravce, `${cesta(id)}?error=odmena-prirazena&upravit=1`)).includes(`⚠ ${PRIRAZENY}`));

      // Stejné částky (i zapsané jinak) nevadí a detail je neposílá vůbec: uloží se zbytek.
      assert.equal(kam(await uloz(id, { ...beze, amount: '800.00', vat_amount: '', total_amount: '800.000', currency: 'CZK', notes: 'Jen poznámka' })), await adresa(id, '?saved=1'));
      assert.equal(kam(await uloz(id, { ...beze, supplier_city: 'Tajnov', notes: 'Jen poznámka' })), await adresa(id, '?saved=1'));
      const { crm_company_id: _, ...jine } = await zmeneno(id, pred);
      assert.deepEqual(jine, { supplier_city: 'Tajnov', notes: 'Jen poznámka' });
    });

    test('opravené číslo vlastní faktury dostane i nezaplacená odměna a s ním symbol', async () => {
      const [prvni, druhe] = [noveCislo(), noveCislo()];
      const { id, odmena } = await vlastniFaktura({ number: prvni.cislo, supplier_number: '' });
      assert.deepEqual(await platiSe(odmena), prvni);
      assert.equal(kam(await uloz(id, await sCislem(id, ` ${druhe.cislo} `))), await adresa(id, '?saved=1'));
      assert.deepEqual([(await radek(id)).number, await platiSe(odmena)], [druhe.cislo, druhe]);
      // Odmítnutá úprava nemění nic, číslo bez číslic nemá symbol, jako při přiřazení.
      assert.equal(kam(await uloz(id, await sCislem(id, prvni.cislo, { total_amount: '1' }))), await adresa(id, '?error=odmena-prirazena&upravit=1'));
      assert.deepEqual(await platiSe(odmena), druhe);
      const bezCislic = `Faktura za čepici ${od.r.replace(/\d/g, 'x')}`;
      await uloz(id, await sCislem(id, bezCislic));
      assert.deepEqual(await platiSe(odmena), { cislo: bezCislic, vs: '' });
    });

    test('číslo odměny zůstane, když je zaplacená, z Už vyplaceno nebo ho má faktura od dodavatele zvlášť', async () => {
      const prvni = noveCislo();
      const bankou = await vlastniFaktura({ number: prvni.cislo, supplier_number: '' });
      await od.zaplat({ invoice_id: bankou.id });
      assert.equal(kam(await uloz(bankou.id, await sCislem(bankou.id, noveCislo().cislo))), await adresa(bankou.id, '?saved=1'));
      assert.deepEqual(await platiSe(bankou.odmena), prvni);

      const jinak = noveCislo();
      const zapsana = await vlastniFaktura({ number: jinak.cislo, supplier_number: '' });
      assert.equal((await zapsatPlatbu(sql, { id: zapsana.odmena, dne: den(-1), duvod: 'Z jiného účtu', now: NOW })).ok, true);
      await uloz(zapsana.id, await sCislem(zapsana.id, noveCislo().cislo));
      assert.deepEqual(await platiSe(zapsana.odmena), jinak);

      const stare = noveCislo();
      const driv = await vyplacenoDriv('faktura', { number: stare.cislo, supplier_number: '' });
      const predtim = await platiSe(driv.odmena);
      await uloz(driv.id, await sCislem(driv.id, noveCislo().cislo));
      assert.deepEqual(await platiSe(driv.odmena), predtim);

      // Faktura z POHODY: v čísle má číslo POHODY, od dodavatele je zvlášť a to se úpravou nemění.
      const jeji = noveCislo();
      const zPohody = await vlastniFaktura({ supplier_number: jeji.cislo });
      await uloz(zPohody.id, await sCislem(zPohody.id, noveCislo().cislo));
      assert.deepEqual(await platiSe(zPohody.odmena), jeji);
      // Import přepsal číslo přiřazené faktury číslem POHODY a číslo od dodavatele neznal: ani jeho oprava se odměny netýká.
      const prepsana = noveCislo();
      const poImportu = await vlastniFaktura({ number: prepsana.cislo, supplier_number: '' });
      await sql`UPDATE accounting_invoices SET number = ${noveCislo().vs} WHERE id = ${poImportu.id}`;
      await uloz(poImportu.id, await sCislem(poImportu.id, noveCislo().cislo));
      assert.deepEqual(await platiSe(poImportu.odmena), prepsana);
    });

    test('faktura s DPH: do nákladů je celá, uložení detailu beze změny ji nechá být', async () => {
      const { id } = await vlastniFaktura({ amount: 661.16, vat_amount: 138.84, total_amount: 800, supplier_dic: 'CZ27082440' });
      const pred = await radek(id);
      await uloz(id, { number: pred.number, supplier: pred.supplier, supplier_ico: pred.supplier_ico, supplier_dic: pred.supplier_dic, issue_date: pred.issue_date, due_date: pred.due_date, vat_deductible: 'on' });
      const { crm_company_id: _, ...jine } = await zmeneno(id, pred);
      assert.deepEqual(jine, {});
    });

    test('nejde stornovat ani smazat, po jedné i hromadně, dokud u odměny je; jiný stav ano', async () => {
      const vlastni = await vlastniFaktura();
      const driv = await vyplacenoDriv('faktura');
      const uctenka = await vyplacenoDriv('uctenka');
      for (const { id } of [vlastni, driv, uctenka]) {
        const pred = await radek(id);
        assert.equal(kam(await stav(id, 'Storno')), await adresa(id, '?error=odmena-prirazena'));
        assert.equal(kam(await smaz(id)), await adresa(id, id === uctenka.id ? '?error=odmena-prirazena' : '?smazatError=odmena-prirazena'));
        assert.deepEqual(await zmeneno(id, pred), {});
        const html = await stranka(spravce, cesta(id));
        assert.ok(html.includes(`<div class="hlaska hlaska-info">${PRIRAZENY}</div>`));
        assert.ok(!html.includes('/smazat"') && !html.includes('value="Storno"'));
      }
      assert.equal(kam(await stav(driv.id, 'Nezaplacena')), await adresa(driv.id, ''));
      assert.equal(kam(await stav(uctenka.id, 'Zaúčtována')), await adresa(uctenka.id, ''));
      assert.deepEqual([(await radek(driv.id)).status, (await radek(uctenka.id)).status], ['Nezaplacena', 'Zaúčtována']);

      // Po odpojení v Odměnách je z něj zase obyčejný doklad.
      for (const { id, odmena } of [vlastni, driv, uctenka]) {
        assert.equal((await zrusitOdmenu(sql, { id: odmena, duvod: 'Špatný doklad', now: NOW })).ok, true);
        assert.equal(kam(await stav(id, 'Storno')), await adresa(id, ''));
        assert.equal((await radek(id)).status, 'Storno');
        assert.ok(!(await stranka(spravce, cesta(id))).includes('k odměně pletařky'));
        await smaz(id);
        assert.equal(await radek(id), undefined);
      }
    });

    test('účtenka z Už vyplaceno: částky a měna ne, zbytek ano, Storno ani přes úpravy', async () => {
      const { id } = await vyplacenoDriv('uctenka', { vendor_ico: '87654321', amount: 700, vat_amount: 147, total_amount: 847 });
      const pred = await radek(id);
      const beze = { number: pred.number, vendor: pred.vendor, vendor_ico: pred.vendor_ico, receipt_date: pred.receipt_date, payment_method: pred.payment_method, vat_deductible: 'on', category: 'Provoz' };
      for (const [pole, hodnota] of [['amount', '1'], ['vat_amount', '0'], ['total_amount', '846.99'], ['currency', 'USD'], ['status', 'Storno']]) {
        const telo = { ...beze, amount: '700', vat_amount: '147', total_amount: '847', currency: 'CZK', [pole]: hodnota };
        assert.equal(kam(await uloz(id, telo)), await adresa(id, '?error=odmena-prirazena&upravit=1'), pole);
        const json = await uloz(id, telo, { html: false });
        assert.deepEqual([json.status, await json.json()], [409, { error: PRIRAZENY }], pole);
      }
      assert.deepEqual(await zmeneno(id, pred), {});
      const res = await uloz(id, { ...beze, notes: 'Doplněno', status: 'Zaúčtována' });
      assert.equal(kam(res), await adresa(id, '?saved=1'));
      assert.deepEqual(await zmeneno(id, pred), { category: 'Provoz', notes: 'Doplněno', status: 'Zaúčtována' });
      // Datum je u ní povinné jako u každé.
      assert.equal(kam(await uloz(id, { ...beze, receipt_date: '' })), await adresa(id, '?error=datum&upravit=1'));
    });

    test('zrušená odměna přiřazený doklad nedrží, ani kdyby na něj dál ukazovala', async () => {
      for (const { id, odmena } of [await vlastniFaktura(), await vyplacenoDriv('uctenka')]) {
        await sql`UPDATE pletarky_odmeny SET stav = 'storno', zruseno_at = ${NOW} WHERE id = ${odmena}`;
        assert.equal(kam(await stav(id, 'Storno')), await adresa(id, ''));
        assert.equal((await radek(id)).status, 'Storno');
      }
    });

    test('přílohu vyměnit jde', async () => {
      for (const { id } of [await vlastniFaktura(), await vyplacenoDriv('uctenka')]) {
        const res = await nahraj(id, '%PDF-1.4 čitelnější sken');
        assert.equal(res.status, 200);
        const { attachment_path: soubor } = await radek(id);
        soubory.push(soubor);
        assert.ok(existsSync(path.join(MEDIA_DIR, soubor)));
      }
    });
  });

  // ── Hromadné mazání ───────────────────────────────────────────

  describe('hromadné mazání přijatých faktur', () => {
    const smazVybrane = async (ids) => {
      const res = await spravce.post(`${PRIJATE}/smazat-vybrane`, [...ids.map((id) => ['ids', id]), ['navrat', `${PRIJATE}?q=nic&uOdmeny=9`]]);
      return { kam: kam(res), text: (await (await spravce.get(kam(res))).text()).match(/role="alert">([^<]*)</)?.[1].replace(/&nbsp;/g, ' ') };
    };

    test('faktury u odměny přeskočí, ostatní smaže a řekne, co vadí', async () => {
      const [nase, vlastni, driv] = [await vyuctovani(), await vlastniFaktura(), await vyplacenoDriv('faktura')];
      const [obycejna, zaplacena] = [await od.faktura(), await od.faktura()];
      await od.zaplat({ invoice_id: zaplacena.id });

      assert.deepEqual(await smazVybrane([nase.id]), {
        kam: `${PRIJATE}?q=nic&nesmazano=1&uOdmeny=1`,
        text: 'Nesmazáno: 1 faktura. K odměně pletařky patří 1 faktura, víc najdete v Účetnictví → Odměny pletařkám.',
      });
      const vse = await smazVybrane([obycejna.id, nase.id, vlastni.id, driv.id, zaplacena.id]);
      assert.deepEqual(vse, {
        kam: `${PRIJATE}?q=nic&smazano=1&nesmazano=4&uOdmeny=3`,
        text: 'Nesmazáno: 4 faktury. Brání tomu spárovaná platba, nejdřív zrušte párování. K odměně pletařky patří 3 faktury, víc najdete v Účetnictví → Odměny pletařkám.',
      });
      assert.equal(await radek(obycejna.id), undefined);
      for (const { id } of [nase, vlastni, driv, zaplacena]) assert.ok(await radek(id));
      // Bez odměny je hláška stejná jako vždycky.
      assert.deepEqual(await smazVybrane([zaplacena.id]), {
        kam: `${PRIJATE}?q=nic&nesmazano=1`, text: 'Nesmazáno: 1 faktura. Brání tomu spárovaná platba, nejdřív zrušte párování.',
      });
    });

    test('zaplacené vyúčtování poradí Odměny, ne zrušit párování', async () => {
      const { id } = await vyuctovani();
      await od.zaplat({ invoice_id: id });
      assert.equal(kam(await smaz(id)), await adresa(id, '?smazatError=odmena'));
    });
  });

  // ── Google Disk, schránka faktur, projekty ────────────────────

  describe('soubory odjinud a projekty', () => {
    const klicDisku = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    const skutecnyFetch = globalThis.fetch;
    const zalozene = [];
    before(() => {
      const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'test@test.iam.gserviceaccount.com', private_key: privateKey });
    });
    after(async () => {
      if (klicDisku === undefined) delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON; else process.env.GOOGLE_SERVICE_ACCOUNT_JSON = klicDisku;
      await sql`DELETE FROM gdrive_soubory WHERE file_id LIKE ${`odm-${od.r}-%`}`;
      await sql`DELETE FROM email_doklady WHERE predmet = ${`Odměny ${od.r}`}`;
      await sql`DELETE FROM accounting_invoices WHERE id = ANY(${zalozene})`;
    });

    /** Soubor z Disku naoko: `vytezeno` = co se z něj přečetlo, podle toho se páruje. Vrací výsledek importu a soubory, které přibyly. */
    let kolikatyZDisku = 0;
    async function zDisku(id, vytezeno) {
      const pred = await naDisku();
      const soubor = `odm-${od.r}-${++kolikatyZDisku}`;
      globalThis.fetch = async (url) => {
        const u = new URL(url);
        if (u.host === 'oauth2.googleapis.com') return Response.json({ access_token: 'naoko', expires_in: 3600 });
        assert.equal(u.host, 'www.googleapis.com');
        return u.searchParams.get('alt') === 'media' ? new Response(Buffer.from(pdf(soubor))) : Response.json({ id: soubor, name: 'doklad.pdf', mimeType: 'application/pdf' });
      };
      try {
        const v = await importujSoubor(sql, null, soubor, { extract: async () => vytezeno, dodavatel: async () => null });
        return { ...v, soubor, pribylo: await pribylo(pred, pdf(soubor)) };
      } finally {
        globalThis.fetch = skutecnyFetch;
      }
    }
    /** Příloha e-mailu ve schránce invoice@ naoko. */
    async function zeSchranky(vytezeno, obsah) {
      const pred = await naDisku();
      const [r] = await sql`
        INSERT INTO email_doklady (uidvalidity, uid, cast_zpravy, predmet, nazev, mime, stav)
        VALUES (1, ${Math.floor(Math.random() * 1e9)}, '2', ${`Odměny ${od.r}`}, 'faktura.pdf', 'application/pdf', 'cekajici') RETURNING *`;
      const stavPrilohy = await zpracujPrilohu(sql, null, r, Buffer.from(pdf(obsah)), { extract: async () => ({ druh: 'faktura', ...vytezeno }), dodavatel: async () => null });
      const [po] = await sql`SELECT invoice_id, duvod FROM email_doklady WHERE id = ${r.id}`;
      return { stav: stavPrilohy, invoiceId: po.invoice_id, duvod: po.duvod, pribylo: await pribylo(pred, pdf(obsah)) };
    }
    /** Ostatní zkušební faktury mají stejné IČO, den i částku: tahle dostane den jen pro sebe, jinak by se našla jiná. */
    let kolikaty = 0;
    const vlastniDen = (id) => sql`UPDATE accounting_invoices SET issue_date = ${den(1000 + ++kolikaty)} WHERE id = ${id}`;
    const vytezeno = (f, navic = {}) => ({
      number: f.supplier_number, supplier: f.supplier, supplier_ico: f.supplier_ico, amount: f.amount, vat_amount: 0, total_amount: f.total_amount, currency: 'CZK', issue_date: f.issue_date, ...navic,
    });

    test('vyúčtování: soubor z Disku i ze schránky na něj jen odkáže, i když PDF ještě nemá', async () => {
      for (const sPdf of [true, false]) {
        const { id } = await vyuctovani();
        if (!sPdf) {
          soubory.push((await radek(id)).attachment_path);
          await sql`UPDATE accounting_invoices SET attachment_path = NULL, attachment_mime = NULL, attachment_size = NULL WHERE id = ${id}`;
        }
        await vlastniDen(id);
        const pred = await radek(id);
        // Kopie našeho dokladu podle čísla i jiný doklad téže pletařky za stejnou částku ve stejný den.
        for (const [poradi, data] of [vytezeno(pred), vytezeno(pred, { number: `JINE-${id}` })].entries()) {
          const disk = await zDisku(id, data);
          assert.deepEqual([disk.vysledek, disk.invoiceId, disk.pribylo], ['merged', id, []]);
          assert.equal((await sql`SELECT stav, invoice_id FROM gdrive_soubory WHERE file_id = ${disk.soubor}`)[0].invoice_id, id);
          const posta = await zeSchranky(data, `${id} ${poradi}`);
          assert.deepEqual(posta, { stav: 'v_systemu', invoiceId: id, duvod: '', pribylo: [] });
        }
        assert.deepEqual(await zmeneno(id, pred), {});
      }
    });

    test('přiřazené faktuře bez přílohy se soubor doplní jako každé jiné, částka zůstane', async () => {
      for (const odkud of ['disk', 'schranka']) {
        const { id } = await vlastniFaktura();
        await vlastniDen(id);
        const pred = await radek(id);
        const { pribylo: nove } = odkud === 'disk' ? await zDisku(id, vytezeno(pred)) : await zeSchranky(vytezeno(pred), `přiřazená ${id}`);
        soubory.push(...nove);
        assert.equal(nove.length, 1, odkud);
        const { gdrive_file_id: _, attachment_mime: __, attachment_size: ___, ...jine } = await zmeneno(id, pred);
        assert.deepEqual(jine, { attachment_path: nove[0] }, odkud);
      }
    });

    test('faktura plátkyně DPH: DUZP a DIČ, které se z dokladu přečetly, zůstanou i po přiřazení a jdou opravit', async () => {
      for (const odkud of ['disk', 'schranka']) {
        const ico = String(randomInt(1e7, 9e7));
        const x = await od.zakazka(shop, { profil: { ico, platce_dph: true }, udaje: { narozeni: null }, osloveni: smlouva({ pletarkaPlatceDph: true }) });
        const data = {
          number: `DPH-${ico}`, supplier: 'Drahomíra Smyšlená', supplier_ico: ico, supplier_dic: ` CZ${ico} `, amount: 800, vat_amount: 168, total_amount: 968,
          currency: 'CZK', issue_date: den(-1), taxable_date: den(-20),
        };
        const { invoiceId: id, pribylo: nove } = odkud === 'disk' ? await zDisku(null, data) : await zeSchranky(data, `plátkyně ${ico}`);
        soubory.push(...nove);
        const v = await priraditFakturu(sql, { osloveniId: x.o, invoiceId: id, now: NOW });
        assert.equal(v.ok, true, JSON.stringify(v));
        const pred = await radek(id);
        assert.deepEqual([pred.taxable_date, pred.supplier_dic, pred.vat_amount], [den(-20), `CZ${ico}`, 168], odkud);
        // Zamčené jsou jen částky a měna, údaje pro kontrolní hlášení opravit jde.
        const oprava = await sCislem(id, data.number, { due_date: '', notes: pred.notes, taxable_date: den(-19), supplier_dic: 'CZ99999999' });
        assert.equal(kam(await uloz(id, oprava)), await adresa(id, '?saved=1'), odkud);
        const { crm_company_id: _, ...jine } = await zmeneno(id, pred);
        assert.deepEqual(jine, { taxable_date: den(-19), supplier_dic: 'CZ99999999' }, odkud);
      }
    });

    test('kopie Dokladu o odměně z Disku ani ze schránky fakturu nezaloží, platného ani zrušeného', async () => {
      const { id, odmena } = await dokladOOdmene();
      const { cislo } = await od.odmena(odmena);
      const pred = await radek(id);
      const kopie = (number) => ({ number, supplier: pred.vendor, supplier_ico: null, amount: 800, vat_amount: 0, total_amount: 800, currency: 'CZK', issue_date: pred.receipt_date });
      const zapisy = [cislo, cislo.toLowerCase().replace('-', ' ')];
      const faktury = () => sql`SELECT id FROM accounting_invoices WHERE number = ANY(${zapisy})`;
      for (const platny of [true, false]) {
        if (!platny) assert.equal((await zrusitOdmenu(sql, { id: odmena, duvod: 'Špatná částka', now: NOW, posli: async () => ({ id: 'naoko' }) })).ok, true);
        for (const number of zapisy) {
          await assert.rejects(zDisku(id, kopie(number)), { message: `Doklad ${number} už v systému je: je to účtenka u odměny pletařky.` });
          assert.deepEqual(await zeSchranky(kopie(number), `${number} ${platny}`), {
            stav: 'v_systemu', invoiceId: null, duvod: `Doklad ${number} je v účtenkách u odměny pletařky.`, pribylo: [],
          });
        }
      }
      assert.deepEqual([...await faktury()], []);
      // Podobné číslo naším dokladem není.
      const jina = await zDisku(id, kopie(`${cislo}1`));
      zalozene.push(jina.invoiceId);
      soubory.push(...jina.pribylo);
      assert.equal(jina.vysledek, 'imported');
    });

    /** Připojí se doklad s číslem `prislo` k faktuře `id`, nebo se založí nový? Datum, částku i dodavatele má stejné. */
    async function pripojiSe(odkud, id, prislo) {
      const data = vytezeno(await radek(id), { number: prislo });
      const { invoiceId, pribylo: nove } = odkud === 'disk' ? await zDisku(id, data) : await zeSchranky(data, `${id} ${prislo}`);
      soubory.push(...nove);
      if (invoiceId === id) return true;
      zalozene.push(invoiceId);
      const nova = await radek(invoiceId);
      assert.deepEqual([nova.number, nova.total_amount, nova.status], [prislo, 800, 'Nezaplacena']);
      return false;
    }
    /** IČO, které nikdo jiný nemá, ať pletařky, nebo dodavatele, který pletařkou není. */
    async function noveIco(pletarka) {
      const ico = String(randomInt(1e7, 9e7));
      if (pletarka) await od.pletarka(shop, { profil: { ico } });
      return ico;
    }
    const fakturaZe = async (ico, sloupce) => {
      const { id } = await od.faktura({ supplier_ico: ico, supplier_number: '', ...sloupce });
      await vlastniDen(id);
      return id;
    };

    test('faktura pletařky s jiným číslem se založí, i když je ze stejného dne a na stejnou částku', async () => {
      for (const odkud of ['disk', 'schranka']) {
        const ico = await noveIco(true);
        const rucni = await fakturaZe(ico, { number: '2027-0801' });
        assert.equal(await pripojiSe(odkud, rucni, '2027-0802'), false, `${odkud}: ručně zapsaná`);
        const zPohody = await fakturaZe(ico, { number: '271100001', supplier_number: '2027-0811', pohoda_v_evidenci: true });
        assert.equal(await pripojiSe(odkud, zPohody, '2027-0812'), false, `${odkud}: z POHODY s číslem pletařky`);
        // Zrušené vyúčtování neplatí: její vlastní faktura za tutéž práci je nový doklad.
        const { id, odmena } = await vyuctovani();
        await vlastniDen(id);
        assert.equal((await zrusitOdmenu(sql, { id: odmena, duvod: 'Pošle vlastní fakturu', now: NOW, posli: async () => ({ id: 'naoko' }) })).ok, true);
        assert.equal(await pripojiSe(odkud, id, '2027-0821'), false, `${odkud}: zrušené vyúčtování`);
      }
    });

    test('stejné nebo neznámé číslo se u pletařky připojí jako dřív a u ostatních dodavatelů jakékoli', async () => {
      for (const odkud of ['disk', 'schranka']) {
        const [pletarky, obycejne] = [await noveIco(true), await noveIco(false)];
        for (const [popis, ico, sloupce, prislo] of [
          ['jinak zapsané číslo', pletarky, { number: '2027-0801' }, 'FV20270801'],
          ['jinak zapsané číslo od dodavatele', pletarky, { number: '271100002', supplier_number: '2027-0811', pohoda_v_evidenci: true }, '2027/0811'],
          ['v POHODĚ číslo pletařky není', pletarky, { number: '271100003', pohoda_v_evidenci: true }, '2027-0831'],
          ['doklad je bez čísla', pletarky, { number: '2027-0841' }, 'bez čísla'],
          ['faktura je bez čísla', pletarky, { number: 'bez čísla' }, '2027-0851'],
          ['obyčejný dodavatel', obycejne, { number: '2027-0801' }, '2027-0802'],
        ]) {
          assert.equal(await pripojiSe(odkud, await fakturaZe(ico, sloupce), prislo), true, `${odkud}: ${popis}`);
        }
      }
    });

    test('vyúčtování se nedá přiřadit k projektu a nenabízí se, obyčejná faktura ano', async () => {
      const [firma, projekt] = [`odmf${od.r}`, `odmp${od.r}`];
      await sql`INSERT INTO crm_companies (id, name) VALUES (${firma}, ${`Firma ${od.r}`})`;
      await sql`INSERT INTO projects (id, company_id, name) VALUES (${projekt}, ${firma}, ${`Projekt ${od.r}`})`;
      try {
        const [nase, vlastni, obycejna] = [(await vyuctovani()).id, (await vlastniFaktura()).id, (await od.faktura()).id];
        await sql`UPDATE accounting_invoices SET crm_company_id = ${firma} WHERE id = ANY(${[nase, vlastni, obycejna]})`;
        const html = await stranka(spravce, `/projekty/${projekt}?tab=fakturace`);
        assert.ok(!html.includes(`value="${nase}"`));
        for (const id of [vlastni, obycejna]) assert.ok(html.includes(`value="${id}"`));
        const pred = await radek(nase);
        await spravce.post(`/projekty/${projekt}/naklady/priradit`, { invoice_id: nase });
        await spravce.post(`/projekty/${projekt}/faktury/${nase}/priradit`);
        assert.deepEqual(await zmeneno(nase, pred), {});
        await spravce.post(`/projekty/${projekt}/naklady/priradit`, { invoice_id: vlastni });
        await spravce.post(`/projekty/${projekt}/faktury/${obycejna}/priradit`);
        assert.deepEqual([(await radek(vlastni)).project_id, (await radek(obycejna)).project_id], [projekt, projekt]);
      } finally {
        await sql`DELETE FROM projects WHERE id = ${projekt}`;
        await sql`DELETE FROM crm_companies WHERE id = ${firma}`;
      }
    });
  });

  // ── Doklad, který odměnou není ────────────────────────────────

  describe('obyčejný doklad', () => {
    test('účtenka: uložit jde všechno, stav jakýkoli, vyměnit přílohu i smazat', async () => {
      const { id } = await od.uctenka();
      const pred = await radek(id);
      assert.equal(kam(await uloz(id, { ...UCTENKA_JINAK, ...UCTENKA_SMI, status: 'Storno', pohoda_cleneni_dph: 'UN' })), await adresa(id, '?saved=1'));
      const { internal_number: _, ...jine } = await zmeneno(id, pred);
      const { vat_deductible: __, ...pole } = UCTENKA_JINAK;
      assert.deepEqual(jine, { ...pole, ...UCTENKA_SMI, amount: 1, vat_amount: 2, total_amount: 3, status: 'Storno' }, 'členění DPH se ukládá jen dokladu o odměně');
      assert.equal((await uloz(id, { vendor: 'Bez data' }, { html: false })).status, 400);
      await stav(id, 'cokoli');
      assert.equal((await radek(id)).status, 'cokoli');
      assert.equal((await nahraj(id)).status, 200);
      const { attachment_path: soubor } = await radek(id);
      assert.equal(kam(await smaz(id)), UCTENKY);
      assert.equal(await radek(id), undefined);
      assert.ok(!existsSync(path.join(MEDIA_DIR, soubor)), 'soubor zmizel s dokladem');
    });

    test('účtenka: nový soubor z úprav nahradí starý, bez nového zůstane, po chybě na disku nic nezbude', async () => {
      const { id } = await od.uctenka();
      const zaklad = { vendor: 'Obchod', receipt_date: den(-5), amount: '800', total_amount: '800' };
      await uloz(id, zaklad, { soubor: '%PDF-1.4 první' });
      const prvni = (await radek(id)).attachment_path;
      assert.ok(existsSync(path.join(MEDIA_DIR, prvni)));
      await uloz(id, zaklad, { soubor: '%PDF-1.4 druhý' });
      const druhy = (await radek(id)).attachment_path;
      soubory.push(druhy);
      assert.notEqual(druhy, prvni);
      assert.ok(!existsSync(path.join(MEDIA_DIR, prvni)) && existsSync(path.join(MEDIA_DIR, druhy)));
      assert.equal(kam(await uloz(id, { ...zaklad, vendor: 'Jiný obchod' })), await adresa(id, '?saved=1'));
      const po = await radek(id);
      assert.deepEqual([po.vendor, po.attachment_path], ['Jiný obchod', druhy]);
      assert.ok(existsSync(path.join(MEDIA_DIR, druhy)));
      const pred = await naDisku();
      assert.equal(kam(await uloz(id, { ...zaklad, receipt_date: '30. 2.' }, { soubor: pdf('třetí') })), await adresa(id, '?error=datum&upravit=1'));
      assert.deepEqual(await pribylo(pred, pdf('třetí')), []);
      assert.ok(existsSync(path.join(MEDIA_DIR, druhy)));
    });

    test('přijatá faktura: uložit jde všechno, stav, příloha i smazat', async () => {
      const { id } = await od.faktura();
      const pred = await radek(id);
      assert.equal(kam(await uloz(id, { ...FAKTURA_JINAK, ...FAKTURA_SMI })), await adresa(id, '?saved=1'));
      const { crm_company_id: _, internal_number: __, ...jine } = await zmeneno(id, pred);
      const { vat_deductible: ___, ...pole } = FAKTURA_JINAK;
      assert.deepEqual(jine, { ...pole, ...FAKTURA_SMI, amount: 1, vat_amount: 2, total_amount: 3 });
      assert.equal(kam(await stav(id, 'Storno')), await adresa(id, ''));
      assert.equal((await radek(id)).status, 'Storno');
      await stav(id, 'Zaplacena');
      const po = await radek(id);
      assert.deepEqual([po.status, Boolean(po.paid_date)], ['Zaplacena', true]);
      assert.equal((await nahraj(id)).status, 200);
      const { attachment_path: soubor } = await radek(id);
      await smaz(id);
      assert.equal(await radek(id), undefined);
      assert.ok(!existsSync(path.join(MEDIA_DIR, soubor)));
    });

    test('PDF účtenky bez práva na odměny jde; doklad, který neexistuje, nic nerozbije', async () => {
      const soubor = `test-odmena-${od.r}.pdf`;
      await writeFile(path.join(MEDIA_DIR, soubor), '%PDF-1.4 paragon');
      soubory.push(soubor);
      const { id } = await od.uctenka({ attachment_path: soubor, attachment_mime: 'application/pdf' });
      const res = await bezPrava.get(await adresa(id, '/soubor'));
      assert.deepEqual([res.status, await res.text()], [200, '%PDF-1.4 paragon']);
      assert.equal((await smaz(2147483600)).status, 302);
      assert.equal((await stav(2147483600, 'Storno')).status, 302);
      assert.equal((await stav('TEST-neexistuje', 'Storno')).status, 302);
      assert.equal((await smaz('TEST-neexistuje')).status, 404);
    });
  });

  // ── Souběhy ───────────────────────────────────────────────────

  describe('přiřazení a změna dokladu naráz', () => {
    /** Odpověď na požadavek poslaný, zatímco druhé spojení drží doklad. */
    const behemZapisu = async (zapis, pozadavek) => (await behem(sql, zapis, [pozadavek]))[0];
    const driv = (x, sloupec, id) => async (tx) => {
      const v = await uzVyplaceno(tx, { osloveniId: x.o, [sloupec]: id, castka: 800, kVyplate: 800, vyplacenoDne: den(-3), now: NOW });
      assert.equal(v.ok, true, JSON.stringify(v));
    };

    test('účtenka: úprava částky, storno ani smazání po přiřazení neprojdou', async () => {
      for (const [pozadavek, navrat] of [
        [(id) => uloz(id, { vendor: 'Obchod', receipt_date: den(-5), amount: '1', total_amount: '1' }), '?error=odmena-prirazena&upravit=1'],
        [(id) => stav(id, 'Storno'), '?error=odmena-prirazena'],
        [(id) => smaz(id), '?error=odmena-prirazena'],
      ]) {
        const [x, { id }] = [await od.zakazka(shop), await od.uctenka()];
        const pred = await radek(id);
        const res = await behemZapisu(driv(x, 'receiptId', id), () => pozadavek(id));
        assert.equal(kam(res), await adresa(id, navrat));
        assert.deepEqual(await zmeneno(id, pred), {});
        assert.equal((await od.odmeny(x)).length, 1);
      }
    });

    test('přijatá faktura: úprava částky, storno ani smazání po přiřazení neprojdou', async () => {
      for (const [pozadavek, navrat] of [
        [(id) => uloz(id, { number: 'F1', supplier: 'Drahomíra Smyšlená', supplier_ico: ICO, issue_date: den(-10), amount: '1', total_amount: '1' }), '?error=odmena-prirazena&upravit=1'],
        [(id) => stav(id, 'Storno'), '?error=odmena-prirazena'],
        [(id) => smaz(id), '?smazatError=odmena-prirazena'],
      ]) {
        const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
        const { id } = await od.faktura();
        const pred = await radek(id);
        const res = await behemZapisu(async (tx) => {
          const v = await priraditFakturu(tx, { osloveniId: x.o, invoiceId: id, now: NOW });
          assert.equal(v.ok, true, JSON.stringify(v));
        }, () => pozadavek(id));
        assert.equal(kam(res), await adresa(id, navrat));
        const { due_date: _, ...jine } = await zmeneno(id, pred);
        assert.deepEqual(Object.keys(jine).filter((k) => !['shop_id', 'amount', 'vat_amount'].includes(k)), [], 'jen co zapsalo přiřazení');
        assert.equal((await radek(id)).total_amount, 800);
      }
    });

    test('oprava čísla, která čekala na přiřazení faktury, dojde i do odměny', async () => {
      const [prvni, druhe] = [noveCislo(), noveCislo()];
      const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
      const { id } = await od.faktura({ number: prvni.cislo, supplier_number: '' });
      const telo = await sCislem(id, druhe.cislo, { amount: '800', vat_amount: '0', total_amount: '800', currency: 'CZK' });
      const res = await behemZapisu(async (tx) => {
        const v = await priraditFakturu(tx, { osloveniId: x.o, invoiceId: id, now: NOW });
        assert.deepEqual([v.ok, v.cislo], [true, prvni.cislo]);
      }, () => uloz(id, telo));
      assert.equal(kam(res), await adresa(id, '?saved=1'));
      const [{ id: odmena }] = await od.odmeny(x);
      assert.deepEqual([(await radek(id)).number, await platiSe(odmena)], [druhe.cislo, druhe]);
    });

    test('odpojení a storno: jakmile doklad u odměny není, jde to', async () => {
      const { id, odmena } = await vyplacenoDriv('uctenka');
      const res = await behemZapisu(async (tx) => {
        await tx`SELECT 1 FROM receipts WHERE id = ${id} FOR UPDATE`;
        assert.equal((await zrusitOdmenu(tx, { id: odmena, duvod: 'Špatný doklad', now: NOW })).ok, true);
      }, () => stav(id, 'Storno'));
      assert.equal(kam(res), await adresa(id, ''));
      assert.equal((await radek(id)).status, 'Storno');
    });
  });
});
