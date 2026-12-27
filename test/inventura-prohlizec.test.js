// Inventura v prohlížeči (public/js/inventura.js): průběžné ukládání, filtr
// hned po zapsání bez otázky na rozepsané, přilepená lišta a hlavička tabulky,
// výpadek spojení a zaúčtování všeho uloženého i mimo filtr.
//
//   DATABASE_URL=… TEST_BASE_URL=… SESSION_SECRET=… node --test test/inventura-prohlizec.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { PRESKOCIT, BASE, lokalniDatabaze, serverBezi, prihlas } from './pomocnici/server.js';

describe('Inventura v prohlížeči', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex').toUpperCase();
  const chyby = [];
  let sql; let browser; let page; let user; let sid; let karty; let shop;

  const adresa = (q = '') => `${BASE}/obchod/sklad/inventura?eshop=${shop}${q}`;
  const pole = (i) => `tr[data-karta="${karty[i].id}"] [data-napocitano]`;
  const ulozeno = async (i) => (await sql`SELECT napocitano FROM sklad_inventura_rozpracovana WHERE sklad_polozka_id = ${karty[i].id}`)[0]?.napocitano;
  const cekejUlozeno = (i) => page.waitForFunction((s) => document.querySelector(s)?.closest('tr').querySelector('[data-radek-stav]').textContent === 'Uloženo ✓', { timeout: 5000 }, pole(i));
  const napis = async (i, text) => { await page.click(pole(i)); await page.keyboard.type(text); };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [user] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active) VALUES (${`inv-${r}@example.invalid`}, 'x', 'Inv', ${r}, TRUE, TRUE) RETURNING id`;
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${user.id}, 'obchod.sklad', TRUE)`;
    shop = (await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`inv-${r.toLowerCase()}`}, ${`Inventura ${r}`}, 'https://inv.example.invalid', TRUE) RETURNING id`)[0].id;
    await sql`INSERT INTO shop_sklad (shop_id, rezim) VALUES (${shop}, 'vypnuto')`;
    karty = await sql`INSERT INTO sklad_polozky (kod, nazev) SELECT ${`INV${r}-`} || lpad(i::text, 3, '0'), 'Vlna ' || lpad(i::text, 3, '0') || ' ' || ${r} FROM generate_series(1, 120) i RETURNING id, kod`;
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) SELECT ${shop}, kod, id FROM sklad_polozky WHERE id = ANY(${karty.map((k) => k.id)})`;
    const p = await prihlas(sql, user.id);
    sid = p.sid;
    browser = await puppeteer.launch({ headless: true });
    page = await browser.newPage();
    page.on('pageerror', (e) => chyby.push(e.message));
    await page.setViewport({ width: 1366, height: 800 });
    await page.setCookie({ name: 'sessionId', value: p.cookie.split('=')[1], domain: new URL(BASE).hostname, path: '/' });
  });

  after(async () => {
    await browser?.close();
    if (!sql) return;
    try {
      const ids = (karty ?? []).map((k) => k.id);
      await sql`DELETE FROM sklad_vazby WHERE sklad_polozka_id = ANY(${ids})`;
      const doklady = (await sql`SELECT DISTINCT doklad_id FROM sklad_inventury_radky WHERE sklad_polozka_id = ANY(${ids})`).map((x) => x.doklad_id);
      await sql`DELETE FROM sklad_inventury_radky WHERE sklad_polozka_id = ANY(${ids})`;
      await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${ids})`;
      await sql`DELETE FROM sklad_doklady WHERE id = ANY(${doklady})`;
      await sql`DELETE FROM sklad_polozky WHERE id = ANY(${ids})`;
      await sql`DELETE FROM session WHERE sid = ${sid ?? ''}`;
      await sql`DELETE FROM shop_sklad WHERE shop_id = ${shop ?? 0}`;
      await sql`DELETE FROM shops WHERE id = ${shop ?? 0}`;
      await sql`DELETE FROM users WHERE id = ${user?.id ?? 0}`;
    } finally {
      await sql.end();
    }
  });

  test('počet se uloží sám, Enter přejde na další pole, stránka si ho pamatuje', async () => {
    await page.goto(adresa(), { waitUntil: 'load' });
    await napis(0, '4');
    await page.keyboard.press('Enter');
    assert.ok(await page.$eval(pole(1), (el) => el === document.activeElement), 'kurzor je v dalším poli');
    await page.keyboard.type('7');
    await cekejUlozeno(0); await cekejUlozeno(1);
    assert.deepEqual([await ulozeno(0), await ulozeno(1)], [4, 7]);
    assert.equal(await page.$eval('[data-hotovo]', (el) => el.textContent), '2');
    await page.reload({ waitUntil: 'load' });
    assert.equal(await page.$eval(pole(1), (el) => el.value), '7');
  });

  test('filtr hned po zapsání: počet se uloží a na nic se neptá', async () => {
    await napis(2, '5');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load' }),
      page.$eval('select[name="stav"]', (el) => { el.value = 'zbyva'; el.dispatchEvent(new Event('change', { bubbles: true })); }),
    ]);
    assert.equal(await ulozeno(2), 5);
    assert.equal(await page.$(pole(2)), null, 'napočítaná karta v Zbývá není');
    assert.ok(await page.$(pole(3)));
  });

  test('lišta s filtrem i hlavička tabulky zůstanou při posunutí nahoře', async () => {
    for (const sirka of [1366, 390]) {
      await page.setViewport({ width: sirka, height: 800 });
      await page.goto(adresa(), { waitUntil: 'load' });
      await page.evaluate(() => window.scrollTo(0, 3000));
      await new Promise((x) => setTimeout(x, 200));
      const m = await page.evaluate(() => {
        const b = (s) => document.querySelector(s).getBoundingClientRect();
        return { topbar: b('.topbar').bottom, lista: b('[data-inventura-lista]').top, listaDole: b('[data-inventura-lista]').bottom, hlava: b('.inventura-tabulka thead th').top, sirka: document.documentElement.scrollWidth, y: window.scrollY };
      });
      assert.ok(m.y > 1000, 'stránka se posunula');
      assert.ok(Math.abs(m.lista - m.topbar) < 2, `${sirka}: lišta pod horní lištou ${JSON.stringify(m)}`);
      assert.ok(Math.abs(m.hlava - m.listaDole) < 2, `${sirka}: hlavička pod lištou ${JSON.stringify(m)}`);
      assert.ok(m.sirka <= sirka, `${sirka}: stránka nepřetéká (${m.sirka})`);
    }
    await page.setViewport({ width: 1366, height: 800 });
  });

  test('výpadek spojení: řádek zůstane označený a po návratu se uloží', async () => {
    await page.goto(adresa(), { waitUntil: 'load' });
    await page.setOfflineMode(true);
    await napis(3, '9');
    await page.waitForFunction(() => /Neuloženo: 1/.test(document.querySelector('[data-ukladani]').textContent), { timeout: 5000 });
    assert.equal(await ulozeno(3), undefined);
    await page.setOfflineMode(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await cekejUlozeno(3);
    assert.equal(await ulozeno(3), 9);
  });

  test('zaúčtování doukládá poslední počet a bere i karty mimo filtr', async () => {
    await page.goto(adresa(`&q=${karty[4].kod}`), { waitUntil: 'load' });
    await napis(4, '3');
    await page.click('[data-inventura-lista] [data-zauctovat]');
    await page.waitForSelector('dialog.potvrzeni[open]', { timeout: 5000 });
    assert.match(await page.$eval('#potvrzeniText', (el) => el.textContent), /\(5\)/);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load' }),
      page.click('dialog.potvrzeni .btn-primary, dialog.potvrzeni .btn-danger'),
    ]);
    assert.match(page.url(), /saved=inventura/);
    const stav = await sql`SELECT sklad_polozka_id AS id, SUM(mnozstvi)::int AS n FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${karty.map((k) => k.id)}) GROUP BY 1 ORDER BY 1`;
    assert.deepEqual(stav.map((x) => x.n), [4, 7, 5, 9, 3]);
    assert.deepEqual(chyby, [], 'bez chyb ve skriptech');
  });
});
