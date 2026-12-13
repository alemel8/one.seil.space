// Sortiment Dílny, etapa P5 vypnutí Airtable (src/sortiment-sklad.js,
// src/sortiment.js, src/sortiment-vlnahep-denne.js). Hlídá:
//
//  - interní sklad variant po přepnutí ze skladu One SEIL: na skladě minus
//    nevyfakturované objednávky (bez storna, čekající karty, výdejek, starých
//    objednávek a faktur z doby před inventurou), balíček přes vazbu, SKU bez
//    karty 0, záporný stav 0; `bez_objednavky` pro odpis webu;
//  - ETag s otiskem kusů: beze změny 304, nová objednávka ho změní;
//  - přepnutí Dílny chce sklad v režimu Evidence s datem „faktury od“;
//  - správa: Skladem po přepnutí jen ke čtení, seznam a karta Napojení webu;
//  - položka balíčku: varianta, nebo produkt (jednoZ);
//  - denní import Vlna-Hep: okno, pauza po chybě, nejvýš 3 pokusy, push.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/sortiment-p5.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { SCHEMATA, dotazSortimentu, etagSortimentu, tabulkaSchematu } from '../src/sortiment.js';
import { otiskKusu, procNeniSklad } from '../src/sortiment-sklad.js';
import { planImportu, zapisImport, ChybaImportu } from '../src/sortiment-import-airtable.js';
import { PROC_AIRTABLE, PROC_SKLAD, nastavSortiment, procNeupravit, zalozZaznam } from '../src/sortiment-sprava.js';
import { POKUSU_ZA_DEN, adresaFeedu, tikImportuVlnaHep } from '../src/sortiment-vlnahep-denne.js';
import { prazskyCas } from '../src/prazsky-cas.js';
import * as S from '../src/sklad.js';

const D = SCHEMATA.dilna;
const T = SCHEMATA.toneracek;
const r = crypto.randomBytes(4).toString('hex');
const R = r.toUpperCase();
const rid = (znak, n = 0) => `rec${znak}${String(n).padStart(13, '0')}`;
const tab = (schema, klic) => tabulkaSchematu(schema, klic);
const def = (schema, tabulka, klic) => tab(schema, tabulka).pole.find((p) => p.klic === klic);

describe('sklad sortimentu bez databáze', () => {
  test('bez_objednavky jen se SKU a v platném tvaru', () => {
    assert.equal(dotazSortimentu(D, { sku: 'VH-1', bez_objednavky: 'mk3abc12x' }).bezObjednavky, 'mk3abc12x');
    assert.deepEqual(dotazSortimentu(D, { bez_objednavky: 'mk3abc12x' }), { chyba: 'bez_objednavky' });
    assert.deepEqual(dotazSortimentu(D, { id: rid('V', 1), bez_objednavky: 'x' }), { chyba: 'bez_objednavky' });
    assert.deepEqual(dotazSortimentu(D, { sku: 'VH-1', bez_objednavky: 'a b' }), { chyba: 'bez_objednavky' });
    assert.deepEqual(dotazSortimentu(D, { sku: 'VH-1', bez_objednavky: '' }), { chyba: 'bez_objednavky' });
    assert.equal(dotazSortimentu(D, { sku: 'VH-1' }).bezObjednavky, null);
  });

  test('ETag s otiskem kusů; otisk nezávisí na pořadí a změní se s každým kusem', () => {
    assert.equal(etagSortimentu(7, 12, null, 'Ab_9'), '"s7-12-kAb_9"');
    assert.equal(etagSortimentu(7, 12), '"s7-12"');
    const a = otiskKusu(new Map([['VH-1', 3], ['VH-2', 0]]));
    assert.equal(a, otiskKusu(new Map([['VH-2', 0], ['VH-1', 3]])));
    assert.notEqual(a, otiskKusu(new Map([['VH-1', 2], ['VH-2', 0]])));
    assert.match(a, /^[A-Za-z0-9_-]{12}$/);
  });

  test('sklad pro web jde použít jen v režimu Evidence a výš s datem faktur', () => {
    assert.equal(procNeniSklad(undefined), 'vypnuto');
    assert.equal(procNeniSklad({ rezim: 'vypnuto', faktury_od: '2026-12-20' }), 'vypnuto');
    assert.equal(procNeniSklad({ rezim: 'evidence', faktury_od: null }), 'bez-data');
    assert.equal(procNeniSklad({ rezim: 'evidence', faktury_od: '2026-12-20' }), null);
  });

  test('Skladem Dílny po přepnutí počítá sklad One SEIL; Toneráčku se to netýká', () => {
    assert.equal(procNeupravit(D, tab(D, 'varianty'), def(D, 'varianty', 'skladem'), 'one-seil'), PROC_SKLAD);
    assert.equal(procNeupravit(D, tab(D, 'varianty'), def(D, 'varianty', 'skladem'), 'airtable'), PROC_AIRTABLE);
    assert.equal(procNeupravit(D, tab(D, 'varianty'), def(D, 'varianty', 'skladem'), 'one-seil', { novy: true }), PROC_SKLAD);
    assert.equal(procNeupravit(D, tab(D, 'varianty'), def(D, 'varianty', 'skladDodavatele'), 'one-seil'), null);
    assert.equal(T.skladZeSkladu, undefined);
  });

  test('položka balíčku: varianta a produkt nejsou povinné samy, jen jedno z nich', () => {
    const t = tab(D, 'polozkyBalicku');
    assert.deepEqual(t.jednoZ, [['varianta', 'produkt']]);
    assert.ok(!def(D, 'polozkyBalicku', 'varianta').povinne);
    assert.ok(!def(D, 'polozkyBalicku', 'produkt').povinne);
  });

  test('adresa feedu jen https', () => {
    assert.equal(adresaFeedu({}), null);
    assert.equal(adresaFeedu({ VLNAHEP_FEED_URL: 'http://x.invalid/f' }), null);
    assert.equal(adresaFeedu({ VLNAHEP_FEED_URL: ' https://x.invalid/f?t=1 ' }), 'https://x.invalid/f?t=1');
  });
});

describe('P5 proti databázi a serveru', { skip: PRESKOCIT }, () => {
  let sql;
  const shopy = [];
  const karty = [];
  const doklady = [];
  const lide = [];
  const sessions = [];
  const ctx = {};
  let n = 0;

  const prefix = `TEST-P5-${r}-`;
  const tx = (fn) => S.transakceSkladu(sql, fn);

  async function call(cesta, headers = {}) {
    const res = await fetch(BASE + cesta, { headers: { ...headers, authorization: `Bearer ${ctx.klic}` } });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body, headers: res.headers };
  }

  function rec(tabulka, id, pole) {
    const t = tab(D, tabulka);
    const fields = Object.fromEntries(Object.entries(pole).map(([k, v]) => [t.pole.find((p) => p.klic === k).airtable, v]));
    return { id, createdTime: '2026-11-01T08:00:00.000Z', fields };
  }

  async function karta(sku, { pocet = 1, naSklade = 0, kartaId = null } = {}) {
    let id = kartaId;
    if (!id) {
      ({ id } = await tx((t) => S.zalozKartu(t, { kod: `P5-${R}-${++n}`, nazev: `Karta ${n}` })));
      karty.push(id);
    }
    await tx((t) => S.pridejVazbu(t, { shopId: ctx.shop, sku, kartaId: id, pocet }));
    if (naSklade) {
      const d = await tx((t) => S.prijem(t, { radky: [{ kartaId: id, pocet: naSklade, cena: 10 }] }));
      doklady.push(d.id);
    }
    return id;
  }

  async function objednavka(polozky, { status = 'Přijata', vytvoreno = null } = {}) {
    const id = `${prefix}${++n}`;
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price, created_at)
      VALUES (${id}, ${ctx.shop}, ${`P5${R}${n}`}, ${status}, ${S.PLATBA_PREVODEM}, ${`p5-${r}@example.invalid`}, 100,
              ${vytvoreno ? sql`${vytvoreno}::timestamptz` : sql`now()`})`;
    for (const [sku, quantity] of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, ${sku}, 'Zboží', ${quantity}, 100)`;
    }
    return id;
  }

  async function faktura(orderId, datum) {
    const id = `${prefix}F${++n}`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, status, order_id, shop_id, issue_date, amount, source)
      VALUES (${id}, 'issued', ${`F${R}${n}`}, 'Nezaplacena', ${orderId}, ${ctx.shop}, ${datum}::date, 100, 'eshop')`;
    return id;
  }

  async function clovek(jmeno, { admin = false } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`p5-${jmeno}-${r}@example.invalid`}, 'x', ${jmeno}, 'Test', ${admin}, TRUE)
      RETURNING id`;
    lide.push(u.id);
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, 'obchod.katalog', TRUE)`;
    const { sid, cookie } = await prihlas(sql, u.id);
    sessions.push(sid);
    return { id: u.id, req: pozadavky(cookie) };
  }

  const nastav = (akce) => sql.begin((t) => nastavSortiment(t, ctx.shop, akce, {}));
  const skladem = (body) => Object.fromEntries(body.tabulky.varianty.map((z) => [z.pole.sku, z.pole.skladem]));

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await serverBezi();
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`test-p5-${r}`}, ${`Test P5 ${r}`}, 'https://example.invalid', TRUE)
      RETURNING id, slug`;
    shopy.push(shop.id);
    ctx.shop = shop.id;
    ctx.slug = shop.slug;
    ctx.klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label)
              VALUES (${shop.id}, ${crypto.createHash('sha256').update(ctx.klic).digest('hex')}, 'test')`;

    const data = Object.fromEntries(D.tabulky.map((t) => [t.klic, []]));
    data.produkty = [rec('produkty', rid('P', 1), { nazev: `Lofoty ${r}`, slug: `lofoty-${r}`, zobrazeno: true })];
    data.varianty = [
      rec('varianty', rid('V', 1), { sku: `VH-${R}1`, produkt: [rid('P', 1)], skladem: 4, cena: 189 }),
      rec('varianty', rid('V', 2), { sku: `VH-${R}2`, produkt: [rid('P', 1)], skladem: 0, cena: 189 }),
      rec('varianty', rid('V', 3), { sku: `VH-${R}3`, produkt: [rid('P', 1)], skladem: 7, cena: 189 }),
    ];
    data.balicky = [rec('balicky', rid('B', 1), { nazev: `Začínáme ${r}`, sku: `DV-${R}B1`, slug: `zaciname-${r}` })];
    data.polozkyBalicku = [rec('polozkyBalicku', rid('L', 1), { oznaceni: 'Lofoty ×2', balicek: [rid('B', 1)], varianta: [rid('V', 1)], mnozstvi: 2 })];
    await sql.begin((t) => zapisImport(t, shop.id, 'dilna', planImportu(D, data)));
    await sql`UPDATE sortiment_eshopu SET api = TRUE WHERE shop_id = ${shop.id}`;
  });

  after(async () => {
    if (!sql) return;
    if (sessions.length) await sql`DELETE FROM session WHERE sid = ANY(${sessions})`;
    if (lide.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${lide})`;
      await sql`DELETE FROM users WHERE id = ANY(${lide})`;
    }
    await sql`DELETE FROM obchod_problemy WHERE order_id LIKE ${`${prefix}%`} OR shop_id = ANY(${shopy}) OR sklad_polozka_id = ANY(${karty})`;
    const vydejky = (await sql`SELECT id FROM sklad_doklady WHERE order_id LIKE ${`${prefix}%`}`).map((x) => x.id);
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${karty})`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${[...doklady, ...vydejky]})`;
    await sql`DELETE FROM accounting_invoices WHERE id LIKE ${`${prefix}%`}`;
    await sql`DELETE FROM shop_orders WHERE id LIKE ${`${prefix}%`}`;
    await sql`DELETE FROM sklad_vazby WHERE shop_id = ANY(${shopy})`;
    await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${shopy})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopy})`;
    if (karty.length) await sql`DELETE FROM sklad_polozky WHERE id = ANY(${karty})`;
    await sql.end();
  });

  test('před přepnutím vydává API uložený sklad (kopie z Airtable)', async () => {
    const res = await call('/api/eshop/sortiment');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.sklad, 'zaznamy');
    assert.equal(res.body.skladRezim, undefined);
    assert.deepEqual(skladem(res.body), { [`VH-${R}1`]: 4, [`VH-${R}2`]: 0, [`VH-${R}3`]: 7 });
    assert.doesNotMatch(res.headers.get('etag'), /-k/);
  });

  test('přepnutí Dílny chce sklad v režimu Evidence s datem faktur', async () => {
    assert.deepEqual(await nastav('prepnout'), { chyba: 'prepnuti-bez-skladu' });
    await sql`INSERT INTO shop_sklad (shop_id, rezim) VALUES (${ctx.shop}, 'vypnuto')`;
    assert.deepEqual(await nastav('prepnout'), { chyba: 'prepnuti-bez-skladu' });
    await sql`UPDATE shop_sklad SET rezim = 'evidence', sledovat_od = now() - interval '1 day', faktury_od = CURRENT_DATE - 1 WHERE shop_id = ${ctx.shop}`;
    const v = await nastav('prepnout');
    assert.equal(v.ok, true, JSON.stringify(v));
    const [u] = await sql`SELECT text FROM sortiment_udalosti WHERE shop_id = ${ctx.shop} AND druh = 'nastaveni' ORDER BY id DESC LIMIT 1`;
    assert.match(u.text, /přepnut na One SEIL/);
  });

  test('sklad One SEIL: na skladě minus nevyfakturované objednávky', async () => {
    const [{ od }] = await sql`SELECT to_char(faktury_od, 'YYYY-MM-DD') AS od FROM shop_sklad WHERE shop_id = ${ctx.shop}`;
    ctx.k1 = await karta(`VH-${R}1`, { naSklade: 10 });
    ctx.k2 = await karta(`VH-${R}2`, { naSklade: 3 });
    await karta(`DV-${R}B1`, { kartaId: ctx.k1, pocet: 2 });

    ctx.o1 = await objednavka([[`VH-${R}1`, 2]]);
    await objednavka([[`VH-${R}1`, 5]], { status: 'Čeká na platbu' });
    await objednavka([[`VH-${R}1`, 1]], { status: 'Stornována' });
    await objednavka([[`VH-${R}1`, 1]], { status: 'Platba se nezdařila' });
    // Vyfakturovaná po inventuře: výdejka odepsala kus z karty, objednávka se už neodečítá.
    const o4 = await objednavka([[`VH-${R}2`, 1]], { status: 'Vyřízena' });
    const f4 = await faktura(o4, od);
    const vy = await tx((t) => S.vydejka(t, f4));
    assert.equal(vy.vydano, 1);
    // Stará nevyfakturovaná objednávka a objednávka vyfakturovaná před inventurou se neodečítají.
    await objednavka([[`VH-${R}1`, 1]], { vytvoreno: `${od}T10:00:00+01:00`, status: 'Přijata' })
      .then((id) => sql`UPDATE shop_orders SET created_at = ${od}::date - 40 WHERE id = ${id}`);
    const o6 = await objednavka([[`VH-${R}1`, 1]], { status: 'Vyřízena' });
    await faktura(o6, `${od}`).then((id) => sql`UPDATE accounting_invoices SET issue_date = ${od}::date - 2 WHERE id = ${id}`);
    // Balíček odečte z karty první varianty 2 kusy.
    await objednavka([[` dv-${r}b1 `, 1]]);

    const res = await call('/api/eshop/sortiment');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.sklad, 'one-seil');
    assert.equal(res.body.skladRezim, 'evidence');
    assert.equal(res.body.skladOd, od);
    assert.deepEqual(skladem(res.body), { [`VH-${R}1`]: 10 - 2 - 2, [`VH-${R}2`]: 3 - 1, [`VH-${R}3`]: 0 }, 'SKU bez karty má 0');
    assert.match(res.headers.get('etag'), /^"s\d+-\d+-k[A-Za-z0-9_-]{12}"$/);
    ctx.etag = res.headers.get('etag');

    const vysek = await call(`/api/eshop/sortiment?sku=${encodeURIComponent(`vh-${r}1`)}&bez_objednavky=${encodeURIComponent(ctx.o1)}`);
    assert.equal(vysek.status, 200);
    assert.equal(vysek.headers.get('cache-control'), 'no-store');
    assert.deepEqual(skladem(vysek.body), { [`VH-${R}1`]: 8 }, 'bez kusů vlastní objednávky');
    assert.equal((await call(`/api/eshop/sortiment?bez_objednavky=${ctx.o1}`)).status, 400);
  });

  test('ETag: beze změny 304, nová objednávka změní otisk; záporný stav je 0', async () => {
    const stejne = await call('/api/eshop/sortiment', { 'if-none-match': ctx.etag });
    assert.equal(stejne.status, 304);
    await objednavka([[`VH-${R}2`, 10]]);
    const nove = await call('/api/eshop/sortiment', { 'if-none-match': ctx.etag });
    assert.equal(nove.status, 200);
    assert.notEqual(nove.headers.get('etag'), ctx.etag);
    assert.equal(skladem(nove.body)[`VH-${R}2`], 0);
  });

  test('položka balíčku: bez varianty i produktu nejde, s variantou ano', async () => {
    const zaklad = { p_oznaceni: 'Jehlice', p_balicek: rid('B', 1), p_mnozstvi: '1' };
    assert.deepEqual(await sql.begin((t) => zalozZaznam(t, ctx.shop, 'polozkyBalicku', zaklad, {})), { chyba: 'jedno-z', pole: 'varianta' });
    const v = await sql.begin((t) => zalozZaznam(t, ctx.shop, 'polozkyBalicku', { ...zaklad, p_varianta: rid('V', 2) }, {}));
    assert.equal(v.ok, true, JSON.stringify(v));
  });

  describe('stránky', () => {
    before(async () => {
      ctx.spravce = await clovek('Spravce', { admin: true });
      ctx.k = await clovek('Katalog');
    });

    test('seznam a detail ukazují spočítaný sklad; Skladem nejde upravit', async () => {
      const seznam = await (await ctx.k.req.get(`/obchod/katalog/sortiment?eshop=${ctx.slug}&t=varianty`)).text();
      assert.match(seznam, new RegExp(`VH-${R}3`));
      // Stará adresa (rec… a ?eshop=) přesměruje na veřejnou, dotaz zůstane.
      const stara = await ctx.k.req.get(`/obchod/katalog/sortiment/${rid('V', 3)}?eshop=${ctx.slug}&upravit=1`);
      assert.equal(stara.status, 302);
      assert.match(stara.headers.get('location'), /^\/obchod\/katalog\/sortiment\/[0-9a-f]{32}\?upravit=1$/);
      const detail = await (await ctx.k.req.get(stara.headers.get('location'))).text();
      assert.match(detail, /Počítá sklad One SEIL/);
      assert.doesNotMatch(detail, /name="p_skladem"/);
    });

    test('karta Napojení webu: interní sklad a import Vlna-Hep; ruční import jen správce a s feedem', async () => {
      const html = await (await ctx.spravce.req.get(`/obchod/katalog/sortiment?eshop=${ctx.slug}`)).text();
      assert.match(html, /data-napojeni-sklad>Počítá sklad One SEIL \(Evidence, faktury od/);
      assert.match(html, /data-import-vlnahep/);
      assert.equal((await ctx.k.req.post('/obchod/katalog/sortiment/import-vlnahep', { eshop: ctx.slug })).status, 403);
      // Testovací server feed nemá; s ním by tlačítko stáhlo skutečný feed, proto se zkouší jen bez něj.
      if (/Chybí adresa feedu/.test(html)) {
        const res = await ctx.spravce.req.post('/obchod/katalog/sortiment/import-vlnahep', { eshop: ctx.slug });
        assert.equal(res.status, 302);
        assert.match(res.headers.get('location'), /error=import-bez-feedu/);
      }
    });
  });

  describe('denní import Vlna-Hep', () => {
    const datum = prazskyCas().datum;
    const v = (hhmm) => new Date(`${datum}T${hhmm}:00+01:00`);
    const env = { VLNAHEP_FEED_URL: 'https://feed.invalid/partnerFeed?token=TAJNE' };
    const nase = (spustene) => spustene.filter((x) => x.shopId === ctx.shop);
    let pushu = 0;
    let stazeni = 0;
    const volby = {
      stahni: async (adresa) => { stazeni += 1; assert.equal(adresa, env.VLNAHEP_FEED_URL); throw new ChybaImportu('Feed odpověděl 503.'); },
      push: async (zprava) => { pushu += 1; assert.doesNotMatch(JSON.stringify(zprava), /TAJNE/); },
    };
    const tik = (hhmm, e = env) => tikImportuVlnaHep(sql, null, { env: e, ted: v(hhmm), ...volby }).then(nase);

    test('bez adresy, s VLNAHEP_IMPORT=0 a před 4:30 se nic nespouští', async () => {
      assert.deepEqual(await tik('05:00', {}), []);
      assert.deepEqual(await tik('05:00', { ...env, VLNAHEP_IMPORT: '0' }), []);
      assert.deepEqual(await tik('04:29'), []);
      assert.equal(stazeni, 0);
    });

    test('chyba: událost a push, další pokus nejdřív za hodinu, nejvýš 3× za den', async () => {
      assert.deepEqual(await tik('04:31'), [{ shopId: ctx.shop, ok: false }]);
      assert.equal(pushu, 1);
      const [u] = await sql`SELECT text, detail FROM sortiment_udalosti WHERE shop_id = ${ctx.shop} AND druh = 'import' ORDER BY id DESC LIMIT 1`;
      assert.equal(u.text, 'Import Vlna-Hep se nepovedl: Feed odpověděl 503.');
      assert.deepEqual([u.detail.zdroj, u.detail.ok, u.detail.rucne], ['vlnahep', false, false]);
      assert.deepEqual(await tik('05:20'), [], 'pauza po chybě');
      assert.deepEqual(await tik('05:32'), [{ shopId: ctx.shop, ok: false }]);
      assert.deepEqual(await tik('06:40'), [{ shopId: ctx.shop, ok: false }]);
      assert.equal(POKUSU_ZA_DEN, 3);
      assert.deepEqual(await tik('09:00'), [], 'po třech pokusech už ne');
      assert.equal(stazeni, 3);
    });

    test('po úspěšném importu ten den už ne', async () => {
      await sql`DELETE FROM sortiment_udalosti WHERE shop_id = ${ctx.shop} AND druh = 'import' AND detail->>'zdroj' = 'vlnahep'`;
      await sql`
        INSERT INTO sortiment_udalosti (shop_id, druh, text, detail, created_at)
        VALUES (${ctx.shop}, 'import', 'Import Vlna-Hep: založeno 0, upraveno 3, vyřazeno 0', ${sql.json({ zdroj: 'vlnahep', zalozeno: 0, upraveno: 3, vyrazeno: 0 })}, ${v('04:40')})`;
      assert.deepEqual(await tik('10:00'), []);
      assert.equal(stazeni, 3);
    });
  });
});
