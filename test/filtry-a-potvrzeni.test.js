// Filtry seznamů a potvrzovací okno v opravdovém prohlížeči (Puppeteer):
// okamžité filtrování bez tlačítka (public/js/filtry.js), zapamatovaný filtr
// po návratu na seznam (skript v hlavičce views/layouts/base.ejs) a okno
// One SEIL místo systémového confirm() (public/js/potvrzeni.js).
// Na seznamu úkolů, fixtury si test založí a uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/filtry-a-potvrzeni.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { odpovidatNaPotvrzeni } from './pomocnici/potvrzeni.js';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { sestavMenu } from '../src/menu.js';
import { uzivatel } from './pomocnici/render.js';

const SEZNAM = '/prace/ukoly';
const base = fileURLToPath(new URL('../views/layouts/base.ejs', import.meta.url));

// Bez serveru: stránka vykreslená odesláním formuláře nese data-po-odeslani,
// skript v hlavičce podle něj filtr nedoplní; metodu dodává server.js (reply.locals).
test('layout: data-po-odeslani jen u stránky po POST, skripty filtrů a okna', async () => {
  const vykresli = (metodaPozadavku) => ejs.renderFile(base, { body: '<p>obsah</p>', pageTitle: 'Test', currentPath: SEZNAM, user: uzivatel(), sestavMenu, metodaPozadavku });
  assert.match(await vykresli('POST'), /<html lang="cs" data-theme="light" data-po-odeslani>/);
  for (const m of ['GET', 'HEAD', undefined]) assert.match(await vykresli(m), /<html lang="cs" data-theme="light">/, String(m));
  const html = await vykresli('GET');
  assert.ok(html.indexOf('/static/js/potvrzeni.js') < html.indexOf('/static/js/app.js'), 'okno je hotové dřív než ostatní skripty');
  assert.ok(html.includes('<script src="/static/js/filtry.js"></script>'));
  assert.ok(html.indexOf("sessionStorage.getItem('seil-filtr:'") < html.indexOf('<link rel="stylesheet"'), 'doplnění filtru běží před styly');
});

describe('filtry seznamů a potvrzovací okno', { skip: PRESKOCIT }, () => {
  const r = 'fp' + crypto.randomBytes(3).toString('hex');
  const firma = `fp-f-${r}`;
  const ukoly = [];
  let sql, browser, page, session, userId;
  let dotazy = [];
  let odpoved = 'accept';
  const jsChyby = [];

  const pauza = (ms = 150) => new Promise(res => setTimeout(res, ms));
  const url = () => page.evaluate(() => location.pathname + location.search);
  const parametry = async () => Object.fromEntries(new URL(page.url()).searchParams);
  const pocetRadku = () => page.$$eval('table.data-table tbody tr[data-href]', r => r.length);
  // Přechod odkazem z jiné stránky, jako klik v menu: referrer je ta stránka.
  const prejdiOdkazem = (cesta) => Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle0' }),
    page.evaluate((c) => { const a = document.createElement('a'); a.href = c; document.body.append(a); a.click(); }, cesta),
  ]);
  // Filtr nahrazuje adresu sám (location.replace), někdy dvakrát za sebou: čeká se na klid.
  const pockejNaAdresu = async (podminka, ms = 5000) => {
    const konec = Date.now() + ms;
    while (Date.now() < konec) {
      try { if (podminka(new URL(page.url()))) { await page.waitForFunction(() => document.readyState === 'complete'); return; } } catch {}
      await pauza(50);
    }
    throw new Error(`adresa se nezměnila: ${page.url()}`);
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`fp-${r}@example.invalid`}, 'x', 'Filtr', 'Test', TRUE, TRUE) RETURNING id`;
    userId = u.id;
    session = await prihlas(sql, userId);
    await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${firma}, ${`Klient ${r}`}, 'Zákazník')`;
    for (let i = 0; i < 4; i++) {
      const id = `fp-${r}-${i}`;
      ukoly.push(id);
      await sql`INSERT INTO tasks (id, code, summary, status, company_id)
        VALUES (${id}, ${id}, ${`Úkol ${r} ${i < 2 ? 'modry' : 'zeleny'} ${i}`}, ${i === 3 ? 'in_progress' : 'todo'}, ${i < 3 ? firma : null})`;
    }

    browser = await puppeteer.launch({ headless: true });
    page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 900 });
    await page.setCookie({ name: 'sessionId', value: session.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
    page.on('pageerror', e => jsChyby.push(e.message));
    await odpovidatNaPotvrzeni(page, (otazka) => { dotazy.push(otazka); return odpoved; });
  });

  after(async () => {
    await browser?.close();
    if (!sql) return;
    await sql`DELETE FROM tasks WHERE id = ANY(${ukoly})`;
    await sql`DELETE FROM crm_companies WHERE id = ${firma}`;
    await sql`DELETE FROM session WHERE sid = ${session?.sid ?? ''}`;
    if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql.end();
  });

  test('filtr nemá tlačítko Filtrovat, jen v noscript', async () => {
    const html = await (await pozadavky(session.cookie).get(SEZNAM)).text();
    const filtr = /<form method="get" class="filtr-lista">[\s\S]*?<\/form>/.exec(html)[0];
    assert.match(filtr, /<noscript><button type="submit" class="btn btn-outline">Filtrovat<\/button><\/noscript>/);
    assert.equal((filtr.match(/<button/g) || []).length, 1);
  });

  test('psaní: od tří znaků hledá samo, kurzor zůstane v poli; kratší text jen Enterem', async () => {
    await page.goto(`${BASE}${SEZNAM}`, { waitUntil: 'networkidle0' });
    jsChyby.length = 0;
    await page.click('.filtr-lista input[name="q"]');
    await page.keyboard.type('fp');
    await pauza(900);
    assert.equal(await url(), SEZNAM, 'dva znaky nehledají');

    await page.keyboard.type(r.slice(2));
    await pockejNaAdresu(u => u.searchParams.get('q') === r);
    assert.equal(await pocetRadku(), 4);
    assert.deepEqual(await page.evaluate(() => [document.activeElement.name, document.activeElement.selectionStart, document.activeElement.value.length]),
      ['q', r.length, r.length], 'kurzor na konci hledaného textu');

    // Dopsané slovo (víc než tři znaky) hledá znovu a v historii mezikrok nezůstává.
    await page.keyboard.type(' modry');
    await pockejNaAdresu(u => u.searchParams.get('q') === `${r} modry`);
    assert.equal(await pocetRadku(), 2);

    // Smazání pole hledání zruší.
    await page.evaluate(() => { const q = document.querySelector('.filtr-lista input[name="q"]'); q.select(); });
    await page.keyboard.press('Backspace');
    await pockejNaAdresu(u => u.searchParams.get('q') === '');

    // Krátký text Enterem.
    await page.click('.filtr-lista input[name="q"]');
    await page.keyboard.type('fp');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.keyboard.press('Enter')]);
    assert.equal((await parametry()).q, 'fp');
    assert.deepEqual(jsChyby, []);
  });

  test('výběr v nabídce a zaškrtnutí filtrují hned', async () => {
    await page.goto(`${BASE}${SEZNAM}?q=${r}`, { waitUntil: 'networkidle0' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.select('.filtr-lista select[name="stav"]', 'in_progress')]);
    assert.deepEqual(await parametry(), { q: r, klient: '', stav: 'in_progress' });
    assert.equal(await pocetRadku(), 1);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('.filtr-lista label.toggle-label')]); // checkbox je skrytý pod přepínačem
    assert.equal((await parametry()).vse, '1');
  });

  test('zapamatovaný filtr: návrat na seznam odjinud ho doplní, Zrušit filtr ho zruší', async () => {
    await page.goto(`${BASE}${SEZNAM}?q=${r}&stav=todo`, { waitUntil: 'networkidle0' });
    await prejdiOdkazem('/prace/dnes');
    await prejdiOdkazem(SEZNAM);
    await pockejNaAdresu(u => u.searchParams.get('q') === r);
    assert.deepEqual(await parametry(), { q: r, stav: 'todo' }, 'odkaz z menu vrátí filtr');
    assert.equal(await pocetRadku(), 3);

    // Detail a „← Na úkoly“: zpět na filtrovaný seznam.
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('table.data-table tbody tr[data-href] a.radek-odkaz')]);
    assert.match(await url(), /^\/prace\/ukoly\/[0-9a-f]{32}$/);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('a[data-zpet]')]);
    await pockejNaAdresu(u => u.pathname === SEZNAM && u.searchParams.get('q') === r);
    assert.deepEqual(await parametry(), { q: r, stav: 'todo' });

    // Hláška v adrese (saved) seznam nezná: zůstane a filtr se doplní kolem ní.
    await prejdiOdkazem('/prace/dnes');
    await prejdiOdkazem(`${SEZNAM}?saved=1`);
    await pockejNaAdresu(u => u.searchParams.get('q') === r);
    assert.deepEqual(await parametry(), { q: r, stav: 'todo', saved: '1' });

    // Odkaz s částí filtru (dlaždice ?stav=todo) platí sám: hledaný text se nepřimíchá.
    await prejdiOdkazem('/prace/dnes');
    await prejdiOdkazem(`${SEZNAM}?stav=todo`);
    await pauza(400);
    assert.deepEqual(await parametry(), { stav: 'todo' });

    // Odkaz s jiným výběrem filtr nepřepíše.
    await prejdiOdkazem('/prace/dnes');
    await prejdiOdkazem(`${SEZNAM}?stav=in_progress`);
    await pauza(400);
    assert.deepEqual(await parametry(), { stav: 'in_progress' });

    // Zrušit filtr (odkaz na tutéž stránku) filtr zruší i v paměti.
    await page.goto(`${BASE}${SEZNAM}?q=${r}`, { waitUntil: 'networkidle0' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('.filtr-lista a.btn-ghost')]);
    await pauza(300);
    assert.equal(await url(), SEZNAM);
    await prejdiOdkazem('/prace/dnes');
    await prejdiOdkazem(SEZNAM);
    await pauza(300);
    assert.equal(await url(), SEZNAM, 'po zrušení se nic nedoplní');
  });

  test('adresa napsaná ručně filtr doplní, Zpět ani F5 adresu nemění', async () => {
    await page.goto(`${BASE}${SEZNAM}?q=${r}`, { waitUntil: 'networkidle0' });
    await prejdiOdkazem('/prace/dnes');
    await page.goto(`${BASE}${SEZNAM}`, { waitUntil: 'networkidle0' }); // bez referreru: doplní
    await pockejNaAdresu(u => u.searchParams.get('q') === r);
    await page.goBack({ waitUntil: 'networkidle0' });
    assert.equal(await url(), '/prace/dnes', 'nahrazená adresa nepřidala krok do historie');
    // F5 na seznamu bez filtru (po Zrušit filtr) nic nedoplní, i když paměť je.
    await page.goto(`${BASE}${SEZNAM}?q=${r}`, { waitUntil: 'networkidle0' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('.filtr-lista a.btn-ghost')]);
    await page.evaluate((q) => sessionStorage.setItem('seil-filtr:/prace/ukoly', JSON.stringify({ d: `q=${q}`, k: ['q'] })), r);
    await page.reload({ waitUntil: 'networkidle0' });
    await pauza(300);
    assert.equal(await url(), SEZNAM);
    const get = await (await pozadavky(session.cookie).get(SEZNAM)).text();
    assert.ok(!/<html[^>]*data-po-odeslani/.test(get), 'GET nemá data-po-odeslani');
  });

  test('rozepsaný formulář na stránce: změna filtru se nejdřív zeptá, Zpět vrátí výběr', async () => {
    await page.goto(`${BASE}${SEZNAM}?q=${r}`, { waitUntil: 'networkidle0' });
    await page.click('[data-modal-open="modalUkol"]');
    await pauza(300);
    await page.type('#modalUkol input[name="summary"]', 'Rozepsaný úkol');
    await page.click('#modalUkol [data-modal-close]');
    await pauza(300);
    dotazy = [];
    odpoved = 'dismiss';
    await page.select('.filtr-lista select[name="stav"]', 'in_progress');
    await pauza(600);
    assert.deepEqual(dotazy, ['Zahodit rozepsané? Změna filtru načte stránku znovu a vyplněné údaje nebo vybrané řádky se ztratí.']);
    assert.deepEqual(await parametry(), { q: r }, 'po Zpět se nefiltruje');
    assert.equal(await page.$eval('.filtr-lista select[name="stav"]', s => s.value), '', 'výběr se vrátil');

    odpoved = 'accept';
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.select('.filtr-lista select[name="stav"]', 'in_progress')]);
    assert.equal((await parametry()).stav, 'in_progress');
    assert.equal(dotazy.length, 2);
  });

  test('potvrzovací okno: nadpis a text z otázky, popisek z tlačítka, Zpět i Esc nic neodešlou', async () => {
    await page.goto(`${BASE}/prace/dnes`, { waitUntil: 'networkidle0' });
    await page.evaluate(() => {
      const f = document.createElement('form');
      f.method = 'get';
      f.action = '/prace/ukoly';
      f.setAttribute('data-potvrdit', 'Smazat zkušební záznam? Akce nejde vrátit.');
      f.innerHTML = '<input type="hidden" name="q" value="z-formulare"><button type="submit" name="tlacitko" value="smazat" class="btn btn-danger" id="zkusebni">🗑 Smazat</button>';
      document.querySelector('main').append(f);
    });
    dotazy = [];
    odpoved = 'dismiss';
    await page.click('#zkusebni');
    await pauza(400);
    assert.deepEqual(dotazy, ['Smazat zkušební záznam? Akce nejde vrátit.']);
    assert.equal(new URL(page.url()).pathname, '/prace/dnes', 'Zpět nic neodeslalo');

    odpoved = 'accept';
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#zkusebni')]);
    assert.deepEqual(await parametry(), { q: 'z-formulare', tlacitko: 'smazat' }, 'odešle se se stejným tlačítkem');
  });

  // Nová stránka bez pomocníka testu: okno se ovládá klávesnicí jako člověk.
  test('vzhled okna: nebezpečná akce červeně, otázka bez vysvětlení, Esc zruší, Enter potvrdí', async () => {
    const p2 = await browser.newPage();
    try {
      await p2.setViewport({ width: 1366, height: 900 });
      await p2.setCookie({ name: 'sessionId', value: session.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
      await p2.goto(`${BASE}/prace/dnes`, { waitUntil: 'networkidle0' });
      const stav = () => p2.evaluate(() => {
        const o = document.querySelector('dialog.potvrzeni');
        return o && {
          open: o.open,
          nadpis: o.querySelector('.potvrzeni-nadpis').textContent,
          text: o.querySelector('.potvrzeni-text').hidden ? null : o.querySelector('.potvrzeni-text').textContent,
          ano: o.querySelector('.potvrzeni-tlacitka .btn:last-child').textContent,
          trida: o.querySelector('.potvrzeni-tlacitka .btn:last-child').className,
          fokus: document.activeElement === o.querySelector('.potvrzeni-tlacitka .btn:last-child'),
        };
      });
      await p2.evaluate(() => { window.__v = window.seilPotvrdit('Objednávka se zařadí do expedice. Pokračovat?'); });
      assert.deepEqual(await stav(), { open: true, nadpis: 'Pokračovat?', text: 'Objednávka se zařadí do expedice.', ano: 'Potvrdit', trida: 'btn btn-primary', fokus: true });
      await p2.keyboard.press('Escape');
      assert.equal(await p2.evaluate(() => window.__v), false);
      assert.equal((await stav()).open, false);

      await p2.evaluate(() => { window.__v = window.seilPotvrdit('Smazat poznámku?'); });
      assert.deepEqual(await stav(), { open: true, nadpis: 'Smazat poznámku?', text: null, ano: 'Potvrdit', trida: 'btn btn-danger', fokus: true });
      await p2.keyboard.press('Enter');
      assert.equal(await p2.evaluate(() => window.__v), true);
    } finally {
      await p2.close();
    }
  });

  // Výběr s data-potvrdit-zmenu (stav objednávky v záhlaví detailu): otázka z vybrané volby,
  // Zpět vrátí výběr i ovládání vyber.js a nic neodešle, volba v okně přepíše zaškrtávátko
  // formuláře až po potvrzení. Stránka bez pomocníka testu, okno se ovládá jako člověk.
  test('výběr s potvrzením změny: otázka z volby, Zpět vrátí výběr, volba okna přepíše formulář', async () => {
    const p3 = await browser.newPage();
    const chyby = [];
    try {
      await p3.setViewport({ width: 1366, height: 900 });
      await p3.setCookie({ name: 'sessionId', value: session.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
      p3.on('pageerror', e => chyby.push(e.message));
      await p3.goto(`${BASE}/prace/dnes`, { waitUntil: 'networkidle0' });
      await p3.evaluate(() => {
        const f = document.createElement('form');
        f.method = 'get';
        f.action = '/prace/dnes';
        f.id = 'zkusebniStav';
        f.innerHTML = '<input type="checkbox" name="email" value="on" checked hidden aria-label="Poslat zákazníkovi e-mail o stornu">'
          + '<select name="stav" class="stav-vyber" aria-label="Stav" data-potvrdit-zmenu>'
          + '<option value="prijata" selected>Přijata</option>'
          + '<option value="vyridit" data-potvrdit="Vystaví se faktura." data-potvrdit-nadpis="Vyřídit objednávku #1?" data-potvrdit-ano="Vyřídit">Vyřízena</option>'
          + '<option value="storno" data-potvrdit="" data-potvrdit-nadpis="Stornovat objednávku #1?" data-potvrdit-ano="Stornovat"'
          + ' data-potvrdit-nebezpecne data-potvrdit-volba="email">Stornována</option>'
          + '<option value="vypnuta" disabled>Vypnutá</option>'
          + '</select>';
        document.querySelector('main').append(f);
      });
      await pauza(100); // vyber.js select obalí (MutationObserver)
      const stav = () => p3.evaluate(() => {
        const o = document.querySelector('dialog.potvrzeni');
        const s = document.querySelector('#zkusebniStav select');
        const volba = o?.querySelector('.potvrzeni-volba');
        return {
          open: Boolean(o?.open),
          nadpis: o?.open ? o.querySelector('.potvrzeni-nadpis').textContent : null,
          text: o?.open && !o.querySelector('.potvrzeni-text').hidden ? o.querySelector('.potvrzeni-text').textContent : null,
          ano: o?.open ? o.querySelector('.potvrzeni-tlacitka .btn:last-child').textContent : null,
          trida: o?.open ? o.querySelector('.potvrzeni-tlacitka .btn:last-child').className : null,
          volba: o?.open && volba && !volba.hidden ? [volba.textContent, volba.querySelector('input').checked] : null,
          hodnota: s.value,
          ovladani: s.closest('.vyber')?.querySelector('.vyber-text')?.textContent ?? null,
          email: document.querySelector('#zkusebniStav input[name="email"]').checked,
        };
      });
      const fokus = () => p3.evaluate(() => {
        const a = document.activeElement;
        return a?.matches?.('.potvrzeni-volba input') ? 'volba' : (a?.textContent ?? '').trim();
      });
      const zmen = (hodnota) => p3.select('#zkusebniStav select', hodnota);
      assert.equal((await stav()).ovladani, 'Přijata', 'select má ovládání vyber.js');

      // Vyřízena: nadpis, text a tlačítko z volby, bez zaškrtávátka; Zpět vrátí výběr i ovládání.
      await zmen('vyridit');
      assert.deepEqual(await stav(), {
        open: true, nadpis: 'Vyřídit objednávku #1?', text: 'Vystaví se faktura.', ano: 'Vyřídit', trida: 'btn btn-primary',
        volba: null, hodnota: 'vyridit', ovladani: 'Vyřízena', email: true,
      });
      await p3.click('dialog.potvrzeni .potvrzeni-tlacitka .btn-outline');
      await pauza(150);
      let s = await stav();
      assert.deepEqual([s.open, s.hodnota, s.ovladani], [false, 'prijata', 'Přijata'], 'Zpět vrátil výběr');
      assert.equal(new URL(p3.url()).pathname + new URL(p3.url()).search, '/prace/dnes', 'Zpět nic neodeslalo');

      // Stornována: červené tlačítko, bez vysvětlení, zaškrtávátko se stavem formuláře; Tab obíhá volbu a obě tlačítka.
      await zmen('storno');
      s = await stav();
      assert.deepEqual([s.open, s.nadpis, s.text, s.ano, s.trida, s.volba],
        [true, 'Stornovat objednávku #1?', null, 'Stornovat', 'btn btn-danger', ['Poslat zákazníkovi e-mail o stornu', true]]);
      assert.equal(await fokus(), 'Stornovat', 'fokus na potvrzení');
      await p3.keyboard.press('Tab');
      assert.equal(await fokus(), 'volba');
      await p3.keyboard.press('Tab');
      assert.equal(await fokus(), 'Zpět');
      await p3.keyboard.press('Tab');
      assert.equal(await fokus(), 'Stornovat');
      await p3.keyboard.down('Shift');
      await p3.keyboard.press('Tab');
      await p3.keyboard.up('Shift');
      assert.equal(await fokus(), 'Zpět', 'Shift+Tab zpátky');
      // Odškrtnutí v okně a Esc: formulář si zaškrtnutí nechá, výběr se vrátí.
      await p3.click('dialog.potvrzeni .potvrzeni-volba input');
      await p3.keyboard.press('Escape');
      await pauza(150);
      s = await stav();
      assert.deepEqual([s.open, s.hodnota, s.ovladani, s.email], [false, 'prijata', 'Přijata', true]);

      // Vypnutou volbu ani dnešní volbu nejde potvrdit: dnešní se neptá a nic neodešle.
      await zmen('prijata');
      await pauza(100);
      assert.equal((await stav()).open, false);

      // Znovu storno: okno ukáže stav formuláře, odškrtnutí a Stornovat odešle volbu bez e-mailu.
      await zmen('storno');
      assert.deepEqual((await stav()).volba, ['Poslat zákazníkovi e-mail o stornu', true], 'okno bere stav z formuláře, ne z minulého okna');
      await p3.click('dialog.potvrzeni .potvrzeni-volba input');
      await Promise.all([p3.waitForNavigation({ waitUntil: 'networkidle0' }), p3.click('dialog.potvrzeni .potvrzeni-tlacitka .btn:last-child')]);
      assert.deepEqual(Object.fromEntries(new URL(p3.url()).searchParams), { stav: 'storno' }, 'odešla potvrzená volba bez e-mailu');
      assert.deepEqual(chyby, []);
    } finally {
      await p3.close();
    }
  });

  // Okno se zaškrtávátkem: klik těsně vedle pole okno nezavře (okraj kolem
  // řádku má za cíl samo <dialog>), klik do pozadí ano; čtečka přečte i volbu
  // (aria-describedby). Po potvrzení je výběr vypnutý s „Ukládám…“; když
  // stránka neodejde, vrátí se po zámku sám (zámek zkrácený přes setTimeout).
  test('okno se zaškrtávátkem: klik vedle pole nezavře, popis s volbou, výběr po neodešlém odeslání zpět', async () => {
    const p4 = await browser.newPage();
    const chyby = [];
    try {
      await p4.evaluateOnNewDocument(() => {
        const puvodni = window.setTimeout;
        window.setTimeout = (fn, ms, ...args) => puvodni(fn, ms === 60000 ? 800 : ms, ...args);
      });
      await p4.setViewport({ width: 1366, height: 900 });
      await p4.setCookie({ name: 'sessionId', value: session.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
      p4.on('pageerror', e => chyby.push(e.message));
      await p4.goto(`${BASE}/prace/dnes`, { waitUntil: 'networkidle0' });
      await p4.evaluate(() => {
        const f = document.createElement('form');
        f.method = 'get';
        f.action = '/prace/dnes';
        f.id = 'zkusebniStav';
        f.innerHTML = '<input type="checkbox" name="email" value="on" checked hidden aria-label="Poslat zákazníkovi e-mail o stornu">'
          + '<select name="stav" class="stav-vyber" aria-label="Stav" data-potvrdit-zmenu>'
          + '<option value="prijata" selected>Přijata</option>'
          + '<option value="vyridit" data-potvrdit="Vystaví se faktura." data-potvrdit-nadpis="Vyřídit objednávku #1?" data-potvrdit-ano="Vyřídit">Vyřízena</option>'
          + '<option value="storno" data-potvrdit="" data-potvrdit-nadpis="Stornovat objednávku #1?" data-potvrdit-ano="Stornovat"'
          + ' data-potvrdit-nebezpecne data-potvrdit-volba="email">Stornována</option>'
          + '</select>';
        document.querySelector('main').append(f);
      });
      await pauza(100);
      const otevreno = () => p4.evaluate(() => document.querySelector('dialog.potvrzeni').open);
      const vyber = () => p4.evaluate(() => {
        const s = document.querySelector('#zkusebniStav select');
        return {
          hodnota: s.value, vypnuty: s.disabled, popisek: s.selectedOptions[0].label,
          ovladani: s.closest('.vyber')?.querySelector('.vyber-text')?.textContent ?? null,
          busy: s.form.getAttribute('aria-busy'), label: s.querySelector('option[value="storno"]').getAttribute('label'),
        };
      });
      const zmen = async (hodnota) => { await p4.select('#zkusebniStav select', hodnota); await pauza(150); };

      // Popis okna: storno bez vysvětlení jen volba, vyřízení jen text, oboje dohromady.
      await zmen('storno');
      assert.equal(await p4.evaluate(() => document.querySelector('dialog.potvrzeni').getAttribute('aria-describedby')), 'potvrzeniVolba');
      assert.equal(await p4.evaluate(() => document.getElementById('potvrzeniVolba').textContent), 'Poslat zákazníkovi e-mail o stornu');

      // Klik 12 px vlevo od zaškrtávátka a 10 px pod řádkem: okno zůstane, výběr taky.
      const body = await p4.evaluate(() => {
        const i = document.querySelector('dialog.potvrzeni .potvrzeni-volba input').getBoundingClientRect();
        const l = document.querySelector('dialog.potvrzeni .potvrzeni-volba').getBoundingClientRect();
        return [[i.left - 12, i.top + i.height / 2], [i.left + i.width / 2, l.bottom + 10]];
      });
      for (const [x, y] of body) {
        await p4.mouse.click(x, y);
        await pauza(150);
        assert.equal(await otevreno(), true, `klik na ${Math.round(x)}, ${Math.round(y)} okno nezavřel`);
      }
      assert.equal((await vyber()).hodnota, 'storno');
      // Klik do pozadí okno zavře jako Zpět.
      await p4.mouse.click(5, 5);
      await pauza(150);
      assert.equal(await otevreno(), false, 'klik vedle okna ho zavře');
      assert.equal((await vyber()).hodnota, 'prijata');

      await zmen('vyridit');
      assert.equal(await p4.evaluate(() => document.querySelector('dialog.potvrzeni').getAttribute('aria-describedby')), 'potvrzeniText');
      await p4.keyboard.press('Escape');
      await pauza(150);
      await p4.evaluate(() => { window.__v = window.seilPotvrdit('Stornovat? Faktura zůstane.', { volba: document.querySelector('#zkusebniStav input[name="email"]') }); });
      await pauza(100);
      assert.equal(await p4.evaluate(() => document.querySelector('dialog.potvrzeni').getAttribute('aria-describedby')), 'potvrzeniText potvrzeniVolba');
      await p4.keyboard.press('Escape');
      await pauza(150);

      // Telefon: klepnutí 12 px vlevo od zaškrtávátka okno taky nezavře.
      await p4.setViewport({ width: 390, height: 844 });
      await zmen('storno');
      const [mx, my] = await p4.evaluate(() => {
        const i = document.querySelector('dialog.potvrzeni .potvrzeni-volba input').getBoundingClientRect();
        return [i.left - 12, i.top + i.height / 2];
      });
      await p4.mouse.click(mx, my);
      await pauza(150);
      assert.equal(await otevreno(), true, 'na telefonu klik vedle pole okno nezavřel');
      await p4.keyboard.press('Escape');
      await pauza(150);
      await p4.setViewport({ width: 1366, height: 900 });

      // Odeslání, ze kterého nic nebude (odpověď 204, stránka zůstane): během
      // zámku vypnuto s „Ukládám…“, po zámku zpět na volbu ze serveru.
      await p4.setRequestInterception(true);
      p4.on('request', (req) => {
        if (req.isNavigationRequest() && new URL(req.url()).searchParams.has('stav')) req.respond({ status: 204, body: '' });
        else req.continue();
      });
      await zmen('storno');
      await p4.click('dialog.potvrzeni .potvrzeni-tlacitka .btn:last-child');
      await pauza(100);
      assert.deepEqual(await vyber(), { hodnota: 'storno', vypnuty: true, popisek: 'Ukládám…', ovladani: 'Ukládám…', busy: 'true', label: 'Ukládám…' });
      await p4.select('#zkusebniStav select', 'vyridit'); // změna skriptem během zámku se jen vrátí
      await pauza(100);
      assert.equal(await otevreno(), false, 'během zámku se okno neotevře');
      assert.equal((await vyber()).hodnota, 'storno');
      await pauza(1200);
      assert.deepEqual(await vyber(), { hodnota: 'prijata', vypnuty: false, popisek: 'Přijata', ovladani: 'Přijata', busy: null, label: null },
        'po zámku zapnutý, volba ze serveru, popisek storna bez „Ukládám…“');
      assert.equal(new URL(p4.url()).pathname + new URL(p4.url()).search, '/prace/dnes', 'stránka neodešla');
      // Po uvolnění se dá znovu vybrat a okno se zeptá.
      await zmen('vyridit');
      assert.equal(await otevreno(), true);
      await p4.keyboard.press('Escape');
      assert.deepEqual(chyby, []);
    } finally {
      await p4.close();
    }
  });
});
