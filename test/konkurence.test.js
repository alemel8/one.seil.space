// Ceny konkurence a cenové sloupce Katalogu (src/konkurence*.js,
// src/sortiment-ceny.js): robots.txt, mapa webu, cena ze stránky, párování
// na skutečných názvech z obchodů (27. 12. 2026), běh proti falešnému
// obchodu, seznam a správa konkurentů. Na skutečný obchod se nesahá.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/konkurence.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { gzipSync } from 'node:zlib';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { vlozSortiment } from './pomocnici/sortiment.js';
import { ctiMapu, ctiProdukt, ctiRobots, ocistiDomenu } from '../src/konkurence-stranka.js';
import { barvaNazvu, jeKompatibilni, kodyNaplne, rejstrikSortimentu } from '../src/konkurence-parovani.js';
import { cenyKonkurence, ctiKonkurenta, stahni } from '../src/konkurence.js';
import { cenyKusu, marzeKusu, razeniCen, rozsah, seradCeny, souhrn, splnujeFiltrCen, textRozsahu } from '../src/sortiment-ceny.js';

const rid = (znak, n) => `rec${znak}${String(n).padStart(13, '0')}`;

describe('stránky obchodu', () => {
  test('robots.txt: skupina *, nejdelší shoda, hvězdička, konec, prodleva, mapy', () => {
    const r = ctiRobots('User-agent: zlobot\nDisallow: /\n\nUser-agent: *\nCrawl-delay: 20\nDisallow: /*?\nAllow: /*?v=\nDisallow: /kosik/\nDisallow: /*.pdf$\nSitemap: https://a.cz/s.xml');
    assert.equal(r.smi('https://a.cz/zbozi'), true);
    assert.equal(r.smi('https://a.cz/zbozi?x=1'), false);
    assert.equal(r.smi('https://a.cz/zbozi?v=1'), true);
    assert.equal(r.smi('https://a.cz/kosik/a'), false);
    assert.equal(r.smi('https://a.cz/a.pdf'), false);
    assert.equal(r.smi('https://a.cz/a.pdfx'), true);
    assert.equal(r.prodleva, 20);
    assert.deepEqual(r.mapy, ['https://a.cz/s.xml']);
    assert.equal(ctiRobots('User-agent: *\nDisallow:').smi('https://a.cz/'), true);
    assert.equal(ctiRobots('User-agent: *\nAllow: /\nUser-agent: price-check\nDisallow: /').smi('https://a.cz/'), false, 'zákaz přímo nám');
  });

  test('mapa webu: adresy s CDATA a &amp;, index', () => {
    assert.deepEqual(ctiMapu('<urlset><url><loc><![CDATA[https://a.cz/x]]></loc></url><url><loc> https://a.cz/y?a=1&amp;b=2 </loc></url></urlset>'),
      { index: false, adresy: ['https://a.cz/x', 'https://a.cz/y?a=1&b=2'] });
    assert.equal(ctiMapu('<sitemapindex xmlns="x"><sitemap><loc>https://a.cz/1.xml.gz</loc></sitemap></sitemapindex>').index, true);
  });

  test('doména od člověka: i adresa, ne IP ani místní síť', () => {
    assert.equal(ocistiDomenu(' https://www.KlubkoVlny.cz/camilla/ '), 'klubkovlny.cz');
    for (const x of ['', '127.0.0.1', 'http://[::1]/', 'localhost', 'db.internal', 'obchod', 'a b.cz']) assert.equal(ocistiDomenu(x), null, x);
  });

  const ld = (x) => `<h1>Nadpis</h1><script type="application/ld+json">${JSON.stringify(x)}</script>`;
  test('JSON-LD: cena, priceSpecification, cizí měna, bez DPH, výpis kategorie', () => {
    const p = (offers, dalsi = {}) => ctiProdukt(ld({ '@type': 'Product', name: 'Puffy &amp; 161', gtin13: '8697678073546', offers, ...dalsi }));
    assert.deepEqual(p([{ price: 60, priceCurrency: 'CZK', availability: 'https://schema.org/OutOfStock' }]),
      { nazev: 'Puffy & 161', znacka: '', ean: '8697678073546', cena: 60, skladem: false });
    assert.equal(p({ priceSpecification: { price: 1100, priceCurrency: 'CZK', valueAddedTaxIncluded: 'https://schema.org/True' } }).cena, 1100);
    assert.equal(p({ priceSpecification: { price: 1100, priceCurrency: 'CZK', valueAddedTaxIncluded: 'https://schema.org/False' } }), null);
    assert.equal(p({ price: '5', priceCurrency: 'EUR' }), null);
    assert.equal(p({ price: '0.0', priceCurrency: 'CZK' }), null);
    assert.equal(p([{ price: 5, priceCurrency: 'CZK' }, { price: 7, priceCurrency: 'CZK' }]), null, 'varianty s různou cenou');
    const jeden = { '@type': 'Product', name: 'A', offers: { price: 5, priceCurrency: 'CZK' } };
    assert.equal(ctiProdukt(ld([jeden, jeden])), null);
    assert.equal(ctiProdukt('<h1>O nás</h1><script type="application/ld+json">{rozbité</script>'), null);
  });

  test('mikrodata Shoptetu: název z h1, značka, EAN', () => {
    const html = `<h1> Jeans 8164  khaki </h1><span itemprop="brand" itemscope><meta itemprop="name" content="Vlna Hep" /></span>
      <meta itemprop="gtin13" content="8594180812000" /><link itemprop="availability" href="https://schema.org/InStock" />
      <meta itemprop="price" content="40.00" /><meta itemprop="priceCurrency" content="CZK" />`;
    assert.deepEqual(ctiProdukt(html), { nazev: 'Jeans 8164 khaki', znacka: 'Vlna Hep', ean: '8594180812000', cena: 40, skladem: true });
    assert.equal(ctiProdukt(`${html}<meta itemprop="price" content="45.00" />`), null);
  });

  test('stažení: gzip, přesměrování jen v téže doméně, chybový stav', async () => {
    const f = (odpovedi) => async (url) => odpovedi[url]();
    const presmeruj = (kam) => () => new Response(null, { status: 302, headers: { location: kam } });
    assert.equal(await stahni('https://a.cz/', { domena: 'a.cz', fetchFn: f({ 'https://a.cz/': presmeruj('https://www.a.cz/m'), 'https://www.a.cz/m': () => new Response(gzipSync('mapa')) }) }), 'mapa');
    await assert.rejects(stahni('https://a.cz/', { domena: 'a.cz', fetchFn: f({ 'https://a.cz/': presmeruj('http://127.0.0.1/') }) }), /jinou doménu/);
    await assert.rejects(stahni('https://a.cz/', { domena: 'a.cz', fetchFn: f({ 'https://a.cz/': () => new Response('', { status: 403 }) }) }), { status: 403 });
  });
});

describe('párování příze', () => {
  const produkt = (n, nazev, znacka) => ({ id: rid('P', n), pole: { nazev, znacka: [rid('Z', znacka)] } });
  const varianta = (n, p, cislo, ean) => ({ id: rid('V', n), pole: { nazev: String(cislo), cisloOdstinu: String(cislo), produkt: [rid('P', p)], ean } });
  const r = rejstrikSortimentu('dilna', {
    znacky: [{ id: rid('Z', 1), pole: { nazev: 'Vlna-Hep' } }, { id: rid('Z', 2), pole: { nazev: 'Alize' } }],
    produkty: [produkt(1, 'Vlna-Hep Camilla', 1), produkt(2, 'Alize Puffy', 2), produkt(3, 'Alize Baby best', 2), produkt(4, 'Vlna-Hep Camilla batik', 1)],
    varianty: [varianta(1, 1, 8184, '8594180811324'), varianta(2, 1, 8098, '8594180811000'), varianta(3, 2, 161, '8697678073546'), varianta(4, 3, 141, '8697678068597'), varianta(5, 4, 9623)],
  });
  const par = (nazev, znacka = '', ean = '') => r.stranka({ nazev, znacka, ean }).map((x) => `${x.zpusob}:${Number(x.id.slice(4))}`).join();

  test('EAN jen s odpovídajícím názvem', () => {
    assert.equal(par('Příze Camilla 8184 sytá žlutá', 'Vlna-hep', '8594180811324'), 'ean:1');
    assert.equal(par('Norek 4001 černá', 'Vlna Hep', '8697678068597'), '', 'Naše galanterie má u Norku EAN jiné příze');
    assert.equal(par('Vlna-Hep Camilla 8098 - modrá', '', '8594180810013'), 'nazev:2', 'Maminčino háčkování má jeden EAN u všech odstínů');
  });
  test('název: značka, řada a odstín; jiná řada ani jiný výrobce ne', () => {
    assert.equal(par('Alize Puffy 161'), 'nazev:3');
    assert.equal(par('Puffy světle růžová 161', 'Alize'), 'nazev:3');
    assert.equal(par('Alize Puffy Fine 161'), '');
    assert.equal(par('Camilla 8184 žlutá', 'YarnArt'), '');
    assert.equal(par('Příze Camilla batik 9623', 'Vlna-hep'), 'nazev:5');
    assert.equal(par('Příze Camilla batik 8184', 'Vlna-hep'), '');
  });
  test('adresy: řada i odstín 1, jen řada 2, jiné 0', () => {
    assert.equal(r.adresa('https://www.klubkovlny.cz/vlna-hep-camilla-8184---syta-zluta/'), 1);
    assert.equal(r.adresa('https://x.cz/camilla-zluta'), 2);
    assert.equal(r.adresa('https://x.cz/obchodni-podminky'), 0);
  });
});

describe('párování náplní', () => {
  const p = (n, name, manufacturer, color, category = 'Tonery') => ({ id: rid('T', n), pole: { name, manufacturer, color, category } });
  const r = rejstrikSortimentu('toneracek', { produkty: [
    p(1, 'Kompatibilní toner pro HP CF283A, černý, 1 500 stran', 'HP', 'Černá'),
    p(2, 'Kompatibilní toner pro HP CF283A, černý, 1 500 stran, Premium', 'HP', 'Černá'),
    p(3, 'Kompatibilní toner pro Brother TN-321C a TN-331C, azurový, 1 500 stran', 'Brother', 'Azurová'),
    p(4, 'Kompatibilní inkoustová náplň pro HP 301XL (CH563EE), černá', 'HP', 'Černá', 'Inkousty'),
    p(5, 'Kompatibilní toner pro OKI 44059108, černý, 8 000 stran', 'OKI', 'Černá'),
    p(6, 'Sada HP CF283A', 'HP', 'Černá', 'Tonery / Multipacky'),
    p(7, 'Kompatibilní toner pro Epson S050190, žlutý', 'Epson', 'Žlutá'),
    p(8, 'Kompatibilní toner pro Epson S050190, černý', 'Epson', 'Černá'),
  ] });
  const par = (nazev, domena = 'x.cz') => r.stranka({ nazev }, domena).map((x) => Number(x.id.slice(4))).join();

  test('kódy z názvu', () => {
    assert.deepEqual(kodyNaplne({ name: 'Kompatibilní toner pro HP CB543A (125A) a Canon CRG-716M, purpurový, 1 400 stran', manufacturer: 'HP' }), ['cb543a', 'crg716m']);
    assert.deepEqual(kodyNaplne({ designation: 'TN-2420', manufacturer: 'Brother' }), ['tn2420']);
  });
  test('jen kompatibilní jednotlivá náplň', () => {
    assert.equal(par('HP CF283A (83A) - kompatibilní černý toner'), '1,2');
    assert.equal(par('Toner HP CF283A - 83A originální černý'), '');
    assert.equal(par('Toner HP č.83A - CF283A (Černý - black)'), '', 'bez slova kompatibilní nevíme');
    assert.equal(par('Toner TisknuLevne.cz č.83A - CF283A (Černý)', 'tisknulevne.cz'), '1,2');
    assert.equal(par('Multipack 4x toner HP 83A - CF283A kompatibilní černý'), '');
    assert.equal(jeKompatibilni('Toner TisknuLevne.cz č.203X - CF542X (Žlutý)', 'tisknulevne.cz'), true, '203X není počet kusů');
    assert.equal(jeKompatibilni('Toner Canon CRG-718M, kompat. purpurový, 2.800 str.'), true);
    assert.equal(par('Tonerový prášek kompatibilní pro HP CF283A'), '');
    assert.equal(jeKompatibilni('Double pack toneru HP 11X - Q6511X kompatibilní'), false);
    assert.equal(par('Kompatibilní toner OKI 44059108, C810, black'), '5');
  });
  test('stejný kód u jiné značky nebo barvy', () => {
    assert.equal(par('Toner Konica Minolta TN321C (A33K450) kompatibilní azurový'), '');
    assert.equal(par('Toner Brother TN-321C kompatibilní azurový'), '3');
    assert.equal(par('Kompatibilní inkoust 301XL black'), '', 'krátký kód chce značku');
    assert.equal(par('Kompatibilní inkoust HP 301XL black'), '4');
    assert.equal(par('Kompatibilní toner Epson S050190 yellow'), '7');
    assert.equal(par('Kompatibilní toner Epson S050190'), '');
    assert.equal(barvaNazvu('Sada černá a žlutá'), null);
  });
  test('adresy: originály a multipacky se ani nečtou', () => {
    assert.equal(r.adresa('https://www.naplne.cz/toner-hp-cf283a-83a-originalni-cerny'), 0);
    assert.equal(r.adresa('https://www.naplne.cz/multipack-4x-toner-hp-83a-cf283a-kompatibilni'), 0);
    assert.equal(r.adresa('https://www.kvalitni-tonery.cz/hp-cf283a--83a-kompatibilni-cerny-toner/'), 1);
  });
});

test('marže a texty', () => {
  assert.deepEqual(marzeKusu(50, 121), { kc: 50, pct: 50 });
  assert.equal(marzeKusu(null, 121), null);
  assert.equal(rozsah([null]), null);
  assert.equal(textRozsahu({ od: 39, do: 42 }), '39–42\u00a0Kč');
  assert.equal(textRozsahu({ od: 39, do: 39 }), '39\u00a0Kč');
  assert.equal(textRozsahu({ od: 24.8, do: 27 }), '24,80–27,00\u00a0Kč');
  assert.equal(textRozsahu({ od: -5, do: 10 }, '%'), '-5 až 10\u00a0%');
  assert.equal(textRozsahu(null), '–');
});

test('cena pod 20 % naší se do rozsahu nepočítá, ale zůstane vidět', () => {
  const s = (domena, cena) => ({ domena, cena });
  assert.deepEqual(cenyKusu([s('a.cz', 12), s('a.cz', 80), s('b.cz', 20)], 100).map((c) => [c.domena, c.cena, c.mimo]),
    [['a.cz', 12, true], ['a.cz', 80, false], ['b.cz', 20, false]]);
  assert.equal(cenyKusu([s('a.cz', 1)], null)[0].mimo, false, 'bez naší ceny není s čím srovnat');
  const c = souhrn([{ nakup: 50, prodej: 100, stranky: [s('a.cz', 12), s('b.cz', 70), s('c.cz', 90)] }]);
  assert.deepEqual(c.trh.rozsah, { od: 70, do: 90 });
  assert.deepEqual(c.trh.obchody.map((o) => o.domena), ['b.cz', 'c.cz', 'a.cz'], 'mimo rozsah až na konci');
  assert.equal(splnujeFiltrCen('drazsi', c), true);
  const jen = souhrn([{ nakup: 50, prodej: 100, stranky: [s('a.cz', 4)] }]);
  assert.equal(jen.trh.rozsah, null);
  assert.equal(splnujeFiltrCen('bez-trhu', jen), true);
  assert.equal(splnujeFiltrCen('drazsi', jen), false);
});

test('řazení podle cen: null vždy na konci, neznámý sloupec se neřadí', () => {
  const radky = [30, null, 10].map((n) => ({ titulek: `x${n}`, ceny: { nakup: n === null ? null : { od: n, do: n } } }));
  const poradi = (t) => seradCeny(radky, razeniCen({ trh: false }, t)).map((x) => x.titulek);
  assert.deepEqual(poradi('nakup'), ['x10', 'x30', 'xnull']);
  assert.deepEqual(poradi('-nakup'), ['x30', 'x10', 'xnull']);
  assert.equal(razeniCen({ trh: false }, 'trh'), null);
  assert.equal(razeniCen({ trh: true }, 'constructor'), null);
  assert.equal(razeniCen(null, 'nakup'), null);
});

describe('proti serveru', { skip: PRESKOCIT }, () => {
  let sql;
  const r = crypto.randomBytes(4).toString('hex');
  const ctx = {};
  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4 });
    await serverBezi();
    const shop = async (z) => (await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`k${z}${r}`}, ${`Test ${z} ${r}`}, 'https://nas.cz', TRUE) RETURNING id, slug, url`)[0];
    ctx.d = await shop('d');
    ctx.t = await shop('t');
    await vlozSortiment(sql, ctx.d.id, 'dilna', {
      znacky: [{ id: rid('Z', 1), pole: { nazev: 'Alize' } }],
      produkty: [{ id: rid('P', 1), pole: { nazev: 'Alize Puffy', znacka: [rid('Z', 1)], zakladniCena: 55, zobrazeno: true } }],
      varianty: [
        { id: rid('V', 1), pole: { sku: `A${r}`, nazev: '161', cisloOdstinu: '161', produkt: [rid('P', 1)], cena: 60.5, nakupCenaDph: 30.25, zobrazeno: true } },
        { id: rid('V', 2), pole: { sku: `B${r}`, nazev: '185', cisloOdstinu: '185', produkt: [rid('P', 1)], cena: 72.6, nakupCenaDph: 30.25, zobrazeno: true } },
        { id: rid('V', 3), pole: { sku: `C${r}`, nazev: '999', cisloOdstinu: '999', produkt: [rid('P', 1)], cena: 500 } },
      ],
    });
    await vlozSortiment(sql, ctx.t.id, 'toneracek', {
      produkty: [
        { id: rid('Q', 1), pole: { name: 'Kompatibilní toner pro HP CF283A, černý', sku: `T1${r}`, costPrice: [100], price: 180, multipackLinks: [rid('M', 1)] } },
        { id: rid('Q', 2), pole: { name: 'Bez nákupu', sku: `T2${r}`, costPrice: [0], price: 0, multipackLinks: [rid('M', 2)] } },
      ],
      multipacky: [
        { id: rid('M', 1), pole: { name: 'Sada A', sku: `M1${r}`, price: 162, productLinks: [rid('Q', 1)] } },
        { id: rid('M', 2), pole: { name: 'Sada B', sku: `M2${r}`, price: 162, productLinks: [rid('Q', 1), rid('Q', 2)] } },
      ],
    });
    const uzivatel = async (admin) => {
      const [u] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`k${admin}${r}@example.com`}, 'x', TRUE, ${admin}) RETURNING id`;
      await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, 'obchod.katalog', TRUE)`;
      const s = await prihlas(sql, u.id);
      return { id: u.id, sid: s.sid, req: pozadavky(s.cookie) };
    };
    ctx.admin = await uzivatel(true);
    ctx.bez = await uzivatel(false);
  });
  after(async () => {
    await sql`DELETE FROM session WHERE sid = ANY(${[ctx.admin?.sid ?? '', ctx.bez?.sid ?? '']})`;
    await sql`DELETE FROM users WHERE id = ANY(${[ctx.admin?.id ?? 0, ctx.bez?.id ?? 0]})`;
    await sql`DELETE FROM shops WHERE id = ANY(${[ctx.d?.id ?? 0, ctx.t?.id ?? 0]})`;
    await sql.end();
  });
  const strana = async (shop, t) => (await ctx.admin.req.get(`/obchod/katalog/sortiment?eshop=${shop.slug}&t=${t}`)).text();
  const vse = (shop, t, dalsi = '') => strana(shop, `${t}&zobrazeno=vse${dalsi}`);
  const bunky = (html, jmeno) => [...html.matchAll(new RegExp(`<td[^>]*data-${jmeno}[^>]*>\\s*([^<]*)`, 'g'))].map((m) => m[1].trim().replace('\u00a0', ' '));

  test('nákup, prodej a marže: rozsah zobrazených variant, TOP, multipack bez jednoho nákupu', async () => {
    const d = await strana(ctx.d, 'produkty');
    assert.deepEqual([bunky(d, 'nakup'), bunky(d, 'prodej'), bunky(d, 'marze')], [['25 Kč'], ['60,50–72,60 Kč'], ['50–58 %']]);
    const t = await vse(ctx.t, 'produkty');
    assert.deepEqual(bunky(t, 'nakup').sort(), ['100 Kč', '–'].sort());
    assert.ok(bunky(t, 'marze').includes('33 %'));
    const m = await vse(ctx.t, 'multipacky');
    assert.deepEqual(bunky(m, 'nakup').sort(), ['100 Kč', '–'].sort());
    assert.doesNotMatch(m, /Cena na trhu<\/th>/);
    assert.doesNotMatch(await strana(ctx.d, 'znacky'), /Marže<\/th>/);
  });

  test('výchozí jen zobrazené na webu, filtry a řazení', async () => {
    const skus = (html) => [...html.matchAll(/sortiment-sku mono">([^<]*)/g)].map((m) => m[1].replace(r, ''));
    assert.deepEqual(skus(await strana(ctx.d, 'varianty')), ['A', 'B']);
    assert.deepEqual(skus(await strana(ctx.d, 'varianty&zobrazeno=ne')), ['C']);
    assert.deepEqual(skus(await vse(ctx.d, 'varianty')), ['A', 'B', 'C']);
    assert.deepEqual(skus(await strana(ctx.d, `varianty&vazba=produkt:${rid('P', 1)}`)), ['A', 'B', 'C'], 'odkaz z detailu i skryté');
    assert.deepEqual(skus(await vse(ctx.d, 'varianty', '&razeni=-prodej')), ['C', 'B', 'A']);
    assert.deepEqual(skus(await vse(ctx.d, 'varianty', '&ceny=bez-nakupu')), ['C']);
    assert.match(await strana(ctx.d, 'varianty&q=999'), /data-skryte-shody/);
    assert.match(await strana(ctx.t, 'produkty'), /Zobrazit i skryté/);
    assert.deepEqual(skus(await vse(ctx.t, 'produkty', '&ceny=nizka-marze')), []);
    for (const x of ['&razeni=nesmysl', '&ceny=x', '&sklad=x', '&f_znacka=x', '&zobrazeno=x', '&sklad=ne&razeni=trh&ceny=bez-trhu']) {
      assert.equal(skus(await strana(ctx.d, `varianty${x}`)).length, 2, x);
    }
  });

  test('konkurenti: přidat jen správce, strop, vlastní doména, odebrat', async () => {
    const cesta = '/obchod/katalog/sortiment/konkurence';
    const kod = async (telo) => new URL((await ctx.admin.req.post(cesta, { eshop: ctx.d.slug, ...telo })).headers.get('location'), 'http://x').searchParams;
    assert.equal((await ctx.bez.req.post(cesta, { eshop: ctx.d.slug, akce: 'pridat', domena: 'a.cz' })).status, 403);
    assert.equal((await kod({ akce: 'pridat', domena: 'https://www.obchod-a.cz/x' })).get('saved'), 'konkurent-pridan');
    assert.equal((await kod({ akce: 'pridat', domena: 'obchod-a.cz' })).get('error'), 'konkurent-uz-je');
    assert.equal((await kod({ akce: 'pridat', domena: 'nas.cz' })).get('error'), 'konkurent-domena');
    for (const x of 'bcde') await kod({ akce: 'pridat', domena: `obchod-${x}.cz` });
    assert.equal((await kod({ akce: 'pridat', domena: 'obchod-f.cz' })).get('error'), 'konkurent-strop');
    const [{ public_id: e }] = await sql`SELECT public_id FROM konkurence_eshopy WHERE shop_id = ${ctx.d.id} AND domena = 'obchod-e.cz'`;
    assert.equal((await kod({ akce: 'odebrat', konkurent: e })).get('saved'), 'konkurent-odebran');
    assert.match(await strana(ctx.d, 'produkty'), /data-konkurenti/);
  });

  test('čtení falešného obchodu: jen povolené a naše stránky, cena na stránce, chyba a pauza', async () => {
    const konkurent = async (domena) => ({ ...(await sql`SELECT id, shop_id, domena FROM konkurence_eshopy WHERE shop_id = ${ctx.d.id} AND domena = ${domena}`)[0], schema_webu: 'dilna', mapa: true });
    const zbozi = (nazev, cena) => `<h1>${nazev}</h1><meta itemprop="price" content="${cena}"><meta itemprop="priceCurrency" content="CZK">`;
    const obchod = (domena, stranky) => {
      const dotazy = [];
      const w = `https://www.${domena}`;
      const obsah = {
        [`${w}/robots.txt`]: `User-agent: *\nDisallow: /tajne/\nSitemap: ${w}/sitemap.xml`,
        [`${w}/sitemap.xml`]: `<urlset>${[...Object.keys(stranky), '/tajne/puffy-161', '/kontakt'].map((c) => `<loc>${w}${c}</loc>`).join('')}<loc>https://cizi.cz/puffy-161</loc></urlset>`,
        ...Object.fromEntries(Object.entries(stranky).map(([c, h]) => [w + c, h])),
      };
      return { dotazy, fetchFn: async (url) => { dotazy.push(url.replace(w, '')); return obsah[url] ? new Response(obsah[url]) : new Response('', { status: 404 }); } };
    };
    const a = obchod('obchod-a.cz', { '/puffy-161': zbozi('Alize Puffy 161', 50), '/puffy-185': zbozi('Alize Puffy 185', 58) });
    const ka = await konkurent('obchod-a.cz');
    assert.equal(await ctiKonkurenta(sql, ka, { fetchFn: a.fetchFn, prodleva: 0 }), 2);
    assert.deepEqual(a.dotazy, ['/robots.txt', '/sitemap.xml', '/puffy-161', '/puffy-185']);
    assert.equal(await ctiKonkurenta(sql, { ...ka, mapa: false }, { fetchFn: a.fetchFn, prodleva: 0 }), 0, 'dnes už přečteno');
    assert.equal(a.dotazy.length, 4, 'bez práce se obchod ani neptá');

    const b = obchod('obchod-b.cz', { '/puffy-161': zbozi('Alize Puffy 161', 65) });
    await ctiKonkurenta(sql, await konkurent('obchod-b.cz'), { fetchFn: b.fetchFn, prodleva: 0 });

    const ceny = await cenyKonkurence(sql, ctx.d.id, [rid('V', 1), rid('V', 2)]);
    assert.deepEqual(ceny.get(rid('V', 1)).map((c) => [c.domena, c.cena]), [['obchod-a.cz', 50], ['obchod-b.cz', 65]]);
    const html = await strana(ctx.d, 'produkty');
    assert.match(html, /data-trh-cena[^>]*>50–65\u00a0Kč</);
    assert.match(html, /obchod-a\.cz<\/a>\s*<span class="mono">50–58\u00a0Kč/);

    // Druhý den: spárovaná stránka znovu, nová cena; stránka mimo mapu zmizí.
    await sql`UPDATE konkurence_stranky SET zkuseno_at = now() - interval '1 day' WHERE konkurent_id = ${ka.id}`;
    const a2 = obchod('obchod-a.cz', { '/puffy-161': zbozi('Alize Puffy 161', 45) });
    await ctiKonkurenta(sql, ka, { fetchFn: a2.fetchFn, prodleva: 0 });
    const po = await cenyKonkurence(sql, ctx.d.id, [rid('V', 1), rid('V', 2)]);
    assert.equal(po.get(rid('V', 1))[0].cena, 45);
    assert.equal(po.has(rid('V', 2)), false);

    const kc = await konkurent('obchod-c.cz');
    assert.equal(await ctiKonkurenta(sql, kc, { fetchFn: async () => new Response('', { status: 403 }), prodleva: 0 }), 0);
    assert.equal((await sql`SELECT chyba FROM konkurence_eshopy WHERE id = ${kc.id}`)[0].chyba, 'Odpověď 403');
    assert.match(await strana(ctx.d, 'produkty'), /Odpověď 403/);

    // Stará cena se neukazuje.
    await sql`UPDATE konkurence_stranky SET precteno_at = now() - interval '15 days' WHERE konkurent_id = ${ka.id}`;
    assert.deepEqual((await cenyKonkurence(sql, ctx.d.id, [rid('V', 1)])).get(rid('V', 1)).map((c) => c.domena), ['obchod-b.cz']);
  });
});
