// Seznam objednávek proti běžícímu serveru a lokální databázi: společná patička,
// filtry přes e-shop, stav a sklad, jednoznačné řazení a detail na telefonu.
// Objednávky leží ve vlastním e-shopu, aby nevytlačily test/eshop-admin.test.js
// z první stránky Toneráčku; ty v Toneráčku mají created_at hluboko v minulosti.
//
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test --test-concurrency=1 test/seznam-objednavky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { BASE, PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { overSeznam, odkazStrany } from './pomocnici/seznamy.js';

const SEZNAM = '/ucetnictvi/objednavky';

describe('seznam objednávek', { skip: PRESKOCIT }, () => {
  const r = Math.random().toString(36).slice(2, 9);
  const POCET = 61;
  const slug = `so-${r}`;
  const cislo = (i) => `8${String(parseInt(r.slice(0, 5), 36) % 100000).padStart(5, '0')}${String(i).padStart(3, '0')}`;
  let sql; let sid; let cookie; let req; let uzivatel; let shop; let toneracek; let dispatchId;
  const uklidObjednavky = [];
  // Shodný čas založení: pořadí mezi stranami drží jen id.
  const cas = new Date('2026-01-15T10:00:00Z');
  const ids = Array.from({ length: POCET }, (_, i) => `SO-${r}-${String(i).padStart(3, '0')}`);
  // Detail má v adrese veřejné ID (src/verejne-adresy.js); mapu id → public_id plní zapamatuj().
  const VEREJNE = new Map();
  const detail = (id) => `${SEZNAM}/${VEREJNE.get(id) ?? id}`;
  const zapamatuj = async (seznam) => {
    for (const x of await sql`SELECT id, public_id FROM shop_orders WHERE id = ANY(${seznam})`) VEREJNE.set(x.id, x.public_id);
  };
  const token = (id) => `${detail(id)}"`;
  const naStrance = (html, vyber = ids) => vyber.filter(id => html.includes(token(id)));
  const parametry = (odkaz) => Object.fromEntries(new URL(odkaz, 'http://x').searchParams);
  const nacti = async (adresa) => {
    const res = await req.get(adresa);
    assert.equal(res.status, 200, adresa);
    return res.text();
  };

  // Sklad: sudé odeslané, 1 zadržená, 3 a 5 čekají, zbytek do skladu nejde.
  const radek = (i, id, shopId) => ({
    id, shop_id: shopId, order_number: cislo(i), status: i % 2 ? 'Přijata' : 'Vyřízena',
    email: `so-${i}-${r}@example.invalid`, first_name: 'Test', last_name: `Zákazník ${r}`,
    payment_method: [1, 3, 5].includes(i) ? 'Dobírka' : 'Platba kartou',
    warehouse_hold_reason: i === 1 ? 'balik-nepodan' : '',
    warehouse_sent_at: i % 2 === 0 ? cas : null,
    total_price: 1234.5, created_at: cas, modified_at: cas,
  });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [uzivatel] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin) VALUES (${`so-${r}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id`;
    const prihlaseni = await prihlas(sql, uzivatel.id);
    sid = prihlaseni.sid;
    cookie = prihlaseni.cookie;
    req = pozadavky(cookie);

    // E-shop se skladem (adresa skladu): jen ten má Čeká na sklad a Nešlo do skladu, e-shop
    // bez adresy skladu odesílá sám (rozhodnutí 16. 12. 2026). Bez dnů expedice ho automat
    // běžícího serveru nikdy sám nepošle.
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, warehouse_dispatch_since,
                         warehouse_email, warehouse_dispatch_days)
      VALUES (${slug}, ${`Seznam ${r}`}, 'https://example.invalid', TRUE, 'Seznam', 'noreply@example.invalid', '2000-01-01',
              'sklad@example.invalid', '{}')
      RETURNING *`;
    await sql`INSERT INTO shop_orders ${sql(ids.map((id, i) => radek(i, id, shop.id)))}`;
    await zapamatuj(ids);
    uklidObjednavky.push(...ids);
    await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES
      (${ids[0]}, 'A', 'První položka', 2, 100), (${ids[0]}, 'B', 'Druhá položka', 1, 200), (${ids[0]}, 'C', 'Třetí položka', 1, 300)`;
    [{ id: dispatchId }] = await sql`
      INSERT INTO warehouse_dispatches (shop_id, kind, run_date, status, recipient, order_count, held_count)
      VALUES (${shop.id}, 'rucni', '2026-01-15', 'odeslano', 'sklad@example.invalid', 4, 1) RETURNING id`;

    [toneracek] = await sql`SELECT * FROM shops WHERE slug = 'toneracek'`;
    assert.ok(toneracek, 'migrace 030 zakládá e-shop toneracek');
  });

  after(async () => {
    await sql`DELETE FROM shop_orders WHERE id = ANY(${uklidObjednavky})`;
    await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  const adresaEshopu = () => `${SEZNAM}?eshop=${slug}`;

  test('stránkování se shodným created_at: každá objednávka právě jednou, neplatné page nespadne', () => overSeznam({
    req, adresa: `${adresaEshopu()}&q=${r}`, tokeny: ids.map(token), filtr: { eshop: slug, q: r },
  }));

  test('řazení končí jednoznačným klíčem', () => {
    const routa = readFileSync(new URL('../src/routes/toneracek.js', import.meta.url), 'utf8');
    assert.match(routa, /ORDER BY x\.created_at DESC, x\.id DESC\s+LIMIT \$\{strany\.naStranku\} OFFSET \$\{strany\.offset\}/);
  });

  test('filtr podle stavu i skladu platí na další stránce a odkazy ho drží', async () => {
    const vyrizene = ids.filter((_, i) => i % 2 === 0);
    const html = await nacti(`${adresaEshopu()}&status=${encodeURIComponent('Vyřízena')}&page=2`);
    const radky = naStrance(html);
    assert.equal(radky.length, vyrizene.length - 25);
    assert.ok(radky.every(id => vyrizene.includes(id)));
    assert.deepEqual(parametry(odkazStrany(html, 'prev')), { eshop: slug, status: 'Vyřízena' });

    const odeslane = await nacti(`${adresaEshopu()}&sklad=odeslano&page=2`);
    assert.equal(naStrance(odeslane).length, vyrizene.length - 25);
    assert.deepEqual(parametry(odkazStrany(odeslane, 'prev')), { eshop: slug, sklad: 'odeslano' });
    assert.match(odeslane, /<option value="odeslano" selected>/);

    const vsechny = await nacti(`${adresaEshopu()}&q=${r}&status=${encodeURIComponent('Vyřízena')}&sklad=odeslano`);
    assert.deepEqual(parametry(odkazStrany(vsechny, 'next')), { eshop: slug, q: r, status: 'Vyřízena', sklad: 'odeslano', page: '2' });
  });

  test('filtr skladu: čeká a nešlo do skladu podle stavu expedice', async () => {
    const cekaji = await nacti(`${adresaEshopu()}&sklad=ceka`);
    assert.deepEqual(naStrance(cekaji).sort(), [ids[3], ids[5]].sort());
    assert.ok(cekaji.includes('2 objednávky odpovídají filtru'));
    const zadrzene = await nacti(`${adresaEshopu()}&sklad=blokovano`);
    assert.deepEqual(naStrance(zadrzene), [ids[1]]);
    assert.ok(zadrzene.includes('1 objednávka odpovídá filtru'));
  });

  test('neplatná hodnota skladu není filtr a do odkazů nejde', async () => {
    const html = await nacti(`${adresaEshopu()}&sklad=nesmysl`);
    assert.equal(naStrance(html).length, 25);
    assert.deepEqual(parametry(odkazStrany(html, 'next')), { eshop: slug, page: '2' });
    assert.ok(!html.includes('Zrušit filtr'));
    assert.ok(html.includes(`${POCET} objednávek celkem`));
  });

  test('error a expedice se nepřenášejí, hláška se ukáže jen tentokrát', async () => {
    const chyba = await nacti(`${adresaEshopu()}&q=${r}&error=expedice-bezi`);
    assert.ok(chyba.includes('Expedice právě běží'));
    assert.match(chyba, /class="hlaska hlaska-chyba"/);
    assert.deepEqual(parametry(odkazStrany(chyba, 'next')), { eshop: slug, q: r, page: '2' });

    const expedice = await nacti(`${adresaEshopu()}&q=${r}&expedice=${dispatchId}`);
    assert.ok(expedice.includes('Expedice odeslána'));
    assert.match(expedice, /class="hlaska hlaska-ok"/);
    assert.ok(expedice.includes(`href="${SEZNAM}?eshop=${slug}&amp;sklad=blokovano"`), 'odkaz na zadržené drží e-shop');
    assert.deepEqual(parametry(odkazStrany(expedice, 'next')), { eshop: slug, q: r, page: '2' });
    assert.ok(!/data-seznam="[^"]*(error|expedice)=/.test(chyba + expedice));
  });

  test('chipy zůstávají a zvolený je označený', async () => {
    const html = await nacti(`${adresaEshopu()}&status=${encodeURIComponent('Přijata')}`);
    assert.ok(html.includes(`href="${SEZNAM}?eshop=${slug}&amp;status=${encodeURIComponent('Přijata')}"`));
    assert.ok(html.includes(`href="${SEZNAM}?eshop=${slug}&amp;status=${encodeURIComponent('Vyřízena')}"`));
    assert.ok(html.includes(`href="${SEZNAM}?eshop=${slug}&amp;sklad=ceka"`));
    assert.ok(html.includes(`href="${SEZNAM}?eshop=${slug}&amp;sklad=blokovano"`));
    assert.match(html, new RegExp(`status=${encodeURIComponent('Přijata')}" class="badge-info"\\s+aria-current="true"`));
    assert.ok(html.indexOf(`status=${encodeURIComponent('Přijata')}"`) < html.indexOf(`status=${encodeURIComponent('Vyřízena')}"`), 'chipy jdou v pořadí stavů');
  });

  test('převod: Čeká na platbu žlutě, po zaplacení zálohovky Zaplaceno zeleně, dobírka zůstává Přijata', async () => {
    const [ceka, zaplacena, nedoplatek, karta, dobirka] = ['c', 'z', 'n', 'k', 'd'].map((x) => `SOP-${r}-${x}`);
    const vsechny = [ceka, zaplacena, nedoplatek, karta, dobirka];
    const [e] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`sop-${r}`}, 'Platby', 'https://example.invalid', TRUE, 'P', 'noreply@example.invalid') RETURNING *`;
    try {
      const prevod = 'Bankovní převod';
      await sql`INSERT INTO shop_orders ${sql([[ceka, prevod, 'Přijata'], [zaplacena, prevod, 'Přijata'], [nedoplatek, prevod, 'Přijata'],
        [karta, 'Platba kartou', 'Zaplaceno'], [dobirka, 'Dobírka', 'Přijata']]
        .map(([id, payment_method, status], i) => ({ ...radek(200 + i, id, e.id), warehouse_sent_at: null, payment_method, status })))}`;
      await zapamatuj(vsechny);
      for (const [id, stav] of [[ceka, 'Nezaplacena'], [zaplacena, 'Zaplacena'], [nedoplatek, 'Zaplacena']]) {
        await sql`INSERT INTO accounting_invoices (id, type, number, total_amount, currency, issue_date, status, shop_id, order_id)
          VALUES (${`F-${id}`}, 'proforma', ${`F-${id}`}, 1234.5, 'CZK', '2026-01-15', ${stav}, ${e.id}, ${id})`;
      }
      await sql`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${`P-${r}`}, ${`P-${r}`}, ${e.id})`;
      await sql`INSERT INTO nabidky (id, cislo, stav, poptavka_id, shop_order_id) VALUES (${`N-${r}`}, ${`N-${r}`}, 'schvalena', ${`P-${r}`}, ${nedoplatek})`;

      const adresa = `${SEZNAM}?eshop=${e.slug}`;
      const html = await nacti(adresa);
      const odznak = (id) => {
        const tr = html.split('<tr data-href="').find((x) => x.startsWith(token(id)));
        return /<td class="mobil"><span class="badge (badge-\S+)">([^<]*)</.exec(tr).slice(1).join(' ');
      };
      assert.equal(odznak(ceka), 'badge-varovani Čeká na platbu');
      assert.equal(odznak(zaplacena), 'badge-ok Zaplaceno');
      assert.equal(odznak(nedoplatek), 'badge-varovani Čeká na platbu', 'nabídka s nedoplatkem');
      assert.equal(odznak(karta), 'badge-ok Zaplaceno');
      assert.equal(odznak(dobirka), 'badge-info Přijata');

      // Štítky s počty i filtr používají týž stav.
      for (const [stav, cekane] of [['Čeká na platbu', [ceka, nedoplatek]], ['Zaplaceno', [zaplacena, karta]], ['Přijata', [dobirka]],
        ['K vyřízení', [ceka, zaplacena, nedoplatek, dobirka]]]) {
        const filtr = await nacti(`${adresa}&status=${encodeURIComponent(stav)}`);
        assert.deepEqual(naStrance(filtr, vsechny).sort(), [...cekane].sort(), stav);
        assert.ok(filtr.includes(`<option value="${stav}" selected>`), stav);
        if (stav !== 'K vyřízení') assert.match(html, new RegExp(`<strong>${cekane.length}</strong> ${stav}`));
      }
      const [{ status }] = await sql`SELECT status FROM shop_orders WHERE id = ${zaplacena}`;
      assert.equal(status, 'Přijata', 'uložený stav se nemění');
    } finally {
      await sql`DELETE FROM nabidky WHERE id = ${`N-${r}`}`;
      await sql`DELETE FROM poptavky WHERE id = ${`P-${r}`}`;
      await sql`DELETE FROM accounting_invoices WHERE shop_id = ${e.id}`;
      await sql`DELETE FROM shop_orders WHERE shop_id = ${e.id}`;
      await sql`DELETE FROM shops WHERE id = ${e.id}`;
    }
  });

  test('vzhled: logo e-shopu první, číslo bez #, Celkem vpravo a česky, stav přes tón, řádek jako skutečný odkaz', async () => {
    const html = await nacti(adresaEshopu());
    assert.match(html, /<th class="sloupec-logo"><span class="sr-only">E-shop<\/span><\/th>\s*<th>Číslo<\/th>/);
    assert.match(html, /<th class="num mobil">Celkem<\/th>/);
    assert.match(html, /<td class="num mobil">1\s234,50 Kč<\/td>/u);
    assert.match(html, /<span class="badge badge-info">Přijata<\/span>/);
    assert.match(html, /<span class="badge badge-neutral">Vyřízena<\/span>/);
    assert.match(html, new RegExp(`<a href="${SEZNAM}/[0-9a-f]{32}" class="radek-odkaz">\\d+</a>`));
    assert.ok(!/class="radek-odkaz">#/.test(html), 'číslo objednávky bez #');
    assert.match(html, new RegExp(`<tr data-href="${SEZNAM}/[0-9a-f]{32}"`));
    assert.ok(!/<tr[^>]*onclick/.test(html));
    assert.ok(!html.includes('?page='), 'odkazy stran skládá jen patička');
    assert.ok(html.includes(`<input type="hidden" name="eshop" value="${slug}">`), 'filtr drží e-shop');
    const filtr = /<form method="get" class="filtr-lista">[\s\S]*?<\/form>/.exec(html)[0];
    assert.ok(!filtr.includes('name="page"'));
  });

  test('prázdný výsledek filtru: nabídne zrušení filtru, nemá patičku a drží e-shop', async () => {
    const html = await nacti(`${adresaEshopu()}&q=${r}-nic&page=3`);
    assert.ok(html.includes('Filtru neodpovídá žádná objednávka'));
    assert.ok(!html.includes('class="strankovani"'));
    assert.match(html, /<td colspan="10">/);
    assert.ok(html.includes(`<a href="${SEZNAM}?eshop=${slug}" class="btn btn-outline btn-sm">Zrušit filtr</a>`));
  });

  test('dvojité parametry ani NUL nespadnou, neznámý e-shop je 404', async () => {
    for (const dotaz of [`eshop=${slug}&q=${r}&q=jine`, `eshop=${slug}&status=a&status=b`, `eshop=${slug}&sklad=a&sklad=b`, `eshop=${slug}&eshop=jiny`, `eshop=${slug}&q=%00`]) {
      assert.equal((await req.get(`${SEZNAM}?${dotaz}`)).status, 200, dotaz);
    }
    assert.equal((await req.get(`${SEZNAM}?eshop=neexistuje-${r}`)).status, 404);
    assert.equal((await req.get(`${SEZNAM}?eshop=%00neexistuje-${r}`)).status, 404);
  });

  describe('Toneráček a celkový přehled', () => {
    const POCET_T = 27;
    const idsT = Array.from({ length: POCET_T }, (_, i) => `SOT-${r}-${String(i).padStart(3, '0')}`);

    before(async () => {
      // Hluboko v minulosti, aby nevytlačily objednávky jiných testů z první stránky.
      const stary = new Date('2001-01-15T10:00:00Z');
      await sql`INSERT INTO shop_orders ${sql(idsT.map((id, i) => ({ ...radek(100 + i, id, toneracek.id), created_at: stary, warehouse_sent_at: null, payment_method: 'Platba kartou' })))}`;
      uklidObjednavky.push(...idsT);
      await zapamatuj(idsT);
    });

    test('Toneráček jde s parametrem eshop jako každý jiný e-shop', async () => {
      const html = await nacti(`${SEZNAM}?eshop=toneracek&q=${r}`);
      assert.equal(naStrance(html, idsT).length, 25);
      assert.equal(naStrance(html).length, 0, 'objednávky jiného e-shopu v Toneráčku nejsou');
      assert.deepEqual(parametry(odkazStrany(html, 'next')), { eshop: 'toneracek', q: r, page: '2' });
      assert.ok(html.includes('<input type="hidden" name="eshop" value="toneracek">'), 'filtr drží e-shop');
      assert.ok(html.includes(`href="${SEZNAM}?eshop=toneracek&amp;status=`), 'chipy drží e-shop');
      const druha = await nacti(`${SEZNAM}?eshop=toneracek&q=${r}&page=2`);
      assert.equal(naStrance(druha, idsT).length, POCET_T - 25);
    });

    test('bez parametru celkový přehled: objednávky všech e-shopů, odkazy bez eshop', async () => {
      const html = await nacti(`${SEZNAM}?q=${r}`);
      assert.ok(html.includes(`${POCET + POCET_T} objednávek odpovídá filtru`));
      // Novější objednávky (vlastní e-shop) jsou první, Toneráček z roku 2001 až za nimi.
      assert.equal(naStrance(html).length, 25);
      assert.deepEqual(parametry(odkazStrany(html, 'next')), { q: r, page: '2' });
      assert.ok(html.includes(`data-seznam="${SEZNAM}?q=${r}"`));
      assert.ok(!html.includes('name="eshop"'), 'filtr celkového přehledu bez skrytého e-shopu');
      assert.ok(html.includes(`href="${SEZNAM}?status=`), 'chipy bez e-shopu');
      assert.ok(html.includes(`<a href="${SEZNAM}" class="btn btn-ghost">Zrušit filtr</a>`));
      const posledni = await nacti(`${SEZNAM}?q=${r}&page=4`);
      assert.equal(naStrance(posledni, idsT).length, POCET + POCET_T - 75, 'na konci jsou objednávky Toneráčku');
      // U každé objednávky logo jejího e-shopu (oba testovací bez loga: iniciála a název v title).
      assert.ok(posledni.includes(`title="${toneracek.name}"`));
    });

    test('celkový přehled: stav skladu podle e-shopu každé objednávky', async () => {
      // Toneráček začal expedici dávno po roce 2001, jeho objednávky do skladu nejdou;
      // vlastní e-shop od roku 2000, takže dobírky 3 a 5 čekají a 1 je zadržená.
      const cekaji = await nacti(`${SEZNAM}?q=${r}&sklad=ceka`);
      assert.deepEqual(naStrance(cekaji).sort(), [ids[3], ids[5]].sort());
      assert.equal(naStrance(cekaji, idsT).length, 0);
      const zadrzene = await nacti(`${SEZNAM}?q=${r}&sklad=blokovano`);
      assert.deepEqual(naStrance(zadrzene), [ids[1]]);
    });

    test('dlaždice: celkový přehled zvolený, e-shopy s parametrem a počtem objednávek', async () => {
      const html = await nacti(`${SEZNAM}?q=${r}`);
      const dlazdice = /<nav class="eshop-dlazdice" aria-label="E-shop">[^]*?<\/nav>/.exec(html)?.[0] ?? '';
      assert.match(dlazdice, new RegExp(`<a href="${SEZNAM}" class="eshop-dlazdice-polozka"[^>]*aria-current="page"`));
      assert.ok(dlazdice.includes(`href="${SEZNAM}?eshop=${slug}"`));
      assert.ok(dlazdice.includes(`href="${SEZNAM}?eshop=toneracek"`));
      assert.ok(dlazdice.includes(`data-pocitadlo="${POCET}"`), 'počet objednávek vlastního e-shopu');
      assert.equal((dlazdice.match(/aria-current="page"/g) ?? []).length, 1);
    });
  });

  describe('detail', () => {
    test('odznak přes tón, návrat na seznam e-shopu, položky podle id, částky česky', async () => {
      // Přepsaný řádek se v tabulce přesune na konec, bez ORDER BY by první položka skončila poslední.
      const [prvni] = await sql`SELECT id FROM shop_order_items WHERE order_id = ${ids[0]} ORDER BY id LIMIT 1`;
      await sql`UPDATE shop_order_items SET quantity = 3 WHERE id = ${prvni.id}`;
      const html = await nacti(detail(ids[0]));
      // Stav je od 16. 12. 2026 výběr v záhlaví místo odznaku u nadpisu, tón nese jeho třída.
      assert.match(html, /<select name="status" class="stav-vyber badge-neutral"[^>]*>/);
      assert.match(html, /<option value="Vyřízena" selected>Vyřízena<\/option>/);
      assert.ok(html.includes(`href="${SEZNAM}?eshop=${slug}" style="color:var(--text-muted);text-decoration:none;font-size:13px;" data-zpet>`));
      assert.ok(html.indexOf('První položka') < html.indexOf('Druhá položka') && html.indexOf('Druhá položka') < html.indexOf('Třetí položka'), 'položky v pořadí podle id');
      assert.match(html, /100,00 Kč/);
      assert.match(html, /300,00 Kč/);
      assert.match(html, /1\s234,50 Kč/u);
    });
  });

  describe('v prohlížeči', () => {
    let browser; let page;
    const jsChyby = [];
    const jdi = (cesta) => page.goto(BASE + cesta, { waitUntil: 'networkidle0' });
    const url = () => page.evaluate(() => location.pathname + location.search);
    const preteka = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

    before(async () => {
      browser = await puppeteer.launch({ headless: true });
      page = await browser.newPage();
      await page.setViewport({ width: 1366, height: 900 });
      await page.setCookie({ name: 'sessionId', value: cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
      page.on('pageerror', e => jsChyby.push(e.message));
    });

    after(async () => { await browser?.close(); });

    test('klik do řádku otevře detail a Zpět vede na tutéž stránku a filtr', async () => {
      const seznam = `${adresaEshopu()}&q=${r}&page=2`;
      await jdi(seznam);
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('tbody tr td:nth-child(3)')]);
      const cesta = new URL(BASE + await url()).pathname;
      assert.ok(ids.some((id) => detail(id) === cesta), cesta);
      assert.equal(await page.$eval('a[data-zpet]', a => a.getAttribute('href')), seznam);
    });

    test('telefon 390 px: seznam ani detail nepřetékají, tlačítko skladu se vejde do karty', async () => {
      await page.setViewport({ width: 390, height: 844 });
      await jdi(adresaEshopu());
      assert.equal(await preteka(), false, 'seznam');
      const viditelne = await page.$$eval('.data-table thead th', ths => ths.filter(th => getComputedStyle(th).display !== 'none').map(th => th.innerText.trim().toLowerCase()));
      for (const sloupec of ['číslo', 'zákazník', 'celkem', 'stav']) assert.ok(viditelne.includes(sloupec), sloupec);

      await jdi(detail(ids[3]));
      assert.equal(await preteka(), false, 'detail');
      const presah = await page.$$eval('.card', karty => karty.flatMap(k => {
        const hrana = k.getBoundingClientRect().right;
        return [...k.querySelectorAll('.btn, dd, table')].filter(el => el.getBoundingClientRect().right > hrana + 0.5).map(el => el.tagName + ' ' + el.innerText.slice(0, 40));
      }));
      assert.deepEqual(presah, [], 'nic nepřetéká přes okraj karty');
      const sloupce = await page.$eval('.obj-mrizka', el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
      assert.equal(sloupce, 1, 'na telefonu jeden sloupec');
      await page.setViewport({ width: 1366, height: 900 });
      await jdi(detail(ids[3]));
      assert.equal(await page.$eval('.obj-mrizka', el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 1, 'i na počítači karty pod sebou');
    });

    test('detail v užším okně s bočním menu: nic nepřeteče přes okraj karty', async () => {
      await sql`UPDATE shop_orders SET tracking_number = 'Z1234567890' WHERE id = ${ids[3]}`;
      for (const sirka of [920, 1001, 1100]) {
        await page.setViewport({ width: sirka, height: 800 });
        await jdi(detail(ids[3]));
        const presah = await page.$$eval('.card', karty => karty.flatMap(k => {
          const hrana = k.getBoundingClientRect().right;
          return [...k.querySelectorAll('*')].filter(el => el.getBoundingClientRect().right > hrana + 0.5).map(el => el.tagName + ' ' + el.innerText.slice(0, 40));
        }));
        assert.deepEqual(presah, [], `při ${sirka} px`);
        assert.equal(await preteka(), false, `dokument při ${sirka} px`);
      }
      await page.setViewport({ width: 1366, height: 900 });
    });

    test('celý průchod bez chyby JS', () => {
      assert.deepEqual(jsChyby, []);
    });
  });
});
