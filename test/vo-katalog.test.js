// Řádky vydané objednávky zboží z katalogu e-shopu (zadání 17. 12. 2026,
// src/katalog-vo.js, views/includes/radky-nakupu.ejs):
//
//  - čisté funkce: název varianty Dílny jako na dokladu webu, řádek mimo
//    katalog (nový ne, původní ano, i bez kódu);
//  - nad databází: katalog Dílny z variant, produktů a značek (bez ukázek
//    a balíčků, kód dodavatele, jinak SKU, kód jednou, řazení), Toneráčku
//    z produktů (bez akčních kupónů), e-shop bez katalogu;
//  - proti serveru: štítky objednávek u řádku místo „obj. #…“ v poznámce,
//    editor s výběrem z katalogu, GET …/katalog s ETagem a právy, uložení
//    řádku z katalogu, odmítnutí nového řádku mimo katalog beze změny
//    dokladu, původní řádek mimo katalog projde, objednávka bez katalogu
//    dál volným textem.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3993 \
//   SESSION_SECRET=<stejný jako server> node --test test/vo-katalog.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { katalogVo, maKatalogVo, nazevVariantyDilny, radekMimoKatalog } from '../src/katalog-vo.js';
import { zalozObjednavkuDodavateli } from '../src/nakupni-doklady.js';
import { closeAll } from '../src/db.js';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';

describe('katalog VO: čisté funkce', () => {
  test('název varianty Dílny jako nazevNaDoklad webu', () => {
    assert.equal(nazevVariantyDilny({ produkt: 'Diva', znacka: 'Vlna-Hep', varianta: 'Smetanová', cisloOdstinu: '376' }), 'Vlna-Hep Diva - Smetanová (č. 376)');
    assert.equal(nazevVariantyDilny({ produkt: 'Vlna-Hep Tulip', znacka: 'Vlna-Hep', varianta: '41195', cisloOdstinu: '41195' }), 'Vlna-Hep Tulip - 41195',
      'značka na začátku názvu se neopakuje, číslo shodné s názvem odstínu taky');
    assert.equal(nazevVariantyDilny({ produkt: 'Mouline', varianta: '' }), 'Mouline');
    assert.equal(nazevVariantyDilny({ varianta: '7817' }), '7817');
  });

  test('řádek mimo katalog: nový ne, původní (i bez kódu) ano, velikost písmen nevadí', () => {
    const katalog = { polozky: [{ kod: 'A1' }, { kod: 'b2' }] };
    const puvodni = [{ nazev: 'Starý', kod: 'OLD' }, { nazev: 'Ručně psaný', kod: '' }];
    assert.equal(radekMimoKatalog([{ nazev: 'x', kod: ' a1 ' }, { nazev: 'y', kod: 'B2' }, { nazev: 'z', kod: 'old' }, { nazev: 'Ručně psaný', kod: '' }], { katalog, puvodni }), null);
    assert.deepEqual(radekMimoKatalog([{ nazev: 'x', kod: 'A1' }, { nazev: 'Nový', kod: 'C3' }], { katalog, puvodni }), { nazev: 'Nový', kod: 'C3' });
    assert.deepEqual(radekMimoKatalog([{ nazev: 'Jiný bez kódu', kod: '' }], { katalog, puvodni }), { nazev: 'Jiný bez kódu', kod: '' });
  });
});

describe('katalog VO proti serveru a databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const VOZ = '/ucetnictvi/vydane-objednavky/zbozi';
  const u = {};
  const f = {};
  const uklid = { users: [], sids: [], vo: [] };
  let sql;
  let n = 0;
  const rec = () => `rec${r}${String(++n).padStart(6, '0')}`.slice(0, 17);

  async function uzivatel(klic, { zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`vk-${klic}-${r}@example.invalid`}, 'x', 'Vk', ${`${klic} ${r}`}, TRUE, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { id: x.id, cookie, req: pozadavky(cookie) };
  }

  const zaznam = (shop, tabulka, pole, id = rec()) =>
    sql`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole) VALUES (${shop}, ${id}, ${tabulka}, ${sql.json(pole)})`.then(() => id);

  async function objednavka(shop, cislo, polozky, { status = 'Přijata', minuty = 0 } = {}) {
    const id = `vk-${r}-${cislo}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, created_at)
              VALUES (${id}, ${shop}, ${cislo}, ${status}, 'Převodem', ${new Date(Date.UTC(2026, 11, 16, 10, minuty))})`;
    for (const p of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price)
                VALUES (${id}, ${p.sku}, ${p.supplier_code ?? ''}, ${p.sku}, ${p.quantity ?? 1}, 100)`;
    }
    return id;
  }

  async function vo(shopId, polozky, objednavky = []) {
    const d = await sql.begin((t) => zalozObjednavkuDodavateli(t, {
      nazev: `Dodávka ${r}`, datum: '2026-12-17', shopId, polozky, objednavky,
    }));
    uklid.vo.push(d.id);
    return d.id;
  }

  const radky = (id) => sql`SELECT nazev, kod, pocet, jednotka, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${id} ORDER BY poradi`;

  async function uloz(id, polozky, zmeny = {}) {
    const [d] = await sql`SELECT * FROM nakupni_doklady WHERE id = ${id}`;
    const telo = {
      nazev: d.nazev, datum: d.datum instanceof Date ? d.datum.toISOString().slice(0, 10) : String(d.datum).slice(0, 10),
      mena: d.mena, text: d.text, poznamka: d.poznamka, firma: d.crm_company_id ?? '', kontakt: '',
      system: d.shop_id ?? '', stav: d.stav, ...zmeny,
    };
    polozky.forEach((p, i) => { for (const [k, v] of Object.entries(p)) telo[`polozka_${i}_${k}`] = v; });
    return u.A.req.post(`${VOZ}/${id}`, telo);
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    const shop = async (k) => (await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`vk-${k}-${r}`}, ${`${k} ${r}`}, 'https://vk.example.invalid', TRUE) RETURNING id`)[0].id;
    f.dilna = await shop('dilna');
    f.toner = await shop('toner');
    f.bez = await shop('bez');

    await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu) VALUES (${f.dilna}, 'dilna'), (${f.toner}, 'toneracek')`;
    const znacka = await zaznam(f.dilna, 'znacky', { nazev: 'Vlna-Hep' });
    const diva = await zaznam(f.dilna, 'produkty', { nazev: 'Diva', znacka: [znacka] });
    const tulip = await zaznam(f.dilna, 'produkty', { nazev: 'Tulip', znacka: [znacka] });
    await zaznam(f.dilna, 'varianty', { sku: 'VH-TULIP41195', kodDodavatele: 'TULIP41195', nazev: '41195', cisloOdstinu: '41195', produkt: [tulip] });
    await zaznam(f.dilna, 'varianty', { sku: 'VH-DIVA376', kodDodavatele: 'DIVA376', nazev: 'Smetanová', cisloOdstinu: '376', produkt: [diva] });
    await zaznam(f.dilna, 'varianty', { sku: 'VH-DIVA001', nazev: 'Bílá', cisloOdstinu: '001', produkt: [diva] });
    await zaznam(f.dilna, 'varianty', { sku: 'VH-DIVA376B', kodDodavatele: 'diva376', nazev: 'Duplicitní kód', produkt: [diva] });
    await zaznam(f.dilna, 'varianty', { sku: 'VH-UKAZKA', kodDodavatele: 'UKAZKA', nazev: 'Ukázka', produkt: [diva], ukazka: true });
    await zaznam(f.dilna, 'balicky', { sku: 'DV-B0001', nazev: 'Balíček' });
    await zaznam(f.toner, 'produkty', { sku: 'T-1', supplierCode: 'TOP111', name: 'Toner  TN-2420', category: 'Tonery' });
    await zaznam(f.toner, 'produkty', { sku: 'T-2', name: 'Inkoust bez kódu TOP', category: 'Inkousty' });
    await zaznam(f.toner, 'produkty', { sku: 'K-1', supplierCode: 'KUP', name: 'Kupón', category: 'Akční kupóny' });

    f.o1 = await objednavka(f.dilna, `${r}01`, [{ sku: 'VH-DIVA376', supplier_code: 'DIVA376', quantity: 2 }, { sku: 'VH-TULIP41195', supplier_code: 'TULIP41195', quantity: 1 }], { minuty: 1 });
    f.o2 = await objednavka(f.dilna, `${r}02`, [{ sku: 'VH-DIVA376', supplier_code: 'DIVA376', quantity: 3 }], { minuty: 2 });
    f.o3 = await objednavka(f.dilna, `${r}03`, [{ sku: 'VH-DIVA376', supplier_code: 'DIVA376', quantity: 5 }], { status: 'Stornována', minuty: 3 });
    f.vo = await vo(f.dilna, [
      { nazev: 'Vlna-Hep Diva - Smetanová (č. 376)', kod: 'DIVA376', pocet: 5, jednotka: 'ks', poznamka: `balení po 5 ks · obj. #${r}01, #${r}02` },
      { nazev: 'Ručně psaný řádek', kod: 'RUCNE-1', pocet: 1, jednotka: 'ks', poznamka: 'z telefonu' },
    ], [f.o1, f.o2, f.o3]);
    f.voBez = await vo(f.bez, [{ nazev: 'Cokoli', kod: 'X', pocet: 1, jednotka: 'ks' }]);

    u.A = await uzivatel('A');
    u.Z = await uzivatel('Z', { zakazat: ['ucetnictvi.vydane-objednavky-zbozi'] });
  });

  after(async () => {
    if (!sql) return;
    const shopy = [f.dilna, f.toner, f.bez].filter(Boolean);
    await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${uklid.vo}::text[])`;
    await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${shopy}::int[])`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopy}::int[])`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
    await closeAll();
  });

  test('katalog z databáze: Dílna z variant, Toneráček z produktů, e-shop bez katalogu', async () => {
    const d = await katalogVo(sql, f.dilna);
    assert.deepEqual(d.polozky, [
      { kod: 'VH-DIVA001', nazev: 'Vlna-Hep Diva - Bílá (č. 001)', sku: '' },
      { kod: 'DIVA376', nazev: 'Vlna-Hep Diva - Smetanová (č. 376)', sku: 'VH-DIVA376' },
      { kod: 'TULIP41195', nazev: 'Vlna-Hep Tulip - 41195', sku: 'VH-TULIP41195' },
    ], 'bez ukázky, balíčku a druhého DIVA376, bez kódu dodavatele podle SKU, podle názvu');
    assert.equal(d.verze, 1);
    assert.deepEqual((await katalogVo(sql, f.toner)).polozky, [
      { kod: 'T-2', nazev: 'Inkoust bez kódu TOP', sku: '' },
      { kod: 'TOP111', nazev: 'Toner TN-2420', sku: 'T-1' },
    ], 'kupón ne, mezery v názvu sloučené');
    assert.equal(await katalogVo(sql, f.bez), null);
    assert.equal(await katalogVo(sql, null), null);
    assert.equal(await maKatalogVo(sql, f.dilna), true);
    assert.equal(await maKatalogVo(sql, f.bez), false);
  });

  test('detail: štítky objednávek u řádku místo „obj. #…“, stornovaná bez štítku', async () => {
    const html = await (await u.A.req.get(await verejna(sql, `${VOZ}/${f.vo}`))).text();
    const radek = html.slice(html.indexOf('Vlna-Hep Diva - Smetanová (č. 376)'), html.indexOf('Ručně psaný řádek'));
    assert.match(radek, /balení po 5 ks<\/div>/, 'poznámka bez čísel objednávek');
    assert.ok(!radek.includes('obj. #'));
    const o1 = await verejna(sql, `/ucetnictvi/objednavky/${f.o1}`);
    assert.ok(radek.includes(`<a class="badge badge-neutral" href="${o1}" title="Přijatá objednávka #${r}01">#${r}01</a>`), 'štítek s odkazem na veřejnou adresu');
    assert.ok(radek.includes(`>#${r}02</a>`));
    assert.ok(!radek.includes(`#${r}03`), 'stornovaná se nepočítá');
  });

  test('editor: výběr z katalogu, skrytá pole řádku, kód dodavatele a data pro štítky', async () => {
    const html = await (await u.A.req.get(await verejna(sql, `${VOZ}/${f.vo}?upravit=1`))).text();
    assert.ok(html.includes('data-katalog-vo'));
    assert.equal(html.match(/data-katalog-vyber aria-label="Řádek \d+: položka z katalogu"/g).length, 5, 'dva řádky a tři prázdné');
    assert.match(html, /<option value="=" selected>Vlna-Hep Diva - Smetanová \(č\. 376\) · DIVA376<\/option>/);
    assert.match(html, /<input type="text" hidden form="formNakup" name="polozka_0_nazev" value="Vlna-Hep Diva - Smetanová \(č\. 376\)"/);
    assert.match(html, /<input type="text" hidden form="formNakup" name="polozka_1_kod" value="RUCNE-1"/);
    assert.match(html, /<td class="mono pop-kod-text" data-kod-text>DIVA376<\/td>/);
    assert.match(html, /name="polozka_0_poznamka" value="balení po 5 ks"/, 'v poznámce editoru čísla objednávek nejsou');
    assert.ok(html.includes('<th>Položka a poznámka</th><th style="white-space:normal;">Kód dodavatele</th>'));
    const data = JSON.parse(html.match(/data-podle-kodu="([^"]*)"/)[1].replace(/&#34;/g, '"'));
    assert.deepEqual(data.DIVA376, { kusu: 5, objednavky: [`${r}01`, `${r}02`] });
    assert.deepEqual(data['VH-TULIP41195'], { kusu: 1, objednavky: [`${r}01`] }, 'i SKU položky, kterou VO zatím nemá');
    // upravy.js hledá obal přes form.closest('[data-rezim]'): bez něj se po chybě
    // uložení rozepsané řádky neobnoví a kontrola před Uložit neproběhne.
    assert.match(html, /<div class="detail" data-rezim="upravy">\s*<form [^>]*id="formNakup"/, 'formulář uvnitř obalu s data-rezim');

    const bez = await (await u.A.req.get(await verejna(sql, `${VOZ}/${f.voBez}?upravit=1`))).text();
    assert.ok(!bez.includes('data-katalog-vo'), 'e-shop bez katalogu: volný text');
    assert.match(bez, /<input type="text" class="form-control" form="formNakup" name="polozka_0_nazev" value="Cokoli"/);
  });

  test('GET …/katalog: položky, ETag a 304, bez práva 403, bez katalogu 404', async () => {
    const adresa = await verejna(sql, `${VOZ}/${f.vo}/katalog`);
    assert.ok(adresa.startsWith(`${VOZ}/`) && !adresa.includes(f.vo), 'veřejná adresa');
    const res = await u.A.req.get(adresa);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { polozky: [
      ['VH-DIVA001', 'Vlna-Hep Diva - Bílá (č. 001)'],
      ['DIVA376', 'Vlna-Hep Diva - Smetanová (č. 376)', 'VH-DIVA376'],
      ['TULIP41195', 'Vlna-Hep Tulip - 41195', 'VH-TULIP41195'],
    ] });
    const etag = res.headers.get('etag');
    assert.equal(etag, `"s${f.dilna}-1-vo"`);
    assert.equal(res.headers.get('cache-control'), 'private, no-cache');
    const znovu = await fetch(BASE + adresa, { headers: { cookie: u.A.cookie, 'if-none-match': etag }, redirect: 'manual' });
    assert.equal(znovu.status, 304);
    assert.equal((await u.Z.req.get(adresa)).status, 403);
    assert.equal((await u.A.req.get(await verejna(sql, `${VOZ}/${f.voBez}/katalog`))).status, 404);
  });

  test('uložení: řádek z katalogu ano, nový mimo katalog ne a doklad se nezmění, původní mimo katalog zůstane', async () => {
    const puvodni = (await radky(f.vo)).map((x) => ({ nazev: x.nazev, kod: x.kod, pocet: x.pocet, jednotka: x.jednotka, poznamka: x.poznamka }));
    const spatne = await uloz(f.vo, [...puvodni, { nazev: 'Vymyšlené', kod: 'NENI-V-KATALOGU', pocet: '1', jednotka: 'ks' }], { nazev: `Změněno ${r}` });
    assert.equal(spatne.headers.get('location'), await verejna(sql, `${VOZ}/${f.vo}?error=mimoKatalog&upravit=1`));
    assert.equal((await sql`SELECT nazev FROM nakupni_doklady WHERE id = ${f.vo}`)[0].nazev, `Dodávka ${r}`, 'hlavička se neuložila');
    assert.equal((await radky(f.vo)).length, 2);
    const chyba = await (await u.A.req.get(spatne.headers.get('location'))).text();
    assert.ok(chyba.includes('Novou položku vyberte z katalogu e-shopu'));

    const ok = await uloz(f.vo, [...puvodni, { nazev: 'Vlna-Hep Tulip - 41195', kod: 'TULIP41195', pocet: '2', jednotka: 'ks', poznamka: '' }]);
    assert.equal(ok.headers.get('location'), await verejna(sql, `${VOZ}/${f.vo}?saved=1`));
    assert.deepEqual((await radky(f.vo)).map((x) => [x.kod, x.pocet]), [['DIVA376', '5.000'], ['RUCNE-1', '1.000'], ['TULIP41195', '2.000']],
      'ručně psaný řádek mimo katalog zůstal');
    const html = await (await u.A.req.get(await verejna(sql, `${VOZ}/${f.vo}`))).text();
    const tulip = html.slice(html.indexOf('Vlna-Hep Tulip - 41195'));
    assert.ok(tulip.slice(0, 600).includes(`>#${r}01</`), 'nový řádek má štítek objednávky z vazby');

    // Objednávka bez katalogu: volný text dál.
    const bez = await uloz(f.voBez, [{ nazev: 'Jiná věc', kod: 'Y', pocet: '1', jednotka: 'ks' }]);
    assert.equal(bez.headers.get('location'), await verejna(sql, `${VOZ}/${f.voBez}?saved=1`));
    assert.deepEqual((await radky(f.voBez)).map((x) => x.kod), ['Y']);
  });
});
