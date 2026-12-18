// Objednat u dodavatele: vydaná objednávka z vybraných přijatých objednávek
// (etapa E2, src/objednat-u-dodavatele.js).
//
//  - řádky z plánu webu Dílny (čistá funkce, příklad ze smlouvy API);
//  - nad databází s napodobeným webem: plán sečtený po kódu dodavatele,
//    vazby jen na zahrnuté objednávky, vynechané s důvodem, chyby webu,
//    e-shop bez plánu z položek, rozsah e-shopů, podruhé nic;
//  - zbytek balení z plánu webu: vazba na VO, která balení nese (zakládaná
//    i starší), stav skladu po Dorazilo, objednávka skladem se značkou;
//  - opravy fáze 2 po kontrole (17. 12. 2026): značka „skladem“ (přednost
//    vlastní VO, storno, pozdější běh ji smaže, souběh dvou běhů, e-shop se
//    skladem ji nebere), smíšená objednávka po zrušení své VO (kódy zbytku
//    ve vazbě, nová VO s vlastním kódem, zbytek a sklad stačí);
//  - 3. kolo oprav (F2O-K2-RB-1) na Dílně jako na produkci (zdroj airtable,
//    bez skladu a dnů expedice, sklad v Evidenci): příznak smíšené podle
//    stavu objednávky ve všech pořadích vzniku vazeb (zrušení vlastní VO =
//    smazání), čistě zbytková sleduje VO zdroje, ruční přidání k VO, vazba
//    ze zbytku pro objednávku s vlastními řádky ve VO (`uz`), navazZbytky;
//  - nákupní ceny z katalogu e-shopu (sortiment_zaznamy): při založení řádkům
//    bez ceny z objednávek, později tlačítkem na detailu;
//  - víc VO na jednu přijatou (16. 12. 2026): vybraný dodavatel z CRM, nová VO
//    jen se zbožím, které jiná VO objednávky nenese, smazaný řádek ho uvolní;
//  - proti serveru: tlačítko, výběr dodavatele a značka v seznamu, akce otevře
//    detail se sloupcem Objednáno, hlášky v seznamu, neplatný dodavatel, právo
//    na objednávky zboží, doplnění cen a křížek u řádku, scénář 1 3. kola
//    (smazání vlastní VO smíšené objednávky) v řádku, čipu, filtru, dlaždici
//    i na detailu.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4031 \
//   SESSION_SECRET=<stejný jako server> node --test test/objednat-u-dodavatele.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import {
  radkyZPlanuWebu, cenyZPolozek, objednatUDodavatele, nactiPlanWebu, cenyZKatalogu, doplnCenyZKatalogu, uzObjednane, navazZbytky,
} from '../src/objednat-u-dodavatele.js';
import { closeAll } from '../src/db.js';
import { objednavkySeStavemSkladu } from '../src/expedice.js';
import { smazNakup, zalozObjednavkuDodavateli } from '../src/nakupni-doklady.js';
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
    // Dílna jako na produkci od 17. 12. 2026 0:34 (3. kolo oprav): plán webu
    // (zdroj airtable), bez objednávky u dodavatele, e-mailu skladu a dnů
    // expedice, sklad v Evidenci s fakturami od 17. 12. 2026.
    const [p] = await sql`
      INSERT INTO shops (slug, name, url, active, webhook_secret, dodavatel_crm_company_id,
                         expedice_objednavka, warehouse_email, warehouse_dispatch_days, warehouse_dispatch_since)
      VALUES (${`ou-p-${r}`}, ${`Dílna P ${r}`}, ${adresa + '/'}, TRUE, ${TAJEMSTVI}, ${f.vlnahep}, FALSE, '', '{}', '2026-12-01') RETURNING id`;
    f.prod = p.id;
    await sql`INSERT INTO sortiment_eshopu (shop_id, schema_webu, zdroj) VALUES (${f.prod}, 'dilna', 'airtable')`;
    await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od, faktury_od) VALUES (${f.prod}, 'evidence', '2026-12-17 00:34+01', '2026-12-17')`;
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
    const shopy = [f.dilna, f.toner, f.prod].filter(Boolean);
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
    assert.deepEqual(v, { zalozene: [], vynechane: [], skladem: [], chyby: [{ shopId: f.dilna, eshop: `Dílna ${r}`, kod: 'odmitnuto' }] });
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

  test('plán webu: objednávka ze zbytku balení se naváže na VO zdroje a po Dorazilo je připravená; skladem je připravená hned', async () => {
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
      assert.deepEqual(v.vynechane, [{ cislo: c('23'), duvod: 'uz', vo: vo1.cislo }], 'b je ve starší VO se zbytkem, d není vynechaná');
      assert.deepEqual(v.skladem, [{ id: o.skladem, cislo: c('24'), shopId: f.dilna }], 'skladem nic nepotřebuje: značka');
      const [znacka] = await sql`SELECT zdroj, detail, created_by FROM objednavky_vykryte_skladem WHERE order_id = ${o.skladem}`;
      assert.deepEqual([znacka.zdroj, znacka.detail, znacka.created_by], ['plan-webu', { cislo: c('24'), polozky: [{ sku: 'VH-Z4', kusu: 1 }] }, u.A.id]);
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM objednavky_vykryte_skladem WHERE order_id = ANY(${Object.values(o)}::text[])`)[0].n, 1,
        'značku má jen skladem');

      assert.deepEqual(await vazby(vo2.id), [o.a2, o.d, o.e].sort());
      assert.deepEqual(await vazby(vo1.id), [o.a1, o.b, o.e].sort(), 'b a e berou zbytek z balení VO zdroje');
      // Vazba kvůli zbytku nese jeho kód (migrace 099), ostatní jsou s celým zbožím.
      const kody = async (id) => Object.fromEntries((await sql`SELECT order_id, kody_zbytku FROM nakupni_doklady_objednavky WHERE doklad_id = ${id}`)
        .map((x) => [Object.keys(o).find((k) => o[k] === x.order_id), x.kody_zbytku]));
      assert.deepEqual(await kody(vo1.id), { a1: [], b: ['Z1'], e: ['Z1'] });
      assert.deepEqual(await kody(vo2.id), { a2: [], d: [], e: [] });
      const [d2] = await sql`SELECT text FROM nakupni_doklady WHERE id = ${vo2.id}`;
      assert.deepEqual(d2.text.split('\n').slice(1), [
        `Přijaté objednávky: #${c('22')}, #${c('26')}.`,
        `Vynechané: #${c('23')} (už ve ${vo1.cislo}), #${c('24')} (zboží je skladem, připravená k odeslání).`,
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

      assert.deepEqual(await stavy(), { a1: 'objednano', a2: 'objednano', b: 'objednano', skladem: 'naskladneno', d: 'objednano', e: 'objednano' });
      // Dorazilo VO zdroje (Dodaná): b je připravená k odeslání, e čeká na vlastní řádek v druhé VO.
      await sql`UPDATE nakupni_doklady SET stav = 'dodana' WHERE id = ${vo1.id}`;
      assert.deepEqual(await stavy(), { a1: 'naskladneno', a2: 'objednano', b: 'naskladneno', skladem: 'naskladneno', d: 'objednano', e: 'objednano' });
      await sql`UPDATE nakupni_doklady SET stav = 'dodana' WHERE id = ${vo2.id}`;
      assert.deepEqual(await stavy(), { a1: 'naskladneno', a2: 'naskladneno', b: 'naskladneno', skladem: 'naskladneno', d: 'naskladneno', e: 'naskladneno' });

      // Podruhé: b má zboží u dodavatele (kód Z1 ve VO zdroje), webu jde jen skladem a značku obnoví.
      dotazy.length = 0;
      const znovu = await objednatUDodavatele(sql, { user: u.A, ids: [o.b, o.skladem], log });
      assert.deepEqual(dotazy.map((x) => x.data), [{ orderNumbers: [c('24')] }]);
      assert.deepEqual(znovu, {
        zalozene: [], vynechane: [{ cislo: c('23'), duvod: 'uz', vo: vo1.cislo }], skladem: [{ id: o.skladem, cislo: c('24'), shopId: f.dilna }], chyby: [],
      });

      // Zdroj jen ve zrušené VO: nic se nenaváže, zůstane nic s upozorněním jako dřív.
      await sql`DELETE FROM nakupni_doklady_objednavky WHERE doklad_id = ${vo1.id} AND order_id = ${o.b}`;
      await sql`UPDATE nakupni_doklady SET stav = 'zrusena' WHERE id = ${vo1.id}`;
      const zrusena = await objednatUDodavatele(sql, { user: u.A, ids: [o.b], log });
      assert.deepEqual(zrusena, { zalozene: [], vynechane: [{ cislo: c('23'), duvod: 'nic' }], skladem: [], chyby: [] });
      assert.deepEqual(await vazby(vo1.id), [o.a1, o.e].sort());
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
      await sql`UPDATE shops SET warehouse_dispatch_since = ${od}::date WHERE id = ${f.dilna}`;
    }
  });

  // ── Opravy fáze 2 po kontrole (17. 12. 2026): značka „skladem“ a kódy zbytku ve vazbě ──

  const PRAZDNY = { stav: 'plan', objednat: [], bezBaleni: [], zeZbytku: [], zbytek: [] };
  /** Napodobený web: plán podle čísla objednávky, chybějící číslo = plán bez ničeho (skladem). */
  const planPodle = (plany) => (data) => [200, { objednavky: data.orderNumbers.map((n) => ({ orderNumber: n, ...PRAZDNY, ...(plany[n] ?? {}) })) }];
  /** Zaplacená objednávka Dílny (stav skladu jen u zaplacených po začátku expedice). */
  const zaplacenaDilny = (cislo, polozky, minuty) => objednavka(f.dilna, cislo, polozky, { status: 'Zaplaceno', platba: 'Platba kartou', minuty });
  const klicem = (o, id) => Object.keys(o).find((k) => o[k] === id);
  /** Stav skladu objednávek `o` (klíč → id) e-shopu: klíč → sklad_stav. */
  async function stavySkladu(shopId, o) {
    const [shop] = await sql`SELECT * FROM shops WHERE id = ${shopId}`;
    return Object.fromEntries((await sql`
      SELECT x.id, x.sklad_stav FROM (${objednavkySeStavemSkladu(sql, shop, sql`WHERE o.id = ANY(${Object.values(o)}::text[])`)}) x`)
      .map((x) => [klicem(o, x.id), x.sklad_stav]));
  }
  /** Klíče objednávek s platnou značkou (sloupec skladem_at), seřazené. */
  async function sklademOd(shopId, o) {
    const [shop] = await sql`SELECT * FROM shops WHERE id = ${shopId}`;
    return (await sql`
      SELECT x.id FROM (${objednavkySeStavemSkladu(sql, shop, sql`WHERE o.id = ANY(${Object.values(o)}::text[])`)}) x
       WHERE x.skladem_at IS NOT NULL`).map((x) => klicem(o, x.id)).sort();
  }
  /** Značky objednávek `o`: klíč → zdroj. */
  const znacky = async (o) => Object.fromEntries((await sql`
    SELECT order_id, zdroj FROM objednavky_vykryte_skladem WHERE order_id = ANY(${Object.values(o)}::text[])`)
    .map((x) => [klicem(o, x.order_id), x.zdroj]));
  /** Začátek expedice Dílny 1. 12. 2026 po dobu testu (objednávky jsou z 13. 12.). */
  async function sExpediciOd(shopId, fn) {
    const [{ od }] = await sql`SELECT warehouse_dispatch_since::text AS od FROM shops WHERE id = ${shopId}`;
    await sql`UPDATE shops SET warehouse_dispatch_since = '2026-12-01' WHERE id = ${shopId}`;
    try { return await fn(); } finally {
      await sql`UPDATE shops SET warehouse_dispatch_since = ${od}::date WHERE id = ${shopId}`;
    }
  }

  test('značka „skladem“: vlastní VO má přednost, storno vyhraje, objednání nebo plán bez vykrytí ji smaže, opakovaný běh obnoví čas', () => sExpediciOd(f.dilna, async () => {
    const o = {
      p: await zaplacenaDilny(c('31'), [{ sku: 'VH-S1', supplier_code: 'S1', quantity: 1 }], 31),
      s: await zaplacenaDilny(c('32'), [{ sku: 'VH-S2', supplier_code: 'S2', quantity: 2 }], 32),
      n: await zaplacenaDilny(c('33'), [{ sku: 'VH-S3', supplier_code: 'S3', quantity: 1 }, { sku: 'DOPRAVA', quantity: 1 }], 33),
      z: await zaplacenaDilny(c('34'), [{ sku: 'VH-S4', supplier_code: 'S4', quantity: 1 }], 34),
      b: await zaplacenaDilny(c('35'), [{ sku: 'DOPRAVA', quantity: 1 }], 35),
    };
    const plany = {};
    odpoved = planPodle(plany);
    const vo = [];
    try {
      const v = await objednatUDodavatele(sql, { user: u.A, ids: Object.values(o), log });
      assert.deepEqual(v, {
        zalozene: [], vynechane: [{ cislo: c('35'), duvod: 'nic' }], chyby: [],
        skladem: [['p', '31'], ['s', '32'], ['n', '33'], ['z', '34']].map(([k, n]) => ({ id: o[k], cislo: c(n), shopId: f.dilna })),
      }, 'bez zboží (jen doprava) značku nedostane');
      assert.deepEqual(await znacky(o), { p: 'plan-webu', s: 'plan-webu', n: 'plan-webu', z: 'plan-webu' });
      const [zn] = await sql`SELECT detail, created_by FROM objednavky_vykryte_skladem WHERE order_id = ${o.n}`;
      assert.deepEqual([zn.detail, zn.created_by], [{ cislo: c('33'), polozky: [{ sku: 'VH-S3', kusu: 1 }] }, u.A.id], 'zboží bez dopravy');
      assert.deepEqual(await stavySkladu(f.dilna, o), { p: 'naskladneno', s: 'naskladneno', n: 'naskladneno', z: 'naskladneno', b: 'k_objednani' });
      assert.deepEqual(await sklademOd(f.dilna, o), ['n', 'p', 's', 'z']);

      // Vlastní VO (tady ručně založená) má přednost: Objednáno, Dodaná bez textu „skladem“; po zrušení zase značka.
      const rucni = await sql.begin((t) => zalozObjednavkuDodavateli(t, {
        nazev: `Ručně ${r}`, datum: '2026-12-17', shopId: f.dilna,
        polozky: [{ nazev: 'S1', kod: 'S1', pocet: 1, jednotka: 'ks' }], objednavky: [o.p],
      }));
      vo.push(rucni.id);
      assert.equal((await stavySkladu(f.dilna, o)).p, 'objednano');
      dotazy.length = 0;
      assert.deepEqual(await objednatUDodavatele(sql, { user: u.A, ids: [o.p], log }),
        { zalozene: [], vynechane: [{ cislo: c('31'), duvod: 'uz', vo: rucni.cislo }], skladem: [], chyby: [] });
      assert.equal(dotazy.length, 0, 'objednaná se webu neposílá');
      await sql`UPDATE nakupni_doklady SET stav = 'dodana' WHERE id = ${rucni.id}`;
      assert.equal((await stavySkladu(f.dilna, o)).p, 'naskladneno');
      assert.ok(!(await sklademOd(f.dilna, o)).includes('p'), 'Dodaná vlastní VO: text podle ní, ne podle značky');
      await sql`UPDATE nakupni_doklady SET stav = 'zrusena' WHERE id = ${rucni.id}`;
      assert.equal((await stavySkladu(f.dilna, o)).p, 'naskladneno');
      assert.ok((await sklademOd(f.dilna, o)).includes('p'), 'zrušená VO: zase značka');

      await sql`UPDATE shop_orders SET status = 'Stornována' WHERE id = ${o.s}`;
      assert.equal((await stavySkladu(f.dilna, o)).s, 'neplati', 'storno vyhraje');

      // Později: n plán objedná (VO, značka pryč), z bere zbytek z objednávky, kterou nikdo neobjednal (K objednání).
      plany[c('33')] = { objednat: [{ sku: 'VH-S3', kodDodavatele: 'S3', nazev: 'S3', kusu: 5, baleni: 5 }] };
      plany[c('34')] = { zeZbytku: [{ sku: 'VH-S4', kusu: 1, zObjednavky: c('39') }] };
      const pozdeji = await objednatUDodavatele(sql, { user: u.A, ids: [o.n, o.z, o.s], log });
      assert.equal(pozdeji.zalozene.length, 1);
      vo.push(pozdeji.zalozene[0].id);
      assert.deepEqual([pozdeji.vynechane, pozdeji.skladem, pozdeji.chyby],
        [[{ cislo: c('32'), duvod: 'storno' }, { cislo: c('34'), duvod: 'nic' }], [], []]);
      assert.deepEqual(await znacky(o), { p: 'plan-webu', s: 'plan-webu' });
      assert.deepEqual(await stavySkladu(f.dilna, o), { p: 'naskladneno', s: 'neplati', n: 'objednano', z: 'k_objednani', b: 'k_objednani' });

      // Bez jiného zápisu: běh jen smaže značku.
      plany[c('31')] = { zeZbytku: [{ sku: 'VH-S1', kusu: 1, zObjednavky: c('39') }] };
      assert.deepEqual(await objednatUDodavatele(sql, { user: u.A, ids: [o.p], log }),
        { zalozene: [], vynechane: [{ cislo: c('31'), duvod: 'nic' }], skladem: [], chyby: [] });
      assert.deepEqual(await znacky(o), { s: 'plan-webu' });
      assert.equal((await stavySkladu(f.dilna, o)).p, 'k_objednani');

      // Zase skladem; opakovaný běh obnoví čas zjištění i kdo ho zjistil.
      delete plany[c('31')];
      await objednatUDodavatele(sql, { user: u.A, ids: [o.p], log });
      await sql`UPDATE objednavky_vykryte_skladem SET created_at = '2026-12-16T10:00:00Z', created_by = NULL WHERE order_id = ${o.p}`;
      const obnova = await objednatUDodavatele(sql, { user: u.A, ids: [o.p], log });
      assert.deepEqual(obnova.skladem, [{ id: o.p, cislo: c('31'), shopId: f.dilna }]);
      const [zp] = await sql`SELECT created_at, created_by FROM objednavky_vykryte_skladem WHERE order_id = ${o.p}`;
      assert.ok(zp.created_at > new Date('2026-12-16T10:00:00Z'), 'čas zjištění obnovený');
      assert.equal(zp.created_by, u.A.id);
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM objednavky_vykryte_skladem WHERE order_id = ANY(${Object.values(o)}::text[])`)[0].n, 0,
      'smazáním objednávky zmizí i značka');
  }));

  test('značka „skladem“: Toneráček ani e-shop bez plánu webu ji nedostanou, Toneráčku stav nezmění', async () => {
    const [tn] = await sql`
      INSERT INTO shops (slug, name, url, active, expedice_objednavka, warehouse_email, warehouse_dispatch_since)
      VALUES (${`ou-tn-${r}`}, ${`Toneráček ${r}`}, 'https://ou-tn.example.invalid', TRUE, TRUE, 'sklad@ou-tn.example.invalid', '2026-12-01')
      RETURNING id`;
    const zaplacena = (shop, cislo, polozky, minuty) => objednavka(shop, cislo, polozky, { status: 'Zaplaceno', platba: 'Platba kartou', minuty });
    const o = {};
    const vo = [];
    try {
      await sExpediciOd(f.toner, async () => {
        o.ta = await zaplacena(tn.id, c('61'), [{ sku: 'TN-1', supplier_code: '611', quantity: 1 }], 41);
        o.tb = await zaplacena(tn.id, c('62'), [{ sku: 'DOPRAVA', quantity: 1 }], 42);
        o.pa = await zaplacena(f.toner, c('63'), [{ sku: 'C9', supplier_code: '631', quantity: 1 }], 43);
        o.pb = await zaplacena(f.toner, c('64'), [{ sku: 'DOPRAVA', quantity: 1 }], 44);
        const toner = { ta: o.ta, tb: o.tb };
        const bezPlanu = { pa: o.pa, pb: o.pb };
        assert.deepEqual([await stavySkladu(tn.id, toner), await stavySkladu(f.toner, bezPlanu)],
          [{ ta: 'ceka', tb: 'ceka' }, { pa: 'k_objednani', pb: 'k_objednani' }]);

        const v = await objednatUDodavatele(sql, { user: u.A, ids: Object.values(o), log });
        vo.push(...v.zalozene.map((x) => x.id));
        assert.deepEqual([v.zalozene.length, v.skladem, v.chyby], [2, [], []]);
        assert.deepEqual(v.vynechane, [{ cislo: c('64'), duvod: 'nic' }, { cislo: c('62'), duvod: 'nic' }], 'bez zboží jako dřív');
        assert.deepEqual(await znacky(o), {}, 'značku nezapíše');
        assert.deepEqual([await stavySkladu(tn.id, toner), await stavySkladu(f.toner, bezPlanu)],
          [{ ta: 'ceka', tb: 'ceka' }, { pa: 'objednano', pb: 'k_objednani' }]);

        // Ani značka zapsaná jinak Toneráčku stav nezmění, i bez VO.
        await sql`INSERT INTO objednavky_vykryte_skladem (order_id, zdroj) VALUES (${o.ta}, 'plan-webu'), (${o.tb}, 'plan-webu')`;
        await sql`UPDATE nakupni_doklady SET stav = 'zrusena' WHERE id = ANY(${vo}::text[])`;
        assert.deepEqual(await stavySkladu(tn.id, toner), { ta: 'ceka', tb: 'ceka' });
      });
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
      await sql`DELETE FROM shops WHERE id = ${tn.id}`;
    }
  });

  test('souběh dvou běhů: stejný plán dá jednu značku, opačné plány skončí VO bez značky', () => sExpediciOd(f.dilna, async () => {
    const o = {
      k1: await zaplacenaDilny(c('71'), [{ sku: 'VH-K71', supplier_code: 'K71', quantity: 1 }], 51),
      k2: await zaplacenaDilny(c('72'), [{ sku: 'VH-K72', supplier_code: 'K72', quantity: 1 }], 52),
      k3: await zaplacenaDilny(c('73'), [{ sku: 'VH-K73', supplier_code: 'K73', quantity: 1 }], 53),
    };
    const objednat = (kod) => ({ objednat: [{ sku: `VH-${kod}`, kodDodavatele: kod, nazev: kod, kusu: 5, baleni: 5 }] });
    // Web napodobený přímo (fetchImpl): odpoví až po `cekej()`. Běh čte vazby
    // objednávek před dotazem na web, oba běhy je tak načtou, než první zapíše.
    const web = (plan, cekej) => async (url, init) => {
      const cisla = JSON.parse(init.body).orderNumbers;
      await cekej();
      return { ok: true, status: 200, json: async () => ({ objednavky: cisla.map((n) => ({ orderNumber: n, ...PRAZDNY, ...plan })) }) };
    };
    const beh = (id, plan, cekej) => objednatUDodavatele(sql, { user: u.A, ids: [id], fetchImpl: web(plan, cekej), log });
    const signal = () => { let pust; const p = new Promise((ok) => { pust = ok; }); return { pust, p }; };
    const vo = [];
    try {
      // Stejný plán (skladem) dvakrát naráz: oba hlásí skladem, značka jedna.
      const oba = signal();
      let volalo = 0;
      const bariera = async () => { volalo += 1; if (volalo === 2) oba.pust(); await oba.p; };
      const dva = await Promise.all([beh(o.k1, {}, bariera), beh(o.k1, {}, bariera)]);
      for (const x of dva) assert.deepEqual(x, { zalozene: [], vynechane: [], skladem: [{ id: o.k1, cislo: c('71'), shopId: f.dilna }], chyby: [] });
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM objednavky_vykryte_skladem WHERE order_id = ${o.k1}`)[0].n, 1);

      // Skladem zapíše dřív, objednání (vazby načetlo před ním) pak založí VO a značku smaže.
      const oNacetl = signal();
      const sHotov = signal();
      const sBeh = beh(o.k2, {}, () => oNacetl.p);
      const oBeh = beh(o.k2, objednat('K72'), async () => { oNacetl.pust(); await sHotov.p; });
      const s = await sBeh;
      sHotov.pust();
      const ob = await oBeh;
      assert.deepEqual(s.skladem, [{ id: o.k2, cislo: c('72'), shopId: f.dilna }]);
      assert.deepEqual([ob.zalozene.length, ob.chyby], [1, []]);
      vo.push(ob.zalozene[0].id);

      // Objednání zapíše dřív: skladem (vazby načetlo před ním) skončí souběhem a značku nezapíše.
      const sNacetl = signal();
      const oHotov = signal();
      const oBeh3 = beh(o.k3, objednat('K73'), () => sNacetl.p);
      const sBeh3 = beh(o.k3, {}, async () => { sNacetl.pust(); await oHotov.p; });
      const ob3 = await oBeh3;
      oHotov.pust();
      const s3 = await sBeh3;
      assert.equal(ob3.zalozene.length, 1);
      vo.push(ob3.zalozene[0].id);
      assert.deepEqual(s3, { zalozene: [], vynechane: [], skladem: [], chyby: [{ shopId: f.dilna, eshop: `Dílna ${r}`, kod: 'soubeh' }] });

      assert.deepEqual(await znacky(o), { k1: 'plan-webu' });
      assert.deepEqual(await stavySkladu(f.dilna, o), { k1: 'naskladneno', k2: 'objednano', k3: 'objednano' });
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  }));

  test('smíšená objednávka: po zrušení své VO je K objednání a nová VO nese její kód; čistě zbytková sleduje VO zdroje; ruční vazba zůstane celá', () => sExpediciOd(f.dilna, async () => {
    const o = {
      zz: await zaplacenaDilny(c('81'), [{ sku: 'VH-MA', supplier_code: 'MA', quantity: 1 }, { sku: 'VH-MB', supplier_code: 'MB', quantity: 1 }], 61),
      m: await zaplacenaDilny(c('82'), [{ sku: 'VH-MB', supplier_code: 'MB', quantity: 3 }, { sku: 'VH-MA', supplier_code: 'MA', quantity: 1 }], 62),
      j: await zaplacenaDilny(c('83'), [{ sku: 'VH-MA', supplier_code: 'MA', quantity: 1 }], 63),
      q: await zaplacenaDilny(c('84'), [{ sku: 'VH-MA', supplier_code: 'MA', quantity: 1 }, { sku: 'VH-QQ', supplier_code: 'QQ', quantity: 1 }], 64),
    };
    const zeZ = (sku, kusu) => ({ sku, kusu, zObjednavky: c('81') });
    const radek = (kod, kusu, baleni) => ({ sku: `VH-${kod}`, kodDodavatele: kod, nazev: kod, kusu, baleni });
    const plany = {
      [c('81')]: { objednat: [radek('MA', 5, 5), radek('MB', 5, 5)], zbytek: [{ sku: 'VH-MA', kusu: 4 }, { sku: 'VH-MB', kusu: 4 }] },
      [c('82')]: { objednat: [radek('MB', 5, 5)], zeZbytku: [zeZ('VH-MA', 1)] },   // vlastní MB, zbytek MA ze zdroje
      [c('83')]: { zeZbytku: [zeZ('VH-MA', 1)] },                                   // jen zbytek
      [c('84')]: { objednat: [radek('QQ', 1, 1)], zeZbytku: [zeZ('VH-MA', 1)] },
    };
    odpoved = planPodle(plany);
    const kody = async (voId) => Object.fromEntries((await sql`
      SELECT order_id, kody_zbytku FROM nakupni_doklady_objednavky WHERE doklad_id = ${voId}`).map((x) => [klicem(o, x.order_id), x.kody_zbytku]));
    const radky = async (voId) => (await sql`
      SELECT kod, pocet::float AS pocet FROM nakupni_doklady_polozky WHERE doklad_id = ${voId} ORDER BY poradi`).map((x) => [x.kod, x.pocet]);
    const stavVo = (ids, stav) => sql`UPDATE nakupni_doklady SET stav = ${stav} WHERE id = ANY(${[ids].flat()}::text[])`;
    const stavy = () => stavySkladu(f.dilna, { zz: o.zz, m: o.m, j: o.j });
    const vo = [];
    try {
      const [voZ] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.zz], log })).zalozene;
      vo.push(voZ.id);
      // q má na VO zdroje ruční vazbu s celým zbožím (přidanou na detailu VO).
      await sql`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${voZ.id}, ${o.q})`;

      const v = await objednatUDodavatele(sql, { user: u.A, ids: [o.m, o.j], log });
      assert.deepEqual([v.zalozene.length, v.vynechane, v.skladem, v.chyby], [1, [{ cislo: c('83'), duvod: 'uz', vo: voZ.cislo }], [], []]);
      const voM = v.zalozene[0];
      vo.push(voM.id);
      assert.deepEqual(await radky(voM.id), [['MB', 5]]);
      assert.deepEqual(await kody(voZ.id), { zz: [], m: ['MA'], j: ['MA'], q: [] }, 'zbytková vazba nese kód zbytku');
      assert.deepEqual(await kody(voM.id), { m: [] });

      // Smíšená je Připravená, až když jsou Dodané obě: vlastní VO i VO zdroje zbytku.
      assert.deepEqual(await stavy(), { zz: 'objednano', m: 'objednano', j: 'objednano' });
      await stavVo(voZ.id, 'dodana');
      assert.deepEqual(await stavy(), { zz: 'naskladneno', m: 'objednano', j: 'naskladneno' });
      await stavVo(voZ.id, 'objednana');
      await stavVo(voM.id, 'dodana');
      assert.deepEqual(await stavy(), { zz: 'objednano', m: 'objednano', j: 'objednano' });
      await stavVo(voZ.id, 'dodana');
      assert.deepEqual(await stavy(), { zz: 'naskladneno', m: 'naskladneno', j: 'naskladneno' });

      // Vlastní VO zrušená: smíšená je K objednání (VO zdroje jí nese jen MA), čistě zbytková dál sleduje VO zdroje.
      await stavVo(voZ.id, 'objednana');
      await stavVo(voM.id, 'zrusena');
      assert.deepEqual(await stavy(), { zz: 'objednano', m: 'k_objednani', j: 'objednano' });
      const u1 = await uzObjednane(sql, [o.m, o.j]);
      assert.deepEqual([u1.get(o.m), u1.get(o.j)], [undefined, voZ.cislo]);

      // Nová akce: VO s vlastním kódem MB, vazba na VO zdroje dál jen kvůli zbytku MA.
      const znovu = await objednatUDodavatele(sql, { user: u.A, ids: [o.m], log });
      assert.deepEqual([znovu.zalozene.length, znovu.vynechane, znovu.chyby], [1, [], []]);
      const voM2 = znovu.zalozene[0];
      vo.push(voM2.id);
      assert.deepEqual(await radky(voM2.id), [['MB', 5]]);
      assert.deepEqual([(await kody(voZ.id)).m, (await kody(voM2.id)).m], [['MA'], []]);
      assert.deepEqual(await stavy(), { zz: 'objednano', m: 'objednano', j: 'objednano' });

      // Ruční vazba s celým zbožím zůstane celá, i když objednávka bere zbytek z téže VO.
      const vq = await objednatUDodavatele(sql, { user: u.A, ids: [o.q], log });
      assert.equal(vq.zalozene.length, 1);
      vo.push(vq.zalozene[0].id);
      assert.deepEqual(await radky(vq.zalozene[0].id), [['QQ', 1]]);
      assert.deepEqual((await kody(voZ.id)).q, []);

      // Řádek MB ve vlastní VO smazaný (✕): VO zdroje ho smíšené nenese (jen MA), nová akce ho objedná.
      await sql`DELETE FROM nakupni_doklady_polozky WHERE doklad_id = ${voM2.id} AND kod = 'MB'`;
      const bezRadku = await objednatUDodavatele(sql, { user: u.A, ids: [o.m], log });
      assert.deepEqual([bezRadku.zalozene.length, bezRadku.vynechane, bezRadku.chyby], [1, [], []]);
      const voM3 = bezRadku.zalozene[0];
      vo.push(voM3.id);
      assert.deepEqual(await radky(voM3.id), [['MB', 5]]);

      // Plán pak smíšené dá všechno ze zbytku: bez nové VO je vazba na VO zdroje celá a objednávka ji sleduje.
      await stavVo([voM2.id, voM3.id], 'zrusena');
      assert.equal((await stavy()).m, 'k_objednani');
      plany[c('82')] = { zeZbytku: [zeZ('VH-MA', 1), zeZ('VH-MB', 3)] };
      assert.deepEqual(await objednatUDodavatele(sql, { user: u.A, ids: [o.m], log }),
        { zalozene: [], vynechane: [{ cislo: c('82'), duvod: 'uz', vo: voZ.cislo }], skladem: [], chyby: [] });
      assert.deepEqual(await kody(voZ.id), { zz: [], m: [], j: ['MA'], q: [] });
      assert.equal((await uzObjednane(sql, [o.m])).get(o.m), voZ.cislo);
      assert.deepEqual(await stavy(), { zz: 'objednano', m: 'objednano', j: 'objednano' });
      await stavVo(voZ.id, 'dodana');
      assert.deepEqual(await stavy(), { zz: 'naskladneno', m: 'naskladneno', j: 'naskladneno' });
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  }));

  // 2. kolo oprav (F2O-RB-1): smazání vlastní rozpracované VO vezme vazbu
  // s celým zbožím kaskádou. Zbytková vazba smíšené objednávky to pozná podle
  // příznaku smisena (migrace 099), ne podle toho, jestli vazba s celým
  // zbožím ještě existuje.
  test('smíšená objednávka: po smazání své rozpracované VO je K objednání jako po zrušení a nová VO nese její kód; čistě zbytková dál sleduje VO zdroje', () => sExpediciOd(f.dilna, async () => {
    const o = {
      zz: await zaplacenaDilny(c('85'), [{ sku: 'VH-NA', supplier_code: 'NA', quantity: 1 }, { sku: 'VH-NB', supplier_code: 'NB', quantity: 1 }], 65),
      m: await zaplacenaDilny(c('86'), [{ sku: 'VH-NB', supplier_code: 'NB', quantity: 3 }, { sku: 'VH-NA', supplier_code: 'NA', quantity: 1 }], 66),
      j: await zaplacenaDilny(c('87'), [{ sku: 'VH-NA', supplier_code: 'NA', quantity: 1 }], 67),
      p: await zaplacenaDilny(c('88'), [{ sku: 'VH-NA', supplier_code: 'NA', quantity: 1 }, { sku: 'VH-NC', supplier_code: 'NC', quantity: 1 }], 68),
    };
    const zeZ = (sku, kusu) => ({ sku, kusu, zObjednavky: c('85') });
    const radek = (kod, kusu, baleni) => ({ sku: `VH-${kod}`, kodDodavatele: kod, nazev: kod, kusu, baleni });
    const plany = {
      [c('85')]: { objednat: [radek('NA', 5, 5), radek('NB', 5, 5)], zbytek: [{ sku: 'VH-NA', kusu: 4 }, { sku: 'VH-NB', kusu: 4 }] },
      [c('86')]: { objednat: [radek('NB', 5, 5)], zeZbytku: [zeZ('VH-NA', 1)] },   // smíšená: vlastní NB, zbytek NA
      [c('87')]: { zeZbytku: [zeZ('VH-NA', 1)] },                                   // čistě zbytková
      [c('88')]: { zeZbytku: [zeZ('VH-NA', 1)] },                                   // NA ze zbytku, NC skladem
    };
    odpoved = planPodle(plany);
    /** Vazby VO: klíč objednávky → [kódy zbytku čárkou, smíšená]. */
    const vazby = async (voId) => Object.fromEntries((await sql`
      SELECT order_id, kody_zbytku, smisena FROM nakupni_doklady_objednavky WHERE doklad_id = ${voId}`)
      .map((x) => [klicem(o, x.order_id), [x.kody_zbytku.join(','), x.smisena]]));
    const radky = async (voId) => (await sql`
      SELECT kod, pocet::float AS pocet FROM nakupni_doklady_polozky WHERE doklad_id = ${voId} ORDER BY poradi`).map((x) => [x.kod, x.pocet]);
    const stavVo = (ids, stav) => sql`UPDATE nakupni_doklady SET stav = ${stav} WHERE id = ANY(${[ids].flat()}::text[])`;
    const stavy = () => stavySkladu(f.dilna, o);
    /** Smazání jako tlačítko Smazat na detailu VO (rozpracovaná bez faktury). */
    const smaz = async (x) => {
      const v = await smazNakup(sql, 'vydana_objednavka', x.id, { uzivatelId: u.A.id });
      assert.equal(v?.d?.cislo, x.cislo, `${x.cislo} smazaná: ${JSON.stringify(v?.prekazka ?? null)}`);
    };
    const vo = [];
    try {
      const [voZ] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.zz], log })).zalozene;
      vo.push(voZ.id);
      await stavVo(voZ.id, 'objednana');

      const v = await objednatUDodavatele(sql, { user: u.A, ids: [o.m, o.j, o.p], log });
      assert.deepEqual([v.zalozene.length, v.vynechane, v.skladem, v.chyby],
        [1, [{ cislo: c('87'), duvod: 'uz', vo: voZ.cislo }, { cislo: c('88'), duvod: 'uz', vo: voZ.cislo }], [], []]);
      const voM = v.zalozene[0];
      vo.push(voM.id);
      assert.deepEqual(await radky(voM.id), [['NB', 5]]);
      assert.deepEqual(await vazby(voZ.id), { zz: ['', false], m: ['NA', true], j: ['NA', false], p: ['NA', false] },
        'smíšená je jen m: šla i do nové VO');
      assert.deepEqual(await vazby(voM.id), { m: ['', false] });
      assert.deepEqual(await stavy(), { zz: 'objednano', m: 'objednano', j: 'objednano', p: 'objednano' });

      // Vlastní VO smazaná (vazba m s celým zbožím zmizela kaskádou): m je K objednání jako po zrušení.
      await smaz(voM);
      assert.deepEqual(await vazby(voZ.id), { zz: ['', false], m: ['NA', true], j: ['NA', false], p: ['NA', false] }, 'zbytková vazba zůstala');
      assert.deepEqual(await stavy(), { zz: 'objednano', m: 'k_objednani', j: 'objednano', p: 'objednano' });
      const u1 = await uzObjednane(sql, [o.m, o.j]);
      assert.deepEqual([u1.get(o.m), u1.get(o.j)], [undefined, voZ.cislo], 'm nemá nic u dodavatele, j dál VO zdroje');
      // Dodaná VO zdroje nese m jen zbytek NA: NB 3 ks nikdo neobjednal, připravená není.
      await stavVo(voZ.id, 'dodana');
      assert.deepEqual(await stavy(), { zz: 'naskladneno', m: 'k_objednani', j: 'naskladneno', p: 'naskladneno' });
      await stavVo(voZ.id, 'objednana');

      // Nové Objednat: VO s vlastním kódem NB, vazba na VO zdroje dál jen kvůli zbytku NA a smíšená.
      const znovu = await objednatUDodavatele(sql, { user: u.A, ids: [o.m], log });
      assert.deepEqual([znovu.zalozene.length, znovu.vynechane, znovu.chyby], [1, [], []]);
      const voM2 = znovu.zalozene[0];
      vo.push(voM2.id);
      assert.deepEqual(await radky(voM2.id), [['NB', 5]]);
      assert.deepEqual([(await vazby(voZ.id)).m, (await vazby(voM2.id)).m], [['NA', true], ['', false]]);
      assert.equal((await stavy()).m, 'objednano');

      // Čistě zbytková, které pozdější plán dá vlastní řádek (bez zbytku): i starší zbytková vazba je pak smíšená.
      plany[c('88')] = { objednat: [radek('NC', 1, 1)] };
      const vp = await objednatUDodavatele(sql, { user: u.A, ids: [o.p], log });
      assert.deepEqual([vp.zalozene.length, vp.vynechane, vp.chyby], [1, [], []]);
      const voP = vp.zalozene[0];
      vo.push(voP.id);
      assert.deepEqual(await radky(voP.id), [['NC', 1]]);
      assert.deepEqual((await vazby(voZ.id)).p, ['NA', true]);
      assert.equal((await stavy()).p, 'objednano');
      await smaz(voP);
      assert.equal((await stavy()).p, 'k_objednani', 'NC po smazání VO nikdo neobjednal');

      // Smíšená bez vlastní VO, plán pak dá všechno ze zbytku: vazba na VO zdroje je celá, příznak zmizí.
      await smaz(voM2);
      assert.equal((await stavy()).m, 'k_objednani');
      plany[c('86')] = { zeZbytku: [zeZ('VH-NA', 1), zeZ('VH-NB', 3)] };
      assert.deepEqual(await objednatUDodavatele(sql, { user: u.A, ids: [o.m], log }),
        { zalozene: [], vynechane: [{ cislo: c('86'), duvod: 'uz', vo: voZ.cislo }], skladem: [], chyby: [] });
      assert.deepEqual((await vazby(voZ.id)).m, ['', false]);
      assert.equal((await uzObjednane(sql, [o.m])).get(o.m), voZ.cislo);
      assert.deepEqual(await stavy(), { zz: 'objednano', m: 'objednano', j: 'objednano', p: 'k_objednani' });
      await stavVo(voZ.id, 'dodana');
      assert.deepEqual(await stavy(), { zz: 'naskladneno', m: 'naskladneno', j: 'naskladneno', p: 'k_objednani' });
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  }));

  // ── 3. kolo oprav (F2O-K2-RB-1): příznak smíšené podle stavu objednávky ──
  // Dílna jako na produkci (f.prod). Zbytková vazba objednávky, která má
  // vazbu s celým zbožím na nezrušenou VO, je smíšená, ať ta VO vznikla dřív,
  // v témže běhu, nebo později (oznacSmisene na konci běhu pro všechny jeho
  // objednávky, navazZbytky při zápisu): zrušení i smazání té VO objednávku
  // vrátí do K objednání. Čistě zbytková dál sleduje VO zdroje.
  const zaplacenaProd = (cislo, polozky, minuty) => objednavka(f.prod, cislo, polozky, { status: 'Zaplaceno', platba: 'Platba kartou', minuty });
  const polozka = (kod, quantity = 1) => ({ sku: `VH-${kod}`, supplier_code: kod, quantity });
  const radekPlanu = (kod, kusu, baleni) => ({ sku: `VH-${kod}`, kodDodavatele: kod, nazev: kod, kusu, baleni });
  /** Vazby VO: klíč objednávky z `o` → [kódy zbytku čárkou, smíšená]. */
  const vazbyVo = async (o, voId) => Object.fromEntries((await sql`
    SELECT order_id, kody_zbytku, smisena FROM nakupni_doklady_objednavky WHERE doklad_id = ${voId}`)
    .map((x) => [klicem(o, x.order_id) ?? x.order_id, [x.kody_zbytku.join(','), x.smisena]]));
  const stavVoProd = (ids, stav) => sql`UPDATE nakupni_doklady SET stav = ${stav} WHERE id = ANY(${[ids].flat()}::text[])`;
  /** Smazání jako tlačítko Smazat na detailu VO (rozpracovaná bez faktury). */
  async function smazVo(x) {
    const v = await smazNakup(sql, 'vydana_objednavka', x.id, { uzivatelId: u.A.id });
    assert.equal(v?.d?.cislo, x.cislo, `${x.cislo} smazaná: ${JSON.stringify(v?.prekazka ?? null)}`);
  }
  /**
   * Stav skladu objednávky `klic` z `o`: před tím, po zrušení VO `vo`, po
   * vrácení stavu VO a po smazání VO (smazNakup). VO zůstane smazaná.
   */
  async function prubehZruseniASmazani(o, klic, vo) {
    const stav = async () => (await stavySkladu(f.prod, o))[klic];
    const [{ stav: puvodni }] = await sql`SELECT stav FROM nakupni_doklady WHERE id = ${vo.id}`;
    const prubeh = [await stav()];
    await stavVoProd(vo.id, 'zrusena');
    prubeh.push(await stav());
    await stavVoProd(vo.id, puvodni);
    prubeh.push(await stav());
    await smazVo(vo);
    prubeh.push(await stav());
    return prubeh;
  }
  /** Kontrast: zrušení i smazání VO `vo` dají objednávce `klic` K objednání, vrácení stavu ji vrátí. */
  async function zruseniJakoSmazani(o, klic, vo, pred = 'objednano') {
    assert.deepEqual(await prubehZruseniASmazani(o, klic, vo), [pred, 'k_objednani', pred, 'k_objednani'],
      `${klic}: před, po zrušení ${vo.cislo}, po vrácení stavu, po smazání`);
  }

  test('scénář 1 (F2O-K2-RB-1): zbytková vazba až po vlastní VO je smíšená, smazání vlastní VO = zrušení; čistě zbytková sleduje VO zdroje', async () => {
    const o = {
      zz: await zaplacenaProd(c('101'), [polozka('PA')], 101),
      y: await zaplacenaProd(c('102'), [polozka('PC')], 102),
      o: await zaplacenaProd(c('103'), [polozka('PC'), polozka('PA')], 103),
      j: await zaplacenaProd(c('104'), [polozka('PA')], 104),
    };
    odpoved = planPodle({
      [c('101')]: { objednat: [radekPlanu('PA', 10, 10)], zbytek: [{ sku: 'VH-PA', kusu: 9 }] },
      [c('102')]: { objednat: [radekPlanu('PC', 10, 10)], zbytek: [{ sku: 'VH-PC', kusu: 9 }] },
      [c('103')]: { zeZbytku: [{ sku: 'VH-PC', kusu: 1, zObjednavky: c('102') }, { sku: 'VH-PA', kusu: 1, zObjednavky: c('101') }] },
      [c('104')]: { zeZbytku: [{ sku: 'VH-PA', kusu: 1, zObjednavky: c('101') }] },
    });
    const vo = [];
    try {
      // [y, o]: VO s PC, o jde do ní jen ze zbytku (vazba s celým zbožím); zz ještě v žádné VO.
      const v1 = await objednatUDodavatele(sql, { user: u.A, ids: [o.y, o.o], log });
      assert.deepEqual([v1.zalozene.length, v1.vynechane, v1.skladem, v1.chyby], [1, [], [], []]);
      const voC = v1.zalozene[0];
      vo.push(voC.id);
      assert.ok((await sql`SELECT text FROM nakupni_doklady WHERE id = ${voC.id}`)[0].text
        .includes(`Upozornění: #${c('103')} bere zbytek balení z objednávky #${c('101')}, která v žádné vydané objednávce není.`), 'upozornění na zz');
      // [zz]: VO s PA, Objednaná.
      const [voA] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.zz], log })).zalozene;
      vo.push(voA.id);
      await stavVoProd(voA.id, 'objednana');

      // [zz, y, o, j]: není co objednat; o i j se navážou na VO zdroje PA jen kvůli zbytku.
      assert.deepEqual(await objednatUDodavatele(sql, { user: u.A, ids: [o.zz, o.y, o.o, o.j], log }), {
        zalozene: [], skladem: [], chyby: [],
        vynechane: [
          { cislo: c('101'), duvod: 'uz', vo: voA.cislo }, { cislo: c('102'), duvod: 'uz', vo: voC.cislo },
          { cislo: c('103'), duvod: 'uz', vo: `${voC.cislo}, ${voA.cislo}` }, { cislo: c('104'), duvod: 'uz', vo: voA.cislo },
        ],
      });
      assert.deepEqual(await vazbyVo(o, voA.id), { zz: ['', false], o: ['PA', true], j: ['PA', false] },
        'o má vlastní VO s PC: zbytková vazba je smíšená; j čistě zbytková');
      assert.deepEqual(await vazbyVo(o, voC.id), { y: ['', false], o: ['', false] });
      assert.deepEqual(await stavySkladu(f.prod, o), { zz: 'objednano', y: 'objednano', o: 'objednano', j: 'objednano' });

      // Vlastní VO zrušená i smazaná: o je K objednání (PC nikdo neobjednal), j dál sleduje VO zdroje.
      await zruseniJakoSmazani(o, 'o', voC);
      assert.deepEqual(await stavySkladu(f.prod, o), { zz: 'objednano', y: 'k_objednani', o: 'k_objednani', j: 'objednano' });
      assert.deepEqual(await vazbyVo(o, voA.id), { zz: ['', false], o: ['PA', true], j: ['PA', false] }, 'zbytková vazba zůstala');
      const u1 = await uzObjednane(sql, [o.o, o.j]);
      assert.deepEqual([u1.get(o.o), u1.get(o.j)], [undefined, voA.cislo], 'o nemá nic u dodavatele, j dál VO zdroje');
      // Dodaná VO zdroje nese o jen PA: dál K objednání, j a zz připravené.
      await stavVoProd(voA.id, 'dodana');
      assert.deepEqual(await stavySkladu(f.prod, o), { zz: 'naskladneno', y: 'k_objednani', o: 'k_objednani', j: 'naskladneno' });
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  });

  test('smíšená: zbytková vazba v témže běhu jako vlastní VO i dřív než ona; zrušení vlastní VO = smazání, čistě zbytková sleduje VO zdroje', async () => {
    const o = {
      zz: await zaplacenaProd(c('111'), [polozka('QA')], 111),
      s: await zaplacenaProd(c('112'), [polozka('QS'), polozka('QA')], 112),   // vlastní VO a zbytek v témže běhu
      b: await zaplacenaProd(c('113'), [polozka('QA'), polozka('QB')], 113),   // zbytek dřív, vlastní VO až potom
      j: await zaplacenaProd(c('114'), [polozka('QA')], 114),                  // čistě zbytková
    };
    const zeZz = { sku: 'VH-QA', kusu: 1, zObjednavky: c('111') };
    const plany = {
      [c('111')]: { objednat: [radekPlanu('QA', 10, 10)], zbytek: [{ sku: 'VH-QA', kusu: 7 }] },
      [c('112')]: { objednat: [radekPlanu('QS', 1, 1)], zeZbytku: [zeZz] },
      [c('113')]: { zeZbytku: [zeZz] },   // QB podle webu skladem
      [c('114')]: { zeZbytku: [zeZz] },
    };
    odpoved = planPodle(plany);
    const vo = [];
    try {
      const [voZ] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.zz], log })).zalozene;
      vo.push(voZ.id);
      await stavVoProd(voZ.id, 'objednana');
      const vs = await objednatUDodavatele(sql, { user: u.A, ids: [o.s], log });
      assert.deepEqual([vs.zalozene.length, vs.vynechane, vs.chyby], [1, [], []]);
      const voS = vs.zalozene[0];
      vo.push(voS.id);
      assert.deepEqual(await objednatUDodavatele(sql, { user: u.A, ids: [o.b, o.j], log }), {
        zalozene: [], skladem: [], chyby: [], vynechane: [{ cislo: c('113'), duvod: 'uz', vo: voZ.cislo }, { cislo: c('114'), duvod: 'uz', vo: voZ.cislo }],
      });
      assert.deepEqual(await vazbyVo(o, voZ.id), { zz: ['', false], s: ['QA', true], b: ['QA', false], j: ['QA', false] }, 'b zatím čistě zbytková');
      // Pozdější plán dá b vlastní řádek QB (zbytek QA už je ve vazbě): nová VO a starší zbytková vazba je smíšená.
      plany[c('113')] = { objednat: [radekPlanu('QB', 1, 1)] };
      const vb = await objednatUDodavatele(sql, { user: u.A, ids: [o.b], log });
      assert.deepEqual([vb.zalozene.length, vb.vynechane, vb.chyby], [1, [], []]);
      const voB = vb.zalozene[0];
      vo.push(voB.id);
      assert.deepEqual(await vazbyVo(o, voZ.id), { zz: ['', false], s: ['QA', true], b: ['QA', true], j: ['QA', false] });
      assert.deepEqual([await vazbyVo(o, voS.id), await vazbyVo(o, voB.id)], [{ s: ['', false] }, { b: ['', false] }]);
      assert.deepEqual(await stavySkladu(f.prod, o), { zz: 'objednano', s: 'objednano', b: 'objednano', j: 'objednano' });

      await zruseniJakoSmazani(o, 's', voS);
      await zruseniJakoSmazani(o, 'b', voB);
      assert.deepEqual(await stavySkladu(f.prod, o), { zz: 'objednano', s: 'k_objednani', b: 'k_objednani', j: 'objednano' });
      await stavVoProd(voZ.id, 'dodana');
      assert.deepEqual(await stavySkladu(f.prod, o), { zz: 'naskladneno', s: 'k_objednani', b: 'k_objednani', j: 'naskladneno' });
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  });

  test('smíšená bez vlastní VO bere v dalším běhu zbytek ze dvou VO: vazba na první je celá, nová zbytková smíšená; zrušení první VO = smazání', async () => {
    const o = {
      zz: await zaplacenaProd(c('121'), [polozka('TA')], 121),
      ww: await zaplacenaProd(c('122'), [polozka('TB')], 122),
      x: await zaplacenaProd(c('123'), [polozka('TA'), polozka('TB')], 123),
    };
    const plany = {
      [c('121')]: { objednat: [radekPlanu('TA', 10, 10)], zbytek: [{ sku: 'VH-TA', kusu: 9 }] },
      [c('122')]: { objednat: [radekPlanu('TB', 10, 10)], zbytek: [{ sku: 'VH-TB', kusu: 9 }] },
      [c('123')]: { objednat: [radekPlanu('TB', 1, 1)], zeZbytku: [{ sku: 'VH-TA', kusu: 1, zObjednavky: c('121') }] },
    };
    odpoved = planPodle(plany);
    const vo = [];
    try {
      const [voA] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.zz], log })).zalozene;
      const [voB] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.ww], log })).zalozene;
      const [voX] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.x], log })).zalozene;
      vo.push(voA.id, voB.id, voX.id);
      assert.deepEqual((await vazbyVo(o, voA.id)).x, ['TA', true]);
      await smazVo(voX);
      assert.equal((await stavySkladu(f.prod, o)).x, 'k_objednani');

      // Plán dá x všechno ze zbytků: vazba na voA (bez vlastní VO neplatí) je celá, nová na voB je smíšená.
      plany[c('123')] = { zeZbytku: [{ sku: 'VH-TA', kusu: 1, zObjednavky: c('121') }, { sku: 'VH-TB', kusu: 1, zObjednavky: c('122') }] };
      assert.deepEqual(await objednatUDodavatele(sql, { user: u.A, ids: [o.x], log }),
        { zalozene: [], skladem: [], chyby: [], vynechane: [{ cislo: c('123'), duvod: 'uz', vo: `${voA.cislo}, ${voB.cislo}` }] });
      assert.deepEqual([await vazbyVo(o, voA.id), await vazbyVo(o, voB.id)],
        [{ zz: ['', false], x: ['', false] }, { ww: ['', false], x: ['TB', true] }]);
      assert.deepEqual(await stavySkladu(f.prod, o), { zz: 'objednano', ww: 'objednano', x: 'objednano' });
      await zruseniJakoSmazani(o, 'x', voA);
      assert.deepEqual(await stavySkladu(f.prod, o), { zz: 'k_objednani', ww: 'objednano', x: 'k_objednani' });
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  });

  test('vlastní řádky už ve VO (`uz` z plánu): zbytek ze starší i zakládané VO zbytkovou vazbou s kódem, smíšená; Připravená až po Dodané obou', async () => {
    const o = {
      zz: await zaplacenaProd(c('131'), [polozka('UB')], 131),
      p: await zaplacenaProd(c('132'), [polozka('UA'), polozka('UB')], 132),
      zz2: await zaplacenaProd(c('133'), [polozka('VB')], 133),
      p2: await zaplacenaProd(c('134'), [polozka('VA'), polozka('VB')], 134),
    };
    odpoved = planPodle({
      [c('131')]: { objednat: [radekPlanu('UB', 10, 10)], zbytek: [{ sku: 'VH-UB', kusu: 9 }] },
      [c('132')]: { objednat: [radekPlanu('UA', 10, 10)], zeZbytku: [{ sku: 'VH-UB', kusu: 1, zObjednavky: c('131') }], zbytek: [{ sku: 'VH-UA', kusu: 9 }] },
      [c('133')]: { objednat: [radekPlanu('VB', 10, 10)], zbytek: [{ sku: 'VH-VB', kusu: 9 }] },
      [c('134')]: { objednat: [radekPlanu('VA', 10, 10)], zeZbytku: [{ sku: 'VH-VB', kusu: 1, zObjednavky: c('133') }], zbytek: [{ sku: 'VH-VA', kusu: 9 }] },
    });
    const vo = [];
    const zalozena = async (ids) => {
      const v = await objednatUDodavatele(sql, { user: u.A, ids, log });
      vo.push(...v.zalozene.map((x) => x.id));
      return v;
    };
    try {
      // p: vlastní UA ve vo1, zdroj UB (zz) v žádné VO; zz pak zvlášť, p znovu: `uz` s vazbou na VO zdroje.
      const [vo1] = (await zalozena([o.p])).zalozene;
      const [vo2] = (await zalozena([o.zz])).zalozene;
      assert.deepEqual(await zalozena([o.p]),
        { zalozene: [], skladem: [], chyby: [], vynechane: [{ cislo: c('132'), duvod: 'uz', vo: `${vo1.cislo}, ${vo2.cislo}` }] });
      // p2: vlastní VA ve vo3; zz2 a p2 spolu: zdroj VB jde do zakládané vo4, p2 k ní jen zbytkovou vazbou.
      const [vo3] = (await zalozena([o.p2])).zalozene;
      const v4 = await zalozena([o.zz2, o.p2]);
      assert.deepEqual([v4.zalozene.length, v4.vynechane, v4.chyby], [1, [{ cislo: c('134'), duvod: 'uz', vo: vo3.cislo }], []]);
      const vo4 = v4.zalozene[0];
      assert.deepEqual((await sql`SELECT kod, pocet::float AS n FROM nakupni_doklady_polozky WHERE doklad_id = ${vo4.id}`).map((x) => [x.kod, x.n]), [['VB', 10]],
        'p2 v nové VO nemá vlastní řádky');
      assert.deepEqual([await vazbyVo(o, vo1.id), await vazbyVo(o, vo2.id), await vazbyVo(o, vo3.id), await vazbyVo(o, vo4.id)], [
        { p: ['', false] }, { zz: ['', false], p: ['UB', true] }, { p2: ['', false] }, { zz2: ['', false], p2: ['VB', true] },
      ]);
      const ud = await uzObjednane(sql, [o.p, o.p2]);
      assert.deepEqual([ud.get(o.p), ud.get(o.p2)], [`${vo1.cislo}, ${vo2.cislo}`, `${vo3.cislo}, ${vo4.cislo}`]);

      // Vlastní VO dorazila, VO zdroje zbytku ne: dál Objednáno; po Dodané obou Připraveno.
      await stavVoProd([vo1.id, vo3.id], 'dodana');
      assert.deepEqual(await stavySkladu(f.prod, { p: o.p, p2: o.p2 }), { p: 'objednano', p2: 'objednano' });
      await stavVoProd([vo2.id, vo4.id], 'dodana');
      assert.deepEqual(await stavySkladu(f.prod, { p: o.p, p2: o.p2 }), { p: 'naskladneno', p2: 'naskladneno' });
      // Vlastní VO zrušená i smazaná: K objednání (VO zdroje nese jen zbytek).
      await stavVoProd([vo1.id, vo3.id], 'rozpracovana');
      await zruseniJakoSmazani(o, 'p', vo1);
      await zruseniJakoSmazani(o, 'p2', vo3);
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  });

  // ── Souběh se smazáním a zrušením vlastní VO (F2P-RA-1, kontrola 18. 12. 2026) ──
  // Smazání (smazNakup) i zrušení VO zamyká jen VO. Běh Objednat zamkne po
  // objednávkách i jejich vlastní VO, a to ještě před porovnáním vazeb:
  // smazání tak doběhne dřív (běh skončí souběhem), nebo počká na konec běhu.
  // Okno se vynutí zámkem, který drží třetí spojení.
  /** Drží zámek z fn(tx) ve vlastní transakci, dokud se nezavolá pust() (pak rollback). */
  function drz(db, fn) {
    let pust;
    const brana = new Promise((ok) => { pust = ok; });
    let zamceno;
    const hotovo = new Promise((ok) => { zamceno = ok; });
    const p = db.begin(async (tx) => { await fn(tx); zamceno(); await brana; throw new Error('rollback-drz'); })
      .catch((e) => { if (e.message !== 'rollback-drz') throw e; });
    return { zamceno: hotovo, pust: async () => { pust(); await p; }, p };
  }
  /** Počká, až na zámek v této DB čeká aspoň `n` spojení (nebo doběhne `konec`). */
  async function cekejNaZamky(db, n, konec = new Promise(() => {})) {
    let hotovo = false;
    konec.then(() => { hotovo = true; }, () => { hotovo = true; });
    for (let i = 0; i < 1000 && !hotovo; i++) {
      const [{ c }] = await db`SELECT COUNT(*)::int AS c FROM pg_stat_activity
                                WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (c >= n) return true;
      await new Promise((ok) => setTimeout(ok, 5));
    }
    return hotovo;
  }
  const zrusVo = (db, id) => db.begin(async (tx) => {
    await tx`SELECT id FROM nakupni_doklady WHERE id = ${id} FOR UPDATE`;
    await tx`UPDATE nakupni_doklady SET stav = 'zrusena', modified_at = NOW() WHERE id = ${id}`;
  });

  test('souběh (F2P-RA-1): smazání i zrušení vlastní VO během běhu `uz` se zbytkem dá K objednání a zbytková vazba je smíšená', async () => {
    const druhe = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    const o = {};
    const vo = [];
    try {
      for (const [i, jm] of [[0, 'smazání'], [1, 'zrušení']]) {
        const n = 151 + i * 2;
        o[`zz${i}`] = await zaplacenaProd(c(String(n)), [polozka(`R${i}B`)], n);
        o[`p${i}`] = await zaplacenaProd(c(String(n + 1)), [polozka(`R${i}A`), polozka(`R${i}B`)], n + 1);
        odpoved = planPodle({
          [c(String(n))]: { objednat: [radekPlanu(`R${i}B`, 10, 10)], zbytek: [{ sku: `VH-R${i}B`, kusu: 9 }] },
          [c(String(n + 1))]: { objednat: [radekPlanu(`R${i}A`, 10, 10)], zeZbytku: [{ sku: `VH-R${i}B`, kusu: 1, zObjednavky: c(String(n)) }], zbytek: [{ sku: `VH-R${i}A`, kusu: 9 }] },
        });
        const [vlastni] = (await objednatUDodavatele(sql, { user: u.A, ids: [o[`p${i}`]], log })).zalozene;
        const [zdroj] = (await objednatUDodavatele(sql, { user: u.A, ids: [o[`zz${i}`]], log })).zalozene;
        vo.push(vlastni.id, zdroj.id);

        // Běh p (`uz`, zbytek k VO zdroje) čeká na zámek VO zdroje; mezitím smazání / zrušení vlastní VO.
        const h = drz(druhe, (tx) => tx`SELECT id FROM nakupni_doklady WHERE id = ${zdroj.id} FOR UPDATE`);
        await h.zamceno;
        const beh = objednatUDodavatele(sql, { user: u.A, ids: [o[`p${i}`]], log });
        beh.catch(() => {});
        assert.ok(await cekejNaZamky(druhe, 1, beh), `${jm}: běh čeká na zámek`);
        const akce = i === 0 ? smazNakup(druhe, 'vydana_objednavka', vlastni.id, { uzivatelId: u.A.id }) : zrusVo(druhe, vlastni.id);
        akce.catch(() => {});
        // Akce doběhne hned (běh vlastní VO ještě nezamkl), nebo čeká na běh.
        await cekejNaZamky(druhe, 2, akce);
        await h.pust();
        const v = await beh;
        await akce;

        const klic = `p${i}`;
        const vazby = await vazbyVo(o, zdroj.id);
        assert.equal((await stavySkladu(f.prod, o))[klic], 'k_objednani', `${jm}: vlastní zboží není v žádné živé VO`);
        if (v.chyby.length) {
          assert.deepEqual(v.chyby.map((x) => x.kod), ['soubeh'], `${jm}: běh po akci skončí souběhem`);
          assert.equal(vazby[klic], undefined, `${jm}: po souběhu žádná zbytková vazba`);
        } else {
          assert.deepEqual(vazby[klic], [`R${i}B`, true], `${jm}: zbytková vazba je smíšená (akce počkala na běh)`);
        }
        assert.equal((await uzObjednane(sql, [o[klic]])).get(o[klic]), undefined, `${jm}: nic u dodavatele`);
      }
    } finally {
      await druhe.end();
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  });

  test('souběh (F2P-RA-1): smazání i zrušení vlastní VO, zatímco běh zakládá VO zdroje (čeká na číselnou řadu), dá K objednání', async () => {
    const druhe = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    const o = {};
    const vo = [];
    try {
      for (const [i, jm] of [[0, 'smazání'], [1, 'zrušení']]) {
        const n = 161 + i * 2;
        o[`zz${i}`] = await zaplacenaProd(c(String(n)), [polozka(`S${i}B`)], n);
        o[`p${i}`] = await zaplacenaProd(c(String(n + 1)), [polozka(`S${i}A`), polozka(`S${i}B`)], n + 1);
        odpoved = planPodle({
          [c(String(n))]: { objednat: [radekPlanu(`S${i}B`, 10, 10)], zbytek: [{ sku: `VH-S${i}B`, kusu: 9 }] },
          [c(String(n + 1))]: { objednat: [radekPlanu(`S${i}A`, 10, 10)], zeZbytku: [{ sku: `VH-S${i}B`, kusu: 1, zObjednavky: c(String(n)) }], zbytek: [{ sku: `VH-S${i}A`, kusu: 9 }] },
        });
        const [vlastni] = (await objednatUDodavatele(sql, { user: u.A, ids: [o[`p${i}`]], log })).zalozene;
        vo.push(vlastni.id);

        // Běh [zz, p] zakládá VO zdroje a čeká na číselnou řadu VO, kterou drží jiné zakládání.
        const h = drz(druhe, (tx) => tx`SELECT dalsi_interni_cislo('VO', CURRENT_DATE)`);
        await h.zamceno;
        const beh = objednatUDodavatele(sql, { user: u.A, ids: [o[`zz${i}`], o[`p${i}`]], log });
        beh.catch(() => {});
        assert.ok(await cekejNaZamky(druhe, 1, beh), `${jm}: běh čeká na číselnou řadu`);
        const akce = i === 0 ? smazNakup(druhe, 'vydana_objednavka', vlastni.id, { uzivatelId: u.A.id }) : zrusVo(druhe, vlastni.id);
        akce.catch(() => {});
        // Vlastní VO drží běh: akce čeká na jeho konec.
        assert.ok(await cekejNaZamky(druhe, 2, akce), `${jm}: akce čeká na běh`);
        await h.pust();
        const v = await beh;
        await akce;
        assert.deepEqual([v.zalozene.length, v.chyby], [1, []], `${jm}: běh založil VO zdroje`);
        vo.push(v.zalozene[0].id);

        const klic = `p${i}`;
        assert.deepEqual((await vazbyVo(o, v.zalozene[0].id))[klic], [`S${i}B`, true], `${jm}: zbytková vazba k nové VO je smíšená`);
        assert.equal((await stavySkladu(f.prod, o))[klic], 'k_objednani', `${jm}: vlastní zboží není v žádné živé VO`);
        // Sériově (běh, pak akce): totéž.
        await stavVoProd(v.zalozene[0].id, 'dodana');
        assert.equal((await stavySkladu(f.prod, o))[klic], 'k_objednani', `${jm}: ani po Dodané VO zdroje není připravená`);
      }
    } finally {
      await druhe.end();
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  });

  test('uváznutí zámků (doplnění rozpadu drží VO a čeká na objednávku): běh skončí souběhem, ne chybou', async (t) => {
    const [{ rolsuper }] = await sql`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`;
    if (!rolsuper) { t.skip('deadlock_timeout jde nastavit jen superuživateli'); return; }
    const druhe = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    const o = {
      zz: await zaplacenaProd(c('171'), [polozka('TB')], 171),
      p: await zaplacenaProd(c('172'), [polozka('TA'), polozka('TB')], 172),
    };
    odpoved = planPodle({
      [c('171')]: { objednat: [radekPlanu('TB', 10, 10)], zbytek: [{ sku: 'VH-TB', kusu: 9 }] },
      [c('172')]: { objednat: [radekPlanu('TA', 10, 10)], zeZbytku: [{ sku: 'VH-TB', kusu: 1, zObjednavky: c('171') }], zbytek: [{ sku: 'VH-TA', kusu: 9 }] },
    });
    const vo = [];
    try {
      const [vlastni] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.p], log })).zalozene;
      const [zdroj] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.zz], log })).zalozene;
      vo.push(vlastni.id, zdroj.id);
      // Jako doplnRozpady: VO pod zámkem, pak řádek s odkazem na objednávku
      // (FOR KEY SHARE). Uváznutí odhalí běh (kratší deadlock_timeout).
      let pust;
      const brana = new Promise((ok) => { pust = ok; });
      let zamceno;
      const hotovoZamek = new Promise((ok) => { zamceno = ok; });
      const rozpad = druhe.begin(async (tx) => {
        await tx`SET LOCAL deadlock_timeout = '20s'`;
        await tx`SELECT id FROM nakupni_doklady WHERE id = ${vlastni.id} FOR UPDATE`;
        zamceno();
        await brana;
        await tx`SELECT id FROM shop_orders WHERE id = ${o.p} FOR KEY SHARE`;
      });
      await hotovoZamek;
      const beh = objednatUDodavatele(sql, { user: u.A, ids: [o.p], log });
      beh.catch(() => {});
      assert.ok(await cekejNaZamky(druhe, 1, beh), 'běh čeká na vlastní VO');
      pust();
      const v = await beh;
      await rozpad;
      assert.deepEqual(v, {
        zalozene: [], skladem: [], chyby: [{ shopId: f.prod, eshop: `Dílna P ${r}`, kod: 'soubeh' }],
        vynechane: [{ cislo: c('172'), duvod: 'uz', vo: `${vlastni.cislo}, ${zdroj.cislo}` }],
      });
      assert.equal((await vazbyVo(o, zdroj.id)).p, undefined, 'vrácený běh nic nezapsal');
      // Zopakovaný běh doběhne.
      const znovu = await objednatUDodavatele(sql, { user: u.A, ids: [o.p], log });
      assert.deepEqual(znovu.chyby, []);
      assert.deepEqual((await vazbyVo(o, zdroj.id)).p, ['TB', true]);
    } finally {
      await druhe.end();
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  });

  test('ruční přidání k VO příznak nemění (jako v 21f1a91); další běh akce s objednávkou ho dopočítá podle stavu', async () => {
    const o = {
      zz: await zaplacenaProd(c('141'), [polozka('WA')], 141),
      j: await zaplacenaProd(c('142'), [polozka('WA'), polozka('WX'), polozka('WY')], 142),
    };
    odpoved = planPodle({
      [c('141')]: { objednat: [radekPlanu('WA', 10, 10)], zbytek: [{ sku: 'VH-WA', kusu: 9 }] },
      [c('142')]: { zeZbytku: [{ sku: 'VH-WA', kusu: 1, zObjednavky: c('141') }] },   // WX a WY podle webu skladem
    });
    const vo = [];
    /** VO s řádkem `kod` založená mimo akci a objednávka j k ní přidaná ručně (vazba s celým zbožím). */
    const rucni = async (kod) => {
      const d = await sql.begin((t) => zalozObjednavkuDodavateli(t, {
        nazev: `Ručně ${kod}`, datum: '2026-12-17', stav: 'rozpracovana', shopId: f.prod,
        polozky: [{ nazev: kod, kod, pocet: 1, jednotka: 'ks', cena: null }], objednavky: [],
      }));
      vo.push(d.id);
      await sql`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${d.id}, ${o.j})`;
      return (await sql`SELECT id, cislo FROM nakupni_doklady WHERE id = ${d.id}`)[0];
    };
    try {
      const [voZ] = (await objednatUDodavatele(sql, { user: u.A, ids: [o.zz], log })).zalozene;
      vo.push(voZ.id);
      await stavVoProd(voZ.id, 'objednana');
      assert.deepEqual((await objednatUDodavatele(sql, { user: u.A, ids: [o.j], log })).vynechane, [{ cislo: c('142'), duvod: 'uz', vo: voZ.cislo }]);
      assert.deepEqual((await vazbyVo(o, voZ.id)).j, ['WA', false], 'čistě zbytková');

      // Ruční přidání: příznak zůstane. Zrušení ruční VO dá K objednání, smazání
      // vrátí sledování VO zdroje (třída majitele: víc VO na jedné objednávce).
      const r1 = await rucni('WX');
      assert.deepEqual((await vazbyVo(o, voZ.id)).j, ['WA', false], 'ruční přidání příznak nemění');
      assert.deepEqual(await prubehZruseniASmazani(o, 'j', r1), ['objednano', 'k_objednani', 'objednano', 'objednano']);
      assert.deepEqual((await vazbyVo(o, voZ.id)).j, ['WA', false]);

      // Další běh akce s objednávkou (WY nikdo neobjednal) příznak dopočítá podle stavu: zrušení = smazání.
      const r2 = await rucni('WX');
      assert.deepEqual((await objednatUDodavatele(sql, { user: u.A, ids: [o.j], log })).vynechane, [{ cislo: c('142'), duvod: 'uz', vo: voZ.cislo }]);
      assert.deepEqual((await vazbyVo(o, voZ.id)).j, ['WA', true]);
      await zruseniJakoSmazani(o, 'j', r2);
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
    }
  });

  test('navazZbytky: vložená i rozšířená zbytková vazba objednávky s vazbou s celým zbožím na nezrušenou VO je smíšená, jednou smíšená zůstane, vazba s celým zbožím zůstane celá', async () => {
    const o = {
      h1: await zaplacenaProd(c('151'), [polozka('XN')], 151),   // bez jiné vazby
      h2: await zaplacenaProd(c('152'), [polozka('XN')], 152),   // vazba s celým zbožím na nezrušenou VO
      h3: await zaplacenaProd(c('153'), [polozka('XN')], 153),   // vazba s celým zbožím jen na zrušenou VO
      h4: await zaplacenaProd(c('154'), [polozka('XN')], 154),   // vazba s celým zbožím na VO zdroje
    };
    const vo = [];
    const zaloz = async (kod, objednavky, stav = 'rozpracovana') => {
      const d = await sql.begin((t) => zalozObjednavkuDodavateli(t, {
        nazev: `Navázání ${kod}`, datum: '2026-12-17', stav, shopId: f.prod,
        polozky: [{ nazev: kod, kod, pocet: 10, jednotka: 'ks', cena: null }], objednavky,
      }));
      vo.push(d.id);
      return d.id;
    };
    const zbytek = (klic, voId, kod) => ({ voId, orderId: o[klic], cislo: klic, zObjednavky: 'zdroj', kusu: 1, kod, voCislo: 'VO' });
    try {
      const voZ = await zaloz('XN', [o.h4]);
      const voW = await zaloz('XW', [o.h2]);
      await zaloz('XZ', [o.h3], 'zrusena');
      const nove = await sql.begin((t) => navazZbytky(t, ['h1', 'h2', 'h3', 'h4'].map((k) => zbytek(k, voZ, 'xn')), u.A.id));
      assert.equal(nove, 3, 'h4 už navázaná');
      assert.deepEqual(await vazbyVo(o, voZ), { h1: ['XN', false], h2: ['XN', true], h3: ['XN', false], h4: ['', false] });

      // Rozšíření: h1 mezitím dostala vlastní VO, h2 o ni přišla (vazba smazaná): h1 je smíšená, h2 zůstane.
      await sql`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${voW}, ${o.h1})`;
      await sql`DELETE FROM nakupni_doklady_objednavky WHERE doklad_id = ${voW} AND order_id = ${o.h2}`;
      await sql.begin((t) => navazZbytky(t, ['h1', 'h2', 'h4'].map((k) => zbytek(k, voZ, 'XN2')), u.A.id));
      assert.deepEqual(await vazbyVo(o, voZ), { h1: ['XN,XN2', true], h2: ['XN,XN2', true], h3: ['XN', false], h4: ['', false] });
    } finally {
      if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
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
    assert.deepEqual(await objednatUDodavatele(sql, { user: omezeny, ids: [f.t1, f.t2], log }), { zalozene: [], vynechane: [], skladem: [], chyby: [] },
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

    test('akce se zbožím skladem: zpět do seznamu s hláškou, Připraveno k odeslání v řádku, čipu, filtru i na detailu', () => sExpediciOd(f.dilna, async () => {
      const sk = await zaplacenaDilny(c('91'), [{ sku: 'VH-SK', supplier_code: 'SK', quantity: 1 }], 91);
      const ob = await zaplacenaDilny(c('92'), [{ sku: 'VH-OB', supplier_code: 'OB', quantity: 1 }], 92);
      odpoved = planPodle({ [c('92')]: { objednat: [{ sku: 'VH-OB', kodDodavatele: 'OB', nazev: 'OB', kusu: 1, baleni: 1 }] } });
      try {
        const zpet = `${SEZNAM}?eshop=${encodeURIComponent(`ou-d-${r}`)}`;
        const res = await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([sk, ob], { zpet }));
        const [vo] = await sql`SELECT d.id FROM nakupni_doklady d JOIN nakupni_doklady_objednavky v ON v.doklad_id = d.id WHERE v.order_id = ${ob}`;
        const kam = res.headers.get('location');
        assert.equal(kam, `${zpet}&objednano=${vo.id}&skladem=${sk}`, 'jedna VO, se zbožím skladem ale zpět do seznamu');
        const html = await (await u.A.req.get(kam)).text();
        assert.match(html, new RegExp(`data-skladem>\\s*✓ Zboží je skladem, objednávat nic není potřeba – Připraveno k odeslání:\\s*#${c('91')}\\.\\s*</div>`));
        assert.match(html, /data-objednano>[\s\S]{0,120}Vznikla vydaná objednávka/);
        assert.doesNotMatch(html, /data-chyba-objednani/);
        const text = /Zboží je skladem \(zjištěno při Objednat u dodavatele \d{1,2}\. 12\. v \d{1,2}:\d{2}\) – připraveno k odeslání zákazníkovi/;
        const radek = html.match(new RegExp(`value="${sk}"[\\s\\S]*?</tr>`))?.[0] ?? '';
        assert.match(radek, new RegExp(`title="${text.source}"`), 'řádek seznamu');
        assert.match(html, /data-cip-skladu="naskladneno"/, 'čip Připraveno k odeslání');
        const filtr = await (await u.A.req.get(`${zpet}&sklad=naskladneno`)).text();
        assert.ok(filtr.includes(`value="${sk}"`) && !filtr.includes(`value="${ob}"`), 'filtr podle stavu');
        const vse = await (await u.A.req.get(`${SEZNAM}?sklad=naskladneno`)).text();
        assert.ok(vse.includes(`value="${sk}"`), 'celkový přehled všech e-shopů');
        const detail = await (await u.A.req.get(await verejna(sql, `${SEZNAM}/${sk}`))).text();
        const sklad = (detail.match(/data-sklad-stav="([a-z_]+)">([\s\S]*?)<\/dd>/) ?? []).slice(1).map((x) => x.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim());
        assert.equal(sklad[0], 'naskladneno');
        assert.match(sklad[1], new RegExp(`^${text.source}\\.$`), 'detail');

        // Hláška jen u objednávek, které značku pořád mají (adresa z historie po pozdějším objednání).
        await sql`DELETE FROM objednavky_vykryte_skladem WHERE order_id = ${sk}`;
        assert.doesNotMatch(await (await u.A.req.get(kam)).text(), /data-skladem/);
      } finally {
        await sql`DELETE FROM nakupni_doklady WHERE id IN (SELECT doklad_id FROM nakupni_doklady_objednavky WHERE order_id = ${ob})`;
        await sql`DELETE FROM shop_orders WHERE id = ANY(${[sk, ob]}::text[])`;
      }
    }));

    test('smazání vlastní VO smíšené objednávky routou: K objednání v řádku, čipu, filtru, dlaždici i na detailu; čistě zbytková dál Objednáno', () => sExpediciOd(f.dilna, async () => {
      const o = {
        zz: await zaplacenaDilny(c('93'), [{ sku: 'VH-RA', supplier_code: 'RA', quantity: 1 }, { sku: 'VH-RB', supplier_code: 'RB', quantity: 1 }], 93),
        m: await zaplacenaDilny(c('94'), [{ sku: 'VH-RB', supplier_code: 'RB', quantity: 3 }, { sku: 'VH-RA', supplier_code: 'RA', quantity: 1 }], 94),
        j: await zaplacenaDilny(c('95'), [{ sku: 'VH-RA', supplier_code: 'RA', quantity: 1 }], 95),
      };
      const zeZ = (sku, kusu) => ({ sku, kusu, zObjednavky: c('93') });
      const radek = (kod, kusu) => ({ sku: `VH-${kod}`, kodDodavatele: kod, nazev: kod, kusu, baleni: 5 });
      odpoved = planPodle({
        [c('93')]: { objednat: [radek('RA', 5), radek('RB', 5)], zbytek: [{ sku: 'VH-RA', kusu: 4 }, { sku: 'VH-RB', kusu: 4 }] },
        [c('94')]: { objednat: [radek('RB', 5)], zeZbytku: [zeZ('VH-RA', 1)] },
        [c('95')]: { zeZbytku: [zeZ('VH-RA', 1)] },
      });
      const seznam = `${SEZNAM}?eshop=${encodeURIComponent(`ou-d-${r}`)}`;
      const voObjednavky = async (id) => (await sql`
        SELECT d.id, d.cislo FROM nakupni_doklady d JOIN nakupni_doklady_objednavky v ON v.doklad_id = d.id
         WHERE v.order_id = ${id} AND cardinality(v.kody_zbytku) = 0 ORDER BY d.created_at`)[0];
      const radekSeznamu = (html, id) => html.match(new RegExp(`value="${id}"[\\s\\S]*?</tr>`))?.[0] ?? '';
      /** Tooltip sloupce Sklad v řádku objednávky (ikonaSkladuSeznam). */
      const titulek = (html, id) => radekSeznamu(html, id).match(/<span title="([^"]*)" aria-label=/)?.[1] ?? '';
      const cip = (html, stav) => Number(html.match(new RegExp(`data-cip-skladu="${stav}"[^>]*>\\s*<strong>(\\d+)</strong>`))?.[1] ?? 0);
      /** Značky dlaždice e-shopu Dílny testu v celkovém přehledu. */
      const dlazdice = (html) => {
        const i = html.indexOf(`href="/ucetnictvi/objednavky?eshop=${encodeURIComponent(`ou-d-${r}`)}"`);
        const kus = i < 0 ? '' : html.slice(i, html.indexOf('</a>', i));
        return [...kus.matchAll(/eshop-dlazdice-znacka[^"]*">([^<]*)</g)].map((x) => x[1]);
      };
      const kObjednaniNaDlazdici = (html) => Number(dlazdice(html).find((t) => t.endsWith(' k objednání'))?.split(' ')[0] ?? 0);
      const vo = [];
      try {
        await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([o.zz], { zpet: seznam }));
        const voZ = await voObjednavky(o.zz);
        vo.push(voZ.id);
        await sql`UPDATE nakupni_doklady SET stav = 'objednana' WHERE id = ${voZ.id}`;
        await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([o.m, o.j], { zpet: seznam }));
        const voM = await voObjednavky(o.m);
        vo.push(voM.id);
        assert.notEqual(voM.id, voZ.id, 'm má vlastní VO');

        const pred = await (await u.A.req.get(seznam)).text();
        const predVse = await (await u.A.req.get(SEZNAM)).text();
        assert.equal(titulek(pred, o.m), 'Objednáno do skladu – čeká na zboží od dodavatele');
        const pocty = { k: cip(pred, 'k_objednani'), ob: cip(pred, 'objednano'), dl: kObjednaniNaDlazdici(predVse) };

        // Tlačítko Smazat na detailu VO (rozpracovaná bez faktury).
        const res = await u.A.req.post(`/ucetnictvi/vydane-objednavky/zbozi/${voM.id}/smazat`);
        assert.equal(res.status, 302);
        assert.equal(res.headers.get('location'), '/ucetnictvi/vydane-objednavky/zbozi?smazano=1');
        assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE id = ${voM.id}`)[0].n, 0);

        const po = await (await u.A.req.get(seznam)).text();
        assert.equal(titulek(po, o.m), 'Zaplaceno – zboží je potřeba objednat u dodavatele', 'řádek seznamu');
        assert.doesNotMatch(radekSeznamu(po, o.m), /data-u-dodavatele/, 'm nemá nic u dodavatele');
        assert.match(radekSeznamu(po, o.m), /data-objednat="1"/, 'jde vybrat znovu');
        assert.equal(titulek(po, o.j), 'Objednáno do skladu – čeká na zboží od dodavatele', 'čistě zbytková dál sleduje VO zdroje');
        assert.match(radekSeznamu(po, o.j), new RegExp(`data-u-dodavatele title="U dodavatele: vydaná objednávka ${voZ.cislo}"`));
        assert.deepEqual([cip(po, 'k_objednani'), cip(po, 'objednano')], [pocty.k + 1, pocty.ob - 1], 'čipy');
        assert.equal(kObjednaniNaDlazdici(await (await u.A.req.get(SEZNAM)).text()), pocty.dl + 1, 'dlaždice e-shopu');
        const filtr = async (stav) => (await (await u.A.req.get(`${seznam}&sklad=${stav}`)).text());
        const kObjednani = await filtr('k_objednani');
        assert.ok(kObjednani.includes(`value="${o.m}"`) && !kObjednani.includes(`value="${o.j}"`), 'filtr K objednání');
        const objednano = await filtr('objednano');
        assert.ok(objednano.includes(`value="${o.j}"`) && !objednano.includes(`value="${o.m}"`), 'filtr Objednáno');
        const detail = await (await u.A.req.get(await verejna(sql, `${SEZNAM}/${o.m}`))).text();
        const sklad = (detail.match(/data-sklad-stav="([a-z_]+)">([\s\S]*?)<\/dd>/) ?? []).slice(1).map((x) => x.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim());
        assert.deepEqual(sklad, ['k_objednani', 'Zaplaceno – zboží je potřeba objednat u dodavatele. Vydanou objednávku založíte v seznamu objednávek akcí Objednat u dodavatele.']);

        // Dodaná VO zdroje: m dál K objednání (nese jí jen zbytek RA), j připravená.
        await sql`UPDATE nakupni_doklady SET stav = 'dodana' WHERE id = ${voZ.id}`;
        assert.ok((await filtr('k_objednani')).includes(`value="${o.m}"`), 'm po Dodané VO zdroje dál K objednání');
        const pripraveno = await filtr('naskladneno');
        assert.ok(pripraveno.includes(`value="${o.j}"`) && !pripraveno.includes(`value="${o.m}"`), 'filtr Připraveno k odeslání');
      } finally {
        if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
        await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
      }
    }));

    test('scénář 1 3. kola routami (Dílna jako na produkci): zbytková vazba až po vlastní VO, smazání vlastní VO dá K objednání v řádku, čipu, filtru, dlaždici i na detailu; čistě zbytková dál Objednáno', async () => {
      const o = {
        zz: await zaplacenaProd(c('161'), [polozka('SA')], 161),
        y: await zaplacenaProd(c('162'), [polozka('SC')], 162),
        o: await zaplacenaProd(c('163'), [polozka('SC'), polozka('SA')], 163),
        j: await zaplacenaProd(c('164'), [polozka('SA')], 164),
      };
      odpoved = planPodle({
        [c('161')]: { objednat: [radekPlanu('SA', 10, 10)], zbytek: [{ sku: 'VH-SA', kusu: 9 }] },
        [c('162')]: { objednat: [radekPlanu('SC', 10, 10)], zbytek: [{ sku: 'VH-SC', kusu: 9 }] },
        [c('163')]: { zeZbytku: [{ sku: 'VH-SC', kusu: 1, zObjednavky: c('162') }, { sku: 'VH-SA', kusu: 1, zObjednavky: c('161') }] },
        [c('164')]: { zeZbytku: [{ sku: 'VH-SA', kusu: 1, zObjednavky: c('161') }] },
      });
      const slug = `ou-p-${r}`;
      const seznam = `${SEZNAM}?eshop=${encodeURIComponent(slug)}`;
      const voObjednavky = async (id) => (await sql`
        SELECT d.id, d.cislo FROM nakupni_doklady d JOIN nakupni_doklady_objednavky v ON v.doklad_id = d.id
         WHERE v.order_id = ${id} AND cardinality(v.kody_zbytku) = 0 ORDER BY d.created_at`)[0];
      const radekSeznamu = (html, id) => html.match(new RegExp(`value="${id}"[\\s\\S]*?</tr>`))?.[0] ?? '';
      const titulek = (html, id) => radekSeznamu(html, id).match(/<span title="([^"]*)" aria-label=/)?.[1] ?? '';
      const cip = (html, stav) => Number(html.match(new RegExp(`data-cip-skladu="${stav}"[^>]*>\\s*<strong>(\\d+)</strong>`))?.[1] ?? 0);
      const kObjednaniNaDlazdici = (html) => {
        const i = html.indexOf(`href="/ucetnictvi/objednavky?eshop=${encodeURIComponent(slug)}"`);
        const kus = i < 0 ? '' : html.slice(i, html.indexOf('</a>', i));
        const znacky = [...kus.matchAll(/eshop-dlazdice-znacka[^"]*">([^<]*)</g)].map((x) => x[1]);
        return Number(znacky.find((t) => t.endsWith(' k objednání'))?.split(' ')[0] ?? 0);
      };
      const filtr = async (stav) => (await (await u.A.req.get(`${seznam}&sklad=${stav}`)).text());
      const OBJEDNANO = 'Objednáno do skladu – čeká na zboží od dodavatele';
      const K_OBJEDNANI = 'Zaplaceno – zboží je potřeba objednat u dodavatele';
      const vo = [];
      try {
        await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([o.y, o.o], { zpet: seznam }));
        const voC = await voObjednavky(o.o);
        vo.push(voC.id);
        assert.equal((await voObjednavky(o.y)).id, voC.id, 'o jde do VO s PC jen ze zbytku y');
        await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([o.zz], { zpet: seznam }));
        const voA = await voObjednavky(o.zz);
        vo.push(voA.id);
        await sql`UPDATE nakupni_doklady SET stav = 'objednana' WHERE id = ${voA.id}`;

        // Není co objednat: hláška v seznamu, o a j se navážou na VO zdroje SA jen kvůli zbytku.
        const nic = await u.A.req.post(`${SEZNAM}/vybrane/objednat`, telo([o.zz, o.y, o.o, o.j], { zpet: seznam }));
        assert.equal(nic.headers.get('location'), `${seznam}&vynechano=uz%3A4&error=objednat-nic`);
        assert.match(await (await u.A.req.get(nic.headers.get('location'))).text(), /data-chyba-objednani>Z vybraných objednávek nevznikla žádná vydaná objednávka/);
        assert.deepEqual(await vazbyVo(o, voA.id), { zz: ['', false], o: ['SA', true], j: ['SA', false] });

        const pred = await (await u.A.req.get(seznam)).text();
        assert.deepEqual([titulek(pred, o.o), titulek(pred, o.j)], [OBJEDNANO, OBJEDNANO]);
        const pocty = { k: cip(pred, 'k_objednani'), ob: cip(pred, 'objednano'), dl: kObjednaniNaDlazdici(await (await u.A.req.get(SEZNAM)).text()) };

        // Tlačítko Smazat na detailu VO s PC (rozpracovaná bez faktury).
        const res = await u.A.req.post(`/ucetnictvi/vydane-objednavky/zbozi/${voC.id}/smazat`);
        assert.equal(res.headers.get('location'), '/ucetnictvi/vydane-objednavky/zbozi?smazano=1');
        assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE id = ${voC.id}`)[0].n, 0);

        const po = await (await u.A.req.get(seznam)).text();
        assert.equal(titulek(po, o.o), K_OBJEDNANI, 'řádek seznamu');
        assert.doesNotMatch(radekSeznamu(po, o.o), /data-u-dodavatele/, 'o nemá nic u dodavatele');
        assert.match(radekSeznamu(po, o.o), /data-objednat="1"/, 'jde vybrat znovu');
        assert.equal(titulek(po, o.y), K_OBJEDNANI);
        assert.equal(titulek(po, o.j), OBJEDNANO, 'čistě zbytková dál sleduje VO zdroje');
        assert.match(radekSeznamu(po, o.j), new RegExp(`data-u-dodavatele title="U dodavatele: vydaná objednávka ${voA.cislo}"`));
        assert.deepEqual([cip(po, 'k_objednani'), cip(po, 'objednano')], [pocty.k + 2, pocty.ob - 2], 'čipy: o a y');
        assert.equal(kObjednaniNaDlazdici(await (await u.A.req.get(SEZNAM)).text()), pocty.dl + 2, 'dlaždice e-shopu');
        const kObjednani = await filtr('k_objednani');
        assert.ok(kObjednani.includes(`value="${o.o}"`) && !kObjednani.includes(`value="${o.j}"`), 'filtr K objednání');
        const objednano = await filtr('objednano');
        assert.ok(objednano.includes(`value="${o.j}"`) && !objednano.includes(`value="${o.o}"`), 'filtr Objednáno');
        const detail = await (await u.A.req.get(await verejna(sql, `${SEZNAM}/${o.o}`))).text();
        const sklad = (detail.match(/data-sklad-stav="([a-z_]+)">([\s\S]*?)<\/dd>/) ?? []).slice(1).map((x) => x.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim());
        assert.deepEqual(sklad, ['k_objednani', `${K_OBJEDNANI}. Vydanou objednávku založíte v seznamu objednávek akcí Objednat u dodavatele.`], 'detail');

        // Dodaná VO zdroje: o dál K objednání (nese jí jen SA), j připravená.
        await sql`UPDATE nakupni_doklady SET stav = 'dodana' WHERE id = ${voA.id}`;
        assert.ok((await filtr('k_objednani')).includes(`value="${o.o}"`), 'o po Dodané VO zdroje dál K objednání');
        const pripraveno = await filtr('naskladneno');
        assert.ok(pripraveno.includes(`value="${o.j}"`) && !pripraveno.includes(`value="${o.o}"`), 'filtr Připraveno k odeslání');
      } finally {
        if (vo.length) await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${vo}::text[])`;
        await sql`DELETE FROM shop_orders WHERE id = ANY(${Object.values(o)}::text[])`;
      }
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
