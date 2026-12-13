// Obchod → Katalog (src/routes/obchod-katalog.js, src/katalog.js): pomocné
// funkce bez databáze, pak proti serveru práva, založení katalogu a produktu,
// karta produktu (parametry, obsah, cena s historií), kontrolní seznam
// a zveřejnění, zamčení SKU a adresy, skrytí, smazání konceptu, kolekce,
// problémy katalogu a zvýšení verze katalogu u každého zápisu.
//
// Postavy: A správce s právem obchod.katalog, B správce bez něj (defaultDeny),
// C člen týmu s právem (nesmí zakládat katalog e-shopu).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/obchod-katalog.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import {
  navrhSku, navrhSlug, predponaSku, volnaVarianta, cenaZFormulare, kontrolniSeznam, stavProduktu, katalogProApi,
} from '../src/katalog.js';
import { formularProduktu, formularKolekce } from '../src/routes/obchod-katalog.js';

const K = '/obchod/katalog';

describe('pomocné funkce katalogu', () => {
  test('návrh SKU a adresy z názvu', () => {
    assert.equal(predponaSku('osami'), 'OS');
    assert.equal(predponaSku('-'), 'KT', 'slug bez dvou znaků dá náhradní předponu');
    assert.equal(navrhSku('OS', 'Sada Aka'), 'OS-AKA', 'obecné „Sada“ se vynechá');
    assert.equal(navrhSku('OS', 'Sada'), 'OS-SADA', 'když nic jiného nezbude, zůstane');
    assert.equal(navrhSku('OS', 'Mokume – trojice, 3 nože'), 'OS-MOKUME-TROJICE-3-NOZE');
    assert.equal(navrhSlug('Sada Aka – Řez & Ocel'), 'sada-aka-rez-ocel');
    assert.ok(navrhSku('OS', 'a'.repeat(100)).length <= 40);
    assert.ok(navrhSlug('slovo '.repeat(40)).length <= 80);
    assert.equal(navrhSlug('—'), '', 'z interpunkce nic nevznikne, routa použije „produkt“');
  });

  test('první volná varianta', () => {
    assert.equal(volnaVarianta('os-aka', new Set(), 80), 'os-aka');
    assert.equal(volnaVarianta('os-aka', new Set(['os-aka', 'os-aka-2']), 80), 'os-aka-3');
    assert.equal(volnaVarianta('ABCDE', new Set(['ABCDE']), 6), 'ABCD-2', 'přípona se vejde do délky');
  });

  test('cena z formuláře: celé koruny, mezery, ,00 a Kč projdou', () => {
    assert.deepEqual(cenaZFormulare('12 990'), { cena: 12990 });
    assert.deepEqual(cenaZFormulare('12 990,00 Kč'), { cena: 12990 });
    assert.deepEqual(cenaZFormulare('990,-'), { cena: 990 });
    assert.deepEqual(cenaZFormulare(''), { cena: null });
    for (const spatne of ['12,50', 'abc', '0', '-5', '10000001', '1e3']) {
      assert.deepEqual(cenaZFormulare(spatne), { chyba: 'cena' }, spatne);
    }
  });

  test('kontrolní seznam před zveřejněním', () => {
    const splneno = (s) => Object.fromEntries(s.map((b) => [b.klic, b.splneno]));
    assert.deepEqual(splneno(kontrolniSeznam({ cena: null })), { cena: false, fotka: false, popisky: false, kolekce: true });
    assert.deepEqual(splneno(kontrolniSeznam({
      cena: 990, fotky: [{ popisek: 'Sada' }, { popisek: ' ' }], kolekce: { nazev: 'Nature', zverejneno: false },
    })), { cena: true, fotka: true, popisky: false, kolekce: false });
    const ostry = kontrolniSeznam({ cena: 990, fotky: [{ popisek: 'x' }], rezimSkladu: 'ostry', maVazbu: false });
    assert.equal(splneno(ostry).sklad, false, 'v ostrém skladu musí mít produkt vazbu na kartu');
    assert.equal(splneno(kontrolniSeznam({ cena: 990, rezimSkladu: 'soubeh' })).sklad, undefined, 'v souběhu se vazba nevyžaduje');
  });

  test('stav produktu', () => {
    assert.equal(stavProduktu({ zverejneno: true }), 'zverejneno');
    assert.equal(stavProduktu({ zverejneno: false, poprve_zverejneno_at: new Date() }), 'skryto');
    assert.equal(stavProduktu({ zverejneno: false, poprve_zverejneno_at: null }), 'koncept');
  });

  test('formulář produktu: parametry bez hodnoty zmizí, obsah se kontroluje', () => {
    const f = formularProduktu({
      nazev: ' Sada Aka ', cena: '12 990', poradi: '', kolekce: '',
      parametr_0_nazev: 'Čepel', parametr_0_hodnota: 'damašek',
      parametr_1_nazev: 'Rukojeť', parametr_1_hodnota: '',
      parametr_2_nazev: '', parametr_2_hodnota: '',
      obsah_0_nazev: 'Gyuto', obsah_0_delka: '21', obsah_0_pocet: '',
      obsah_1_nazev: 'Petty', obsah_1_delka: '13,5', obsah_1_pocet: '2',
      obsah_2_nazev: '', obsah_2_delka: '', obsah_2_pocet: '',
    });
    assert.equal(f.nazev, 'Sada Aka');
    assert.equal(f.cena, 12990);
    assert.equal(f.sku, undefined, 'bez pole SKU zůstává beze změny');
    assert.deepEqual(f.parametry, [{ nazev: 'Čepel', hodnota: 'damašek' }]);
    assert.deepEqual(f.obsah, [{ nazev: 'Gyuto', delka_cm: '21', pocet: 1 }, { nazev: 'Petty', delka_cm: '13.5', pocet: 2 }]);
    assert.deepEqual(formularProduktu({ nazev: 'X', obsah_0_nazev: '', obsah_0_delka: '21' }), { chyba: 'obsah' });
    assert.deepEqual(formularProduktu({ nazev: 'X', obsah_0_nazev: 'Gyuto', obsah_0_delka: '21,55' }), { chyba: 'obsah' });
    assert.deepEqual(formularProduktu({ nazev: 'X', parametr_0_nazev: '', parametr_0_hodnota: 'bez názvu' }), { chyba: 'parametr' });
    assert.deepEqual(formularProduktu({ nazev: 'X', sku: 'DOPRAVA' }), { chyba: 'sku' }, 'vyhrazený kód');
    assert.deepEqual(formularProduktu({ nazev: 'X', slug: 'Sada Aka' }), { chyba: 'slug' });
    assert.deepEqual(formularProduktu({ nazev: 'X', parametr_100_nazev: 'a', parametr_100_hodnota: 'b' }), { chyba: 'radku' });
    assert.deepEqual(formularProduktu({ nazev: '   ' }), { chyba: 'nazev' });
  });

  test('formulář kolekce: adresa z názvu', () => {
    assert.deepEqual(formularKolekce({ nazev: 'Nature', poradi: '10', zverejneno: '1' }),
      { nazev: 'Nature', slug: 'nature', popis: '', poradi: 10, zverejneno: true });
    assert.equal(formularKolekce({ nazev: 'Iconic' }).zverejneno, false, 'nezaškrtnuté = skrytá');
    assert.deepEqual(formularKolekce({ nazev: 'X', slug: 'a b' }), { chyba: 'slug' });
  });
});

describe('Obchod → Katalog proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [], karty: [] };
  const u = {};
  const f = {};
  let sql;

  const produkt = async (id) => (await sql`SELECT * FROM katalog_produkty WHERE id = ${id}`)[0];
  const verze = async (shopId = f.shop) => Number((await sql`SELECT verze FROM shop_katalog WHERE shop_id = ${shopId}`)[0]?.verze);
  const udalosti = async (id) => (await sql`SELECT druh, text FROM katalog_udalosti WHERE produkt_id = ${id} ORDER BY id`);
  /** Číselné id produktu z přesměrování na kartu (adresa nese veřejné ID, migrace 081). */
  const idZ = async (res) => {
    const verejne = /\/obchod\/katalog\/([0-9a-f]{32})/.exec(res.headers.get('location') || '')?.[1];
    return verejne ? (await sql`SELECT id FROM katalog_produkty WHERE public_id = ${verejne}`)[0]?.id : undefined;
  };
  /** Karta produktu podle veřejného ID s dotazem, jak ji vrací přesměrování. */
  const karta = async (id, dotaz = '') => `${K}/${(await produkt(id)).public_id}${dotaz}`;
  const misto = (res) => res.headers.get('location');

  async function uzivatel(klic, { admin = false, povolit = [], zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`ok-${klic}-${r}@example.invalid`}, 'x', 'Ok', ${`${klic} ${r}`}, ${admin}, TRUE)
      RETURNING id`;
    uklid.users.push(x.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, req: pozadavky(cookie) };
  }

  /** Celý formulář karty jako z prohlížeče: uložené hodnoty, přepsané změnami. */
  async function uloz(id, zmeny = {}, kdo = u.A) {
    const p = await produkt(id);
    const telo = {
      nazev: p.nazev, nazev_na_doklad: p.nazev_na_doklad, kratky_popis: p.kratky_popis, popis: p.popis,
      cena: p.cena ?? '', kolekce: p.kolekce_id ?? '', poradi: String(p.poradi),
      ...(p.poprve_zverejneno_at ? {} : { sku: p.sku, slug: p.slug }),
      ...zmeny,
    };
    return kdo.req.post(`${K}/${id}`, telo);
  }

  async function fotka(produktId, popisek) {
    const hex = crypto.randomBytes(16).toString('hex');
    await sql`
      INSERT INTO katalog_fotky (produkt_id, popisek, zdroj_sha256, master, sirka, vyska)
      VALUES (${produktId}, ${popisek}, ${crypto.randomBytes(32).toString('hex')}, ${hex + '.jpg'}, 2400, 1600)`;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    u.A = await uzivatel('A', { admin: true, povolit: ['obchod.katalog'] });
    u.B = await uzivatel('B', { admin: true });
    u.C = await uzivatel('C', { povolit: ['obchod.katalog'] });
    const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`osami-${r}`}, ${`Osami ${r}`}, 'https://osami.example.invalid', TRUE) RETURNING id`;
    const [s2] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`jiny-${r}`}, ${`Jiný ${r}`}, 'https://jiny.example.invalid', TRUE) RETURNING id`;
    uklid.shops.push(s.id, s2.id);
    f.shop = s.id; f.slug = `osami-${r}`; f.shop2 = s2.id;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM obchod_problemy WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${uklid.karty})`;
    await sql`DELETE FROM shop_katalog WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('práva: bez obchod.katalog 403 i správce, i u neexistujícího produktu; /obchod vede na Přehled', async () => {
    for (const cesta of [K, `${K}/kolekce`, `${K}/999999999`, `${K}/abc`]) {
      assert.equal((await u.B.req.get(cesta)).status, 403, cesta);
    }
    assert.equal((await u.B.req.post(`${K}/vytvorit`, { eshop: String(f.shop), nazev: 'X' })).status, 403);
    assert.equal((await u.B.req.post(`${K}/zalozit`, { eshop: String(f.shop) })).status, 403);
    const obchod = await u.A.req.get('/obchod');
    assert.equal(obchod.status, 302);
    assert.equal(misto(obchod), '/obchod/prehled', 'první stránka Obchodu je Přehled (src/prehledy-sekci.js)');
    const prazdny = await u.A.req.get(K);
    assert.equal(prazdny.status, 200);
  });

  test('založení katalogu: jen správce, Toneráček ne, vznikne vypnutý', async () => {
    assert.equal((await u.C.req.post(`${K}/zalozit`, { eshop: String(f.shop) })).status, 403, 'člen týmu katalog nezaloží');
    const [ton] = await sql`SELECT id FROM shops WHERE slug = 'toneracek'`;
    if (ton) {
      assert.equal(misto(await u.A.req.post(`${K}/zalozit`, { eshop: String(ton.id) })), `${K}?error=toneracek`);
      assert.equal((await sql`SELECT 1 FROM shop_katalog WHERE shop_id = ${ton.id}`).length, 0, 'Toneráček katalog nedostal');
    }
    assert.equal(misto(await u.A.req.post(`${K}/zalozit`, { eshop: '999999999' })), `${K}?error=eshop`);

    // Formulář nabízí e-shop bez katalogu, Toneráček ne.
    const html = await (await u.A.req.get(K)).text();
    assert.ok(html.includes(`Osami ${r}`), 'e-shop bez katalogu je v nabídce');
    if (ton) assert.ok(!html.includes(`<option value="${ton.id}">`), 'Toneráček v nabídce není');

    const res = await u.A.req.post(`${K}/zalozit`, { eshop: String(f.shop) });
    assert.equal(misto(res), `${K}?eshop=${f.slug}&saved=katalog`);
    const [k] = await sql`SELECT * FROM shop_katalog WHERE shop_id = ${f.shop}`;
    assert.equal(k.aktivni, false);
    assert.equal(k.prodej_zastaven, false);
    assert.equal(Number(k.verze), 1);
    // Podruhé nic nezmění.
    await u.A.req.post(`${K}/zalozit`, { eshop: String(f.shop) });
    assert.equal((await sql`SELECT count(*)::int AS n FROM katalog_udalosti WHERE shop_id = ${f.shop} AND druh = 'nastaveni'`)[0].n, 1);
    await u.A.req.post(`${K}/zalozit`, { eshop: String(f.shop2) });
  });

  test('kolekce: založení s adresou z názvu, obsazená adresa, úprava', async () => {
    const v0 = await verze();
    let res = await u.A.req.post(`${K}/kolekce`, { eshop: String(f.shop), nazev: 'Nature', poradi: '10', zverejneno: '1' });
    assert.equal(misto(res), `${K}/kolekce?eshop=${f.slug}&saved=kolekceZalozena`);
    res = await u.A.req.post(`${K}/kolekce`, { eshop: String(f.shop), nazev: 'Iconic', poradi: '30' });
    res = await u.A.req.post(`${K}/kolekce`, { eshop: String(f.shop), nazev: 'Jiná Nature', slug: 'nature' });
    assert.equal(misto(res), `${K}/kolekce?eshop=${f.slug}&error=slugKolekce`);
    const kolekce = await sql`SELECT id, slug, zverejneno FROM katalog_kolekce WHERE shop_id = ${f.shop} ORDER BY poradi`;
    assert.deepEqual(kolekce.map((k) => [k.slug, k.zverejneno]), [['nature', true], ['iconic', false]]);
    f.nature = kolekce[0].id; f.iconic = kolekce[1].id;
    assert.equal(await verze(), v0 + 2, 'každé založení zvýší verzi, odmítnuté ne');

    const [jina] = await sql`INSERT INTO katalog_kolekce (shop_id, slug, nazev) VALUES (${f.shop2}, 'cizi', 'Cizí') RETURNING id`;
    f.ciziKolekce = jina.id;

    // Úprava kolekce má v adrese veřejné ID; staré číselné ještě funguje.
    const [{ public_id: iconic }] = await sql`SELECT public_id FROM katalog_kolekce WHERE id = ${f.iconic}`;
    const html = await (await u.A.req.get(`${K}/kolekce?eshop=${f.slug}&upravit=${iconic}`)).text();
    assert.ok(html.includes(`id="formKolekce${f.iconic}"`), 'řádek Iconic je otevřený k úpravě');
    assert.ok(html.includes(`action="${K}/kolekce/${iconic}"`), 'formulář míří na veřejné ID');
    assert.ok((await (await u.A.req.get(`${K}/kolekce?eshop=${f.slug}&upravit=${f.iconic}`)).text()).includes(`id="formKolekce${f.iconic}"`), 'staré číselné upravit=');
    res = await u.A.req.post(`${K}/kolekce/${iconic}`, { nazev: 'Iconic', slug: 'iconic', poradi: '20', popis: 'Ikony', zverejneno: '1' });
    assert.equal(misto(res), `${K}/kolekce?eshop=${f.slug}&saved=kolekce`);
    const [ic] = await sql`SELECT poradi, popis, zverejneno FROM katalog_kolekce WHERE id = ${f.iconic}`;
    assert.deepEqual([ic.poradi, ic.popis, ic.zverejneno], [20, 'Ikony', true]);
  });

  test('nový produkt: SKU a adresa z názvu, druhý stejný dostane příponu, cena do historie', async () => {
    const v0 = await verze();
    const res = await u.C.req.post(`${K}/vytvorit`, { eshop: String(f.shop), nazev: ' Sada Aka ', kolekce: String(f.nature), cena: '12 990' });
    assert.equal(res.status, 302);
    assert.match(misto(res), /^\/obchod\/katalog\/[0-9a-f]{32}\?upravit=1&saved=zalozen$/);
    f.aka = await idZ(res);
    const p = await produkt(f.aka);
    assert.deepEqual([p.sku, p.slug, p.nazev, p.cena, p.kolekce_id, p.zverejneno], ['OS-AKA', 'sada-aka', 'Sada Aka', 12990, f.nature, false]);
    assert.equal(p.created_by, u.C.id);
    assert.deepEqual((await sql`SELECT cena FROM katalog_ceny WHERE produkt_id = ${f.aka}`).map((c) => c.cena), [12990]);
    assert.deepEqual((await udalosti(f.aka)).map((e) => e.druh), ['zalozen']);
    assert.equal(await verze(), v0 + 1);

    const druhy = await u.A.req.post(`${K}/vytvorit`, { eshop: String(f.shop), nazev: 'Sada Aka' });
    f.aka2 = await idZ(druhy);
    const p2 = await produkt(f.aka2);
    assert.deepEqual([p2.sku, p2.slug, p2.cena], ['OS-AKA-2', 'sada-aka-2', null]);
    assert.ok(p2.poradi > p.poradi, 'nový produkt jde na konec');

    const chyba = async (telo) => misto(await u.A.req.post(`${K}/vytvorit`, { eshop: String(f.shop), nazev: 'X', ...telo }));
    assert.equal(await chyba({ nazev: '  ' }), `${K}?eshop=${f.slug}&error=nazev`);
    assert.equal(await chyba({ cena: '12,50' }), `${K}?eshop=${f.slug}&error=cena`);
    assert.equal(await chyba({ kolekce: String(f.ciziKolekce) }), `${K}?eshop=${f.slug}&error=kolekce`);
    assert.equal(misto(await u.A.req.post(`${K}/vytvorit`, { eshop: '999999999', nazev: 'X' })), `${K}?error=eshop`);

    const html = await (await u.A.req.get(await karta(f.aka, '?upravit=1&saved=zalozen'))).text();
    assert.ok(html.includes('data-rezim="upravy"'), 'karta se otevře v úpravách');
    assert.ok(html.includes('name="cast" value="zaklad"'), 'na záložce Základ');
    const parametryHtml = await (await u.A.req.get(await karta(f.aka, '?tab=parametry&upravit=1'))).text();
    assert.ok(parametryHtml.includes('name="parametr_0_nazev" value="Čepel"'), 'nový produkt má předvyplněné názvy parametrů');
  });

  test('uložení karty: parametry a obsah v pořadí, změna ceny, události, verze', async () => {
    const v0 = await verze();
    const res = await uloz(f.aka, {
      kratky_popis: 'Pět nožů z damaškové oceli', popis: 'První odstavec.\r\n\r\nDruhý.', cena: '13 490',
      parametr_0_nazev: 'Čepel', parametr_0_hodnota: 'damašek VG-10',
      parametr_1_nazev: 'Rukojeť', parametr_1_hodnota: '',
      parametr_2_nazev: 'Tvrdost HRC', parametr_2_hodnota: '60 ± 1',
      obsah_0_nazev: 'Gyuto', obsah_0_delka: '21', obsah_0_pocet: '1',
      obsah_1_nazev: 'Petty', obsah_1_delka: '13,5', obsah_1_pocet: '',
      obsah_2_nazev: '', obsah_2_delka: '', obsah_2_pocet: '',
    });
    assert.equal(misto(res), await karta(f.aka, '?saved=1'));
    const p = await produkt(f.aka);
    assert.equal(p.popis, 'První odstavec.\n\nDruhý.');
    assert.equal(p.cena, 13490);
    assert.deepEqual((await sql`SELECT nazev, hodnota FROM katalog_parametry WHERE produkt_id = ${f.aka} ORDER BY poradi`).map((x) => [x.nazev, x.hodnota]),
      [['Čepel', 'damašek VG-10'], ['Tvrdost HRC', '60 ± 1']]);
    assert.deepEqual((await sql`SELECT nazev, delka_cm, pocet FROM katalog_obsah WHERE produkt_id = ${f.aka} ORDER BY poradi`).map((x) => [x.nazev, Number(x.delka_cm), x.pocet]),
      [['Gyuto', 21, 1], ['Petty', 13.5, 1]]);
    assert.deepEqual((await sql`SELECT cena FROM katalog_ceny WHERE produkt_id = ${f.aka} ORDER BY id`).map((c) => c.cena), [12990, 13490]);
    const e = await udalosti(f.aka);
    assert.deepEqual(e.map((x) => x.druh), ['zalozen', 'cena', 'uprava']);
    assert.equal(e[1].text.replace(/\u00a0/g, ' '), 'Cena 12 990 Kč → 13 490 Kč', 'tisíce odděluje nezlomitelná mezera');
    assert.match(e[2].text, /krátký popis/);
    assert.match(e[2].text, /parametry/);
    assert.equal(await verze(), v0 + 1);

    // Uložení beze změny nepřidá událost (verzi zvýší, web si katalog jen znovu načte).
    await uloz(f.aka, {
      parametr_0_nazev: 'Čepel', parametr_0_hodnota: 'damašek VG-10', parametr_1_nazev: 'Tvrdost HRC', parametr_1_hodnota: '60 ± 1',
      obsah_0_nazev: 'Gyuto', obsah_0_delka: '21,0', obsah_0_pocet: '1', obsah_1_nazev: 'Petty', obsah_1_delka: '13,5', obsah_1_pocet: '1',
    });
    assert.equal((await udalosti(f.aka)).length, 3);

    const html = await (await u.A.req.get(await karta(f.aka))).text();
    assert.match(html, /13\u00a0490 Kč/, 'cena na kartě');
    const parametry = await (await u.A.req.get(await karta(f.aka, '?tab=parametry'))).text();
    assert.ok(parametry.includes('Gyuto') && parametry.includes('13,5 cm'), 'obsah sady na záložce Parametry a obsah');
    assert.ok(!parametry.includes('name="parametr_0_nazev" value="Rukojeť"'), 'produkt s parametry nedostane předvyplněné názvy');
    assert.ok((await (await u.A.req.get(await karta(f.aka, '?tab=historie'))).text()).includes('data-historie-cen'), 'historie cen');
  });

  test('uložení karty: chyby vrátí do úprav, SKU a adresa konceptu jdou změnit', async () => {
    const chyba = async (zmeny) => misto(await uloz(f.aka2, zmeny));
    assert.equal(await chyba({ obsah_0_nazev: 'Gyuto', obsah_0_delka: 'dlouhý' }), await karta(f.aka2, '?error=obsah&upravit=1'));
    assert.equal(await chyba({ sku: 'os aka' }), await karta(f.aka2, '?error=sku&upravit=1'));
    assert.equal(await chyba({ sku: 'OS-AKA' }), await karta(f.aka2, '?error=skuObsazene&upravit=1'));
    assert.equal(await chyba({ slug: 'sada-aka' }), await karta(f.aka2, '?error=slugObsazeny&upravit=1'));
    assert.equal(await chyba({ kolekce: String(f.ciziKolekce) }), await karta(f.aka2, '?error=kolekce&upravit=1'));
    assert.equal(await chyba({ poradi: '1.5' }), await karta(f.aka2, '?error=poradi&upravit=1'));

    assert.equal(await chyba({ nazev: 'Sada Kiri', sku: 'os-kiri', slug: 'sada-kiri' }), await karta(f.aka2, '?saved=1'));
    const p = await produkt(f.aka2);
    assert.deepEqual([p.sku, p.slug], ['OS-KIRI', 'sada-kiri'], 'SKU se uloží velkými');
  });

  test('adresa s veřejným ID: stará číselná přesměruje, záložka ukládá jen svou část', async () => {
    const p0 = await produkt(f.aka);
    assert.match(p0.public_id, /^[0-9a-f]{32}$/);
    const stara = await u.A.req.get(`${K}/${f.aka}?tab=fotky&upravit=1`);
    assert.equal(stara.status, 302);
    assert.equal(misto(stara), `${K}/${p0.public_id}?tab=fotky&upravit=1`, 'GET číselné adresy přesměruje i s dotazem');
    assert.equal((await u.A.req.get(`${K}/${'0'.repeat(32)}`)).status, 404, 'neznámé veřejné ID');
    const seznam = await (await u.A.req.get(`${K}?eshop=${f.slug}`)).text();
    assert.ok(seznam.includes(`${K}/${p0.public_id}"`), 'seznam odkazuje veřejnou adresou');
    assert.ok(!seznam.includes(`${K}/${f.aka}"`), 'číselná adresa v seznamu není');

    // Záložka Parametry a obsah: název a cena se nezmění, i když přijdou.
    const v0 = await verze();
    const parametry = await u.A.req.post(`${K}/${p0.public_id}`, {
      cast: 'parametry', nazev: 'Podvržený název', cena: '1',
      parametr_0_nazev: 'Čepel', parametr_0_hodnota: 'damašek VG-10', parametr_1_nazev: 'Tvrdost HRC', parametr_1_hodnota: '60 ± 1',
      obsah_0_nazev: 'Gyuto', obsah_0_delka: '21', obsah_0_pocet: '1', obsah_1_nazev: 'Petty', obsah_1_delka: '13,5', obsah_1_pocet: '2',
    });
    assert.equal(misto(parametry), `${K}/${p0.public_id}?tab=parametry&saved=1`);
    const p1 = await produkt(f.aka);
    assert.deepEqual([p1.nazev, p1.cena], [p0.nazev, p0.cena], 'základ beze změny');
    assert.deepEqual((await sql`SELECT pocet FROM katalog_obsah WHERE produkt_id = ${f.aka} ORDER BY poradi`).map((x) => x.pocet), [1, 2]);
    assert.equal(await verze(), v0 + 1);
    const chyba = await u.A.req.post(`${K}/${p0.public_id}`, { cast: 'parametry', obsah_0_nazev: 'Gyuto', obsah_0_delka: 'dlouhý' });
    assert.equal(misto(chyba), `${K}/${p0.public_id}?tab=parametry&error=obsah&upravit=1`, 'chyba vrátí na záložku do úprav');

    // Základ (POST i na starou číselnou adresu): parametry a obsah zůstanou, i když je formulář nepošle.
    const zaklad = await uloz(f.aka, { cast: 'zaklad', kratky_popis: 'Pět nožů z damaškové oceli VG-10' });
    assert.equal(misto(zaklad), `${K}/${p0.public_id}?saved=1`);
    assert.equal((await produkt(f.aka)).kratky_popis, 'Pět nožů z damaškové oceli VG-10');
    assert.deepEqual((await sql`SELECT nazev FROM katalog_parametry WHERE produkt_id = ${f.aka} ORDER BY poradi`).map((x) => x.nazev), ['Čepel', 'Tvrdost HRC']);
    assert.equal((await sql`SELECT count(*)::int AS n FROM katalog_obsah WHERE produkt_id = ${f.aka}`)[0].n, 2);

    // Pro další testy zpátky na původní stav.
    await uloz(f.aka, { cast: 'zaklad', kratky_popis: p0.kratky_popis });
    await u.A.req.post(`${K}/${p0.public_id}`, {
      cast: 'parametry',
      parametr_0_nazev: 'Čepel', parametr_0_hodnota: 'damašek VG-10', parametr_1_nazev: 'Tvrdost HRC', parametr_1_hodnota: '60 ± 1',
      obsah_0_nazev: 'Gyuto', obsah_0_delka: '21', obsah_0_pocet: '1', obsah_1_nazev: 'Petty', obsah_1_delka: '13,5', obsah_1_pocet: '1',
    });

    // Formulář jen na záložce, kde se upravuje; tužka vede na ni.
    const html = await (await u.A.req.get(await karta(f.aka, '?tab=parametry'))).text();
    assert.match(html, /name="cast" value="parametry"/);
    assert.ok(html.includes(`${K}/${p0.public_id}?tab=parametry&amp;upravit=1`), 'tužka na záložce');
    const historie = await (await u.A.req.get(await karta(f.aka, '?tab=historie&upravit=1'))).text();
    assert.doesNotMatch(historie, /name="cast"/, 'Historie formulář nemá');
  });

  test('zveřejnění: kontrolní seznam (cena, fotka, popisky, kolekce), pak zamčené SKU a adresa', async () => {
    const zverejnit = async (id) => misto(await u.A.req.post(`${K}/${id}/zverejnit`));
    assert.equal(await zverejnit(f.aka), await karta(f.aka, '?tab=zverejneni&error=nelzeZverejnit'), 'bez fotky');
    let html = await (await u.A.req.get(await karta(f.aka, '?tab=zverejneni'))).text();
    assert.match(html, /<li class="chybi" data-bod="fotka">/);
    assert.match(html, /data-zverejnit disabled/);

    await fotka(f.aka, '');
    assert.equal(await zverejnit(f.aka), await karta(f.aka, '?tab=zverejneni&error=nelzeZverejnit'), 'fotka bez popisku');
    await sql`UPDATE katalog_fotky SET popisek = 'Sada Aka na prkénku' WHERE produkt_id = ${f.aka}`;
    await sql`UPDATE katalog_kolekce SET zverejneno = FALSE WHERE id = ${f.nature}`;
    assert.equal(await zverejnit(f.aka), await karta(f.aka, '?tab=zverejneni&error=nelzeZverejnit'), 'kolekce skrytá');
    await sql`UPDATE katalog_kolekce SET zverejneno = TRUE WHERE id = ${f.nature}`;
    assert.equal((await produkt(f.aka)).zverejneno, false);

    const v0 = await verze();
    assert.equal(await zverejnit(f.aka), await karta(f.aka, '?tab=zverejneni&saved=zverejnen'));
    const p = await produkt(f.aka);
    assert.equal(p.zverejneno, true);
    assert.ok(p.poprve_zverejneno_at);
    assert.equal(await verze(), v0 + 1);
    assert.equal((await udalosti(f.aka)).at(-1).text, 'Zveřejněn');

    // Katalog je vypnutý: karta varuje, API katalog nedá.
    html = await (await u.A.req.get(await karta(f.aka))).text();
    assert.ok(html.includes('data-mimo-web'), 'varování, že web produkt neukáže');
    assert.equal(await katalogProApi(sql, f.shop), null);
    await sql`UPDATE shop_katalog SET aktivni = TRUE, aktivni_od = NOW() WHERE shop_id = ${f.shop}`;
    const api = await katalogProApi(sql, f.shop);
    assert.deepEqual(api.produkty.map((x) => x.sku), ['OS-AKA']);
    assert.deepEqual(api.produkty[0].parametry, [{ nazev: 'Čepel', hodnota: 'damašek VG-10' }, { nazev: 'Tvrdost HRC', hodnota: '60 ± 1' }]);
    assert.equal(api.verze, await verze());

    // Po zveřejnění: SKU a adresa zamčené, cenu nejde smazat, smazat nejde.
    const res = await u.A.req.post(`${K}/${f.aka}`, { nazev: 'Sada Aka', cena: '13490', sku: 'OS-AKA-X' });
    assert.equal(misto(res), await karta(f.aka, '?error=zamceno&upravit=1'));
    assert.equal(misto(await uloz(f.aka, { cena: '' })), await karta(f.aka, '?error=bezCeny&upravit=1'));
    assert.equal(misto(await u.A.req.post(`${K}/${f.aka}/smazat`)), await karta(f.aka, '?tab=zverejneni&error=zverejnenyNelzeSmazat'));
    html = await (await u.A.req.get(await karta(f.aka, '?upravit=1'))).text();
    assert.ok(!html.includes('name="sku"'), 'zveřejněný produkt nemá pole SKU');
  });

  test('ostrý sklad: zveřejnit jde jen produkt, který se vede skladem', async () => {
    await uloz(f.aka2, { cena: '9 990', kolekce: String(f.iconic) });
    await fotka(f.aka2, 'Sada Kiri');
    await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od) VALUES (${f.shop}, 'ostry', NOW())`;
    let html = await (await u.A.req.get(await karta(f.aka2, '?tab=zverejneni'))).text();
    assert.match(html, /<li class="chybi" data-bod="sklad">/);
    assert.equal(misto(await u.A.req.post(`${K}/${f.aka2}/zverejnit`)), await karta(f.aka2, '?tab=zverejneni&error=nelzeZverejnit'));

    const [skladova] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`OK${r.toUpperCase()}`}, 'Sada Kiri') RETURNING id`;
    uklid.karty.push(skladova.id);
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${f.shop}, 'OS-KIRI', ${skladova.id})`;
    assert.equal(misto(await u.A.req.post(`${K}/${f.aka2}/zverejnit`)), await karta(f.aka2, '?tab=zverejneni&saved=zverejnen'));
    html = await (await u.A.req.get(await karta(f.aka2, '?tab=zverejneni'))).text();
    assert.ok(html.includes('Produkt se vede skladem'), 'karta ukazuje vazbu na sklad');
  });

  test('skrytí: produkt zmizí z API, stav Skryto, znovu zveřejnit jde', async () => {
    const v0 = await verze();
    assert.equal(misto(await u.A.req.post(`${K}/${f.aka2}/skryt`)), await karta(f.aka2, '?tab=zverejneni&saved=skryt'));
    assert.equal((await produkt(f.aka2)).zverejneno, false);
    assert.equal(await verze(), v0 + 1);
    assert.deepEqual((await katalogProApi(sql, f.shop)).produkty.map((x) => x.sku), ['OS-AKA']);
    const html = await (await u.A.req.get(`${K}?eshop=${f.slug}&tab=koncepty`)).text();
    assert.ok(html.includes('Skryto'), 'v seznamu jako Skryto');
    assert.ok(!html.includes('>Sada Aka</a>'), 'zveřejněný mezi koncepty není');
    const zpet = await u.A.req.get(await karta(f.aka2, '?tab=zverejneni'));
    assert.match(await zpet.text(), /Znovu zveřejnit/);
  });

  test('smazání konceptu: jen nikdy nezveřejněný a bez vazby na sklad; prázdná kolekce jde smazat', async () => {
    assert.equal(misto(await u.A.req.post(`${K}/${f.aka2}/smazat`)), await karta(f.aka2, '?tab=zverejneni&error=zverejnenyNelzeSmazat'));
    const novy = await u.A.req.post(`${K}/vytvorit`, { eshop: String(f.shop), nazev: 'Pokus', kolekce: String(f.iconic), cena: '100' });
    const id = await idZ(novy);
    await uloz(id, { parametr_0_nazev: 'Čepel', parametr_0_hodnota: 'x' });

    assert.equal(misto(await u.A.req.post(`${K}/kolekce/${f.iconic}/smazat`)), `${K}/kolekce?eshop=${f.slug}&error=kolekceNeprazdna`);
    const v0 = await verze();
    assert.equal(misto(await u.A.req.post(`${K}/${id}/smazat`)), `${K}?eshop=${f.slug}&saved=smazan`);
    assert.equal(await produkt(id), undefined);
    assert.equal((await sql`SELECT count(*)::int AS n FROM katalog_ceny WHERE produkt_id = ${id}`)[0].n, 0);
    const [e] = await sql`SELECT produkt_id, detail FROM katalog_udalosti WHERE shop_id = ${f.shop} AND druh = 'smazan'`;
    assert.equal(e.produkt_id, null);
    assert.equal(e.detail.produkt, id);
    assert.equal(await verze(), v0 + 1);
    assert.equal((await u.A.req.get(`${K}/${id}`)).status, 404);

    const [prazdna] = await sql`INSERT INTO katalog_kolekce (shop_id, slug, nazev) VALUES (${f.shop}, 'prazdna', 'Prázdná') RETURNING id`;
    assert.equal(misto(await u.A.req.post(`${K}/kolekce/${prazdna.id}/smazat`)), `${K}/kolekce?eshop=${f.slug}&saved=kolekceSmazana`);
    assert.equal((await sql`SELECT 1 FROM katalog_kolekce WHERE id = ${prazdna.id}`).length, 0);
  });

  test('seznam: záložky s počty, hledání, problémy katalogu a jejich ruční vyřešení', async () => {
    let html = await (await u.A.req.get(`${K}?eshop=${f.slug}`)).text();
    assert.match(html, /Všechny <span class="tab-pocet">2<\/span>/);
    assert.match(html, /Zveřejněné <span class="tab-pocet">1<\/span>/);
    html = await (await u.A.req.get(`${K}?eshop=${f.slug}&q=kiri`)).text();
    assert.ok(html.includes('Sada Kiri') && !html.includes('>Sada Aka</a>'), 'hledání podle názvu');
    html = await (await u.A.req.get(`${K}?eshop=${f.slug}&q=${encodeURIComponent('100%_')}`)).text();
    assert.ok(html.includes('Hledání neodpovídá žádný produkt'), 'zástupné znaky LIKE se escapují');

    const [pr] = await sql`
      INSERT INTO obchod_problemy (druh, predmet, shop_id, order_id, text)
      VALUES ('soucet-nesouhlasi', ${`obj:ok-${r}`}, ${f.shop}, ${`ok-${r}`}, ${`Částka objednávky ok-${r} se změnila mimo pokladnu.`})
      RETURNING id`;
    html = await (await u.A.req.get(`${K}?eshop=${f.slug}&tab=problemy`)).text();
    assert.match(html, /Problémy <span class="tab-pocet">1<\/span>/);
    assert.ok(html.includes(`Částka objednávky ok-${r} se změnila mimo pokladnu.`));
    const res = await u.A.req.post(`${K}/problemy/${pr.id}/vyresit`, { eshop: f.slug });
    assert.equal(misto(res), `${K}?eshop=${f.slug}&tab=problemy&saved=problem`);
    const [vyreseny] = await sql`SELECT vyresen_at, vyresil, jak_vyreseno FROM obchod_problemy WHERE id = ${pr.id}`;
    assert.ok(vyreseny.vyresen_at);
    assert.deepEqual([vyreseny.vyresil, vyreseny.jak_vyreseno], [u.A.id, 'rucne']);
    assert.match(misto(await u.A.req.post(`${K}/problemy/${pr.id}/vyresit`, { eshop: f.slug })), /error=problem$/, 'podruhé už není co řešit');
  });

  test('přepínač e-shopů a stránky se vykreslí', async () => {
    const html = await (await u.A.req.get(`${K}?eshop=jiny-${r}`)).text();
    assert.ok(html.includes(`Jiný ${r}`), 'vybraný druhý e-shop');
    assert.ok(html.includes('Katalog je prázdný'));
    for (const cesta of [`${K}/kolekce?eshop=${f.slug}`, ...await Promise.all(['', '?upravit=1', '?tab=parametry', '?tab=fotky', '?tab=zverejneni', '?tab=historie'].map((d) => karta(f.aka, d)))]) {
      assert.equal((await u.C.req.get(cesta)).status, 200, cesta);
    }
    assert.equal((await u.A.req.get(`${K}/abc`)).status, 404);
  });
});
