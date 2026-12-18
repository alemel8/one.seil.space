// Import nákupních cen a skladu TOP do sortimentu Toneráčku
// (src/sortiment-top.js, src/sortiment-top-denne.js). Hlídá:
//
//  - přístup z prostředí (bez hesla nic), výběr nejnovější databáze TOP,
//    zásoby z řádků (cena na haléře, sklad bez rezervací, duplicity);
//  - čtení přes podstrčené spojení: USE nejnovější databáze, chybějící
//    hladina nebo sklad je chyba importu;
//  - plán: párování podle kódu (okraje, velká písmena, sdílený kód), kód
//    mimo TOP = cena a sklad 0, bez kódu beze změny, skok ceny nad 50 % se
//    bez povolení nezapíše, úbytek cen nad pojistkou blokuje;
//  - zápis: přepočet prodejní ceny a multipacků, ruční cena zůstane,
//    událost importu, druhý běh nic nemění, jen sortiment Toneráčku;
//  - denní běh: okno od 5:00, pauza po chybě, nejvýš 3 pokusy, push;
//  - karta Napojení webu a ruční tlačítko jen pro správce.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/sortiment-top.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { ChybaImportu } from '../src/sortiment-import-airtable.js';
import {
  SKOK_CENY, dniOdZmeny, kanonicky, klicKodu, nactiTop, naplanujTop, nastaveniTop, planSPrepoctem, sestavZasoby,
  sortimentToneracku, vyberDatabazi, zapisTop,
} from '../src/sortiment-top.js';
import { POKUSU_ZA_DEN, spustImportTop, tikImportuTop } from '../src/sortiment-top-denne.js';
import { prazskyCas } from '../src/prazsky-cas.js';

const r = crypto.randomBytes(4).toString('hex');
const rid = (znak, n) => `rec${znak}${String(n).padStart(13, '0')}`;
const ENV = { TOP_DB_HOST: '46.234.101.177', TOP_DB_PORT: '2982', TOP_DB_USER: 'topdistri', TOP_DB_PASSWORD: 'TAJNE-HESLO' };
const zasoby = (radky) => ({ databaze: 'StwPh_01546449_2025', posledniZmena: new Date(), ...sestavZasoby(radky) });

describe('import TOP bez databáze', () => {
  test('přístup z prostředí: bez hostitele, uživatele nebo hesla nic; port a databáze', () => {
    assert.equal(nastaveniTop({}), null);
    assert.equal(nastaveniTop({ ...ENV, TOP_DB_PASSWORD: '' }), null);
    assert.equal(nastaveniTop({ ...ENV, TOP_DB_USER: ' ' }), null);
    const n = nastaveniTop(ENV);
    assert.deepEqual([n.server, n.port, n.uzivatel, n.databaze, n.hladina, n.sklad], ['46.234.101.177', 2982, 'topdistri', null, 'SEIL', '= TOPKA =']);
    assert.equal(nastaveniTop({ ...ENV, TOP_DB_PORT: 'x' }).port, 1433);
    assert.equal(nastaveniTop({ ...ENV, TOP_DB_NAME: 'StwPh_01546449_2026' }).databaze, 'StwPh_01546449_2026');
    assert.equal(nastaveniTop({ ...ENV, TOP_DB_NAME: 'x]; DROP' }), null, 'název databáze jen písmena, číslice a podtržítko');
  });

  test('nejnovější databáze TOP: jen <prefix><rok>, jiné firmy a přípony ne', () => {
    assert.equal(vyberDatabazi(['StwPh_01546449_2024', 'StwPh_01546449_2025', 'StwPh_01546449_201801', 'StwPh_09999999_2026']), 'StwPh_01546449_2025');
    assert.equal(vyberDatabazi(['StwPh_01546449_2026', 'StwPh_01546449_2025']), 'StwPh_01546449_2026');
    assert.equal(vyberDatabazi(['master', 'StwPh_01546449_2025_backup']), null);
  });

  test('zásoby: kód bez okrajů velkými, cena na haléře, sklad bez rezervací a nejméně 0, duplicita', () => {
    const z = sestavZasoby([
      { kod: ' 10375 ', stav: 5, rezervace: 1, cena: 236.0049 },
      { kod: 't1', stav: -2, rezervace: 0, cena: 10 },
      { kod: '10375', stav: 99, rezervace: 0, cena: 1 },
      { kod: '20000', stav: 3, rezervace: null, cena: 0 },
      { kod: '', stav: 1, rezervace: 0, cena: 5 },
    ]);
    assert.deepEqual([...z.polozky.values()], [{ kod: '10375', cena: 236, sklad: 4 }, { kod: 'T1', cena: 10, sklad: 0 }]);
    assert.deepEqual(z.duplicity, ['10375']);
    assert.equal(klicKodu(20094), '20094');
    assert.equal(klicKodu(null), '');
  });

  test('stará data a porovnání bez ohledu na pořadí klíčů', () => {
    assert.equal(dniOdZmeny(new Date('2026-12-14T08:00:00Z'), new Date('2026-12-17T09:00:00Z')), 3);
    assert.equal(dniOdZmeny(null), null);
    assert.equal(kanonicky({ b: [1, { d: 2, c: 1 }], a: 'x', u: undefined }), kanonicky({ a: 'x', b: [1, { c: 1, d: 2 }] }));
    assert.notEqual(kanonicky({ a: [1] }), kanonicky({ a: [2] }));
  });

  test('čtení: bez TOP_DB_NAME vybere nejnovější databázi (USE), hladina i sklad musí existovat', async () => {
    const dotazy = [];
    const spojeni = (odpovedi) => async () => ({
      async dotaz(text, parametry) {
        dotazy.push({ text: text.replace(/\s+/g, ' ').trim(), parametry });
        if (/sys\.databases/.test(text)) return odpovedi.databaze;
        if (/^USE /.test(text.trim())) return [];
        if (/AS hladin/.test(text)) return [odpovedi.kontrola];
        return odpovedi.zasoby;
      },
      zavri() { dotazy.push({ text: 'zavri' }); },
    });
    const top = await nactiTop(nastaveniTop(ENV), {
      pripoj: spojeni({
        databaze: [{ name: 'StwPh_01546449_2024' }, { name: 'StwPh_01546449_2025' }],
        kontrola: { hladin: 1, skladu: 1, posledni: new Date('2026-12-17T09:44:48Z') },
        zasoby: [{ kod: '10375', stav: 5, rezervace: 0, cena: 236 }],
      }),
    });
    assert.equal(top.databaze, 'StwPh_01546449_2025');
    assert.equal(top.polozky.get('10375').cena, 236);
    assert.equal(dotazy[0].parametry.vzor, 'StwPh[_]01546449[_]%');
    assert.equal(dotazy[1].text, 'USE [StwPh_01546449_2025]');
    assert.deepEqual(dotazy.at(-2).parametry, { hladina: 'SEIL', sklad: '= TOPKA =' });
    assert.equal(dotazy.at(-1).text, 'zavri');

    dotazy.length = 0;
    await assert.rejects(nactiTop(nastaveniTop({ ...ENV, TOP_DB_NAME: 'StwPh_01546449_2025' }), {
      pripoj: spojeni({ kontrola: { hladin: 0, skladu: 1, posledni: null }, zasoby: [] }),
    }), (e) => e instanceof ChybaImportu && /není cenová hladina SEIL/.test(e.message));
    assert.ok(!dotazy.some((d) => /sys\.databases|^USE/.test(d.text)), 's TOP_DB_NAME se databáze nehledá');
    assert.equal(dotazy.at(-1).text, 'zavri', 'spojení se zavře i po chybě');
    await assert.rejects(nactiTop(nastaveniTop(ENV), { pripoj: spojeni({ databaze: [{ name: 'master' }] }) }),
      (e) => e instanceof ChybaImportu && /nemá přístup k žádné databázi/.test(e.message));
    await assert.rejects(nactiTop(null), ChybaImportu);
  });

  const produkt = (n, pole) => ({ id: rid('P', n), pole: { sku: `T${n}`, ...pole } });

  test('plán: párování, kód mimo TOP na 0, bez kódu beze změny, beze změny nic', () => {
    const top = zasoby([{ kod: '100', stav: 7, rezervace: 0, cena: 110 }, { kod: '999', stav: 1, rezervace: 0, cena: 5 }]);
    const tabulky = {
      produkty: [
        produkt(1, { supplierCode: '100', costPrice: [100], stock: [5] }),
        produkt(2, { supplierCode: ' 100 ', costPrice: [110], stock: [7] }),
        produkt(3, { supplierCode: '300', costPrice: [40], stock: [3] }),
        produkt(4, { category: 'Akční kupóny', costPrice: [10], stock: [1] }),
      ],
    };
    const plan = naplanujTop(tabulky, top);
    assert.deepEqual([plan.sparovano, plan.bezKodu, plan.mimo, plan.kodyBezProduktu], [2, 1, [{ sku: 'T3', kod: '300' }], ['999']]);
    assert.deepEqual([...plan.upravy.keys()], [rid('P', 1), rid('P', 3)], 'sdílený kód beze změny se nezapisuje');
    assert.deepEqual(plan.upravy.get(rid('P', 1)).zmeny.map((z) => [z.pole, z.bude]), [['costPrice', [110]], ['stock', [7]]]);
    assert.deepEqual(plan.upravy.get(rid('P', 3)).pole.costPrice, [0]);
    assert.deepEqual(plan.doNuly, [{ sku: 'T3', kod: '300', bylo: 40 }]);
    assert.deepEqual([plan.zmenCeny, plan.zmenSkladu, plan.blokujici], [2, 2, []]);
  });

  test('plán: skok ceny nad 50 % jen s povolením, sklad se zapíše vždy', () => {
    const top = zasoby([{ kod: '200', stav: 2, rezervace: 0, cena: 200 }]);
    const tabulky = { produkty: [produkt(1, { supplierCode: '200', costPrice: [50], stock: [1] })] };
    const bez = naplanujTop(tabulky, top);
    assert.deepEqual(bez.upravy.get(rid('P', 1)).zmeny.map((z) => z.pole), ['stock']);
    assert.deepEqual(bez.velkeCeny, [{ sku: 'T1', kod: '200', bylo: 50, bude: 200, zapsano: false }]);
    assert.match(bez.upozorneni[0], /o víc než 50 % u 1 produktů, nezapsáno: T1 50 → 200/);
    const s = naplanujTop(tabulky, top, { cenyJdou: true });
    assert.deepEqual(s.upravy.get(rid('P', 1)).zmeny.map((z) => z.pole), ['costPrice', 'stock']);
    assert.equal(s.velkeCeny[0].zapsano, true);
    assert.equal(SKOK_CENY, 0.5);
    // Z prázdné nebo nulové ceny na cenu to skok není.
    assert.equal(naplanujTop({ produkty: [produkt(2, { supplierCode: '200', costPrice: [0] })] }, top).velkeCeny.length, 0);
  });

  test('plán: úbytek cen nad max(20, 5 %) blokuje, s povolením ne; prázdné TOP blokuje', () => {
    const tabulky = { produkty: Array.from({ length: 30 }, (_, i) => produkt(i, { supplierCode: String(1000 + i), costPrice: [10], stock: [1] })) };
    const top = zasoby([{ kod: '1000', stav: 1, rezervace: 0, cena: 10 }]);
    assert.match(naplanujTop(tabulky, top).blokujici[0], /Cenu by ztratilo 29 produktů \(pojistka nad 20\)/);
    assert.deepEqual(naplanujTop(tabulky, top, { vyraditJde: true }).blokujici, []);
    assert.match(naplanujTop(tabulky, zasoby([])).blokujici[0], /žádnou zásobu/);
  });

  test('plán s přepočtem: prodejní cena, multipack, ruční cena zůstane', () => {
    const tabulky = {
      produkty: [
        produkt(1, { supplierCode: '100', costPrice: [100], price: 180, stock: [5], multipackLinks: [rid('M', 1)] }),
        produkt(2, { supplierCode: '200', costPrice: [50], price: 999, stock: [1], multipackLinks: [rid('M', 1)] }),
      ],
      // Multipack sčítá ceny náplní podle vzorce, ruční cenu náplně ne (jako rollup v Airtable).
      multipacky: [{ id: rid('M', 1), pole: { sku: 'MC1', productLinks: [rid('P', 1), rid('P', 2)], price: 243, stock: 1 } }],
      tiskarny: [],
    };
    const top = zasoby([{ kod: '100', stav: 7, rezervace: 0, cena: 110 }, { kod: '200', stav: 4, rezervace: 0, cena: 60 }]);
    const plan = planSPrepoctem(tabulky, top);
    const pole = Object.fromEntries(plan.zaznamy.map((z) => [z.id, z.pole]));
    assert.equal(pole[rid('P', 1)].price, 198);
    assert.equal(pole[rid('P', 2)].price, 999, 'ruční cena (neseděla na vzorec) zůstane');
    assert.deepEqual(pole[rid('P', 2)].costPrice, [60]);
    assert.equal(pole[rid('M', 1)].price, 275.4, '0,9 × (110 + 60) × 1,8');
    assert.equal(pole[rid('M', 1)].stock, 4);
    assert.equal(plan.zaznamy.find((z) => z.id === rid('M', 1)).primo, false);
  });
});

describe('import TOP proti databázi a serveru', { skip: PRESKOCIT }, () => {
  let sql;
  const shopy = [];
  const lide = [];
  const sessions = [];
  const ctx = {};

  async function clovek(jmeno, { admin = false } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`top-${jmeno}-${r}@example.invalid`}, 'x', ${jmeno}, 'Test', ${admin}, TRUE)
      RETURNING id`;
    lide.push(u.id);
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, 'obchod.katalog', TRUE)`;
    const { sid, cookie } = await prihlas(sql, u.id);
    sessions.push(sid);
    return { id: u.id, req: pozadavky(cookie) };
  }

  async function eshop(schema) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`test-top-${schema}-${r}`}, ${`Test TOP ${r}`}, 'https://example.invalid', TRUE)
      RETURNING id, slug`;
    shopy.push(s.id);
    await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu, import_at) VALUES (${s.id}, ${schema}, NOW())`;
    return s;
  }

  const zaznam = (shopId, tabulka, id, pole, poradi) => sql`
    INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole, poradi) VALUES (${shopId}, ${id}, ${tabulka}, ${sql.json(pole)}, ${poradi})`;

  async function naplnSortiment() {
    await sql`DELETE FROM sortiment_zaznamy WHERE shop_id = ${ctx.shop}`;
    await zaznam(ctx.shop, 'produkty', rid('P', 1), { sku: 'T1', name: 'Toner 1', supplierCode: '100', costPrice: [100], price: 180, stock: [5], multipackLinks: [rid('M', 1)], multipackSku: ['MC1'], upsell: 'T2,MC1' }, 1);
    await zaznam(ctx.shop, 'produkty', rid('P', 2), { sku: 'T2', name: 'Toner 2', supplierCode: '200', costPrice: [50], price: 999, stock: [1], multipackLinks: [rid('M', 1)], multipackSku: ['MC1'], upsell: 'T1,MC1' }, 2);
    await zaznam(ctx.shop, 'produkty', rid('P', 3), { sku: 'T3', name: 'Toner 3', supplierCode: '300', costPrice: [40], price: 72, stock: [3], upsell: ',' }, 3);
    await zaznam(ctx.shop, 'produkty', rid('P', 4), { sku: 'Coupon1', name: 'Kupón', category: 'Akční kupóny', costPrice: [10], price: 18, upsell: ',' }, 4);
    await zaznam(ctx.shop, 'multipacky', rid('M', 1), { sku: 'MC1', name: 'Sada', productLinks: [rid('P', 1), rid('P', 2)], price: 243, stock: 1 }, 1);
  }

  const TOP = () => zasoby([
    { kod: '100', stav: 7, rezervace: 0, cena: 110 },
    { kod: '200', stav: 2, rezervace: 0, cena: 200 },
    { kod: '999', stav: 1, rezervace: 0, cena: 5 },
  ]);
  const pole = async () => Object.fromEntries(Object.values(await sortimentToneracku(sql, ctx.shop)).flat().map((z) => [z.id, z.pole]));

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await serverBezi();
    const s = await eshop('toneracek');
    ctx.shop = s.id;
    ctx.slug = s.slug;
    await naplnSortiment();
    ctx.spravce = await clovek('spravce', { admin: true });
    ctx.k = await clovek('katalog');
  });

  after(async () => {
    if (!sql) return;
    if (sessions.length) await sql`DELETE FROM session WHERE sid = ANY(${sessions})`;
    if (lide.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${lide})`;
      await sql`DELETE FROM users WHERE id = ANY(${lide})`;
    }
    await sql`DELETE FROM shops WHERE id = ANY(${shopy})`;
    await sql.end();
  });

  test('zápis: ceny a sklad, přepočet, ruční cena, skok ceny nezapsán, událost; druhý běh nic', async () => {
    const [{ verze: pred }] = await sql`SELECT verze FROM sortiment_eshopu WHERE shop_id = ${ctx.shop}`;
    const plan = await sql.begin((tx) => zapisTop(tx, ctx.shop, TOP(), { kdo: ctx.spravce.id }));
    const p = await pole();
    assert.deepEqual([p[rid('P', 1)].costPrice, p[rid('P', 1)].price, p[rid('P', 1)].stock], [[110], 198, [7]]);
    assert.deepEqual([p[rid('P', 2)].costPrice, p[rid('P', 2)].price, p[rid('P', 2)].stock], [[50], 999, [2]], 'skok 50 → 200 nezapsán, ruční cena zůstane');
    assert.deepEqual([p[rid('P', 3)].costPrice, p[rid('P', 3)].price, p[rid('P', 3)].stock], [[0], 0, [0]], 'kód mimo TOP: cena i sklad 0');
    assert.deepEqual([p[rid('P', 4)].costPrice, p[rid('P', 4)].price], [[10], 18], 'bez kódu beze změny');
    assert.deepEqual([p[rid('M', 1)].price, p[rid('M', 1)].stock], [259.2, 2], '0,9 × (110 + 50) × 1,8, nejmenší sklad');
    assert.equal(plan.zdroj, 'airtable', 'zapisuje i před přepnutím');
    const [{ verze: po }] = await sql`SELECT verze FROM sortiment_eshopu WHERE shop_id = ${ctx.shop}`;
    assert.equal(Number(po), Number(pred) + 1);
    const [u] = await sql`SELECT text, detail, created_by FROM sortiment_udalosti WHERE shop_id = ${ctx.shop} AND druh = 'import' ORDER BY id DESC LIMIT 1`;
    assert.equal(u.text, 'Import TOP: nákupní cena 2, sklad 3, přepočteno navázaných 1, nezapsaný skok ceny 1');
    assert.deepEqual([u.detail.zdroj, u.detail.ok, u.detail.sparovano, u.detail.mimo, u.detail.kodyBezProduktu, u.created_by], ['top', true, 2, 1, 1, ctx.spravce.id]);
    assert.equal(u.detail.velkeCeny[0].kod, '200');

    const druhy = await sql.begin((tx) => zapisTop(tx, ctx.shop, TOP(), {}));
    assert.equal(druhy.zaznamy.length, 0);
    const [{ verze: znovu }] = await sql`SELECT verze FROM sortiment_eshopu WHERE shop_id = ${ctx.shop}`;
    assert.equal(Number(znovu), Number(po), 'beze změny se verze nezvyšuje');

    const s = await sql.begin((tx) => zapisTop(tx, ctx.shop, TOP(), { cenyJdou: true }));
    assert.equal(s.zmenCeny, 1);
    assert.deepEqual((await pole())[rid('P', 2)].costPrice, [200]);
    assert.equal((await pole())[rid('P', 2)].price, 999);
  });

  test('zápis: blokující pojistka nic nezapíše; jen sortiment Toneráčku', async () => {
    await naplnSortiment();
    await assert.rejects(sql.begin((tx) => zapisTop(tx, ctx.shop, zasoby([]), {})), (e) => e instanceof ChybaImportu && /žádnou zásobu/.test(e.message));
    assert.deepEqual((await pole())[rid('P', 1)].stock, [5]);
    const dilna = await eshop('dilna');
    await assert.rejects(sql.begin((tx) => zapisTop(tx, dilna.id, TOP(), {})), (e) => e instanceof ChybaImportu && /Toneráčku/.test(e.message));
  });

  test('stará data TOP: upozornění v události', async () => {
    await naplnSortiment();
    const top = { ...TOP(), posledniZmena: new Date(Date.now() - 5 * 86_400_000) };
    const plan = await sql.begin((tx) => zapisTop(tx, ctx.shop, top, {}));
    assert.equal(plan.staraData, 5);
    const [u] = await sql`SELECT detail FROM sortiment_udalosti WHERE shop_id = ${ctx.shop} AND druh = 'import' ORDER BY id DESC LIMIT 1`;
    assert.match(u.detail.upozorneni.at(-1), /5 dní nic neuložilo: nezaložil TOP nový rok/);
  });

  test('spuštění: úspěch s upozorněním pošle push, chyba je událost a push, heslo nikde', async () => {
    await naplnSortiment();
    const pushe = [];
    const push = async (zprava) => { pushe.push(zprava); assert.doesNotMatch(JSON.stringify(zprava), /TAJNE/); };
    const ok = await spustImportTop(sql, ctx.shop, { nastaveni: nastaveniTop(ENV), nacti: async () => TOP(), push });
    assert.equal(ok.ok, true);
    assert.equal(pushe.length, 1, 'nezapsaný skok ceny');
    assert.match(pushe[0].body, /Skok nákupní ceny o víc než 50 % u 1 produktů/);
    const rucne = await spustImportTop(sql, ctx.shop, { nastaveni: nastaveniTop(ENV), nacti: async () => TOP(), push, rucne: true });
    assert.equal(rucne.ok, true);
    assert.equal(pushe.length, 1, 'ruční běh push neposílá');

    const chyba = await spustImportTop(sql, ctx.shop, {
      nastaveni: nastaveniTop(ENV), push, nacti: async () => { throw new ChybaImportu('Databáze TOP neodpovídá (ETIMEOUT): síť, whitelist IP u STORMWARE nebo port.'); },
    });
    assert.deepEqual(chyba, { ok: false, chyba: 'Databáze TOP neodpovídá (ETIMEOUT): síť, whitelist IP u STORMWARE nebo port.' });
    assert.equal(pushe.length, 2);
    const [u] = await sql`SELECT text, detail FROM sortiment_udalosti WHERE shop_id = ${ctx.shop} AND druh = 'import' ORDER BY id DESC LIMIT 1`;
    assert.equal(u.text, 'Import TOP se nepovedl: Databáze TOP neodpovídá (ETIMEOUT): síť, whitelist IP u STORMWARE nebo port.');
    assert.deepEqual([u.detail.zdroj, u.detail.ok], ['top', false]);
    const nezname = await spustImportTop(sql, ctx.shop, { nastaveni: nastaveniTop(ENV), push, nacti: async () => { throw new Error('TAJNE-HESLO uniklo'); } });
    assert.equal(nezname.chyba, 'Neočekávaná chyba importu (podrobnosti v logu serveru).');
  });

  describe('denní import TOP', () => {
    const datum = prazskyCas().datum;
    const v = (hhmm) => new Date(`${datum}T${hhmm}:00+01:00`);
    const nase = (spustene) => spustene.filter((x) => x.shopId === ctx.shop);
    let pushu = 0;
    let nacteni = 0;
    const volby = {
      nacti: async () => { nacteni += 1; throw new ChybaImportu('Databáze TOP odmítla přihlášení (Login failed).'); },
      push: async () => { pushu += 1; },
    };
    const tik = (hhmm, env = ENV) => tikImportuTop(sql, null, { env, ted: v(hhmm), ...volby }).then(nase);

    before(async () => {
      await sql`DELETE FROM sortiment_udalosti WHERE shop_id = ${ctx.shop} AND druh = 'import'`;
    });

    test('bez přístupu, s TOP_IMPORT=0 a před 5:00 se nic nespouští', async () => {
      assert.deepEqual(await tik('06:00', {}), []);
      assert.deepEqual(await tik('06:00', { ...ENV, TOP_IMPORT: '0' }), []);
      assert.deepEqual(await tik('04:59'), []);
      assert.equal(nacteni, 0);
    });

    test('chyba: další pokus nejdřív za hodinu, nejvýš 3× za den', async () => {
      assert.deepEqual(await tik('05:01'), [{ shopId: ctx.shop, ok: false }]);
      assert.ok(pushu >= 1);
      assert.deepEqual(await tik('05:50'), [], 'pauza po chybě');
      assert.deepEqual(await tik('06:02'), [{ shopId: ctx.shop, ok: false }]);
      assert.deepEqual(await tik('07:10'), [{ shopId: ctx.shop, ok: false }]);
      assert.equal(POKUSU_ZA_DEN, 3);
      assert.deepEqual(await tik('09:00'), [], 'po třech pokusech už ne');
    });

    test('po úspěšném importu ten den už ne', async () => {
      await sql`DELETE FROM sortiment_udalosti WHERE shop_id = ${ctx.shop} AND druh = 'import'`;
      await sql`
        INSERT INTO sortiment_udalosti (shop_id, druh, text, detail, created_at)
        VALUES (${ctx.shop}, 'import', 'Import TOP: nákupní cena 0, sklad 3, přepočteno navázaných 1', ${sql.json({ zdroj: 'top', ok: true })}, ${v('05:05')})`;
      const pred = nacteni;
      assert.deepEqual(await tik('10:00'), []);
      assert.equal(nacteni, pred);
    });
  });

  test('karta Napojení webu: import TOP; ruční import jen správce a s přístupem', async () => {
    const html = await (await ctx.spravce.req.get(`/obchod/katalog/sortiment?eshop=${ctx.slug}`)).text();
    assert.match(html, /data-import-top/);
    assert.match(html, /Import TOP: nákupní cena 0, sklad 3/, 'historie importů TOP');
    assert.doesNotMatch(html, /data-import-vlnahep/);
    assert.equal((await ctx.k.req.post('/obchod/katalog/sortiment/import-top', { eshop: ctx.slug })).status, 403);
    // Testovací server přístup do TOP nemá; s ním by tlačítko četlo skutečnou databázi.
    if (/Chybí přístup do databáze TOP/.test(html)) {
      const res = await ctx.spravce.req.post('/obchod/katalog/sortiment/import-top', { eshop: ctx.slug });
      assert.equal(res.status, 302);
      assert.match(res.headers.get('location'), /error=import-top-bez-pristupu/);
    }
    const kat = await (await ctx.k.req.get(`/obchod/katalog/sortiment?eshop=${ctx.slug}`)).text();
    assert.doesNotMatch(kat, /data-import-top/, 'kartu vidí jen správce');
  });
});
