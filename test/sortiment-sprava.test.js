// Správa sortimentu v One SEIL (etapa P3 vypnutí Airtable):
// src/sortiment-sprava.js a src/routes/obchod-sortiment.js. Hlídá:
//
//  - co jde u pole upravit: do přepnutí jen pole, která vede jen One SEIL
//    (partnerská sleva), po přepnutí vše kromě systémových a vypočtených
//    polí (ruční cena Toneráčku ano), SKU a polí „neměnit“ (vazby
//    s protějškem, zakládání a napojení webu hlídá test/sortiment-p4b.test.js);
//  - převod hodnot z formuláře do tvaru Airtable a jejich kontrolu;
//  - přepočet po úpravě: ceny bez DPH Dílny se dopočtou, ruční cena
//    Toneráčku zůstane, multipack se přepočte;
//  - zápis: souběh, verze, historie, hromadné zobrazení jen po přepnutí;
//  - stránky: seznam, detail, uložení, rozsah e-shopů, přesměrování
//    z Katalogu.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/sortiment-sprava.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { SCHEMATA, tabulkaSchematu } from '../src/sortiment.js';
import { planImportu, zapisImport } from '../src/sortiment-import-airtable.js';
import { vypoctiToneracek } from '../src/sortiment-vypocty.js';
import {
  cisloZFormulare, hodnotaZFormulare, hromadneZobrazeni, procNeupravit, sPrepoctem, stejnaHodnota,
  titulekZaznamu, ulozZaznam, upravitelnaPole, maObrazky, obrazkyZaznamu,
} from '../src/sortiment-sprava.js';

const D = SCHEMATA.dilna;
const T = SCHEMATA.toneracek;
const r = crypto.randomBytes(4).toString('hex');
const rid = (znak, n = 0) => `rec${znak}${String(n).padStart(13, '0')}`;
const def = (schema, tabulka, klic) => tabulkaSchematu(schema, tabulka).pole.find((p) => p.klic === klic);
const klice = (schema, tabulka, zdroj) => upravitelnaPole(schema, tabulkaSchematu(schema, tabulka), zdroj).map((p) => p.klic);

describe('co jde upravit', () => {
  test('do přepnutí jen pole, která vede jen One SEIL', () => {
    assert.deepEqual(klice(D, 'produkty', 'airtable'), ['slevaDodavatele']);
    assert.deepEqual(klice(D, 'varianty', 'airtable'), []);
    for (const t of T.tabulky) assert.deepEqual(klice(T, t.klic, 'airtable'), [], t.klic);
    const proc = procNeupravit(D, tabulkaSchematu(D, 'produkty'), def(D, 'produkty', 'nazev'), 'airtable');
    assert.match(proc, /Airtable/);
  });

  test('po přepnutí: SKU, adresa, vypočtená a systémová pole ne, ruční cena Toneráčku ano', () => {
    const v = klice(D, 'varianty', 'one-seil');
    for (const k of ['nazev', 'cena', 'skladDodavatele', 'produkt', 'zobrazeno']) assert.ok(v.includes(k), k);
    // Skladem po přepnutí počítá sklad One SEIL (test/sortiment-p5.test.js).
    for (const k of ['sku', 'nakupCena', 'prodejCenaBezDph', 'vytvoreno', 'zmeneno', 'skladem']) assert.ok(!v.includes(k), k);
    assert.ok(!klice(D, 'produkty', 'one-seil').includes('slug'));
    const t = klice(T, 'produkty', 'one-seil');
    assert.ok(t.includes('price'), 'ruční cena má přednost');
    for (const k of ['sku', 'slug', 'stock', 'costPrice', 'pricePerPage']) assert.ok(!t.includes(k), k);
  });

  test('vazba s protějškem po přepnutí ano (mění se obě strany, test/sortiment-p4b.test.js), vazba na tutéž tabulku a bez protějšku ano', () => {
    assert.equal(procNeupravit(T, tabulkaSchematu(T, 'produkty'), def(T, 'produkty', 'printerLinks'), 'one-seil'), null);
    assert.equal(procNeupravit(T, tabulkaSchematu(T, 'multipacky'), def(T, 'multipacky', 'productLinks'), 'one-seil'), null);
    assert.match(procNeupravit(T, tabulkaSchematu(T, 'tiskarny'), def(T, 'tiskarny', 'productLinks'), 'airtable'), /Airtable/);
    assert.ok(klice(D, 'kategorie', 'one-seil').includes('nadrazena'));
    assert.ok(klice(D, 'produkty', 'one-seil').includes('souvisejici'));
    assert.ok(klice(D, 'produkty', 'one-seil').includes('kategorie'));
  });
});

describe('hodnoty z formuláře', () => {
  const h = (schema, tabulka, klic, vstup, kontext) => hodnotaZFormulare(def(schema, tabulka, klic), vstup, kontext);

  test('texty: ořez, prázdné pole chybí, povinné nesmí být prázdné', () => {
    assert.deepEqual(h(D, 'produkty', 'slozeni', '  80 % vlna \n'), { hodnota: '80 % vlna' });
    assert.deepEqual(h(D, 'produkty', 'slozeni', '   '), { hodnota: undefined });
    assert.deepEqual(h(D, 'produkty', 'nazev', ''), { chyba: 'povinne' });
    assert.deepEqual(h(D, 'produkty', 'popis', 'a\r\nb'), { hodnota: 'a\nb' });
    assert.deepEqual(h(D, 'produkty', 'slozeni', 'x'.repeat(1001)), { chyba: 'dlouhe' });
  });

  test('čísla: čárka i tečka, mezery, desetinná místa, záporná cena ne', () => {
    assert.equal(cisloZFormulare('1 234,5'), 1234.5);
    assert.ok(Number.isNaN(cisloZFormulare('12 Kč')));
    assert.deepEqual(h(D, 'varianty', 'cena', '189,50'), { hodnota: 189.5 });
    assert.deepEqual(h(D, 'varianty', 'cena', '-1'), { chyba: 'cislo' });
    assert.deepEqual(h(D, 'varianty', 'cena', ''), { chyba: 'povinne' });
    assert.deepEqual(h(D, 'produkty', 'slevaDodavatele', '20'), { hodnota: 20 });
    assert.deepEqual(h(D, 'produkty', 'slevaDodavatele', ''), { hodnota: undefined });
    assert.deepEqual(h(T, 'produkty', 'price', '499'), { hodnota: 499 });
  });

  test('zaškrtávací, adresa, datum', () => {
    assert.deepEqual(h(D, 'varianty', 'zobrazeno', '1'), { hodnota: true });
    assert.deepEqual(h(D, 'varianty', 'zobrazeno', undefined), { hodnota: undefined }, 'nezaškrtnuté = chybí, i když je „povinné“');
    assert.deepEqual(h(D, 'varianty', 'fotkaUrl', 'https://vlna-hep.cz/a.jpg'), { hodnota: 'https://vlna-hep.cz/a.jpg' });
    assert.deepEqual(h(D, 'varianty', 'fotkaUrl', 'javascript:alert(1)'), { chyba: 'url' });
    assert.deepEqual(h(D, 'produkty', 'pridano', '2026-12-12'), { hodnota: '2026-12-12' });
    assert.deepEqual(h(D, 'produkty', 'pridano', '2026-02-30'), { chyba: 'datum' });
  });

  test('volby: jen z nabídky, uložená hodnota mimo nabídku zůstane platná', () => {
    const volba = def(T, 'produkty', 'manufacturer').volby[0];
    assert.deepEqual(h(T, 'produkty', 'manufacturer', volba), { hodnota: volba });
    assert.deepEqual(h(T, 'produkty', 'manufacturer', 'Nikdo'), { chyba: 'volba' });
    assert.deepEqual(h(T, 'produkty', 'manufacturer', 'Stará', { puvodni: 'Stará' }), { hodnota: 'Stará' });
    const stitky = def(D, 'produkty', 'stitky').volby;
    assert.deepEqual(h(D, 'produkty', 'stitky', [stitky[1], stitky[0], stitky[1]]), { hodnota: [stitky[0], stitky[1]] }, 'pořadí nabídky, bez opakování');
    assert.deepEqual(h(D, 'produkty', 'stitky', []), { hodnota: undefined });
  });

  test('vazby: jen existující záznamy cílové tabulky, jednoduchá nejvýš jeden', () => {
    const existuje = (t, id) => t === 'produkty' && id === rid('P', 1);
    assert.deepEqual(h(D, 'varianty', 'produkt', rid('P', 1), { existuje }), { hodnota: [rid('P', 1)] });
    assert.deepEqual(h(D, 'varianty', 'produkt', rid('P', 2), { existuje }), { chyba: 'vazba' });
    assert.deepEqual(h(D, 'varianty', 'produkt', [rid('P', 1), rid('P', 1)], { existuje }), { hodnota: [rid('P', 1)] });
    assert.deepEqual(h(D, 'varianty', 'produkt', '', { existuje }), { chyba: 'povinne' });
    assert.deepEqual(h(D, 'varianty', 'produkt', 'recX; DROP', { existuje }), { chyba: 'vazba' });
  });

  test('shoda hodnot: prázdné, false a chybějící jsou totéž, čísla s tolerancí', () => {
    assert.ok(stejnaHodnota(undefined, false));
    assert.ok(stejnaHodnota([], undefined));
    assert.ok(stejnaHodnota(0.1 + 0.2, 0.3));
    assert.ok(!stejnaHodnota(0, undefined));
    assert.ok(!stejnaHodnota(['a'], ['a', 'b']));
  });
});

describe('obrázky záznamu', () => {
  const tabulka = { pole: [{ klic: 'fotky' }, { klic: 'logoUrl' }, { klic: 'nazev' }] };
  test('řádky polí obrázků, relativní k webu e-shopu, jen http(s), bez opakování', () => {
    const pole = {
      fotky: 'https://cdn.example/a.jpg\n\n /images/balicky/b.webp \njavascript:alert(1)\n//cizi.example/c.jpg\nhttps://cdn.example/a.jpg',
      logoUrl: 'http://example.cz/logo.png',
      nazev: 'https://nejde.example/x.jpg',
    };
    assert.deepEqual(obrazkyZaznamu(tabulka, pole, 'https://www.eshop.cz'), [
      'https://cdn.example/a.jpg', 'https://www.eshop.cz/images/balicky/b.webp', 'http://example.cz/logo.png',
    ]);
    assert.deepEqual(obrazkyZaznamu(tabulka, { fotky: '/images/x.jpg' }), [], 'relativní bez webu e-shopu nic');
    assert.deepEqual(obrazkyZaznamu(tabulka, { fotky: 12 }), []);
  });
  test('tabulka bez polí obrázků je nemá', () => {
    assert.equal(maObrazky(tabulka), true);
    assert.equal(maObrazky({ pole: [{ klic: 'nazev' }] }), false);
  });
});

describe('přepočet po úpravě', () => {
  test('Dílna: nová prodejní cena přepočte cenu bez DPH', () => {
    const pole = { sku: 'X', cena: 121, prodejCenaBezDph: 100, nakupCenaDph: 60.5, nakupCena: 50 };
    const tabulky = { varianty: [{ id: rid('V', 1), pole }] };
    const zaznamy = sPrepoctem(D, tabulky, new Map([[rid('V', 1), { tabulka: 'varianty', pole: { ...pole, cena: 242 }, zmeny: [{ pole: 'cena', bylo: 121, bude: 242 }], rucne: ['cena'] }]]));
    assert.equal(zaznamy.length, 1);
    assert.equal(zaznamy[0].pole.prodejCenaBezDph, 200);
    assert.deepEqual(zaznamy[0].zmeny.map((z) => z.pole), ['cena', 'prodejCenaBezDph']);
  });

  test('Toneráček: ručně zadaná cena zůstane, multipack se přepočte (hmotnost), jinak se nic nemění', () => {
    const produkt = (n) => ({ id: rid('P', n), pole: { name: `T${n}`, sku: `T${n}`, costPrice: [100], weight: 10, multipackLinks: [rid('M', 1)] } });
    const tabulky = {
      produkty: [produkt(1), produkt(2)],
      multipacky: [{ id: rid('M', 1), pole: { name: 'MC', sku: 'MC1', productLinks: [rid('P', 1), rid('P', 2)] } }],
      tiskarny: [],
    };
    // Výchozí stav sedí na vzorce: přepočet má najít jen to, co úprava změnila.
    const vychozi = vypoctiToneracek(tabulky);
    for (const z of [...tabulky.produkty, ...tabulky.multipacky]) {
      for (const [k, v] of Object.entries(vychozi.get(z.id))) if (v !== undefined) z.pole[k] = v;
    }
    assert.equal(tabulky.multipacky[0].pole.price, 324);
    const nove = { ...tabulky.produkty[0].pole, price: 250, weight: 15 };
    const zmeny = [{ pole: 'price', bylo: 180, bude: 250 }, { pole: 'weight', bylo: 10, bude: 15 }];
    const zaznamy = sPrepoctem(T, tabulky, new Map([[rid('P', 1), { tabulka: 'produkty', pole: nove, zmeny, rucne: ['price', 'weight'] }]]));
    assert.deepEqual(zaznamy.map((z) => z.id), [rid('P', 1), rid('M', 1)]);
    assert.equal(zaznamy[0].pole.price, 250, 'ruční cena se nepřepíše vzorcem');
    assert.deepEqual(zaznamy[1].zmeny.map((z) => [z.pole, z.bude]), [['weight', 25]]);
    assert.equal(zaznamy[1].primo, false);
    assert.equal(zaznamy[1].pole.price, 324, 'multipack počítá ze vzorce náplní, ne z ruční ceny');
  });

  test('titulek záznamu: název, jinak SKU, jinak ID', () => {
    const t = tabulkaSchematu(D, 'varianty');
    assert.equal(titulekZaznamu(t, { id: rid('V', 1), pole: { nazev: 'Modrá', sku: 'X' } }), 'Modrá');
    assert.equal(titulekZaznamu(t, { id: rid('V', 1), pole: { sku: 'X' } }), 'X');
    assert.equal(titulekZaznamu(t, { id: rid('V', 1), pole: {} }), rid('V', 1));
  });
});

describe('zápis a stránky proti databázi a serveru', { skip: PRESKOCIT }, () => {
  let sql;
  const shopy = [];
  const lide = [];
  const sessions = [];
  const ctx = {};

  function rec(tabulka, id, pole) {
    const t = tabulkaSchematu(D, tabulka);
    const fields = Object.fromEntries(Object.entries(pole).map(([k, v]) => [t.pole.find((p) => p.klic === k).airtable, v]));
    return { id, createdTime: '2026-11-01T08:00:00.000Z', fields };
  }

  async function zalozEshop(nazev) {
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`test-sprava-${nazev}-${r}`}, ${`Test správa ${nazev} ${r}`}, 'https://example.invalid', TRUE)
      RETURNING id, slug`;
    shopy.push(shop.id);
    const data = Object.fromEntries(D.tabulky.map((t) => [t.klic, []]));
    data.produkty = [rec('produkty', rid('P', 1), { nazev: `Lofoty ${nazev}`, slug: `lofoty-${nazev}`, zakladniCena: 189, zobrazeno: true })];
    data.varianty = [
      rec('varianty', rid('V', 1), { sku: `VH-A-${nazev}`, nazev: 'Modrá', produkt: [rid('P', 1)], cena: 121, prodejCenaBezDph: 100, nakupCenaDph: 60.5, nakupCena: 50, skladem: 1, zobrazeno: true }),
      rec('varianty', rid('V', 2), { sku: `VH-B-${nazev}`, nazev: 'Zelená', produkt: [rid('P', 1)], cena: 121, prodejCenaBezDph: 100, nakupCenaDph: 60.5, nakupCena: 50, skladem: 0 }),
    ];
    await sql.begin((tx) => zapisImport(tx, shop.id, 'dilna', planImportu(D, data)));
    return shop;
  }

  async function clovek(jmeno, { povolit = ['obchod.katalog'], eshopy = null } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`sprava-${jmeno}-${r}@example.invalid`}, 'x', ${jmeno}, 'Test', FALSE, TRUE, ${eshopy !== null})
      RETURNING id`;
    lide.push(u.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${k}, TRUE)`;
    // Rozsah po podprojektech (migrace 079): e-shop přes podprojekt testovací firmy.
    if (eshopy?.length) {
      const { podprojekt } = await projektSEshopy(sql, { firmaId: `tst-sprava-pf-${r}`, nazev: `Projekt správy ${r}`, eshopy });
      await dejPodprojekty(sql, u.id, eshopy.map((s) => podprojekt.get(s)));
    }
    const { sid, cookie } = await prihlas(sql, u.id);
    sessions.push(sid);
    return { id: u.id, req: pozadavky(cookie) };
  }

  const zaznam = async (shopId, id) => (await sql`SELECT pole, zmeneno::text AS verze FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ${id}`)[0];
  const verze = async (shopId) => Number((await sql`SELECT verze FROM sortiment_eshopu WHERE shop_id = ${shopId}`)[0].verze);
  const prepni = (shopId) => sql`UPDATE sortiment_eshopu SET zdroj = 'one-seil', prepnuto_at = NOW() WHERE shop_id = ${shopId}`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    ctx.a = await zalozEshop('a');
    ctx.b = await zalozEshop('b');
  });

  after(async () => {
    if (!sql) return;
    if (sessions.length) await sql`DELETE FROM session WHERE sid = ANY(${sessions})`;
    if (lide.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${lide})`;
      await sql`DELETE FROM users WHERE id = ANY(${lide})`;
    }
    await sql`DELETE FROM crm_companies WHERE id = ${`tst-sprava-pf-${r}`}`;
    if (shopy.length) await sql`DELETE FROM shops WHERE id = ANY(${shopy})`;
    await sql.end();
  });

  test('do přepnutí se uloží jen partnerská sleva, ostatní pole z formuláře se ignorují', async () => {
    const pred = await zaznam(ctx.a.id, rid('P', 1));
    const v = await verze(ctx.a.id);
    const telo = { pole: ['slevaDodavatele', 'nazev'], p_slevaDodavatele: '20', p_nazev: 'Přepsáno', verze: pred.verze };
    const res = await sql.begin((tx) => ulozZaznam(tx, ctx.a.id, rid('P', 1), telo, {}));
    assert.deepEqual(res.zmeny.map((z) => z.pole), ['slevaDodavatele']);
    const po = await zaznam(ctx.a.id, rid('P', 1));
    assert.equal(po.pole.slevaDodavatele, 20);
    assert.equal(po.pole.nazev, 'Lofoty a');
    assert.equal(await verze(ctx.a.id), v + 1);
    const [u] = await sql`SELECT druh, text, detail FROM sortiment_udalosti WHERE shop_id = ${ctx.a.id} AND zaznam_id = ${rid('P', 1)} ORDER BY id DESC LIMIT 1`;
    assert.equal(u.druh, 'uprava');
    assert.match(u.text, /Úprava: Partnerská sleva/);
    assert.deepEqual(u.detail.zmeny, [{ pole: 'slevaDodavatele', bylo: null, bude: 20 }]);
  });

  test('starý formulář (souběh) neuloží nic, beze změny se nic nezapíše', async () => {
    const res = await sql.begin((tx) => ulozZaznam(tx, ctx.a.id, rid('P', 1), { pole: ['slevaDodavatele'], p_slevaDodavatele: '30', verze: '2020-01-01' }, {}));
    assert.deepEqual(res, { chyba: 'soubeh' });
    const pred = await zaznam(ctx.a.id, rid('P', 1));
    const v = await verze(ctx.a.id);
    const stejne = await sql.begin((tx) => ulozZaznam(tx, ctx.a.id, rid('P', 1), { pole: ['slevaDodavatele'], p_slevaDodavatele: '20,0', verze: pred.verze }, {}));
    assert.deepEqual(stejne, { ok: true, zmeny: [], prepocteno: 0, protejsku: 0 });
    assert.equal(await verze(ctx.a.id), v, 'verze beze změny');
  });

  test('hromadné zobrazení do přepnutí odmítne', async () => {
    assert.deepEqual(await sql.begin((tx) => hromadneZobrazeni(tx, ctx.a.id, 'varianty', [rid('V', 2)], true, {})), { chyba: 'airtable' });
  });

  test('po přepnutí: úprava ceny přepočte cenu bez DPH a vyplní Poslední změnu, chybná hodnota neuloží nic', async () => {
    await prepni(ctx.a.id);
    const pred = await zaznam(ctx.a.id, rid('V', 1));
    const chyba = await sql.begin((tx) => ulozZaznam(tx, ctx.a.id, rid('V', 1), { pole: ['cena', 'nazev'], p_cena: 'levně', p_nazev: 'Jiná', verze: pred.verze }, {}));
    assert.deepEqual(chyba, { chyba: 'cislo', pole: 'cena' });
    assert.equal((await zaznam(ctx.a.id, rid('V', 1))).pole.nazev, 'Modrá');

    const telo = { pole: ['cena', 'nazev', 'zobrazeno', 'produkt'], p_cena: '242', p_nazev: 'Tmavě modrá', p_zobrazeno: '1', p_produkt: rid('P', 1), verze: pred.verze };
    const res = await sql.begin((tx) => ulozZaznam(tx, ctx.a.id, rid('V', 1), telo, { kdo: null }));
    assert.deepEqual(res.zmeny.map((z) => z.pole).sort(), ['cena', 'nazev', 'prodejCenaBezDph'].sort());
    const po = await zaznam(ctx.a.id, rid('V', 1));
    assert.equal(po.pole.cena, 242);
    assert.equal(po.pole.prodejCenaBezDph, 200);
    assert.ok(!Number.isNaN(Date.parse(po.pole.zmeneno)), 'Poslední změna vyplněná');
    assert.equal(po.pole.sku, 'VH-A-a', 'SKU beze změny');
  });

  test('po přepnutí hromadně skryje a zobrazí; záznam už ve stavu se nepočítá', async () => {
    const skryt = await sql.begin((tx) => hromadneZobrazeni(tx, ctx.a.id, 'varianty', [rid('V', 1), rid('V', 2)], false, {}));
    assert.deepEqual(skryt, { zmeneno: 1, prepocteno: 0 });
    assert.equal('zobrazeno' in (await zaznam(ctx.a.id, rid('V', 1))).pole, false, 'skryté pole chybí jako v Airtable');
    const zobrazit = await sql.begin((tx) => hromadneZobrazeni(tx, ctx.a.id, 'varianty', [rid('V', 1), rid('V', 2)], true, {}));
    assert.deepEqual(zobrazit, { zmeneno: 2, prepocteno: 0 });
    assert.deepEqual(await sql.begin((tx) => hromadneZobrazeni(tx, ctx.a.id, 'znacky', [rid('V', 1)], true, {})), { chyba: 'tabulka' });
    assert.deepEqual(await sql.begin((tx) => hromadneZobrazeni(tx, ctx.a.id, 'varianty', ['x'], true, {})), { chyba: 'vyber' });
  });

  describe('stránky', () => {
    before(async () => {
      await serverBezi();
      ctx.k = await clovek('Katalog');
      ctx.bez = await clovek('Bez', { povolit: [] });
      ctx.omezeny = await clovek('Omezeny', { eshopy: [ctx.b.id] });
    });

    test('seznam: záložky tabulek, hledání a hlášení zdroje', async () => {
      const res = await ctx.k.req.get(`/obchod/katalog/sortiment?eshop=${ctx.b.slug}&t=varianty&q=zelen`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /Tabulky sortimentu/);
      assert.match(html, /Zelená/);
      assert.doesNotMatch(html, /Modrá/, 'hledání filtruje');
      assert.match(html, /data-zdroj-airtable/);
      assert.equal((await ctx.k.req.get('/obchod/katalog/sortiment?eshop=neni-takovy')).status, 404);
    });

    test('bez práva Katalog 403, Katalog přesměruje e-shop se sortimentem', async () => {
      assert.equal((await ctx.bez.req.get(`/obchod/katalog/sortiment?eshop=${ctx.b.slug}`)).status, 403);
      const res = await ctx.k.req.get(`/obchod/katalog?eshop=${ctx.b.slug}`);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), `/obchod/katalog/sortiment?eshop=${ctx.b.slug}`);
    });

    test('detail a uložení: do přepnutí tužka jen u slevy, po uložení hláška', async () => {
      // Stará adresa s rec… a ?eshop= přesměruje na veřejnou (public_id, 32 znaků).
      const stara = await ctx.k.req.get(`/obchod/katalog/sortiment/${rid('P', 1)}?eshop=${ctx.b.slug}`);
      assert.equal(stara.status, 302);
      const [{ public_id: verejne }] = await sql`SELECT public_id FROM sortiment_zaznamy WHERE shop_id = ${ctx.b.id} AND id = ${rid('P', 1)}`;
      assert.match(verejne, /^[0-9a-f]{32}$/);
      const url = `/obchod/katalog/sortiment/${verejne}`;
      assert.equal(stara.headers.get('location'), url);
      const html = await (await ctx.k.req.get(url)).text();
      assert.match(html, /name="pole" value="slevaDodavatele"/);
      assert.doesNotMatch(html, /name="pole" value="nazev"/);
      assert.match(html, /href="\/obchod\/katalog\/sortiment\/[0-9a-f]{32}\?tab=vazby"/, 'záložka Vazby');
      const vazby = await (await ctx.k.req.get(`${url}?tab=vazby`)).text();
      assert.match(vazby, /data-zpetna-vazba="varianty"/, 'varianty produktu');
      assert.match(vazby, /href="\/obchod\/katalog\/sortiment\/[0-9a-f]{32}"/, 'odkaz na variantu veřejnou adresou');
      assert.doesNotMatch(vazby, /name="pole"/, 'formulář jen na Údajích');
      const verzeZaznamu = /name="verze" value="([^"]+)"/.exec(html)[1];
      const post = await ctx.k.req.post(`/obchod/katalog/sortiment/${rid('P', 1)}`, { eshop: ctx.b.slug, verze: verzeZaznamu, pole: 'slevaDodavatele', p_slevaDodavatele: '33' });
      assert.equal(post.status, 302);
      assert.ok(post.headers.get('location').startsWith(`${url}?saved=ulozeno`), post.headers.get('location'));
      assert.equal((await zaznam(ctx.b.id, rid('P', 1))).pole.slevaDodavatele, 33);
      const [u] = await sql`SELECT created_by FROM sortiment_udalosti WHERE shop_id = ${ctx.b.id} AND zaznam_id = ${rid('P', 1)} ORDER BY id DESC LIMIT 1`;
      assert.equal(u.created_by, ctx.k.id);
    });

    test('rozsah e-shopů: omezený člověk cizí e-shop nevidí ani hromadně nemění', async () => {
      assert.equal((await ctx.omezeny.req.get(`/obchod/katalog/sortiment?eshop=${ctx.b.slug}`)).status, 200);
      assert.equal((await ctx.omezeny.req.get(`/obchod/katalog/sortiment?eshop=${ctx.a.slug}`)).status, 404);
      // ID záznamů je v obou e-shopech stejné: s ?eshop cizího e-shopu nic.
      assert.equal((await ctx.omezeny.req.get(`/obchod/katalog/sortiment/${rid('V', 1)}?eshop=${ctx.a.slug}`)).status, 404);
      // Veřejné ID určuje e-shop samo: cizí je nenalezené, svoje se otevře, POST na cizí taky nic.
      const verejne = async (shopId) => (await sql`SELECT public_id FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ${rid('V', 1)}`)[0].public_id;
      const cizi = await verejne(ctx.a.id);
      assert.equal((await ctx.omezeny.req.get(`/obchod/katalog/sortiment/${cizi}`)).status, 404);
      assert.equal((await ctx.omezeny.req.post(`/obchod/katalog/sortiment/${cizi}`, { pole: 'cena', p_cena: '1' })).status, 404);
      assert.equal((await ctx.omezeny.req.get(`/obchod/katalog/sortiment/${await verejne(ctx.b.id)}`)).status, 200);
      const hromadne = await ctx.omezeny.req.post('/obchod/katalog/sortiment/hromadne', { eshop: ctx.a.slug, t: 'varianty', akce: 'skryt', ids: rid('V', 1) });
      assert.equal(hromadne.status, 404);
    });

    test('hromadná akce ze stránky vrátí na seznam s hláškou', async () => {
      const body = new URLSearchParams([['eshop', ctx.a.slug], ['t', 'varianty'], ['akce', 'skryt'], ['ids', rid('V', 1)], ['ids', rid('V', 2)],
        ['zpet', `/obchod/katalog/sortiment?eshop=${ctx.a.slug}&t=varianty&page=1`]]);
      const res = await ctx.k.req.post('/obchod/katalog/sortiment/hromadne', body);
      assert.equal(res.status, 302);
      const misto = new URL(res.headers.get('location'), 'http://x');
      assert.equal(misto.pathname, '/obchod/katalog/sortiment');
      assert.deepEqual([misto.searchParams.get('saved'), misto.searchParams.get('n')], ['skryto', '2']);
      const cizi = await ctx.k.req.post('/obchod/katalog/sortiment/hromadne', { eshop: ctx.a.slug, t: 'varianty', akce: 'zobrazit', ids: rid('V', 1), zpet: 'https://zlo.example/' });
      assert.match(cizi.headers.get('location'), /^\/obchod\/katalog\/sortiment\?/, 'návrat jen na seznam');
    });
  });
});
