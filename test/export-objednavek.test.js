// Export Přijatých objednávek do CSV: sloupce jako seznam (zákazník, e-mail,
// telefon, total_price), pražské datum, e-shop z dlaždice, apostrof před
// vzorcem, právo Přijaté objednávky a tlačítko „↓ CSV“ v hlavičce seznamu.
//
//   node --test test/export-objednavek.test.js        (jen src/csv.js bez serveru)
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test --test-concurrency=1 test/export-objednavek.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { BASE, PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { odpovidatNaPotvrzeni } from './pomocnici/potvrzeni.js';
import { bezVzorce, bunkaCsv, radekCsv } from '../src/csv.js';

const EXPORT = '/ucetnictvi/objednavky/export.csv';
const SEZNAM = '/ucetnictvi/objednavky';
const HLAVICKA = ['Číslo', 'Eshop', 'Zákazník', 'Email', 'Telefon', 'Celkem', 'Měna', 'Stav', 'Datum'];

/** Rozbor CSV podle RFC 4180 se středníkem: uvozovky, zdvojené uvozovky, konec řádku v buňce. */
function rozeberCsv(text) {
  const radky = [];
  let radek = [];
  let bunka = '';
  let vUvozovkach = false;
  for (let i = 0; i < text.length; i++) {
    const z = text[i];
    if (vUvozovkach) {
      if (z === '"' && text[i + 1] === '"') { bunka += '"'; i++; }
      else if (z === '"') vUvozovkach = false;
      else bunka += z;
    } else if (z === '"') vUvozovkach = true;
    else if (z === ';') { radek.push(bunka); bunka = ''; }
    else if (z === '\n') { radek.push(bunka); radky.push(radek); radek = []; bunka = ''; }
    else bunka += z;
  }
  radek.push(bunka);
  radky.push(radek);
  return radky;
}

describe('buňky CSV bez serveru', () => {
  test('bezVzorce předsadí apostrof jen hodnotě, která začíná znakem vzorce', () => {
    for (const [vstup, vystup] of [
      ['=1+1', "'=1+1"], ['+420 777 123 456', "'+420 777 123 456"], ['-5', "'-5"], ['@SUM(A1)', "'@SUM(A1)"],
      ['\tx', "'\tx"], ['\rx', "'\rx"],
      ['Jana', 'Jana'], ['a=b', 'a=b'], ['777 123 456', '777 123 456'], ['', ''], [null, ''], [undefined, ''], [12, '12'],
    ]) assert.equal(bezVzorce(vstup), vystup, JSON.stringify(vstup));
  });

  test('bunkaCsv a radekCsv: uvozovky zdvojené, prázdná hodnota prázdná buňka', () => {
    assert.equal(bunkaCsv('O"Brien'), '"O""Brien"');
    assert.equal(bunkaCsv(null), '""');
    assert.equal(radekCsv(['a', 'b;c', '1,5']), '"a";"b;c";"1,5"');
    assert.deepEqual(rozeberCsv(radekCsv(['a"b', 'x;y', 'řádek\ndruhý'])), [['a"b', 'x;y', 'řádek\ndruhý']]);
  });
});

describe('export objednávek proti serveru', { skip: PRESKOCIT }, () => {
  const r = Math.random().toString(36).slice(2, 9);
  const slugA = `eo-${r}`;
  const slugB = `eo2-${r}`;
  let sql; let shopA; let shopB;
  const uzivatele = [];
  const sids = [];
  const objednavky = [];
  let admin; let bezPrava; let clen;

  const cislo = (k) => `EO${r}-${k}`;
  const vloz = async (shop, k, data) => {
    const id = `EO-${r}-${k}`;
    await sql`INSERT INTO shop_orders ${sql({ id, shop_id: shop.id, order_number: cislo(k), ...data })}`;
    objednavky.push(id);
    return id;
  };
  const uzivatel = async (klic, { isAdmin = false, zakazat = [] } = {}) => {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin)
      VALUES (${`eo-${klic}-${r}@example.invalid`}, 'x', TRUE, ${isAdmin}) RETURNING id`;
    uzivatele.push(u.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, u.id);
    sids.push(sid);
    return { ...u, cookie, req: pozadavky(cookie) };
  };
  /** Bajty odpovědi: BOM zvlášť (fetch.text() by ho potichu zahodil), zbytek jako text. */
  const stahni = async (kdo, adresa) => {
    const res = await kdo.req.get(adresa);
    const bajty = new Uint8Array(await res.arrayBuffer());
    const bom = bajty[0] === 0xEF && bajty[1] === 0xBB && bajty[2] === 0xBF;
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bom ? bajty.subarray(3) : bajty);
    return { res, bom, text, radky: rozeberCsv(text) };
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    admin = await uzivatel('admin', { isAdmin: true });
    bezPrava = await uzivatel('bez', { zakazat: ['ucetnictvi.objednavky'] });
    clen = await uzivatel('clen');

    [shopA] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, warehouse_dispatch_since, warehouse_email)
      VALUES (${slugA}, ${`Export ${r}`}, 'https://example.invalid', TRUE, 'Export', 'noreply@example.invalid', '2000-01-01',
              'sklad@example.invalid')
      RETURNING *`;
    [shopB] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, warehouse_dispatch_since)
      VALUES (${slugB}, ${`Druhý ${r}`}, 'https://example.invalid', TRUE, 'Druhý', 'noreply@example.invalid', '2000-01-01')
      RETURNING *`;

    // 23:30 UTC 1. 3. je v Praze už 2. 3. (SEČ, UTC+1); 1 a 4 mají shodný čas, pořadí drží id.
    const pozde = new Date('2026-03-01T23:30:00Z');
    await vloz(shopA, '1', {
      first_name: 'Jana', last_name: 'Nováková', email: `eo-1-${r}@example.invalid`, phone: '777 123 456',
      payment_method: 'Bankovní převod', total_price: 1234.5, currency: 'CZK', status: 'Přijata', created_at: pozde, modified_at: pozde,
    });
    await vloz(shopA, '4', {
      first_name: '  Petr ', last_name: '', email: `eo-4-${r}@example.invalid`, phone: '',
      total_price: 10, status: 'Zaplaceno', created_at: pozde, modified_at: pozde,
    });
    await vloz(shopA, '2', {
      first_name: '=HYPERLINK("http://example.invalid";"x")', last_name: '', email: `eo-2-${r}@example.invalid`,
      phone: '+420 777 123 456', total_price: 0, status: 'Vyřízena',
      created_at: new Date('2026-03-01T10:00:00Z'), modified_at: new Date('2026-03-01T10:00:00Z'),
    });
    await vloz(shopA, '3', {
      first_name: '', last_name: '', company: 'Firma "Uvozovky" s.r.o.', email: `eo-3-${r}@example.invalid`,
      total_price: 99.9, currency: 'EUR', status: 'Stornována',
      created_at: new Date('2026-02-28T12:00:00Z'), modified_at: new Date('2026-02-28T12:00:00Z'),
    });
    await vloz(shopB, 'B1', {
      first_name: 'Druhý', last_name: 'E-shop', email: `eo-b1-${r}@example.invalid`, total_price: 1,
      created_at: new Date('2026-03-02T08:00:00Z'), modified_at: new Date('2026-03-02T08:00:00Z'),
    });
  });

  after(async () => {
    await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    await sql`DELETE FROM shops WHERE id = ANY(${[shopA?.id, shopB?.id].filter(Boolean)})`;
    await sql`DELETE FROM session WHERE sid = ANY(${sids})`;
    await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    await sql.end();
  });

  test('export e-shopu: BOM, hlavička, sloupce jako seznam, pražské datum, pořadí jako seznam', async () => {
    const { res, bom, text, radky } = await stahni(admin, `${EXPORT}?eshop=${slugA}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="objednavky-${slugA}.csv"`);
    assert.ok(bom, 'BOM kvůli Excelu');
    assert.deepEqual(radky[0], HLAVICKA);
    const nazev = `Export ${r}`;
    assert.deepEqual(radky.slice(1), [
      [cislo('4'), nazev, 'Petr', `eo-4-${r}@example.invalid`, '', '10,00', 'CZK', 'Zaplaceno', '2026-03-02'],
      [cislo('1'), nazev, 'Jana Nováková', `eo-1-${r}@example.invalid`, '777 123 456', '1234,50', 'CZK', 'Čeká na platbu', '2026-03-02'],
      [cislo('2'), nazev, `'=HYPERLINK("http://example.invalid";"x")`, `eo-2-${r}@example.invalid`, "'+420 777 123 456", '0,00',
        'CZK', 'Vyřízena', '2026-03-01'],
      [cislo('3'), nazev, 'Firma "Uvozovky" s.r.o.', `eo-3-${r}@example.invalid`, '', '99,90', 'EUR', 'Stornována', '2026-02-28'],
    ]);
    assert.ok(text.includes('"Firma ""Uvozovky"" s.r.o."'), 'uvozovky v buňce zdvojené');
    assert.ok(text.includes(`"'=HYPERLINK(""http://example.invalid"";""x"")"`), 'vzorec jako text');
  });

  test('bez ?eshop= všechny e-shopy; neznámý e-shop 404', async () => {
    const { res, radky } = await stahni(admin, EXPORT);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="objednavky.csv"');
    const cisla = radky.slice(1).map(x => x[0]);
    for (const k of ['1', '2', '3', '4', 'B1']) assert.ok(cisla.includes(cislo(k)), k);
    assert.ok(radky.slice(1).every(x => x.length === HLAVICKA.length), 'každý řádek má všechny sloupce');

    assert.equal((await admin.req.get(`${EXPORT}?eshop=neni-${r}`)).status, 404);
    // Velká písmena v adrese: zkratka se porovnává malými, jako v seznamu.
    assert.equal((await admin.req.get(`${EXPORT}?eshop=${slugB.toUpperCase()}`)).status, 200);
  });

  test('export hlídá právo Přijaté objednávky', async () => {
    const odepreno = await bezPrava.req.get(`${EXPORT}?eshop=${slugA}`);
    assert.equal(odepreno.status, 403);
    assert.ok(!(await odepreno.text()).includes(cislo('1')));
    // Člen týmu bez uloženého záznamu ho má (výchozí „vidí“).
    const { res, radky } = await stahni(clen, `${EXPORT}?eshop=${slugA}`);
    assert.equal(res.status, 200);
    assert.equal(radky.length, 5);
  });

  test('seznam: tlačítko ↓ CSV podle dlaždice, expedice jen u e-shopu', async () => {
    const eshop = await (await admin.req.get(`${SEZNAM}?eshop=${slugA}`)).text();
    assert.ok(eshop.includes(`href="${EXPORT}?eshop=${slugA}"`), 'export zvoleného e-shopu');
    assert.ok(eshop.includes('id="formExpedice"') && eshop.includes('form="formExpedice"'));
    const vse = await (await admin.req.get(SEZNAM)).text();
    assert.ok(vse.includes(`href="${EXPORT}"`), 'export všech e-shopů');
    assert.ok(!vse.includes('formExpedice'), 'celkový přehled expedici nenabízí');
  });

  test('v prohlížeči: Odeslat expedici teď patří k formuláři a ptá se před odesláním', async () => {
    const browser = await puppeteer.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setCookie({ name: 'sessionId', value: admin.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
      const chyby = [];
      page.on('pageerror', e => chyby.push(e.message));
      let dotaz = '';
      await odpovidatNaPotvrzeni(page, (otazka) => { dotaz = otazka; return 'dismiss'; });
      await page.goto(`${BASE}${SEZNAM}?eshop=${slugA}`, { waitUntil: 'networkidle0' });
      const tlacitko = await page.$eval('button[form="formExpedice"]', b => ({
        formular: b.form?.id, akce: b.form?.getAttribute('action'), shopId: b.form?.elements.shop_id?.value, vypnute: b.disabled,
      }));
      assert.deepEqual(tlacitko, { formular: 'formExpedice', akce: '/ucetnictvi/objednavky/expedice', shopId: String(shopA.id), vypnute: false });
      // Dotaz se zruší: zrušení nesmí nic odeslat. Hlídá se požadavek i běh expedice v DB,
      // samotná adresa by nestačila (expedice přesměruje zpět na seznam).
      const odeslane = [];
      page.on('request', q => { if (q.method() === 'POST') odeslane.push(new URL(q.url()).pathname); });
      const adresa = page.url();
      await page.click('button[form="formExpedice"]');
      await new Promise(res => setTimeout(res, 800));
      assert.match(dotaz, /Odešle skladu e-mail/);
      assert.deepEqual(odeslane, [], 'po zrušení dotazu nic neodešlo');
      assert.equal(page.url(), adresa, 'po zrušení zůstává tatáž stránka');
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM warehouse_dispatches WHERE shop_id = ${shopA.id}`;
      assert.equal(n, 0, 'žádný běh expedice');
      assert.deepEqual(chyby, []);
    } finally {
      await browser.close();
    }
  });
});
