// Objednat u dodavatele: vydaná objednávka z vybraných přijatých objednávek
// (etapa E2, src/objednat-u-dodavatele.js).
//
//  - řádky z plánu webu Dílny (čistá funkce, příklad ze smlouvy API);
//  - nad databází s napodobeným webem: plán sečtený po kódu dodavatele,
//    vazby jen na zahrnuté objednávky, vynechané s důvodem, chyby webu,
//    e-shop bez plánu z položek, rozsah e-shopů, podruhé nic;
//  - zbytek balení z plánu webu: vazba na VO, která balení nese (zakládaná
//    i starší), stav skladu po Dorazilo, objednávka skladem bez vazby;
//  - nákupní ceny z katalogu e-shopu (sortiment_zaznamy): při založení řádkům
//    bez ceny z objednávek, později tlačítkem na detailu;
//  - víc VO na jednu přijatou (16. 12. 2026): vybraný dodavatel z CRM, nová VO
//    jen se zbožím, které jiná VO objednávky nenese, smazaný řádek ho uvolní;
//  - proti serveru: tlačítko, výběr dodavatele a značka v seznamu, akce otevře
//    detail se sloupcem Objednáno, hlášky v seznamu, neplatný dodavatel, právo
//    na objednávky zboží, doplnění cen a křížek u řádku.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4031 \
//   SESSION_SECRET=<stejný jako server> node --test test/objednat-u-dodavatele.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import {
  radkyZPlanuWebu, cenyZPolozek, objednatUDodavatele, nactiPlanWebu, cenyZKatalogu, doplnCenyZKatalogu, uzObjednane,
} from '../src/objednat-u-dodavatele.js';
import { closeAll } from '../src/db.js';
import { objednavkySeStavemSkladu } from '../src/expedice.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna, idZAdresy } from './pomocnici/verejne.js';

// Příklad odpovědi ze smlouvy (oddíl Výsledná smlouva).
const PRIKLAD = [
  {
    orderNumber: '261292402', stav: 'plan',
    objednat: [
      { sku: 'VH-DIVA376', kodDodavatele: 'DIVA376', nazev: 'Vlna-Hep Diva - Smetanová (č. 376)', kusu: 10, baleni: 5 },
      { sku: 'VH-142630', kodDodavatele: '142630', nazev: 'Merino Gold - Tmavě modrá (č. 142630)', kusu: 5, baleni: 5 },
    ],
    bezBaleni: [{ sku: 'VH-387074', kodDodavatele: '387074', nazev: 'Angora Real - 387074', kusu: 3 }],
    zeZbytku: [{ sku: 'VH-142630', kusu: 3, zObjednavky: '261290001' }],
    zbytek: [{ sku: 'VH-DIVA376', kusu: 4 }, { sku: 'VH-142630', kusu: 1 }],
  },
  {
    orderNumber: '261290001', stav: 'plan',
    objednat: [{ sku: 'VH-142630', kodDodavatele: '142630', nazev: 'Merino Gold - Tmavě modrá (č. 142630)', kusu: 5, baleni: 5 }],
    bezBaleni: [], zeZbytku: [], zbytek: [],
  },
  { orderNumber: '261299999', stav: 'bez-planu', objednat: [], bezBaleni: [], zeZbytku: [], zbytek: [] },
];

describe('řádky z plánu webu', () => {
  test('příklad ze smlouvy: sečteno po kódu dodavatele, bez balení zvlášť, bez plánu vynechaná', () => {
    const ceny = new Map([['VH-DIVA376', { cena: 41.32, sDph: false }], ['VH-142630', { cena: 66.94, sDph: false }]]);
    const v = radkyZPlanuWebu(PRIKLAD, { cisla: ['261290001', '261292402', '261299999'], ceny });
    assert.deepEqual(v.polozky, [
      { nazev: 'Merino Gold - Tmavě modrá (č. 142630)', kod: '142630', pocet: 10, jednotka: 'ks', cena: '66.94', poznamka: 'balení po 5 ks · obj. #261290001, #261292402' },
      { nazev: 'Vlna-Hep Diva - Smetanová (č. 376)', kod: 'DIVA376', pocet: 10, jednotka: 'ks', cena: '41.32', poznamka: 'balení po 5 ks · obj. #261292402' },
      { nazev: 'Angora Real - 387074', kod: '387074', pocet: 3, jednotka: 'ks', cena: null, poznamka: 'neznámé balení, doplňte počet · obj. #261292402' },
    ]);
    assert.equal(v.cenySDph, false);
    assert.deepEqual(v.zahrnute, ['261290001', '261292402'], 'pořadí podle výběru');
    assert.deepEqual(v.vynechane, [{ cislo: '261299999', duvod: 'bez-planu' }]);
    assert.deepEqual(v.zeZbytku, [{ cislo: '261292402', zObjednavky: '261290001', sku: 'VH-142630', kusu: 3 }]);
    assert.deepEqual([...v.skuObjednavek].map(([c, sku]) => [c, [...sku].sort()]), [
      ['261290001', ['VH-142630']], ['261292402', ['VH-142630', 'VH-387074', 'VH-DIVA376']],
    ], 'SKU zahrnutých objednávek v řádcích nové VO (zdroj zbytku v zakládané VO)');
  });

  test('stavy: běžící odpis, chyba s plánem i bez, nic k objednání, chybějící a cizí číslo', () => {
    const plan = [
      { orderNumber: '1', stav: 'probiha', objednat: [], bezBaleni: [] },
      { orderNumber: '2', stav: 'chyba', objednat: [{ sku: 'A', kodDodavatele: 'K1', kusu: 5, baleni: 5 }], bezBaleni: [] },
      { orderNumber: '3', stav: 'chyba', objednat: [], bezBaleni: [] },
      { orderNumber: '4', stav: 'plan', objednat: [{ sku: 'B', kodDodavatele: 'K2', kusu: 0, baleni: 5 }], bezBaleni: [], zeZbytku: [{ sku: 'B', kusu: 2, zObjednavky: '9' }] },
      { orderNumber: '7', stav: 'plan', objednat: [{ sku: 'C', kodDodavatele: 'K3', kusu: 5, baleni: 5 }], bezBaleni: [] },
      { orderNumber: '6', stav: 'neznamy' },
    ];
    const v = radkyZPlanuWebu(plan, { cisla: ['1', '2', '3', '4', '5', '6'] });
    assert.deepEqual(v.zahrnute, ['2']);
    assert.deepEqual(v.sChybou, ['2']);
    assert.deepEqual(v.vynechane, [
      { cislo: '1', duvod: 'probiha' }, { cislo: '3', duvod: 'chyba' }, { cislo: '4', duvod: 'nic' },
      { cislo: '5', duvod: 'bez-planu' }, { cislo: '6', duvod: 'bez-planu' },
    ]);
    assert.deepEqual(v.polozky.map(p => [p.kod, p.pocet]), [['K1', 5]], 'objednávka 7 není ve výběru');
    assert.deepEqual(v.zeZbytku, [{ cislo: '4', zObjednavky: '9', sku: 'B', kusu: 2 }]);
    assert.deepEqual(radkyZPlanuWebu(null, { cisla: ['1'] }).vynechane, [{ cislo: '1', duvod: 'bez-planu' }]);
  });

  test('kryté řádky: zboží v jiné VO objednávky se vynechá, celá krytá objednávka je „uz“', () => {
    const kryte = new Map([
      ['261292402', { kody: new Set(['DIVA376', '387074']), vo: 'VO26-0001' }],
      ['261290001', { kody: new Set(['VH-142630']), vo: 'VO26-0001, VO26-0002' }],
    ]);
    const v = radkyZPlanuWebu(PRIKLAD, { cisla: ['261290001', '261292402'], kryte });
    assert.deepEqual(v.polozky.map(p => [p.kod, p.pocet, p.poznamka]), [['142630', 5, 'balení po 5 ks · obj. #261292402']],
      'DIVA376 a 387074 nese jiná VO, 142630 z 261290001 taky (podle SKU)');
    assert.deepEqual(v.zahrnute, ['261292402']);
    assert.deepEqual(v.vynechane, [{ cislo: '261290001', duvod: 'uz', vo: 'VO26-0001, VO26-0002' }]);
  });

  test('bez kódu dodavatele podle SKU s poznámkou; různé balení; ceny s DPH a opačný příznak', () => {
    const plan = [{ orderNumber: '1', stav: 'plan', objednat: [
      { sku: 'VH-1', kodDodavatele: '', nazev: 'Bez kódu', kusu: 4, baleni: 4 },
      { sku: 'VH-2', kodDodavatele: 'K2', kusu: 5, baleni: 5 },
      { sku: 'VH-2B', kodDodavatele: 'k2', kusu: 10, baleni: 10 },
      { sku: 'VH-3', kodDodavatele: 'K3', nazev: 'Opačná', kusu: 1, baleni: 1 },
    ], bezBaleni: [] }];
    const ceny = cenyZPolozek([
      { sku: 'vh-2', cost_price: '121', cost_price_vat_included: true },
      { sku: 'VH-2', cost_price: '999', cost_price_vat_included: true },
      { sku: 'VH-3', cost_price: '10', cost_price_vat_included: false },
      { sku: 'VH-1', cost_price: null, cost_price_vat_included: null },
    ]);
    assert.deepEqual(ceny.get('VH-2'), { cena: 121, sDph: true }, 'první cena SKU');
    const v = radkyZPlanuWebu(plan, { cisla: ['1'], ceny });
    assert.equal(v.cenySDph, false, 'jeden řádek bez DPH');
    assert.deepEqual(v.polozky.map(p => [p.kod, p.nazev, p.pocet, p.cena, p.poznamka]), [
      ['K2', 'VH-2', 15, null, 'balení po 5 / 10 ks · nákupní cena s DPH 121,00 Kč · obj. #1'],
      ['K3', 'Opačná', 1, '10.00', 'balení po 1 ks · obj. #1'],
      ['VH-1', 'Bez kódu', 4, null, 'balení po 4 ks · chybí kód dodavatele · obj. #1'],
    ]);
  });
});

describe('objednat u dodavatele proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const u = {};
  const f = {};
  const uklid = { users: [], sids: [] };
  const TAJEMSTVI = `tajne-${r}`;
  let sql;
  let web;
  const dotazy = [];
  // Odpověď napodobeného webu: (tělo dotazu) → [status, data].
  let odpoved = () => [200, { objednavky: [] }];
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const c = (n) => `${r.slice(0, 4)}${n}`;   // číslo objednávky jedinečné pro běh

  async function uzivatel(klic, { admin = true, zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`ou-${klic}-${r}@example.invalid`}, 'x', 'Ou', ${`${klic} ${r}`}, ${admin}, TRUE) RETURNING id, is_admin`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, access: Object.fromEntries(zakazat.map(k => [k, false])), cookie, req: pozadavky(cookie) };
  }

  async function objednavka(shop, cislo, polozky, { status = 'Přijata', minuty = 0, platba = 'Převodem' } = {}) {
    const id = `ou-${r}-${cislo}`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, created_at)
              VALUES (${id}, ${shop}, ${cislo}, ${status}, ${platba}, ${new Date(Date.UTC(2026, 11, 13, 10, minuty))})`;
    for (const p of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price, cost_price, cost_price_vat_included)
                VALUES (${id}, ${p.sku}, ${p.supplier_code ?? ''}, ${p.name ?? p.sku}, ${p.quantity ?? 1}, 100, ${p.cost_price ?? null}, ${p.cost_price_vat_included ?? null})`;
    }
    return id;
  }

  /** Plán webu pro naše čísla: d1 a d2 mají plán, d3 bez plánu. */
  const planDilny = (cisla) => cisla.map((n) => {
    if (n === c('01')) return { orderNumber: n, stav: 'plan', objednat: [{ sku: 'VH-A1', kodDodavatele: 'A1', nazev: 'Diva A1', kusu: 5, baleni: 5 }], bezBaleni: [{ sku: 'VH-X', kodDodavatele: 'X9', nazev: 'Bez balení', kusu: 2 }], zeZbytku: [], zbytek: [{ sku: 'VH-A1', kusu: 3 }] };
    if (n === c('02')) return { orderNumber: n, stav: 'plan', objednat: [{ sku: 'VH-A1', kodDodavatele: 'A1', nazev: 'Diva A1', kusu: 5, baleni: 5 }], bezBaleni: [], zeZbytku: [{ sku: 'VH-A1', kusu: 1, zObjednavky: c('99') }], zbytek: [] };
    return { orderNumber: n, stav: 'bez-planu', objednat: [], bezBaleni: [], zeZbytku: [], zbytek: [] };
  });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    web = http.createServer((req, res) => {
      let telo = '';
      req.on('data', (d) => { telo += d; });
      req.on('end', () => {
        const data = JSON.parse(telo || '{}');
        dotazy.push({ url: req.url, tajemstvi: req.headers['x-webhook-secret'], data });
        const [status, vysledek] = req.headers['x-webhook-secret'] === TAJEMSTVI
          ? odpoved(data) : [401, { error: 'Neautorizováno' }];
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(vysledek));
      });
    });
    await new Promise((ok) => web.listen(0, '127.0.0.1', ok));
    const adresa = `http://127.0.0.1:${web.address().port}`;

    f.vlnahep = `ouf${r}`;
    await sql`INSERT INTO crm_companies (id, name, ico) VALUES (${f.vlnahep}, ${`Vlna ${r} s.r.o.`}, '')`;
    f.druhy = `oug${r}`;
    await sql`INSERT INTO crm_companies (id, name, ico) VALUES (${f.druhy}, ${`Druhý dodavatel ${r}`}, '12345678')`;
    const [d] = await sql`
      INSERT INTO shops (slug, name, url, active, webhook_secret, dodavatel_crm_company_id)
      VALUES (${`ou-d-${r}`}, ${`Dílna ${r}`}, ${adresa + '/'}, TRUE, ${TAJEMSTVI}, ${f.vlnahep}) RETURNING id`;
    f.dilna = d.id;
    await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu) VALUES (${f.dilna}, 'dilna')`;
    const [t] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`ou-t-${r}`}, ${`Toner ${r}`}, 'https://ou.example.invalid', TRUE) RETURNING id`;
    f.toner = t.id;

    f.d1 = await objednavka(f.dilna, c('01'), [
      { sku: 'VH-A1', supplier_code: 'A1', quantity: 2, cost_price: 50, cost_price_vat_included: false },
      { sku: 'VH-X', supplier_code: 'X9', quantity: 2 },
      { sku: 'DOPRAVA', quantity: 1 },
    ], { minuty: 1 });
    f.d2 = await objednavka(f.dilna, c('02'), [{ sku: 'VH-A1', supplier_code: 'A1', quantity: 2, cost_price: 50, cost_price_vat_included: false }], { minuty: 2 });
    f.d3 = await objednavka(f.dilna, c('03'), [{ sku: 'VH-A1', quantity: 1 }], { minuty: 3 });
    f.d4 = await objednavka(f.dilna, c('04'), [{ sku: 'VH-A1', quantity: 1 }], { status: 'Stornována', minuty: 4 });
    f.t1 = await objednavka(f.toner, c('11'), [
      { sku: 'C1', supplier_code: '111', name: 'Toner 1', quantity: 2, cost_price: 300, cost_price_vat_included: false },
      { sku: 'DOPRAVA', quantity: 1 },
    ], { minuty: 5 });
    f.t2 = await objednavka(f.toner, c('12'), [{ sku: 'DOPRAVA', quantity: 1 }], { minuty: 6 });

    u.A = await uzivatel('A');
    u.Z = await uzivatel('Z', { zakazat: ['ucetnictvi.vydane-objednavky-zbozi'] });
  });

  after(async () => {
    if (web) await new Promise((ok) => web.close(ok));
    if (!sql) return;
    const shopy = [f.dilna, f.toner].filter(Boolean);
    await sql`DELETE FROM nakupni_doklady WHERE shop_id = ANY(${shopy}::int[])`;
    await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${shopy}::int[])`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopy}::int[])`;
    await sql`DELETE FROM crm_companies WHERE id = ANY(${[f.vlnahep, f.druhy]}::text[])`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
    await closeAll();
  });

  test('chyby webu: bez tajemství, odmítnuté tajemství, chyba serveru, neznámý tvar; nic nevznikne', async () => {
    const shop = { id: f.dilna, url: `http://127.0.0.1:${web.address().port}` };
    odpoved = () => [500, { error: 'Plán webu nejde načíst' }];
    assert.deepEqual(await nactiPlanWebu(shop, ['1'], { log }), { ok: false, kod: 'web' });
    odpoved = () => [200, { neco: [] }];
    assert.deepEqual(await nactiPlanWebu(shop, ['1'], { log }), { ok: false, kod: 'web' });
    assert.deepEqual(await nactiPlanWebu({ ...shop, url: '' }, ['1'], { log }), { ok: false, kod: 'adresa' });
    assert.deepEqual(await nactiPlanWebu({ id: f.toner, url: shop.url }, ['1'], { log }), { ok: false, kod: 'tajemstvi' });

    await sql`UPDATE shops SET webhook_secret = 'spatne' WHERE id = ${f.dilna}`;
    const v = await objednatUDodavatele(sql, { user: u.A, ids: [f.d1, f.d2], log });
    await sql`UPDATE shops SET webhook_secret = ${TAJEMSTVI} WHERE id = ${f.dilna}`;
    assert.deepEqual(v, { zalozene: [], vynechane: [], chyby: [{ shopId: f.dilna, eshop: `Dílna ${r}`, kod: 'odmitnuto' }] });
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE shop_id = ${f.dilna}`)[0].n, 0);
  });

  test('Dílna: plán webu sečtený po kódu, vazby jen na zahrnuté, vynechané v poznámce', async () => {
    dotazy.length = 0;
    odpoved = (data) => [200, { objednavky: planDilny(data.orderNumbers) }];
    const v = await objednatUDodavatele(sql, { user: u.A, ids: [f.d3, f.d1, f.d4, f.d2, 'neexistuje'], log });

    assert.deepEqual(dotazy.map(d => [d.url, d.tajemstvi, d.data]), [
      ['/api/orders/plan-objednavky', TAJEMSTVI, { orderNumbers: [c('01'), c('02'), c('03')] }],
    ], 'jeden dotaz, bez stornované, podle data přijetí');
    assert.equal(v.zalozene.length, 1);
    assert.deepEqual(v.chyby, []);
    assert.deepEqual(v.vynechane, [{ cislo: c('04'), duvod: 'storno' }, { cislo: c('03'), duvod: 'bez-planu' }]);
    const z = v.zalozene[0];
    assert.match(z.cislo, /^VO26-\d{4}$/);
    assert.deepEqual([z.shopId, z.objednavek, z.radku], [f.dilna, 2, 2]);

    const [d] = await sql`SELECT * FROM nakupni_doklady WHERE id = ${z.id}`;
    assert.deepEqual([d.druh, d.stav, d.shop_id, d.crm_company_id, d.ceny_s_dph, d.created_by],
      ['vydana_objednavka', 'rozpracovana', f.dilna, f.vlnahep, false, u.A.id]);
    assert.match(d.nazev, /^Z přijatých objednávek \d{1,2}\. \d{1,2}\. \d{4}$/);
    const text = d.text.split('\n');
    assert.match(text[0], /^Z vybraných přijatých objednávek podle plánu balení webu \(dotaz .+\)\. Počty jsou celá balení; řádky s neznámým balením doplňte ručně\.$/);
    assert.deepEqual(text.slice(1), [
      `Přijaté objednávky: #${c('01')}, #${c('02')}.`,
      `Vynechané: #${c('04')} (stornovaná), #${c('03')} (bez plánu webu: nezaplacená, nebo z doby před 29. 11. 2026).`,
      `Upozornění: #${c('02')} bere zbytek balení z objednávky #${c('99')}, která v žádné vydané objednávce není. Pokud ji objednáváte až teď, přidejte ji do výběru.`,
    ]);
    const radky = await sql`SELECT kod, nazev, pocet, cena_za_jednotku, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${z.id} ORDER BY poradi`;
    assert.deepEqual(radky.map(x => [x.kod, x.nazev, x.pocet, x.cena_za_jednotku, x.poznamka]), [
      ['A1', 'Diva A1', '10.000', '50.00', `balení po 5 ks · obj. #${c('01')}, #${c('02')}`],
      ['X9', 'Bez balení', '2.000', null, `neznámé balení, doplňte počet · obj. #${c('01')}`],
    ]);
    const vazby = await sql`SELECT order_id FROM nakupni_doklady_objednavky WHERE doklad_id = ${z.id} ORDER BY order_id`;
    assert.deepEqual(vazby.map(x => x.order_id), [f.d1, f.d2].sort(), 'bez plánu a stornovaná se nenavážou');
    const [ud] = await sql`SELECT druh, text, created_by FROM nakupni_doklady_udalosti WHERE doklad_id = ${z.id}`;
    assert.deepEqual([ud.druh, ud.text, ud.created_by], ['zalozen', 'Vydaná objednávka založena z vybraných přijatých objednávek (objednávek: 2)', u.A.id]);
    f.vo = z;

    dotazy.length = 0;
    const znovu = await objednatUDodavatele(sql, { user: u.A, ids: [f.d1, f.d2], log });
    assert.deepEqual(znovu.zalozene, []);
    assert.deepEqual(znovu.vynechane, [{ cislo: c('01'), duvod: 'uz', vo: z.cislo }, { cislo: c('02'), duvod: 'uz', vo: z.cislo }]);
    assert.equal(dotazy.length, 0, 'už objednané se webu neposílají');
  });

  test('zrušená vydaná objednávka objednávky uvolní a zbytek z ní upozorní', async () => {
    await sql`UPDATE nakupni_doklady SET stav = 'zrusena' WHERE id = ${f.vo.id}`;
    odpoved = (data) => [200, { objednavky: planDilny(data.orderNumbers).map(o => (o.orderNumber === c('02') ? { ...o, zeZbytku: [{ sku: 'VH-A1', kusu: 1, zObjednavky: c('01') }] } : o)) }];
    const v = await objednatUDodavatele(sql, { user: u.A, ids: [f.d2], log });
    assert.equal(v.zalozene.length, 1);
    const [d] = await sql`SELECT text FROM nakupni_doklady WHERE id = ${v.zalozene[0].id}`;
    assert.ok(d.text.includes(`#${c('02')} bere zbytek balení z objednávky #${c('01')}`), 'd1 je jen ve zrušené');
    await sql`UPDATE nakupni_doklady SET stav = 'rozpracovana' WHERE id = ${f.vo.id}`;
    await sql`DELETE FROM nakupni_doklady WHERE id = ${v.zalozene[0].id}`;
  });

  test('plán webu: objednávka ze zbytku balení se naváže na VO zdroje a po Dorazilo je připravená; skladem zůstane K objednání', async () => {
    // Stav skladu jen u zaplacených po začátku expedice: e-shop od 1. 12. 2026, objednávky kartou.
    const [{ od }] = await sql`SELECT warehouse_dispatch_since::text AS od FROM shops WHERE id = ${f.dilna}`;
    await sql`UPDATE shops SET warehouse_dispatch_since = '2026-12-01' WHERE id = ${f.dilna}`;
    const [shop] = await sql`SELECT * FROM shops WHERE id = ${f.dilna}`;
    const zaplacena = (cislo, polozky, minuty) => objednavka(f.dilna, cislo, polozky, { status: 'Zaplaceno', platba: 'Platba kartou', minuty });
    const o = {
      a1: await zaplacena(c('21'), [{ sku: 'VH-Z1', supplier_code: 'Z1', quantity: 3 }], 21),       // zdroj ve starší VO
      a2: await zaplacena(c('22'), [{ sku: 'VH-Z2', supplier_code: 'Z2', quantity: 4 }], 22),       // zdroj v zakládané VO
      b: await zaplacena(c('23'), [{ sku: 'VH-Z1', supplier_code: 'Z1', quantity: 1 }], 23),        // celá ze zbytku a1
      skladem: await zaplacena(c('24'), [{ sku: 'VH-Z4', supplier_code: 'Z4', quantity: 1 }], 24),  // web: skladem
      d: await zaplacena(c('25'), [{ sku: 'VH-Z2', supplier_code: '', quantity: 1 }], 25),          // celá ze zbytku a2
      e: await zaplacena(c('26'), [                                                                 // vlastní řádek + zbytek a1
        { sku: 'VH-Z3', supplier_code: 'Z3', quantity: 5 }, { sku: 'VH-Z1', supplier_code: 'Z1', quantity: 1 }], 26),
    };
    const stavy = async () => Object.fromEntries((await sql`
      SELECT x.id, x.sklad_stav FROM (${objednavkySeStavemSkladu(sql, shop, sql`WHERE o.id = ANY(${Object.values(o)}::text[])`)}) x`)
      .map((x) => [Object.keys(o).find((k) => o[k] === x.id), x.sklad_stav]));
    const prazdny = { stav: 'plan', objednat: [], bezBaleni: [], zeZbytku: [], zbytek: [] };
    const plany = {
      [c('21')]: { ...prazdny, objednat: [{ sku: 'VH-Z1', kodDodavatele: 'Z1', nazev: 'Z1', kusu: 5, baleni: 5 }], zbytek: [{ sku: 'VH-Z1', kusu: 2 }] },
      [c('22')]: { ...prazdny, objednat: [{ sku: 'VH-Z2', kodDodavatele: 'Z2', nazev: 'Z2', kusu: 5, baleni: 5 }], zbytek: [{ sku: 'VH-Z2', kusu: 1 }] },
      [c('23')]: { ...prazdny, zeZbytku: [{ sku: 'VH-Z1', kusu: 1, zObjednavky: c('21') }] },
      [c('24')]: prazdny,
      [c('25')]: { ...prazdny, zeZbytku: [{ sku: 'VH-Z2', kusu: 1, zObjednavky: c('22') }] },
      [c('26')]: { ...prazdny, objednat: [{ sku: 'VH-Z3', kodDodavatele: 'Z3', nazev: 'Z3', kusu: 5, baleni: 5 }], zeZbytku: [{ sku: 'VH-Z1', kusu: 1, zObjednavky: c('21') }] },
    };
    odpoved = (data) => [200, { objednavky: data.orderNumbers.map((n) => ({ orderNumber: n, ...plany[n] })) }];
    const vazby = async (id) => (await sql`SELECT order_id FROM nakupni_doklady_objednavky WHERE doklad_id = ${id}`).map((x) => x.order_id).sort();
    const vo = [];
    try {
      const prvni = await objednatUDodavatele(sql, { user: u.A, ids: [o.a1], log });
      assert.equal(prvni.zalozene.length, 1);
      vo.push(prvni.zalozene[0].id);
      const vo1 = prvni.zalozene[0];

      dotazy.length = 0;
      const v = await objednatUDodavatele(sql, { user: u.A, ids: [o.e, o.d, o.skladem, o.b, o.a2], log });
      assert.deepEqual(dotazy.map((x) => x.data), [{ orderNumbers: [c('22'), c('23'), c('24'), c('25'), c('26')] }]);
      assert.deepEqual(v.chyby, []);
      assert.equal(v.zalozene.length, 1);
      vo.push(v.zalozene[0].id);
      const vo2 = v.zalozene[0];
      assert.deepEqual([vo2.objednavek, vo2.radku], [3, 2], 'a2 a e s řádky, d jen ze zbytku');
      assert.deepEqual(v.vynechane, [{ cislo: c('23'), duvod: 'uz', vo: vo1.cislo }, { cislo: c('24'), duvod: 'nic' }],
        'b je ve starší VO se zbytkem, skladem nic nepotřebuje, d není vynechaná');

      assert.deepEqual(await vazby(vo2.id), [o.a2, o.d, o.e].sort());
      assert.deepEqual(await vazby(vo1.id), [o.a1, o.b, o.e].sort(), 'b a e berou zbytek z balení VO zdroje');
      const [d2] = await sql`SELECT text FROM nakupni_doklady WHERE id = ${vo2.id}`;
      assert.deepEqual(d2.text.split('\n').slice(1), [
        `Přijaté objednávky: #${c('22')}, #${c('26')}.`,
        `Vynechané: #${c('23')} (už ve ${vo1.cislo}), #${c('24')} (nic objednat nepotřebuje (skladem nebo ze zbytku balení)).`,
        `Jen ze zbytku balení (bez vlastních řádků): #${c('25')} (z #${c('22')}).`,
      ]);
      const ud = await sql`SELECT druh, text, detail, created_by FROM nakupni_doklady_udalosti WHERE doklad_id = ${vo1.id} AND druh = 'navazani' ORDER BY id`;
      assert.deepEqual(ud.map((x) => [x.text, x.created_by]).sort(), [
        [`Objednávka #${c('23')} navázána: bere zbytek balení Z1 1 ks z #${c('21')} (plán webu)`, u.A.id],
        [`Objednávka #${c('26')} navázána: bere zbytek balení Z1 1 ks z #${c('21')} (plán webu)`, u.A.id],
      ].sort());
      assert.deepEqual(ud.find((x) => x.text.includes(`#${c('23')}`)).detail, { orderId: o.b, zbytky: [{ kod: 'Z1', kusu: 1, zObjednavky: c('21') }] });
      assert.equal((await sql`SELECT text FROM nakupni_doklady_udalosti WHERE doklad_id = ${vo2.id} AND druh = 'zalozen'`)[0].text,
        'Vydaná objednávka založena z vybraných přijatých objednávek (objednávek: 3)');

      assert.deepEqual(await stavy(), { a1: 'objednano', a2: 'objednano', b: 'objednano', skladem: 'k_objednani', d: 'objednano', e: 'objednano' });
      // Dorazilo VO zdroje (Dodaná): b je připravená k odeslání, e čeká na vlastní řádek v druhé VO.
      await sql`UPDATE nakupni_doklady SET stav = 'dodana' WHERE id = ${vo1.id}`;
      assert.deepEqual(await stavy(), { a1: 'naskladneno', a2: 'objednano', b: 'naskladneno', skladem: 'k_objednani', d: 'objednano', e: 'objednano' },
        'skladem zůstává K objednání: značku skladem One SEIL nedrží (otevřené)');
      await sql`UPDATE nakupni_doklady SET stav = 'dodana' WHERE id = ${vo2.id}`;
      assert.deepEqual(await stavy(), { a1: 'naskladneno', a2: 'naskladneno', b: 'naskladneno', skladem: 'k_objednani', d: 'naskladneno', e: 'naskladneno' });

      // Podruhé: b má zboží u dodavatele (kód Z1 ve VO zdroje), webu jde jen skladem.
      dotazy.length = 0;
      const znovu = await objednatUDodavatele(sql, { user: u.A, ids: [o.b, o.skladem], log });
      assert.deepEqual(dotazy.map((x) => x.data), [{ orderNumbers: [c('24')] }]);
      assert.deepEqual(znovu, { zalozene: [], vynechane: [{ cislo: c('23'), duvod: 'uz', vo: vo1.cislo }, { cislo: c('24'), duvod: 'nic' }], chyby: [] });

      // Zdroj jen ve zrušené VO: nic se nenaváže, zůstane nic s upozorněním jako dřív.
      await sql`DELETE FROM nakupni_doklady_objednavky WHERE doklad_id = ${vo1.id} AND order_id = ${o.b}`;
      await sql`UPDATE nakupni_doklady SET stav = 'zrusena' WHERE id = ${vo1.id}`;
      const zrusena = await objednatUDodavatele(sql, { user: u.A, ids: [o.b], log });
      assert.deepEqual(zrusena, { zalozene: [], vynechane: [{ cislo: c('23'), duvod: 'nic' }], chyby: [] });
      assert.deepEqual(await vazby(vo1.id), [o.a1, o.e].sort());
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
      await sql`UPDATE shops SET warehouse_dispatch_since = ${od}::date WHERE id = ${f.dilna}`;
    }
  });

  test('víc VO na jednu přijatou: smazaný řádek uvolní zboží pro VO vybraného dodavatele', async () => {
    // f.vo nese A1 (d1, d2) a X9 (d1). Bez řádku X9 zbývá d1 jen X9, d2 má všechno zboží u dodavatele.
    await sql`DELETE FROM nakupni_doklady_polozky WHERE doklad_id = ${f.vo.id} AND kod = 'X9'`;
    dotazy.length = 0;
    odpoved = (data) => [200, { objednavky: planDilny(data.orderNumbers) }];
    const v = await objednatUDodavatele(sql, { user: u.A, ids: [f.d1, f.d2], firmaId: f.druhy, log });
    assert.deepEqual(dotazy.map(d => d.data), [{ orderNumbers: [c('01')] }], 'd2 se webu neposílá');
    assert.deepEqual(v.vynechane, [{ cislo: c('02'), duvod: 'uz', vo: f.vo.cislo }]);
    assert.equal(v.zalozene.length, 1);
    const druha = v.zalozene[0];
    const [d] = await sql`SELECT crm_company_id, text FROM nakupni_doklady WHERE id = ${druha.id}`;
    assert.equal(d.crm_company_id, f.druhy, 'vybraný dodavatel místo dodavatele e-shopu');
    assert.ok(d.text.includes(`Část zboží už je v jiné vydané objednávce, sem šlo jen zbylé: #${c('01')} (${f.vo.cislo}).`), d.text);
    const radky = await sql`SELECT kod, pocet FROM nakupni_doklady_polozky WHERE doklad_id = ${druha.id} ORDER BY poradi`;
    assert.deepEqual(radky.map(x => [x.kod, x.pocet]), [['X9', '2.000']], 'jen řádek, který první VO nenese');
    const vazby = await sql`SELECT doklad_id FROM nakupni_doklady_objednavky WHERE order_id = ${f.d1} ORDER BY created_at, doklad_id`;
    assert.deepEqual(new Set(vazby.map(x => x.doklad_id)), new Set([f.vo.id, druha.id]), 'd1 je ve dvou VO');
    assert.equal((await uzObjednane(sql, [f.d1])).get(f.d1), `${f.vo.cislo}, ${druha.cislo}`);

    // Teď je u dodavatele všechno: nic nevznikne a webu se nic neposílá.
    dotazy.length = 0;
    const nic = await objednatUDodavatele(sql, { user: u.A, ids: [f.d1, f.d2], log });
    assert.deepEqual(nic.zalozene, []);
    assert.deepEqual(nic.vynechane, [
      { cislo: c('01'), duvod: 'uz', vo: `${f.vo.cislo}, ${druha.cislo}` }, { cislo: c('02'), duvod: 'uz', vo: f.vo.cislo },
    ]);
    assert.equal(dotazy.length, 0);

    // Zrušená druhá VO zboží zase uvolní.
    await sql`UPDATE nakupni_doklady SET stav = 'zrusena' WHERE id = ${druha.id}`;
    assert.equal((await uzObjednane(sql, [f.d1])).get(f.d1), f.vo.cislo);
    await sql`DELETE FROM nakupni_doklady WHERE id = ${druha.id}`;
    await sql`INSERT INTO nakupni_doklady_polozky (doklad_id, poradi, nazev, kod, pocet, jednotka) VALUES (${f.vo.id}, 1, 'Bez balení', 'X9', 2, 'ks')`;
  });

  test('e-shop bez plánu webu: druhá VO jen se zbožím, které první nenese', async () => {
    const t3 = await objednavka(f.toner, c('13'), [
      { sku: 'C1', supplier_code: '111', name: 'Toner 1', quantity: 1 },
      { sku: 'C2', supplier_code: '222', name: 'Toner 2', quantity: 3 },
      { sku: 'DOPRAVA', quantity: 1 },
    ], { minuty: 8 });
    const prvni = await objednatUDodavatele(sql, { user: u.A, ids: [t3], log });
    assert.equal(prvni.zalozene.length, 1);
    const kody = async (id) => (await sql`SELECT kod, pocet FROM nakupni_doklady_polozky WHERE doklad_id = ${id} ORDER BY poradi`).map(x => [x.kod, x.pocet]);
    assert.deepEqual(await kody(prvni.zalozene[0].id), [['111', '1.000'], ['222', '3.000']]);
    await sql`DELETE FROM nakupni_doklady_polozky WHERE doklad_id = ${prvni.zalozene[0].id} AND kod = '222'`;

    const druha = await objednatUDodavatele(sql, { user: u.A, ids: [t3], firmaId: f.druhy, log });
    assert.equal(druha.zalozene.length, 1);
    assert.deepEqual(await kody(druha.zalozene[0].id), [['222', '3.000']]);
    assert.equal((await sql`SELECT crm_company_id FROM nakupni_doklady WHERE id = ${druha.zalozene[0].id}`)[0].crm_company_id, f.druhy);
    const [d] = await sql`SELECT text FROM nakupni_doklady WHERE id = ${druha.zalozene[0].id}`;
    assert.ok(d.text.includes(`sem šlo jen zbylé: #${c('13')} (${prvni.zalozene[0].cislo})`));
    assert.deepEqual((await objednatUDodavatele(sql, { user: u.A, ids: [t3], log })).vynechane,
      [{ cislo: c('13'), duvod: 'uz', vo: `${prvni.zalozene[0].cislo}, ${druha.zalozene[0].cislo}` }]);
    await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${[prvni.zalozene[0].id, druha.zalozene[0].id]}::text[])`;
    await sql`DELETE FROM shop_orders WHERE id = ${t3}`;
  });

  test('e-shop bez plánu webu: položky jak byly objednané, objednávka bez zboží vynechaná; rozsah e-shopů', async () => {
    const omezeny = { ...u.A, is_admin: false, jen_vybrane_eshopy: true, eshopy: [f.dilna] };
    assert.deepEqual(await objednatUDodavatele(sql, { user: omezeny, ids: [f.t1, f.t2], log }), { zalozene: [], vynechane: [], chyby: [] },
      'objednávky mimo rozsah jako neexistující');

    const v = await objednatUDodavatele(sql, { user: u.A, ids: [f.t2, f.t1], log });
    assert.equal(v.zalozene.length, 1);
    assert.deepEqual(v.vynechane, [{ cislo: c('12'), duvod: 'nic' }]);
    const [d] = await sql`SELECT crm_company_id, text FROM nakupni_doklady WHERE id = ${v.zalozene[0].id}`;
    assert.equal(d.crm_company_id, null, 'e-shop bez dodavatele zboží');
    assert.match(d.text, /^Z vybraných přijatých objednávek \(.+\): počty, jak byly objednané\.\n/);
    const radky = await sql`SELECT kod, pocet, cena_za_jednotku, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${v.zalozene[0].id}`;
    assert.deepEqual(radky.map(x => [x.kod, x.pocet, x.cena_za_jednotku, x.poznamka]), [['111', '2.000', '300.00', `obj. #${c('11')}`]]);
    await sql`DELETE FROM nakupni_doklady WHERE id = ${v.zalozene[0].id}`;
  });

  test('ceny z katalogu: SKU má přednost, kód dodavatele jen jednoznačný, bez DPH ÷ 1,21; E2 je doplní řádkům bez ceny', async () => {
    const rec = (n) => `rec${r}K${String(n).padStart(5, '0')}`;
    const varianta = (n, pole, tabulka = 'varianty') =>
      sql`INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole) VALUES (${f.dilna}, ${rec(n)}, ${tabulka}, ${sql.json(pole)})`;
    await varianta(1, { sku: 'VH-X', kodDodavatele: 'X9', nakupCenaDph: 121 });
    await varianta(2, { sku: 'VH-K1', kodDodavatele: 'K7', nakupCenaDph: 60.5 });
    await varianta(3, { sku: 'VH-K2', kodDodavatele: 'K7', nakupCenaDph: 72.6 });
    await varianta(4, { sku: 'VH-K3', kodDodavatele: 'K8', nakupCenaDph: 24.2 });
    await varianta(5, { sku: 'VH-K4', kodDodavatele: 'k8 ', nakupCenaDph: '24.2' });
    await varianta(6, { sku: 'VH-P', nakupCenaDph: 999 }, 'produkty');
    await varianta(7, { sku: 'VH-0', kodDodavatele: 'K0', nakupCenaDph: 0 });
    await varianta(8, { sku: 'VH-A1', kodDodavatele: 'A1', nakupCenaDph: 121 });

    const ceny = await cenyZKatalogu(sql, f.dilna, ['vh-x', ' K7 ', 'K8', 'VH-K1', 'VH-P', 'K0', 'nic', '', null]);
    assert.deepEqual([...ceny], [
      ['VH-X', { cena: 100, sDph: false }],
      ['K8', { cena: 20, sDph: false }],
      ['VH-K1', { cena: 50, sDph: false }],
    ], 'K7 má dvě ceny, produkty a nulová cena se neberou');
    assert.deepEqual([...await cenyZKatalogu(sql, f.dilna, ['VH-X'], { sDph: true })], [['VH-X', { cena: 121, sDph: true }]]);
    assert.equal((await cenyZKatalogu(sql, f.toner, ['VH-X'])).size, 0, 'e-shop bez katalogu');
    assert.equal((await cenyZKatalogu(sql, null, ['VH-X'])).size, 0);

    // E2: cena z objednávky má přednost, ostatním řádkům cena z katalogu podle SKU.
    const d5 = await objednavka(f.dilna, c('05'), [
      { sku: 'VH-X', supplier_code: 'X9', quantity: 3 },
      { sku: 'VH-K1', supplier_code: 'K7', quantity: 1 },
      { sku: 'VH-A1', supplier_code: 'A1', quantity: 1, cost_price: 55, cost_price_vat_included: false },
    ], { minuty: 7 });
    odpoved = () => [200, { objednavky: [{
      orderNumber: c('05'), stav: 'plan',
      objednat: [{ sku: 'VH-X', kodDodavatele: 'X9', nazev: 'Bez balení X', kusu: 4, baleni: 4 }, { sku: 'VH-A1', kodDodavatele: 'A1', nazev: 'Diva A1', kusu: 5, baleni: 5 }],
      bezBaleni: [{ sku: 'VH-K1', kodDodavatele: 'K7', nazev: 'K1', kusu: 1 }], zeZbytku: [], zbytek: [],
    }] }];
    const v = await objednatUDodavatele(sql, { user: u.A, ids: [d5], log });
    assert.equal(v.zalozene.length, 1);
    const vo = v.zalozene[0].id;
    const cenyRadku = async () => Object.fromEntries((await sql`
      SELECT kod, cena_za_jednotku FROM nakupni_doklady_polozky WHERE doklad_id = ${vo}`).map(x => [x.kod, x.cena_za_jednotku]));
    assert.deepEqual(await cenyRadku(), { X9: '100.00', A1: '55.00', K7: '50.00' });
    assert.equal((await sql`SELECT ceny_s_dph FROM nakupni_doklady WHERE id = ${vo}`)[0].ceny_s_dph, false);
    f.voKatalog = vo;

    // Doplnění později: podle kódu řádku, K7 nejednoznačný zůstane bez ceny, řádek bez kódu se nepočítá.
    await sql`UPDATE nakupni_doklady_polozky SET cena_za_jednotku = NULL WHERE doklad_id = ${vo}`;
    await sql`INSERT INTO nakupni_doklady_polozky (doklad_id, poradi, nazev, kod) VALUES (${vo}, 10, 'Bez kódu', '')`;
    const udalosti = async () => sql`SELECT druh, text, created_by FROM nakupni_doklady_udalosti WHERE doklad_id = ${vo} ORDER BY id`;
    const pred = (await udalosti()).length;
    assert.deepEqual(await doplnCenyZKatalogu(sql, { dokladId: vo, uzivatelId: u.A.id }), { doplneno: 2, bezCeny: 1 });
    assert.deepEqual(await cenyRadku(), { X9: '100.00', A1: '100.00', K7: null, '': null });
    const posledni = (await udalosti()).at(-1);
    assert.deepEqual([posledni.druh, posledni.text, posledni.created_by], ['uprava', 'Doplněny nákupní ceny z katalogu (řádků: 2)', u.A.id]);
    assert.equal((await sql`SELECT modified_by FROM nakupni_doklady WHERE id = ${vo}`)[0].modified_by, u.A.id);
    assert.deepEqual(await doplnCenyZKatalogu(sql, { dokladId: vo, uzivatelId: u.A.id }), { doplneno: 0, bezCeny: 1 });
    assert.equal((await udalosti()).length, pred + 1, 'bez doplnění bez události');

    await sql`UPDATE nakupni_doklady SET ceny_s_dph = TRUE WHERE id = ${vo}`;
    await sql`UPDATE nakupni_doklady_polozky SET cena_za_jednotku = NULL WHERE doklad_id = ${vo} AND kod = 'X9'`;
    await doplnCenyZKatalogu(sql, { dokladId: vo });
    assert.equal((await cenyRadku()).X9, '121.00', 'doklad s cenami s DPH dostane cenu s DPH');
    await sql`UPDATE nakupni_doklady SET ceny_s_dph = FALSE WHERE id = ${vo}`;
    await sql`UPDATE nakupni_doklady_polozky SET cena_za_jednotku = NULL WHERE doklad_id = ${vo} AND kod = 'X9'`;

    await sql`UPDATE nakupni_doklady SET stav = 'zrusena' WHERE id = ${vo}`;
    assert.deepEqual(await doplnCenyZKatalogu(sql, { dokladId: vo }), { chyba: 'zrusena' });
    await sql`UPDATE nakupni_doklady SET stav = 'rozpracovana', shop_id = ${f.toner} WHERE id = ${vo}`;
    assert.deepEqual(await doplnCenyZKatalogu(sql, { dokladId: vo }), { chyba: 'bezKatalogu' });
    await sql`UPDATE nakupni_doklady SET shop_id = ${f.dilna} WHERE id = ${vo}`;
    assert.equal(await doplnCenyZKatalogu(sql, { dokladId: `neni-${r}` }), null);
    assert.equal((await cenyRadku()).X9, null, 'zrušená ani cizí e-shop nic nedoplnily');
  });

  describe('proti serveru', () => {
    before(serverBezi);
    const SEZNAM = '/ucetnictvi/objednavky';
    // Formulář posílá `ids` vícekrát (URLSearchParams z objektu by pole spojil čárkou).
    const telo = (ids, extra = {}) => [...ids.map(id => ['ids', id]), ...Object.entries(extra)];

    test('seznam: tlačítko jen s právem na zboží, značka u objednané, výběr podle stavu', async () => {
      const html = await (await u.A.req.get(`${SEZNAM}?eshop=${encodeURIComponent(`ou-d-${r}`)}`)).text();
      assert.ok(html.includes('action="/ucetnictvi/objednavky/vybrane/objednat"'), 'tlačítko');
      const radek = (id) => html.slice(html.indexOf(`value="${id}"`), html.indexOf('</tr>', html.indexOf(`value="${id}"`)));
      assert.match(radek(f.d1), /data-objednat="1"/, 'objednaná jde vybrat: nová VO dostane jen zboží, které jinde není');
      assert.match(html, /<select name="dodavatel"[^>]*>\s*<option value="">Dodavatel e-shopu \(Vlna [0-9a-f]+ s\.r\.o\.\)<\/option>/, 'výchozí dodavatel e-shopu');
      assert.ok(html.includes(`<option value="${f.druhy}">Druhý dodavatel ${r} · 12345678</option>`), 'firmy z CRM');
      const vse = await (await u.A.req.get(SEZNAM)).text();
      assert.match(vse, /<option value="">Dodavatel podle e-shopu<\/option>/, 'přehled všech e-shopů');
      assert.match(radek(f.d1), new RegExp(`data-u-dodavatele title="U dodavatele: vydaná objednávka ${f.vo.cislo}">${f.vo.cislo}</span>`));
      assert.match(radek(f.d3), /data-objednat="1"/);
      assert.doesNotMatch(radek(f.d3), /data-u-dodavatele/);
      assert.match(radek(f.d4), /data-objednat=""/, 'stornovaná');
      const bezPrava = await (await u.Z.req.get(`${SEZNAM}?eshop=${encodeURIComponent(`ou-d-${r}`)}`)).text();
      assert.ok(!bezPrava.includes('vybrane/objednat') && !bezPrava.includes('name="dodavatel"'), 'bez práva na zboží bez tlačítka a výběru');
      assert.equal((await u.Z.req.post(`${SEZNAM}/vybrane/objednat`, telo([f.d3]))).status, 403);
    });

    test('akce: jedna objednávka otevře detail, jinak hlášky v seznamu', async () => {
      await sql`DELETE FROM nakupni_doklady WHERE id = ${f.vo.id}`;
      odpoved = (data) => [200, { objednavky: planDilny(data.orderNumbers) }];
      const zpet = `${SEZNAM}?eshop=${encodeURIComponent(`ou-d-${r}`)}&error=stara`;
      const pocetVo = async () => (await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE shop_id = ${f.dilna}`)[0].n;
      const predNeznamym = await pocetVo();
      const neznamy = await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([f.d1], { zpet, dodavatel: `neni${r}` }));
      assert.equal(neznamy.headers.get('location'), `${SEZNAM}?eshop=${encodeURIComponent(`ou-d-${r}`)}&error=objednat-dodavatel`);
      assert.match(await (await u.A.req.get(neznamy.headers.get('location'))).text(), /data-chyba-objednani>Vybraného dodavatele jsme v CRM nenašli/);
      assert.equal(await pocetVo(), predNeznamym, 'neplatný dodavatel nic nezaložil');

      const res = await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([f.d1, f.d2, f.d3], { zpet, dodavatel: f.druhy }));
      assert.equal(res.status, 302);
      const id = await idZAdresy(sql, res.headers.get('location'));
      assert.ok(id, 'adresa detailu VO');
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/vydane-objednavky/zbozi/${id}?saved=zObjednavek`));
      assert.equal((await sql`SELECT crm_company_id FROM nakupni_doklady WHERE id = ${id}`)[0].crm_company_id, f.druhy, 'vybraný dodavatel');
      const detail = await (await u.A.req.get(res.headers.get('location'))).text();
      assert.ok(detail.includes('Vydaná objednávka založena z vybraných přijatých objednávek.'));
      assert.ok(detail.includes(`#${c('03')} (bez plánu webu`), 'vynechané v poznámce');
      // Objednáno: A1 2 + 2 z d1 a d2, X9 2 z d1; Skladem bez zapnutého skladu e-shopu pomlčka.
      const bunky = [...detail.matchAll(/data-objednano>([^<]*)<\/td>\s*<td class="num" data-skladem>([^<]*)</g)].map(m => [m[1], m[2]]);
      assert.deepEqual(bunky, [['4', '–'], ['2', '–']]);
      assert.match(detail, /class="tab active" aria-current="page">Objednávka<\/a>[\s\S]{0,200}Přijaté objednávky <span class="tab-pocet">2<\/span>/);

      // Podruhé: d1 a d2 už objednané, d3 bez plánu → nic, hláška v seznamu.
      const nic = await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([f.d1, f.d2, f.d3], { zpet }));
      const kam = nic.headers.get('location');
      assert.equal(kam, `${SEZNAM}?eshop=${encodeURIComponent(`ou-d-${r}`)}&vynechano=uz%3A2%2Cbez-planu%3A1&error=objednat-nic`);
      const html = await (await u.A.req.get(kam)).text();
      assert.match(html, /data-chyba-objednani>Z vybraných objednávek nevznikla žádná vydaná objednávka/);
      assert.match(html, /data-vynechano>\s*Do vydané objednávky nešly: všechno zboží už je ve vydané objednávce \(2\), bez plánu webu: nezaplacená, nebo z doby před 29\. 11\. 2026 \(1\)\./);

      // Dva e-shopy, jeden s chybou webu: zpět do seznamu s oběma hláškami.
      odpoved = () => [503, { error: 'Sortiment není dostupný' }];
      const dva = await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([f.t1, f.d3], { zpet: SEZNAM }));
      const kam2 = dva.headers.get('location');
      const [vo] = await sql`SELECT d.id, d.cislo FROM nakupni_doklady d JOIN nakupni_doklady_objednavky v ON v.doklad_id = d.id WHERE v.order_id = ${f.t1}`;
      assert.equal(kam2, `${SEZNAM}?objednano=${vo.id}&chyba=${f.dilna}%3Aweb`);
      const html2 = await (await u.A.req.get(kam2)).text();
      assert.match(html2, new RegExp(`data-objednano>[\\s\\S]{0,120}Vznikla vydaná objednávka\\s*<a href="${(await verejna(sql, `/ucetnictvi/vydane-objednavky/zbozi/${vo.id}`)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">${vo.cislo}</a>\\s*\\(1 objednávka\\)`));
      assert.match(html2, new RegExp(`data-chyba-objednani><strong>Dílna ${r}</strong> – vydaná objednávka nevznikla: Plán objednání se z webu nepodařilo načíst`));
    });

    test('detail: Doplnit nákupní ceny z katalogu a křížek u řádku v úpravách', async () => {
      const VOZ = '/ucetnictvi/vydane-objednavky/zbozi';
      const vo = f.voKatalog;
      const adresa = await verejna(sql, `${VOZ}/${vo}`);
      let detail = await (await u.A.req.get(adresa)).text();
      assert.ok(detail.includes(`action="${adresa}/ceny-z-katalogu"`) && detail.includes('data-ceny-z-katalogu'), 'tlačítko u řádku bez ceny s kódem');

      const res = await u.A.req.post(`${VOZ}/${vo}/ceny-z-katalogu`);
      assert.equal(res.headers.get('location'), await verejna(sql, `${VOZ}/${vo}?saved=ceny`));
      assert.ok((await (await u.A.req.get(res.headers.get('location'))).text()).includes('Nákupní ceny doplněny z katalogu e-shopu. Zkontrolujte je.'));
      const nic = await u.A.req.post(`${VOZ}/${vo}/ceny-z-katalogu`);
      assert.equal(nic.headers.get('location'), await verejna(sql, `${VOZ}/${vo}?error=cenyNic`));
      assert.ok((await (await u.A.req.get(nic.headers.get('location'))).text()).includes('V katalogu e-shopu jsme pro řádky bez ceny nákupní cenu nenašli'));
      assert.equal((await u.Z.req.post(`${VOZ}/${vo}/ceny-z-katalogu`)).status, 403, 'bez práva na zboží');
      assert.equal((await u.A.req.post(`${VOZ}/neni-${r}/ceny-z-katalogu`)).status, 404);

      await sql`UPDATE nakupni_doklady_polozky SET cena_za_jednotku = 1 WHERE doklad_id = ${vo} AND kod = 'K7'`;
      detail = await (await u.A.req.get(adresa)).text();
      assert.ok(!detail.includes('data-ceny-z-katalogu'), 'všechny řádky s kódem mají cenu');

      const upravy = await (await u.A.req.get(await verejna(sql, `${VOZ}/${vo}?upravit=1`))).text();
      const radku = (await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady_polozky WHERE doklad_id = ${vo}`)[0].n;
      const poli = upravy.match(/name="polozka_\d+_nazev"/g).length;
      assert.ok(poli > radku, 'k uloženým řádkům i prázdné');
      assert.equal(upravy.match(/data-odebrat-radek aria-label="Odstranit řádek \d+"/g).length, poli, 'křížek u každého řádku');
      assert.ok(upravy.includes('Řádek odstraníte křížkem ✕'));
    });
  });
});
