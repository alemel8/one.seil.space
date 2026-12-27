// Obchod → Sklad (src/routes/obchod-sklad.js) a „Vést skladem“ v katalogu
// (src/routes/obchod-katalog.js): pomocné funkce bez databáze, pak proti
// serveru práva, přehled, karta, příjem s opakovaným odesláním a chybami,
// inventura s průběžným ukládáním a kontrolou změněných karet, oprava bez důvodu, rezervace
// s „Odesláno“, vratka, ruční vyřešení problému, doklad a vazba produktu
// na skladovou kartu. Karta i doklad mají v adrese veřejné ID
// (src/verejne-adresy.js): stará adresa přesměruje, odkazy a přesměrování
// nesou veřejné ID.
//
// Postavy: A správce s obchod.sklad i obchod.katalog, B správce bez
// obchod.sklad (defaultDeny), K člen týmu jen s obchod.katalog.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/obchod-sklad.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna, verejne, idZAdresy } from './pomocnici/verejne.js';
import * as S from '../src/sklad.js';
import { stavDorovnani, castkaZFormulare } from '../src/routes/obchod-sklad.js';
import { tikObchodu } from '../src/obchod-dorovnani.js';

const tichy = { info() {}, warn() {}, error() {} };
const NOC = new Date('2031-03-10T02:00:00+01:00');

const C = '/obchod/sklad';
const KAT = '/obchod/katalog';

describe('pomocné funkce skladu', () => {
  test('stav dorovnání v patičce', () => {
    const ted = new Date('2026-12-10T12:00:00Z');
    const pred = (s) => new Date(ted - s * 1000);
    assert.equal(stavDorovnani({ beh: null, sledovanychEshopu: 0, ted }).ton, 'neutral', 'nic se nesleduje');
    assert.equal(stavDorovnani({ beh: null, sledovanychEshopu: 1, ted }).ton, 'chyba', 'nikdy neběželo');
    assert.equal(stavDorovnani({ beh: { posledni_at: pred(301) }, sledovanychEshopu: 1, ted }).ton, 'chyba', 'stojí přes 5 minut');
    assert.deepEqual(stavDorovnani({ beh: { posledni_at: pred(42), posledni_ok_at: pred(42) }, sledovanychEshopu: 2, ted }),
      { ton: 'ok', text: 'Dorovnání naposledy před 42 s.' });
    const chyba = stavDorovnani({ beh: { posledni_at: pred(10), posledni_ok_at: pred(70), posledni_chyba: 'timeout' }, sledovanychEshopu: 1, ted });
    assert.equal(chyba.ton, 'varovani');
    assert.match(chyba.text, /timeout/);
    assert.equal(stavDorovnani({ beh: { posledni_at: pred(10), posledni_ok_at: pred(10), posledni_chyba: 'stará' }, sledovanychEshopu: 1, ted }).ton,
      'ok', 'chyba před posledním úspěchem už neplatí');
  });

  test('částka z formuláře', () => {
    assert.equal(castkaZFormulare(''), null);
    assert.equal(castkaZFormulare('1 250,50 Kč'), 1250.5);
    assert.equal(castkaZFormulare('0,1234'), 0.1234);
    for (const spatne of ['abc', '-5', '1,12345', '1e3', '12345678']) assert.ok(Number.isNaN(castkaZFormulare(spatne)), spatne);
  });
});

describe('Obchod → Sklad proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const R = r.toUpperCase();
  const uklid = { users: [], sids: [], shops: [], karty: [], problemy: [] };
  const u = {};
  const f = {};
  let sql;
  let n = 0;

  const misto = (res) => res.headers.get('location') || '';
  const stav = async (k) => (await S.stavKaret(sql, [k])).get(k);
  const dokladZ = (res) => new URL(misto(res), 'http://x').searchParams.get('doklad');
  const adresaKarty = (id) => `${C}/karty/${id}`;
  const adresaDokladu = (id) => `${C}/doklady/${id}`;
  // Je v HTML adresa detailu se starým číselným id? Za id nesmí pokračovat další znak.
  const maStarou = (html, adresa) => new RegExp(`${adresa.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9A-Za-z])`).test(html);
  /** Stará adresa detailu přesměruje na veřejnou i s dotazem a ta se otevře; vrací HTML. */
  async function otevri(kdo, stara) {
    const nova = await verejna(sql, stara);
    assert.match(nova, /^\/obchod\/sklad\/(karty|doklady)\/[0-9a-f]{32}(\?|$)/, `${stara} má veřejnou adresu`);
    const res = await kdo.req.get(stara);
    assert.equal(res.status, 302, `${stara}: stará adresa přesměruje`);
    assert.equal(res.headers.get('location'), nova, stara);
    const detail = await kdo.req.get(nova);
    assert.equal(detail.status, 200, nova);
    return detail.text();
  }

  async function uzivatel(klic, { admin = false, povolit = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`sk-${klic}-${r}@example.invalid`}, 'x', 'Sk', ${`${klic} ${r}`}, ${admin}, TRUE)
      RETURNING id`;
    uklid.users.push(x.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, req: pozadavky(cookie) };
  }

  async function karta(nazev) {
    const [k] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`W${R}-${++n}`}, ${`${nazev} ${r}`}) RETURNING id, kod`;
    uklid.karty.push(k.id);
    return k;
  }

  /** Klíč formuláře z vykreslené stránky. */
  const klicZ = (html) => /name="klic" value="([0-9a-f-]{36})"/.exec(html)?.[1];
  const znackaZ = (html, id) => new RegExp(`data-karta="${id}" data-znacka="([^"]*)"`).exec(html)?.[1];
  const ulozPocet = (karta, napocitano, znacka, odeslane = []) => u.A.req.post(`${C}/inventura/karta`, { karta: String(karta), napocitano, znacka, odeslane });
  const ulozeny = async (id) => (await sql`SELECT napocitano FROM sklad_inventura_rozpracovana WHERE sklad_polozka_id = ${id}`)[0];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    u.A = await uzivatel('A', { admin: true, povolit: ['obchod.sklad', 'obchod.katalog'] });
    u.B = await uzivatel('B', { admin: true, povolit: ['obchod.katalog'] });
    u.K = await uzivatel('K', { povolit: ['obchod.katalog'] });
    const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`skw-${r}`}, ${`Sklad web ${r}`}, 'https://skw.example.invalid', TRUE) RETURNING id`;
    uklid.shops.push(s.id);
    f.shop = s.id;
    await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od) VALUES (${s.id}, 'ostry', now() - interval '1 day')`;
    f.karta = await karta('Sada Aka');
    f.sku = `SKW-${R}-AKA`;
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${s.id}, ${f.sku}, ${f.karta.id})`;
  });

  after(async () => {
    if (!sql) return;
    const prefix = `TEST-SKW-${r}-%`;
    await sql`DELETE FROM obchod_problemy WHERE order_id LIKE ${prefix} OR shop_id = ANY(${uklid.shops}) OR sklad_polozka_id = ANY(${uklid.karty}) OR id = ANY(${uklid.problemy})`;
    await sql`DELETE FROM accounting_invoices WHERE order_id LIKE ${prefix}`;
    await sql`DELETE FROM sklad_objednavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_orders WHERE id LIKE ${prefix}`;
    const karty = [...uklid.karty, ...(await sql`SELECT id FROM sklad_polozky WHERE kod LIKE ${`OSW${R}%`}`).map((x) => x.id)];
    const doklady = (await sql`SELECT DISTINCT doklad_id FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${karty}) AND doklad_id IS NOT NULL`).map((x) => x.doklad_id);
    const inventury = (await sql`SELECT DISTINCT doklad_id FROM sklad_inventury_radky WHERE sklad_polozka_id = ANY(${karty})`).map((x) => x.doklad_id);
    await sql`DELETE FROM sklad_inventury_radky WHERE sklad_polozka_id = ANY(${karty})`;
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${karty})`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${[...new Set([...doklady, ...inventury])]})`;
    await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_katalog WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${karty})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('práva: bez obchod.sklad 403 i správce, i u neexistující karty a dokladu', async () => {
    // Karta pod starou i veřejnou adresou, neznámé veřejné ID: bez práva 403, nikdy
    // přesměrování, a stránka veřejné ID karty neprozradí.
    const karta = await verejna(sql, adresaKarty(f.karta.id));
    const kartaId = karta.split('/').pop();
    assert.match(kartaId, /^[0-9a-f]{32}$/, 'karta má veřejné ID');
    const nezname = crypto.randomBytes(16).toString('hex');
    for (const cesta of [C, `${C}?tab=pohyby`, adresaKarty(f.karta.id), `${adresaKarty(f.karta.id)}?saved=karta`, karta, adresaKarty(nezname),
      adresaDokladu(nezname), `${C}/karty/999999999`, `${C}/doklady/999999999`, `${C}/prijem`, `${C}/inventura`,
      `${C}/karty/nova`, `${C}/z-prodeje`, `${C}/prijem?faktura=x`]) {
      for (const kdo of [u.B, u.K]) {
        const res = await kdo.req.get(cesta);
        assert.equal(res.status, 403, cesta);
        assert.equal(res.headers.get('location'), null, `${cesta}: bez přesměrování`);
        assert.ok(!(await res.text()).includes(kartaId), `${cesta}: bez veřejného ID karty`);
      }
    }
    const pred = await stav(f.karta.id);
    assert.equal((await u.B.req.post(`${C}/prijem`, { karta_0: f.karta.kod, pocet_0: '5' })).status, 403);
    assert.equal((await u.B.req.post(`${C}/oprava`, { karta: f.karta.kod, mnozstvi: '5', duvod: 'Nalezeno' })).status, 403);
    assert.equal((await u.B.req.post(`${C}/inventura/seznam`, { seznam: `${f.karta.kod};5` })).status, 403);
    assert.equal((await u.B.req.post(`${C}/inventura/karta`, { karta: String(f.karta.id), napocitano: '5' })).status, 403);
    assert.equal((await u.B.req.post(`${C}/inventura/zahodit`, {})).status, 403);
    assert.equal((await u.B.req.get(`${C}/karty/hledat?q=${f.karta.kod}`)).status, 403);
    for (const cesta of [adresaKarty(f.karta.id), karta]) {
      assert.equal((await u.B.req.post(cesta, { nazev: `Přepsáno ${r}`, aktivni: '1' })).status, 403, cesta);
      assert.equal((await u.B.req.post(`${cesta}/vazby`, { eshop: String(f.shop), sku: `SKW-${R}-CIZI` })).status, 403, `${cesta}/vazby`);
    }
    assert.deepEqual(await stav(f.karta.id), pred, 'bez práva se nic nezapsalo');
    assert.equal((await sql`SELECT nazev FROM sklad_polozky WHERE id = ${f.karta.id}`)[0].nazev, `Sada Aka ${r}`, 'název karty beze změny');
    assert.equal((await sql`SELECT count(*)::int AS n FROM sklad_vazby WHERE sklad_polozka_id = ${f.karta.id}`)[0].n, 1, 'vazby beze změny');
    assert.equal((await u.A.req.get(`${C}/karty/999999999`)).status, 404);
    assert.equal((await u.A.req.get(`${C}/karty/abc`)).status, 404);
    assert.equal((await u.A.req.get(`${C}/doklady/999999999`)).status, 404);
    // Neznámé veřejné ID: nenalezeno (GET i POST).
    assert.equal((await u.A.req.get(adresaKarty(nezname))).status, 404);
    assert.equal((await u.A.req.post(adresaKarty(nezname), { nazev: 'X', aktivni: '1' })).status, 404);
    assert.equal((await u.A.req.get(adresaDokladu(nezname))).status, 404);
  });

  test('přehled: všechny záložky, karta s vazbou, patička dorovnání', async () => {
    for (const tab of ['stav', 'rezervace', 'problemy', 'pohyby', 'doklady', 'nesmysl']) {
      const res = await u.A.req.get(`${C}?tab=${tab}`);
      assert.equal(res.status, 200, tab);
      const html = await res.text();
      assert.match(html, /data-dorovnani/, tab);
    }
    // Karet jsou tisíce: přehled hledá a stránkuje (kód, název, kód dodavatele, SKU vazby).
    const karta = await verejna(sql, adresaKarty(f.karta.id));
    for (const q of [`Sada Aka ${r}`, f.karta.kod.toLowerCase(), f.sku]) {
      const html = await (await u.A.req.get(`${C}?q=${encodeURIComponent(q)}`)).text();
      assert.ok(html.includes(`Sada Aka ${r}`), `karta je v přehledu (${q})`);
      assert.ok(html.includes(`href="${karta}"`), `karta v přehledu vede na veřejnou adresu (${q})`);
      assert.ok(!maStarou(html, adresaKarty(f.karta.id)), `přehled bez adresy karty se starým id (${q})`);
      assert.ok(html.includes(f.sku), 'u karty je vazba na SKU e-shopu');
      assert.match(html, /data-filtr-karet/);
    }
    const jinde = await (await u.A.req.get(`${C}?q=${encodeURIComponent(`Sada Aka ${r}`)}&eshop=999999999`)).text();
    assert.ok(!jinde.includes(`data-karta="${f.karta.id}"`) && jinde.includes('Žádná karta neodpovídá filtru'), 'filtr e-shopu');
    const sZasobou = await (await u.A.req.get(`${C}?q=${encodeURIComponent(`Sada Aka ${r}`)}&zasoba=1`)).text();
    assert.ok(!sZasobou.includes(`data-karta="${f.karta.id}"`), 'bez zásoby a rezervací se s filtrem „jen se zásobou“ neukáže');
    const procento = await (await u.A.req.get(`${C}?q=${encodeURIComponent('%')}`)).text();
    assert.equal((await u.A.req.get(`${C}?q=${encodeURIComponent('%')}`)).status, 200);
    assert.ok(!procento.includes(`data-karta="${f.karta.id}"`), '% se hledá doslova');

    // Návrhy k psaní do pole Karta.
    const navrhy = await (await u.A.req.get(`${C}/karty/hledat?q=${encodeURIComponent(`Aka ${r}`)}`)).json();
    assert.deepEqual(navrhy.karty.map((k) => k.kod), [f.karta.kod]);
    assert.deepEqual((await (await u.A.req.get(`${C}/karty/hledat?q=`)).json()).karty, []);
  });

  test('příjem: zaúčtování, druhé odeslání nic nepřidá, chyby vrátí vyplněný formulář', async () => {
    const formular = await u.A.req.get(`${C}/prijem?karta=${f.karta.id}`);
    assert.equal(formular.status, 200);
    const html = await formular.text();
    const klic = klicZ(html);
    assert.ok(klic, 'formulář nese klíč');
    assert.ok(html.includes(`name="karta_0" value="${f.karta.kod}"`), 'karta z adresy je předvyplněná kódem');
    assert.ok(!html.includes('<option value="'.concat(f.karta.id)), 'formulář nenese seznam karet');

    const telo = { klic, karta_0: f.karta.kod.toLowerCase(), pocet_0: '5', cena_0: '1 000', vedlejsi: '50', dodavatel: 'Kovárna' };
    const res = await u.A.req.post(`${C}/prijem`, telo);
    assert.equal(res.status, 302);
    assert.match(misto(res), /^\/obchod\/sklad\?saved=prijem&doklad=PR\d{2}-\d{4,}$/);
    const cislo = dokladZ(res);
    assert.equal((await stav(f.karta.id)).naSklade, 5);
    const [h] = await sql`SELECT nakupni_cena FROM sklad_pohyby WHERE sklad_polozka_id = ${f.karta.id} AND druh = 'prijem'`;
    assert.equal(Number(h.nakupni_cena), 1010, 'vedlejší náklady 50 Kč na 5 kusů = +10 Kč za kus');

    const znovu = await u.A.req.post(`${C}/prijem`, telo);
    assert.equal(misto(znovu), `${C}?saved=opakovani&doklad=${cislo}`);
    assert.equal((await stav(f.karta.id)).naSklade, 5, 'druhé odeslání téhož formuláře nic nepřidalo');
    const prehled = await (await u.A.req.get(misto(znovu))).text();
    assert.ok(prehled.includes(`Doklad ${cislo}`), 'hláška nese číslo dokladu');

    const spatnaCena = await u.A.req.post(`${C}/prijem`, { ...telo, klic: crypto.randomUUID(), cena_0: 'abc', dodavatel: 'Zůstane' });
    assert.equal(spatnaCena.status, 200);
    const chybaHtml = await spatnaCena.text();
    assert.match(chybaHtml, /Cena za kus musí být číslo/);
    assert.ok(chybaHtml.includes('value="Zůstane"'), 'vyplněné hodnoty zůstaly');
    const bezCen = await u.A.req.post(`${C}/prijem`, { klic: crypto.randomUUID(), karta_0: f.karta.kod, pocet_0: '1', vedlejsi: '20' });
    assert.match(await bezCen.text(), /Vedlejší náklady jde rozpočítat jen na řádky s cenou/);
    const prazdny = await u.A.req.post(`${C}/prijem`, { klic: crypto.randomUUID() });
    assert.match(await prazdny.text(), /Vyplňte aspoň jeden řádek/);
    const nula = await u.A.req.post(`${C}/prijem`, { klic: crypto.randomUUID(), karta_0: f.karta.kod, pocet_0: '0' });
    assert.match(await nula.text(), /Počet musí být celé číslo/);
    const neznama = await u.A.req.post(`${C}/prijem`, { klic: crypto.randomUUID(), karta_0: `NENI-${R}`, pocet_0: '1', dodavatel: 'Zůstane' });
    const neznamaHtml = await neznama.text();
    assert.ok(neznamaHtml.includes(`Karta „NENI-${R}“ neexistuje`), 'neznámý kód karty');
    assert.ok(neznamaHtml.includes(`value="NENI-${R}"`), 'napsaný kód zůstal v poli');
    const podleId = await u.A.req.post(`${C}/prijem`, { klic: crypto.randomUUID(), karta_0: String(f.karta.id), pocet_0: '1' });
    assert.match(await podleId.text(), /neexistuje/, 'číslo karty (ID) se jako kód nebere');
    assert.equal((await stav(f.karta.id)).naSklade, 5, 'chybné formuláře nic nezapsaly');

    const [{ id: dokladId }] = await sql`SELECT id FROM sklad_doklady WHERE cislo = ${cislo}`;
    const dHtml = await otevri(u.A, adresaDokladu(dokladId));
    assert.ok(dHtml.includes(cislo) && dHtml.includes('Kovárna'), 'doklad ukazuje číslo i dodavatele');
    assert.ok(dHtml.includes(`href="${await verejna(sql, adresaKarty(f.karta.id))}"`), 'řádek dokladu vede na veřejnou adresu karty');
    assert.ok(!maStarou(dHtml, adresaKarty(f.karta.id)), 'doklad bez adresy karty se starým id');
    // Doklad v přehledu i v pohybech karty vede na veřejnou adresu.
    const doklad = await verejna(sql, adresaDokladu(dokladId));
    for (const html of [await (await u.A.req.get(`${C}?tab=doklady`)).text(), await (await u.A.req.get(await verejna(sql, adresaKarty(f.karta.id)))).text()]) {
      assert.ok(html.includes(`href="${doklad}"`), 'odkaz na doklad s veřejným ID');
      assert.ok(!maStarou(html, adresaDokladu(dokladId)), 'bez adresy dokladu se starým id');
    }
  });

  test('karta: stav, úprava názvu, prázdný název neprojde', async () => {
    const stara = adresaKarty(f.karta.id);
    const karta = await verejna(sql, stara);
    const html = await otevri(u.A, stara);
    assert.match(html, /data-stav-karty/);
    for (const akce of [karta, `${karta}/vazby`, `${karta}/vazby/odebrat`]) {
      assert.ok(html.includes(`action="${akce}"`), `formulář posílá na veřejnou adresu (${akce})`);
    }
    assert.ok(!maStarou(html, stara), 'karta bez adresy se starým id');
    // Formulář posílá na veřejnou adresu, dřív otevřená stránka na starou: obojí
    // projde a přesměrování nese veřejné ID.
    for (const cesta of [karta, stara]) {
      assert.equal(misto(await u.A.req.post(cesta, { nazev: '  ', aktivni: '1' })), `${karta}?error=nazev`, cesta);
    }
    assert.equal(misto(await u.A.req.post(karta, { nazev: `Sada Aka ${r}`, poznamka: 'Police 3', aktivni: '1' })),
      `${karta}?saved=karta`);
    assert.equal((await sql`SELECT poznamka FROM sklad_polozky WHERE id = ${f.karta.id}`)[0].poznamka, 'Police 3');
    assert.equal(misto(await u.A.req.post(stara, { nazev: `Sada Aka ${r}`, poznamka: 'Police 4', aktivni: '1' })),
      `${karta}?saved=karta`);
    assert.equal((await sql`SELECT poznamka FROM sklad_polozky WHERE id = ${f.karta.id}`)[0].poznamka, 'Police 4');
  });

  test('oprava: bez důvodu neprojde, s důvodem zaúčtuje', async () => {
    const klic = klicZ(await (await u.A.req.get(`${C}/oprava?karta=${f.karta.id}`)).text());
    const bez = await u.A.req.post(`${C}/oprava`, { klic, karta: f.karta.kod, mnozstvi: '-1', duvod: '', poznamka: '' });
    assert.equal(bez.status, 200);
    assert.match(await bez.text(), /Napište důvod opravy/);
    assert.match(await (await u.A.req.post(`${C}/oprava`, { klic, karta: f.karta.kod, mnozstvi: '0', duvod: 'Poškozeno' })).text(),
      /Počet musí být celé číslo/);
    const res = await u.A.req.post(`${C}/oprava`, { klic, karta: f.karta.kod, mnozstvi: '-1', duvod: 'Poškozeno', poznamka: 'ulomená špička' });
    assert.match(misto(res), /^\/obchod\/sklad\?saved=oprava&doklad=OP/);
    assert.equal((await stav(f.karta.id)).naSklade, 4);
    const [h] = await sql`SELECT poznamka FROM sklad_pohyby WHERE sklad_polozka_id = ${f.karta.id} AND druh = 'oprava'`;
    assert.equal(h.poznamka, 'Poškozeno: ulomená špička');
  });

  test('inventura: počet se uloží bez změny zásoby, změna stavu čeká na kontrolu, zaúčtuje se vše uložené', async () => {
    const k = f.karta.id;
    const adresa = `${C}/inventura?q=${encodeURIComponent(f.karta.kod)}`;
    const stranka = async (dotaz = '') => (await u.A.req.get(adresa + dotaz)).text();
    const html = await stranka();
    const znacka = znackaZ(html, k);
    assert.ok(klicZ(html) && znacka, 'stránka nese klíč a značku karty');

    // Mezitím se karta změní: objednávka si vezme kus.
    const o = await objednavka([[f.sku, 1]]);
    await sleduj(o);
    f.objednavka = o;

    const ulozeno = await ulozPocet(k, '6', znacka);
    assert.equal(ulozeno.status, 200);
    const d1 = await ulozeno.json();
    assert.equal(d1.zmeneno, true, 'stav se od načtení stránky změnil');
    assert.notEqual(d1.znacka, znacka);
    assert.equal((await stav(k)).naSklade, 4, 'uložení zásobu nemění');

    const res0 = await u.A.req.post(`${C}/inventura`, { klic: klicZ(html) });
    assert.equal(res0.status, 200);
    assert.match(await res0.text(), /Od napočítání se u některých karet změnil stav/);
    assert.equal((await stav(k)).naSklade, 4, 'nic se nezaúčtovalo');
    assert.ok((await stranka('&stav=zmenene')).includes(`data-karta="${k}"`), 'karta je ve filtru Ke kontrole');

    // „Počet platí“ uloží týž počet s aktuální značkou.
    assert.equal((await (await ulozPocet(k, '6', d1.znacka)).json()).zmeneno, false);
    assert.ok(!(await stranka('&stav=zmenene')).includes(`data-karta="${k}"`));
    assert.ok(!(await stranka('&stav=zbyva')).includes(`data-karta="${k}"`));
    for (const x of ['napocitane', 'rozdil']) assert.ok((await stranka(`&stav=${x}`)).includes(`data-karta="${k}"`), x);
    assert.match(await stranka(), /value="6"[^>]*data-napocitano/, 'uložený počet je po novém načtení v poli');

    // Neplatné vstupy nic nepřepíšou, prázdný počet uložení zruší.
    assert.equal((await ulozPocet(k, 'x', d1.znacka)).status, 400);
    assert.equal((await ulozPocet(k, '7', 'nesmysl')).status, 400);
    assert.equal((await ulozPocet(k, '100001', d1.znacka)).status, 400);
    assert.equal((await ulozPocet(999999999, '1', d1.znacka)).status, 400);
    assert.equal((await ulozeny(k)).napocitano, 6);
    assert.equal((await ulozPocet(k, '', d1.znacka)).status, 200);
    assert.equal(await ulozeny(k), undefined);
    await ulozPocet(k, '6', d1.znacka);

    const klic = klicZ(await stranka());
    const res = await u.A.req.post(`${C}/inventura`, { klic });
    assert.match(misto(res), /^\/obchod\/sklad\?saved=inventura&doklad=IV/);
    assert.equal((await stav(k)).naSklade, 6);
    assert.equal((await stav(k)).aktivni, 1, 'rezervace objednávky zůstala');
    assert.equal(await ulozeny(k), undefined, 'po zaúčtování je rozpracovaná inventura prázdná');
    const znovu = await u.A.req.post(`${C}/inventura`, { klic });
    assert.match(misto(znovu), /saved=opakovani/, 'druhé odeslání nic nepřidá');
    assert.equal(dokladZ(znovu), dokladZ(res));
    assert.match(await (await u.A.req.post(`${C}/inventura`, { klic: crypto.randomUUID() })).text(), /Zatím není uložený žádný/);
    const [d] = await sql`SELECT id FROM sklad_doklady WHERE cislo = ${dokladZ(res)}`;
    const inventura = await otevri(u.A, adresaDokladu(d.id));
    assert.match(inventura, /Napočítáno|napočítáno/);
    assert.ok(inventura.includes(`href="${await verejna(sql, adresaKarty(k))}"`), 'řádek inventury vede na veřejnou adresu karty');
    assert.ok(!maStarou(inventura, adresaKarty(k)), 'inventura bez adresy karty se starým id');
  });

  test('karta podle kódu dodavatele a inventura ze seznamu „kód;počet“', async () => {
    const a = await karta('Seznam A');
    const b = await karta('Seznam B');
    const c = await karta('Seznam C');
    await sql`UPDATE sklad_polozky SET kod_dodavatele = ${`dod-${r}-y`} WHERE id = ${a.id}`;
    await sql`UPDATE sklad_polozky SET kod_dodavatele = ${`DOD-${R}-X`} WHERE id = ANY(${[b.id, c.id]})`;
    assert.equal((await S.najdiKartu(sql, `DOD-${R}-Y`)).id, a.id, 'kód dodavatele bez ohledu na velikost písmen');
    const d = await karta('Seznam D');
    await sql`UPDATE sklad_polozky SET kod_dodavatele = ${`DİVA${R}`} WHERE id = ${d.id}`;
    assert.equal((await S.najdiKartu(sql, `diva${r}`)).id, d.id, 'i bez diakritiky (DİVA s tureckým İ z feedu Vlna-Hep)');
    assert.equal((await S.najdiKartu(sql, `${a.kod.toLowerCase()} · Seznam A`)).id, a.id, 'popisek návrhu za „ · “ nevadí');
    await assert.rejects(S.najdiKartu(sql, `dod-${r}-x`), (e) => e.kod === 'karta-vice');
    await assert.rejects(S.najdiKartu(sql, `NIC-${R}`), (e) => e.kod === 'karta' && e.detail.text === `NIC-${R}`);
    assert.equal(await S.najdiKartu(sql, '  '), null);
    const vice = await u.A.req.post(`${C}/oprava`, { klic: crypto.randomUUID(), karta: `DOD-${R}-X`, mnozstvi: '1', duvod: 'Nalezeno' });
    assert.ok((await vice.text()).includes(`Kód dodavatele „DOD-${R}-X“ má víc karet`));

    const seznam = [`${a.kod};3`, `${b.kod.toLowerCase()}\t2`, `${b.kod} 1`, `DOD-${R}-X;4`, `NIC-${R};1`, 'bez počtu', ''].join('\n');
    const res = await u.A.req.post(`${C}/inventura/seznam`, { seznam });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.equal((await ulozeny(a.id)).napocitano, 3);
    assert.equal((await ulozeny(b.id)).napocitano, 3, 'dva řádky téže karty se sečetly');
    assert.equal(await ulozeny(c.id), undefined, 'nejednoznačný kód dodavatele nic nevybral');
    assert.ok(html.includes(`data-karta="${a.id}"`) && !html.includes(`data-karta="${c.id}"`), 'ukáže se napočítané');
    assert.match(html, /data-upozorneni-seznamu/);
    for (const t of [`NIC-${R}`, 'kód dodavatele má víc karet', 'chybí počet kusů', 'počty se sečetly']) assert.ok(html.includes(t), t);
    assert.equal((await stav(a.id)).naSklade, 0, 'seznam jen uložil počty, nic nezaúčtoval');
    assert.match(await (await u.A.req.post(`${C}/inventura/seznam`, { seznam: `${a.kod};3\n${b.kod};2` })).text(), /dřív uložený počet 3 se přepsal na 2/);
    await u.A.req.post(`${C}/inventura/seznam`, { seznam: `${b.kod};3` });

    assert.match(misto(await u.A.req.post(`${C}/inventura`, { klic: klicZ(html) })), /saved=inventura/);
    assert.deepEqual([(await stav(a.id)).naSklade, (await stav(b.id)).naSklade, (await stav(c.id)).naSklade], [3, 3, 0]);

    assert.match(await (await u.A.req.post(`${C}/inventura/seznam`, { seznam: ' ' })).text(), /Seznam pro inventuru/);
    const dlouhy = Array.from({ length: 501 }, (_, i) => `X${i};1`).join('\n');
    assert.match(await (await u.A.req.post(`${C}/inventura/seznam`, { seznam: dlouhy })).text(), /nejvýš 500 řádků/);
    // Filtr inventury: jen se zásobou (karta C nemá pohyb ani rezervaci).
    const filtr = await (await u.A.req.get(`${C}/inventura?q=${encodeURIComponent(`Seznam`)}+${r}&zasoba=1`)).text();
    assert.ok(filtr.includes(`data-karta="${a.id}"`) && !filtr.includes(`data-karta="${c.id}"`));

    // Zahodit: počty zmizí, zásoba zůstane.
    await u.A.req.post(`${C}/inventura/seznam`, { seznam: `${a.kod};9` });
    assert.match(misto(await u.A.req.post(`${C}/inventura/zahodit`, {})), /saved=zahozeno/);
    assert.equal(await ulozeny(a.id), undefined);
    assert.equal((await stav(a.id)).naSklade, 3);
  });

  test('rezervace: Odesláno vydá kus, nesledovaná objednávka hlásí chybu', async () => {
    const o = f.objednavka;
    const html = await (await u.A.req.get(`${C}?tab=rezervace`)).text();
    assert.ok(html.includes(o.order_number), 'rezervace objednávky je v přehledu');

    const res = await u.A.req.post(`${C}/objednavky/${encodeURIComponent(o.id)}/odeslano`);
    assert.equal(misto(res), `${C}?tab=rezervace&saved=odeslano`);
    const [x] = await sql`SELECT stav FROM sklad_rezervace WHERE order_id = ${o.id}`;
    assert.equal(x.stav, 'vydana');
    assert.equal((await stav(f.karta.id)).naSklade, 5);

    assert.equal(misto(await u.A.req.post(`${C}/objednavky/NESLEDOVANA-${r}/odeslano`)), `${C}?tab=rezervace&error=nesledovana`);
    assert.equal((await u.A.req.post(`${C}/objednavky/${encodeURIComponent('a b')}/odeslano`)).status, 404);
  });

  test('vratka: seznam kandidátů, víc než odešlo neprojde, vrácení přičte kus', async () => {
    const o = f.objednavka;
    const seznam = await (await u.A.req.get(`${C}/vratka`)).text();
    assert.ok(seznam.includes(`order=${encodeURIComponent(o.id)}`), 'odeslaná objednávka je mezi kandidáty');
    const formular = await (await u.A.req.get(`${C}/vratka?order=${encodeURIComponent(o.id)}`)).text();
    const klic = klicZ(formular);
    assert.ok(formular.includes(`name="pocet_${f.karta.id}"`));
    assert.match(await (await u.A.req.get(`${C}/vratka?order=NESLEDOVANA-${r}`)).text(), /Sklad tuhle objednávku nesleduje/);

    const vic = await u.A.req.post(`${C}/vratka`, { klic, order: o.id, [`pocet_${f.karta.id}`]: '2' });
    assert.equal(vic.status, 200);
    assert.match(await vic.text(), /Nejde vrátit víc kusů/);
    const res = await u.A.req.post(`${C}/vratka`, { klic, order: o.id, [`pocet_${f.karta.id}`]: '1', poznamka: 'nevyzvednuto' });
    assert.match(misto(res), /^\/obchod\/sklad\?saved=vratka&doklad=VR/);
    assert.equal((await stav(f.karta.id)).naSklade, 6);
    const znovu = await u.A.req.post(`${C}/vratka`, { klic, order: o.id, [`pocet_${f.karta.id}`]: '1' });
    assert.match(misto(znovu), /saved=opakovani/, 'druhé odeslání vratky nic nepřidá');
    assert.equal((await stav(f.karta.id)).naSklade, 6);
  });

  test('problémy: ruční vyřešení jen u otevřeného problému skladu', async () => {
    const [p] = await sql`
      INSERT INTO obchod_problemy (druh, predmet, shop_id, sklad_polozka_id, text)
      VALUES ('zaporny-stav', ${`karta:${f.karta.id}:${r}`}, ${f.shop}, ${f.karta.id}, ${`Záporný stav ${r}`}) RETURNING id`;
    const [pk] = await sql`
      INSERT INTO obchod_problemy (druh, predmet, shop_id, text)
      VALUES ('soucet-nesouhlasi', ${`obj:x-${r}`}, ${f.shop}, ${`Součet katalogu ${r}`}) RETURNING id`;
    uklid.problemy.push(p.id, pk.id);
    const html = await (await u.A.req.get(`${C}?tab=problemy`)).text();
    assert.ok(html.includes(`Záporný stav ${r}`));
    assert.ok(!html.includes(`Součet katalogu ${r}`), 'problém katalogu sklad neukazuje');

    assert.equal(misto(await u.A.req.post(`${C}/problemy/${p.id}/vyresit`)), `${C}?tab=problemy&saved=problem`);
    const [x] = await sql`SELECT vyresen_at, vyresil, jak_vyreseno FROM obchod_problemy WHERE id = ${p.id}`;
    assert.ok(x.vyresen_at);
    assert.equal(x.vyresil, u.A.id);
    assert.equal(x.jak_vyreseno, 'rucne');
    assert.equal(misto(await u.A.req.post(`${C}/problemy/${p.id}/vyresit`)), `${C}?tab=problemy&error=problem`, 'podruhé ne');
    assert.equal(misto(await u.A.req.post(`${C}/problemy/${pk.id}/vyresit`)), `${C}?tab=problemy&error=problem`, 'problém katalogu ne');
    assert.equal((await sql`SELECT vyresen_at FROM obchod_problemy WHERE id = ${pk.id}`)[0].vyresen_at, null);
  });

  test('Vést skladem: právo, založení karty, zrušení, převzetí karty, pojistky', async () => {
    await sql`INSERT INTO shop_katalog (shop_id) VALUES (${f.shop})`;
    const verze = async () => Number((await sql`SELECT verze FROM shop_katalog WHERE shop_id = ${f.shop}`)[0].verze);
    const sku = `OSW${R}-MIDORI`;
    const [p] = await sql`
      INSERT INTO katalog_produkty (shop_id, sku, slug, nazev, cena)
      VALUES (${f.shop}, ${sku}, ${`midori-${r}`}, 'Sada Midori', 9990) RETURNING id, public_id`;
    // Karta má adresu s veřejným ID (migrace 081), sklad je na záložce Zveřejnění a sklad.
    const kde = `${KAT}/${p.public_id}`;
    const url = `${kde}?tab=zverejneni`;
    const vazba = async () => sql`SELECT sklad_polozka_id, pocet FROM sklad_vazby WHERE shop_id = ${f.shop} AND sku = ${sku}`;

    // Bez práva skladu ani tlačítko, ani zápis.
    assert.doesNotMatch(await (await u.K.req.get(url)).text(), /data-vest-skladem/);
    assert.equal(misto(await u.K.req.post(`${kde}/sklad`, { vest: '1' })), `${url}&error=skladPravo`);
    assert.equal((await vazba()).length, 0);
    assert.match(await (await u.A.req.get(url)).text(), /data-vest-skladem/);

    const v0 = await verze();
    assert.equal(misto(await u.A.req.post(`${kde}/sklad`, { vest: '1' })), `${url}&saved=skladem`);
    const [v] = await vazba();
    assert.equal(v.pocet, 1);
    const [k] = await sql`SELECT kod, nazev FROM sklad_polozky WHERE id = ${v.sklad_polozka_id}`;
    assert.deepEqual({ ...k }, { kod: sku, nazev: 'Sada Midori' });
    assert.equal(await verze(), v0 + 1, 'změna zvedla verzi katalogu');
    assert.equal((await sql`SELECT count(*)::int AS n FROM katalog_udalosti WHERE produkt_id = ${p.id} AND druh = 'sklad'`)[0].n, 1);
    const detail = await (await u.A.req.get(url)).text();
    assert.match(detail, /data-sklad-produktu/);
    const kartaProduktu = await verejna(sql, adresaKarty(v.sklad_polozka_id));
    assert.ok(detail.includes(`href="${kartaProduktu}"`), 'odkaz na kartu s veřejným ID');
    assert.ok(!maStarou(detail, adresaKarty(v.sklad_polozka_id)), 'bez odkazu na kartu se starým id');
    const bezSkladu = await (await u.K.req.get(url)).text();
    assert.doesNotMatch(bezSkladu, /data-sklad-produktu/, 'zásobu bez práva skladu nevidí');
    assert.ok(!bezSkladu.includes(kartaProduktu.split('/').pop()), 'ani veřejné ID karty');

    assert.equal(misto(await u.A.req.post(`${kde}/sklad`, { vest: '1' })), `${url}&saved=skladem`, 'podruhé nic');
    assert.equal(await verze(), v0 + 1);

    assert.equal(misto(await u.A.req.post(`${kde}/sklad`, { vest: '0' })), `${url}&saved=bezSkladu`);
    assert.equal((await vazba()).length, 0);
    assert.equal((await sql`SELECT count(*)::int AS n FROM sklad_polozky WHERE id = ${v.sklad_polozka_id}`)[0].n, 1, 'karta zůstala');

    assert.equal(misto(await u.A.req.post(`${kde}/sklad`, { vest: '1' })), `${url}&saved=sklademExistujici`);
    assert.equal((await vazba())[0].sklad_polozka_id, v.sklad_polozka_id, 'převzala stejnou kartu');

    // Zveřejněný produkt v ostrém skladu vazbu neztratí.
    await sql`UPDATE katalog_produkty SET zverejneno = TRUE, poprve_zverejneno_at = now() WHERE id = ${p.id}`;
    assert.equal(misto(await u.A.req.post(`${kde}/sklad`, { vest: '0' })), `${url}&error=skladOstry`);
    // Zpět na koncept (jen v testu: poprvé zveřejněný produkt by nešel smazat z jiného důvodu).
    await sql`UPDATE katalog_produkty SET zverejneno = FALSE, poprve_zverejneno_at = NULL WHERE id = ${p.id}`;

    // Karta s pohybem vazbu neztratí.
    await S.transakceSkladu(sql, (tx) => S.prijem(tx, { radky: [{ kartaId: v.sklad_polozka_id, pocet: 1, cena: null }] }));
    assert.equal(misto(await u.A.req.post(`${kde}/sklad`, { vest: '0' })), `${url}&error=skladPohyby`);
    assert.equal((await vazba()).length, 1);
    assert.equal(misto(await u.A.req.post(`${kde}/smazat`)), `${url}&error=vazbaNelzeSmazat`, 'produkt se skladem nejde smazat');
  });

  async function objednavka(polozky) {
    const id = `TEST-SKW-${r}-${++n}`;
    const [o] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price, paid_at, created_at)
      VALUES (${id}, ${f.shop}, ${`${R}${n}`}, 'Přijata', ${S.PLATBA_PREVODEM}, ${`skw-${r}@example.invalid`}, 1000, now(), now())
      RETURNING id, shop_id, created_at, order_number`;
    for (const [sku, quantity] of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, ${sku}, 'Zboží', ${quantity}, 1000)`;
    }
    return o;
  }

  function sleduj(o) {
    return S.transakceSkladu(sql, async (t) => {
      await S.zamkniObjednavku(t, o.id);
      await S.zacniSledovat(t, o, 'dorovnani');
      return S.srovnejObjednavku(t, o.id);
    });
  }

  test('Evidence: nová karta, vazby, karty z prodaného zboží, příjem k faktuře, výdejka a vratka', async () => {
    const [e] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`evw-${r}`}, ${`Evidence web ${r}`}, 'https://evw.example.invalid', TRUE) RETURNING id`;
    uklid.shops.push(e.id);
    const o1 = `TEST-SKW-${r}-${++n}`;
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price)
      VALUES (${o1}, ${e.id}, ${`${R}${n}`}, 'Přijata', ${S.PLATBA_PREVODEM}, ${`evw-${r}@example.invalid`}, 300)`;
    for (const [sku, quantity, name, kod] of [[`evw-${r}-a`, 2, 'Příze A', 'A100'], [`EVW-${R}-B`, 1, 'Příze B', ''], ['DOPRAVA', 1, 'Doprava', '']]) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price, supplier_code) VALUES (${o1}, ${sku}, ${name}, ${quantity}, 100, ${kod})`;
    }

    // Nová karta ručně, s vazbou SKU.
    assert.match(await (await u.A.req.get(`${C}/karty/nova`)).text(), /data-formular="karta"/);
    assert.match(await (await u.A.req.post(`${C}/karty/nova`, { nazev: '' })).text(), /Vyplňte název karty/);
    assert.match(await (await u.A.req.post(`${C}/karty/nova`, { nazev: 'X', sku: 'X-1' })).text(), /Vyberte e-shop/);
    const res = await u.A.req.post(`${C}/karty/nova`, {
      nazev: `Ruční ${r}`, kod_dodavatele: `evw-${r}-ruc`, eshop: String(e.id), sku: `evw-${r}-r`, pocet: '2',
    });
    // Po založení rovnou na veřejnou adresu karty.
    assert.match(misto(res), /^\/obchod\/sklad\/karty\/[0-9a-f]{32}\?saved=karta-nova$/);
    const rucni = await idZAdresy(sql, misto(res));
    assert.equal(typeof rucni, 'number', 'veřejné ID patří kartě');
    uklid.karty.push(rucni);
    const karta = await verejna(sql, adresaKarty(rucni));
    assert.equal(misto(res), `${karta}?saved=karta-nova`);
    const [kr] = await sql`SELECT kod, kod_dodavatele FROM sklad_polozky WHERE id = ${rucni}`;
    assert.deepEqual([kr.kod, kr.kod_dodavatele], [`EVW-${R}-RUC`, `evw-${r}-ruc`], 'kód z kódu dodavatele');
    assert.match(await (await u.A.req.post(`${C}/karty/nova`, { nazev: 'Y', kod: `EVW-${R}-RUC` })).text(), /už existuje/);

    // Karta: vazby přidat a odebrat, kód dodavatele. Stará adresa (záložka, e-mail)
    // přesměruje na veřejnou i s dotazem.
    let html = await otevri(u.A, `${adresaKarty(rucni)}?saved=karta-nova`);
    assert.ok(html.includes(`EVW-${R}-R`) && html.includes('2 ks karty v jednom kusu'));
    assert.match(html, /Karta založena/);
    // Formuláře karty posílají na veřejnou adresu, přesměrování se na ni vrací.
    const zpet = (res, vzor) => {
      assert.ok(misto(res).startsWith(`${karta}?`), `${misto(res)}: zpět na veřejnou adresu karty`);
      assert.match(misto(res), vzor);
    };
    zpet(await u.A.req.post(`${karta}/vazby`, { eshop: String(e.id), sku: 'DOPRAVA' }), /error=sku/);
    zpet(await u.A.req.post(`${karta}/vazby`, { eshop: '', sku: 'X' }), /error=eshop/);
    zpet(await u.A.req.post(`${karta}/vazby`, { eshop: String(e.id), sku: `evw-${r}-r2` }), /saved=vazba#vazby/);
    zpet(await u.A.req.post(`${karta}/vazby/odebrat`, { eshop: String(e.id), sku: `EVW-${R}-R2` }), /saved=vazba-odebrana/);
    zpet(await u.A.req.post(`${karta}/vazby/odebrat`, { eshop: String(e.id), sku: `EVW-${R}-R2` }), /error=vazba/);
    zpet(await u.A.req.post(karta, { nazev: `Ruční ${r}`, kod_dodavatele: 'x'.repeat(61) }), /error=kod-dodavatele/);
    // Stránka otevřená před nasazením posílá na starou adresu: projde taky.
    zpet(await u.A.req.post(`${adresaKarty(rucni)}/vazby`, { eshop: String(e.id), sku: `evw-${r}-r3` }), /saved=vazba#vazby/);
    zpet(await u.A.req.post(`${adresaKarty(rucni)}/vazby/odebrat`, { eshop: String(e.id), sku: `EVW-${R}-R3` }), /saved=vazba-odebrana/);
    assert.deepEqual((await sql`SELECT sku FROM sklad_vazby WHERE sklad_polozka_id = ${rucni}`).map((x) => x.sku), [`EVW-${R}-R`], 'zůstala jen vazba ze založení');

    // Karty z prodaného zboží: bez pomocných řádků, server bere data z databáze.
    html = await (await u.A.req.get(`${C}/z-prodeje?eshop=${e.id}`)).text();
    assert.ok(html.includes(`data-sku="EVW-${R}-A"`) && html.includes(`data-sku="EVW-${R}-B"`));
    assert.ok(!html.includes('data-sku="DOPRAVA"'));
    assert.match(misto(await u.A.req.post(`${C}/z-prodeje`, { eshop: String(e.id) })), /error=vyber/);
    const zp = await u.A.req.post(`${C}/z-prodeje`, [['eshop', String(e.id)], ['sku', `EVW-${R}-A`], ['sku', `EVW-${R}-B`], ['sku', 'DOPRAVA']]);
    assert.equal(misto(zp), `${C}?saved=z-prodeje&pocet=2`);
    const nove = await sql`
      SELECT p.id, p.kod, p.nazev, p.kod_dodavatele, v.sku FROM sklad_polozky p JOIN sklad_vazby v ON v.sklad_polozka_id = p.id
       WHERE v.shop_id = ${e.id} AND p.kod IN (${`EVW-${R}-A`}, ${`EVW-${R}-B`}) ORDER BY p.kod`;
    uklid.karty.push(...nove.map((x) => x.id));
    assert.deepEqual(nove.map((x) => [x.kod, x.nazev, x.kod_dodavatele, x.sku]),
      [[`EVW-${R}-A`, 'Příze A', 'A100', `EVW-${R}-A`], [`EVW-${R}-B`, 'Příze B', '', `EVW-${R}-B`]]);
    assert.ok(!(await (await u.A.req.get(`${C}/z-prodeje?eshop=${e.id}`)).text()).includes(`data-sku="EVW-${R}-A"`), 'už má kartu');
    const [ka, kb] = nove.map((x) => x.id);

    // Příjem k přijaté faktuře a srovnání se základem faktury.
    const P = `TEST-SKW-P-${r}`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, supplier, issue_date, amount, vat_amount, total_amount)
      VALUES (${P}, 'received', ${`P${R}`}, 'VLNA - HEP s.r.o.', '2026-12-02', 500, 105, 605)`;
    try {
      html = await (await u.A.req.get(`${C}/prijem?faktura=${P}`)).text();
      assert.ok(html.includes(`data-faktura-prijmu="${P}"`) && html.includes(`name="faktura" value="${P}"`));
      assert.ok(html.includes('value="VLNA - HEP s.r.o."'), 'dodavatel z faktury');
      assert.ok(html.includes('list="karty-navrhy"'), 'karta se v příjmu píše s návrhy');
      const navrhy = await (await u.A.req.get(`${C}/karty/hledat?q=${encodeURIComponent(`EVW-${R}-A`)}`)).json();
      assert.deepEqual(navrhy.karty.map((k) => [k.kod, k.kodDodavatele]), [[`EVW-${R}-A`, 'A100']], 'návrh ukazuje kód dodavatele');
      assert.match(await (await u.A.req.get(`${C}/prijem?faktura=NENI-${r}`)).text(), /Přijatá faktura nenalezena/);
      const pr = await u.A.req.post(`${C}/prijem`, { klic: klicZ(html), faktura: P, karta_0: `EVW-${R}-A`, pocet_0: '10', cena_0: '40' });
      // Příjemka k faktuře: přesměrování rovnou na veřejnou adresu dokladu.
      assert.match(misto(pr), /^\/obchod\/sklad\/doklady\/[0-9a-f]{32}\?saved=prijem$/);
      const prijemka = await idZAdresy(sql, misto(pr));
      assert.equal((await sql`SELECT faktura_id FROM sklad_doklady WHERE id = ${prijemka}`)[0]?.faktura_id, P, 'veřejné ID patří příjemce k faktuře');
      assert.equal(misto(pr), `${await verejna(sql, adresaDokladu(prijemka))}?saved=prijem`);
      let detail = await (await u.A.req.get(misto(pr))).text();
      assert.match(detail, /data-srovnani-faktury="nesedi"/);
      assert.match(detail, /Rozdíl 100,00/);
      assert.ok(detail.includes(`href="${await verejna(sql, adresaKarty(ka))}"`), 'řádek příjemky vede na veřejnou adresu karty');
      assert.ok(!maStarou(detail, adresaKarty(ka)), 'příjemka bez adresy karty se starým id');
      // Odkaz na detail faktury má veřejné ID (src/verejne-adresy.js).
      const faktura = await verejna(sql, `/ucetnictvi/prijate-faktury/${P}`);
      assert.notEqual(faktura, `/ucetnictvi/prijate-faktury/${P}`);
      assert.ok(detail.includes(faktura));
      const html2 = await (await u.A.req.get(`${C}/prijem?faktura=${P}`)).text();
      assert.match(html2, /Už naskladněno/);
      const pr2 = await u.A.req.post(`${C}/prijem`, { klic: klicZ(html2), faktura: P, karta_0: `EVW-${R}-B`, pocet_0: '2', cena_0: '50' });
      const prijemka2 = await idZAdresy(sql, misto(pr2));
      assert.equal(misto(pr2), `${await verejna(sql, adresaDokladu(prijemka2))}?saved=prijem`);
      detail = await (await u.A.req.get(misto(pr2))).text();
      assert.match(detail, /data-srovnani-faktury="sedi"/);
      const fa = await (await u.A.req.get(faktura)).text();
      assert.match(fa, /data-sklad-faktury/);
      assert.match(fa, /data-naskladnit/);
      assert.match(fa, /Součet příjemek sedí/);
      // Příjemky na detailu faktury vedou na veřejnou adresu dokladu.
      const prijemky = await verejne(sql, [prijemka, prijemka2].map(adresaDokladu));
      for (const [i, id] of [prijemka, prijemka2].entries()) {
        assert.ok(fa.includes(`href="${prijemky[i]}"`), `příjemka ${id} s veřejným ID`);
        assert.ok(!maStarou(fa, adresaDokladu(id)), `příjemka ${id} bez staré adresy`);
      }
      const fb = await u.B.req.get(faktura);
      if (fb.status === 200) {
        const fbHtml = await fb.text();
        assert.doesNotMatch(fbHtml, /data-naskladnit|data-sklad-faktury/, 'bez obchod.sklad nic');
        for (const adresa of prijemky) assert.ok(!fbHtml.includes(adresa.split('/').pop()), 'ani veřejné ID příjemky');
      }

      // Evidence: výdejka podle vystavené faktury objednávky (tik), pak vratka formulářem.
      await sql`UPDATE shop_sklad SET rezim = 'evidence', sledovat_od = now(), faktury_od = '2026-12-01' WHERE shop_id = ${e.id}`;
      await sql`
        INSERT INTO accounting_invoices (id, type, number, order_id, shop_id, issue_date, source)
        VALUES (${`TEST-SKW-F-${r}`}, 'issued', ${`F${R}`}, ${o1}, ${e.id}, '2026-12-05', 'eshop')`;
      const v = await tikObchodu(sql, tichy, { jenEshopy: [e.id], odeslat: false, uklid: null, ted: NOC });
      assert.equal(v.vydejek, 1);
      assert.deepEqual([(await stav(ka)).naSklade, (await stav(kb)).naSklade], [8, 1]);
      assert.match(await (await u.A.req.get(`${C}?tab=doklady`)).text(), /Výdejka/);
      assert.ok((await (await u.A.req.get(`${C}/vratka`)).text()).includes(`order=${encodeURIComponent(o1)}`));
      const vf = await (await u.A.req.get(`${C}/vratka?order=${encodeURIComponent(o1)}`)).text();
      assert.ok(vf.includes(`name="pocet_${ka}"`));
      const vres = await u.A.req.post(`${C}/vratka`, { klic: klicZ(vf), order: o1, [`pocet_${ka}`]: '1' });
      assert.match(misto(vres), /saved=vratka&doklad=VR/);
      assert.equal((await stav(ka)).naSklade, 9);

      // Inventura jen s kartami e-shopu.
      const inv = await (await u.A.req.get(`${C}/inventura?eshop=${e.id}`)).text();
      assert.ok(inv.includes(`data-karta="${ka}"`));
      assert.ok(!inv.includes(`data-karta="${f.karta.id}"`));
    } finally {
      await sql`DELETE FROM accounting_invoices WHERE id IN (${P}, ${`TEST-SKW-F-${r}`})`;
    }
  });
});
