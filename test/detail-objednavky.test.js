// Detail přijaté objednávky se záložkami (požadavek majitele 16. 12. 2026):
// Základní informace, Ekonomika (jen s právem k vydaným objednávkám zboží),
// Doklady, Poznámka; balík a výběr stavu v záhlaví, hlášky nad záložkami.
//
//  - čisté funkce src/detail-objednavky.js (záložky, adresa se záložkou);
//  - proti serveru: pruh záložek s aria-current, každá karta na své záložce,
//    hlášky na každé záložce, výběr stavu s otázkou u každé volby (texty
//    src/stav-objednavky.js), Ekonomika jen s právem, přesměrování na
//    záložku (stav, poznámka, zálohová i běžná faktura) s veřejným ID,
//    bez confirm(), bez dlouhé pomlčky a bez vnořených formulářů.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/detail-objednavky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { zkontrolujDetail } from './pomocnici/render.js';
import {
  VYCHOZI_ZALOZKA, ZALOZKY_OBJEDNAVKY, adresaObjednavky, zalozkaObjednavky, zalozkyObjednavky,
} from '../src/detail-objednavky.js';

describe('záložky a adresa detailu (src/detail-objednavky.js)', () => {
  test('pořadí a popisky, Ekonomika jen s právem', () => {
    assert.deepEqual(ZALOZKY_OBJEDNAVKY.map(([k, p]) => [k, p]),
      [['zakladni', 'Základní informace'], ['ekonomika', 'Ekonomika'], ['doklady', 'Doklady'], ['poznamka', 'Poznámka']]);
    assert.equal(VYCHOZI_ZALOZKA, 'zakladni');
    assert.deepEqual(zalozkyObjednavky().map(([k]) => k), ['zakladni', 'doklady', 'poznamka']);
    assert.deepEqual(zalozkyObjednavky({ ekonomika: true }).map(([k]) => k), ['zakladni', 'ekonomika', 'doklady', 'poznamka']);
  });

  test('neznámá, nedostupná i podvržená záložka je Základní informace', () => {
    const bez = zalozkyObjednavky();
    assert.equal(zalozkaObjednavky('doklady', bez), 'doklady');
    assert.equal(zalozkaObjednavky('ekonomika', bez), 'zakladni', 'bez práva');
    assert.equal(zalozkaObjednavky('ekonomika'), 'ekonomika', 'výchozí seznam zná všechny');
    for (const x of [undefined, null, '', '<script>', 'constructor', '__proto__', ['doklady', 'poznamka'], 'DOKLADY']) {
      assert.equal(zalozkaObjednavky(x, bez), 'zakladni', String(x));
    }
  });

  test('adresa: výchozí záložka bez tab, další parametry za ní, id zakódované', () => {
    assert.equal(adresaObjednavky('o1'), '/ucetnictvi/objednavky/o1');
    assert.equal(adresaObjednavky('o1', 'zakladni', 'saved=1'), '/ucetnictvi/objednavky/o1?saved=1');
    assert.equal(adresaObjednavky('o1', 'doklady'), '/ucetnictvi/objednavky/o1?tab=doklady');
    assert.equal(adresaObjednavky('o1', 'doklady', 'error=proforma-nezaplacena'), '/ucetnictvi/objednavky/o1?tab=doklady&error=proforma-nezaplacena');
    assert.equal(adresaObjednavky('o1', 'ekonomika', 'error=doprava-nakup', 'upravit=1'), '/ucetnictvi/objednavky/o1?tab=ekonomika&error=doprava-nakup&upravit=1');
    assert.equal(adresaObjednavky('o1', '<script>', 'balik=podano'), '/ucetnictvi/objednavky/o1?balik=podano');
    assert.equal(adresaObjednavky('a/b c', 'poznamka'), '/ucetnictvi/objednavky/a%2Fb%20c?tab=poznamka');
  });
});

describe('detail přijaté objednávky proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [], orders: [], invoices: [] };
  const u = {};
  const f = {};
  let sql;

  async function uzivatel(klic, { zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`det-${klic}-${r}@example.invalid`}, 'x', 'Detail', ${`${klic} ${r}`}, TRUE, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { id: x.id, http: pozadavky(cookie) };
  }

  async function objednavka(klic, prepis = {}) {
    const o = {
      id: `tst-det-${r}-${klic}`, order_number: `D${r}${klic}`, status: 'Přijata', payment_method: 'Platba kartou',
      email: `det-${klic}-${r}@example.invalid`, paid_at: null, ...prepis,
    };
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, first_name, last_name,
                               address, city, zip, shipping_method, total_price, paid_at)
      VALUES (${o.id}, ${f.shop}, ${o.order_number}, ${o.status}, ${o.payment_method}, ${o.email}, 'Jana', 'Detailová',
              'Lipová 1', 'Brno', '60200', 'Zásilkovna', 321, ${o.paid_at})`;
    await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price)
              VALUES (${o.id}, 'DT-1', 'Testovací příze', 2, 121), (${o.id}, 'DOPRAVA', 'Doprava', 1, 79)`;
    uklid.orders.push(o.id);
    return o;
  }

  async function zalohova(o, stav) {
    const id = crypto.randomUUID();
    await sql`INSERT INTO accounting_invoices (id, type, number, order_id, shop_id, status, total_amount, currency)
              VALUES (${id}, 'proforma', ${`ZDT${r}${o.order_number.slice(-1)}`}, ${o.id}, ${f.shop}, ${stav}, 321, 'CZK')`;
    uklid.invoices.push(id);
    return id;
  }

  const detail = (o, dotaz = '') => verejna(sql, `/ucetnictvi/objednavky/${o.id}${dotaz}`);
  const html = async (kdo, o, dotaz = '') => {
    const res = await kdo.http.get(await detail(o, dotaz));
    assert.equal(res.status, 200, `detail ${dotaz}`);
    return res.text();
  };
  /** Pruh záložek: [[popisek, odkaz, aktivní]]. */
  const zalozky = (t) => {
    const pruh = /<nav class="tabs" aria-label="Sekce objednávky">([\s\S]*?)<\/nav>/.exec(t);
    assert.ok(pruh, 'pruh záložek');
    return [...pruh[1].matchAll(/<a href="([^"]+)" class="tab( active)?"( aria-current="page")?>([^<]+)<\/a>/g)]
      .map((m) => [m[4], m[1].replaceAll('&amp;', '&'), Boolean(m[2] && m[3])]);
  };
  const aktivni = (t) => zalozky(t).filter(([, , a]) => a).map(([p]) => p);
  const karty = (t) => [...t.matchAll(/<h2 class="obj-nadpis"[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1]);
  const vyber = (t) => {
    const m = /<form method="post" action="([^"]+)" class="obj-stav" autocomplete="off" data-stav-objednavky>([\s\S]*?)<\/form>/.exec(t);
    assert.ok(m, 'výběr stavu v záhlaví');
    return { action: m[1], html: m[2] };
  };
  const volby = (formular) => [...formular.matchAll(/<option ([^>]*)>([^<]*)<\/option>/g)].map(([, atributy, popisek]) => {
    const a = Object.fromEntries([...atributy.matchAll(/([a-z-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? true]));
    return { ...a, popisek };
  });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    // E-shop bez adresy skladu (jako Dílna): do skladu nic neposílá.
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`det-${r}`}, ${`Detail ${r}`}, 'https://det.example.invalid', TRUE, 'Detail', 'noreply@det.example.invalid')
      RETURNING id`;
    f.shop = shop.id;
    uklid.shops.push(shop.id);

    u.A = await uzivatel('A');
    u.Z = await uzivatel('Z', { zakazat: ['ucetnictvi.vydane-objednavky-zbozi'] });

    f.karta = await objednavka('k', { status: 'Zaplaceno', paid_at: new Date('2026-12-16T09:00:00Z') });
    f.prevod = await objednavka('p', { payment_method: 'Bankovní převod' });
    f.zalohova = await zalohova(f.prevod, 'Nezaplacena');
    f.bezZalohy = await objednavka('b', { payment_method: 'Bankovní převod' });
    f.bezEmailu = await objednavka('e', { payment_method: 'Dobírka', email: '' });
    f.storno = await objednavka('s');
  });

  after(async () => {
    if (!sql) return;
    const orders = uklid.orders.length ? uklid.orders : [''];
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.invoices}) OR order_id = ANY(${orders})`;
    await sql`DELETE FROM shop_orders WHERE id = ANY(${orders})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('pruh záložek: pořadí, aria-current, výchozí Základní informace, karty každá na své záložce', async () => {
    const zaklad = await detail(f.karta);
    const ocekavane = (aktivniKlic) => [
      ['Základní informace', zaklad, aktivniKlic === 'zakladni'],
      ['Ekonomika', `${zaklad}?tab=ekonomika`, aktivniKlic === 'ekonomika'],
      ['Doklady', `${zaklad}?tab=doklady`, aktivniKlic === 'doklady'],
      ['Poznámka', `${zaklad}?tab=poznamka`, aktivniKlic === 'poznamka'],
    ];

    const z = await html(u.A, f.karta);
    assert.deepEqual(zalozky(z), ocekavane('zakladni'), 'odkazy záložek s veřejným ID');
    assert.deepEqual(karty(z), ['Zákazník', 'Položky objednávky', 'Platba a doprava', 'Informace']);
    assert.ok(z.indexOf('<div class="detail" data-rezim="zobrazeni">') < z.indexOf('<div class="page-header">'), 'obal režimu kolem celé stránky');
    assert.match(z, /<dl class="obj-souhrn">\s*<div><dt>Doprava<\/dt><dd>Zásilkovna<\/dd><\/div>\s*<div><dt>Platba<\/dt><dd>Platba kartou<\/dd><\/div>\s*<div class="obj-celkem"><dt>Celkem<\/dt><dd[^>]*>321,00 Kč<\/dd><\/div>/);
    assert.match(z, /data-stav-platby>\s*Platba kartou\s*<span class="obj-pod">Zaplaceno 16\. 12\. 2026 10:00:00<\/span>/);
    assert.match(z, /data-sklad-stav="k_objednani"/, 'řádek Sklad na Základních informacích');
    assert.ok(!z.includes('id="ekonomika"') && !z.includes('name="notes"') && !z.includes('Stáhnout PDF'));
    assert.ok(!z.includes('Štítek PDF'), 'štítek jen ikonou v záhlaví');

    const d = await html(u.A, f.karta, '?tab=doklady');
    assert.deepEqual(zalozky(d), ocekavane('doklady'));
    assert.deepEqual(karty(d), ['Faktura']);
    assert.ok(d.includes('Faktura se vystaví automaticky po přepnutí stavu objednávky na Vyřízena (vpravo nahoře).'));

    const p = await html(u.A, f.karta, '?tab=poznamka');
    assert.deepEqual(zalozky(p), ocekavane('poznamka'));
    assert.deepEqual(karty(p), ['Interní poznámka']);
    assert.ok(p.includes(`action="${zaklad}/poznamka"`) && p.includes('name="notes"'));

    const e = await html(u.A, f.karta, '?tab=ekonomika');
    assert.deepEqual(zalozky(e), ocekavane('ekonomika'));
    assert.deepEqual(karty(e), []);
    assert.ok(e.includes('id="ekonomika"'), 'karty ekonomiky');

    for (const [tab, t] of [['zakladni', z], ['doklady', d], ['poznamka', p], ['ekonomika', e]]) {
      zkontrolujDetail(t, { formular: tab === 'ekonomika' ? 'formEkonomika' : undefined });
      assert.doesNotMatch(t, /\bconfirm\(/, `${tab}: žádný systémový confirm()`);
      assert.doesNotMatch(t, /\u2014/, `${tab}: žádná dlouhá pomlčka`);
      assert.ok(t.includes(`<input type="hidden" name="tab" value="${tab}">`), `${tab}: výběr stavu vrátí na záložku`);
    }
  });

  test('Doklady: zálohová faktura a připomínka platby, Základní informace jen stav platby', async () => {
    const d = await html(u.A, f.prevod, '?tab=doklady');
    assert.ok(d.includes(`/ucetnictvi/vydane-faktury/${f.zalohova}`) || d.includes('/ucetnictvi/vydane-faktury/'), 'odkaz na zálohovou');
    assert.ok(d.includes('📄 Stáhnout zálohovou fakturu'));
    assert.ok(d.includes('Po přijetí platby (párování s bankovní transakcí) bude možné objednávku vyřídit a vystavit běžnou fakturu.'));
    const z = await html(u.A, f.prevod);
    assert.match(z, /data-stav-platby>\s*Bankovní převod\s*<span class="obj-pod">Čeká na platbu zálohové faktury<\/span>\s*<span class="obj-pod">Zálohová faktura <a href="[^"]+"[^>]*>ZDT/);
    assert.ok(!z.includes('Stáhnout zálohovou fakturu'), 'karta Faktura jen na Dokladech');
    const b = await html(u.A, f.bezZalohy, '?tab=doklady');
    assert.ok(b.includes(`action="${await detail(f.bezZalohy)}/generovat-zalohovou-fakturu"`));
    const dob = await html(u.A, f.bezEmailu);
    assert.match(dob, /data-stav-platby>\s*Dobírka\s*<span class="obj-pod">Zákazník platí při převzetí zásilky\.<\/span>/);
  });

  test('hlášky nad pruhem záložek na každé záložce', async () => {
    for (const tab of ['', 'ekonomika', 'doklady', 'poznamka']) {
      const pred = tab ? `?tab=${tab}&` : '?';
      for (const [dotaz, text] of [
        ['saved=1', '<div class="hlaska hlaska-ok" role="status" data-hlaska>✓ Uloženo</div>'],
        ['error=proforma-nezaplacena', 'Nejprve musí být uhrazena zálohová faktura.'],
        ['error=sklad-email', 'E-shop nemá vyplněnou adresu skladu'],
        ['error=sklad-nelze', 'Objednávku nejde odeslat do skladu'],
        ['error=expedice-bezi', 'Expedice do skladu právě běží'],
      ]) {
        const t = await html(u.A, f.prevod, `${pred}${dotaz}`);
        const kde = t.indexOf(text);
        assert.ok(kde > 0, `${tab || 'zakladni'} ${dotaz}`);
        assert.ok(kde < t.indexOf('<nav class="tabs"'), `${tab || 'zakladni'} ${dotaz}: nad záložkami`);
        assert.ok(kde > t.indexOf('<div class="page-header">'), 'pod záhlavím');
      }
    }
  });

  test('záhlaví: ikona balíku a výběr stavu, otázka u každé volby, e-mail o stornu jako volba okna', async () => {
    const zaklad = await detail(f.karta);
    const t = await html(u.A, f.karta);
    assert.doesNotMatch(t, /<h1[^>]*>Objednávka #[^<]+<\/h1>\s*<span class="badge badge-/, 'stav už není odznak u nadpisu');
    assert.ok(!t.includes('>Stav objednávky<') && !t.includes('Uložit stav') && !t.includes('Nový stav'), 'karta Stav objednávky zmizela');
    assert.match(t, /<div class="page-header-akce">\s*<div class="obj-balik" data-balik="nelze">[\s\S]*?<\/div>\s*<form method="post" action="[^"]+\/stav" class="obj-stav"/, 'balík a pak stav');

    const v = vyber(t);
    assert.equal(v.action, `${zaklad}/stav`);
    assert.ok(v.html.includes('<input type="checkbox" name="send_email" value="on" checked hidden aria-label="Poslat zákazníkovi e-mail o stornu">'));
    assert.match(v.html, /<select name="status" class="stav-vyber badge-[a-z]+" aria-label="Stav objednávky" data-potvrdit-zmenu>/);
    assert.match(v.html, /<noscript><button type="submit" class="btn btn-outline">Změnit stav<\/button><\/noscript>/);
    const cislo = f.karta.order_number;
    assert.deepEqual(volby(v.html), [
      { value: 'Zaplaceno', selected: true, disabled: true, popisek: 'Zaplaceno' },
      {
        value: 'Přijata', 'data-potvrdit': 'Zákazníkovi se nic nepošle. Platba kartou se pak pro expedici ani podání balíku nepočítá jako zaplacená.',
        'data-potvrdit-nadpis': `Přepnout objednávku #${cislo} na Přijata?`, 'data-potvrdit-ano': 'Přepnout', popisek: 'Přijata',
      },
      {
        value: 'Vyřízena', 'data-potvrdit': 'Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.',
        'data-potvrdit-nadpis': `Vyřídit objednávku #${cislo}?`, 'data-potvrdit-ano': 'Vyřídit', popisek: 'Vyřízena',
      },
      {
        value: 'Stornována', 'data-potvrdit': '', 'data-potvrdit-nadpis': `Stornovat objednávku #${cislo}?`, 'data-potvrdit-ano': 'Stornovat',
        'data-potvrdit-nebezpecne': true, 'data-potvrdit-volba': 'send_email', popisek: 'Stornována',
      },
    ]);

    // Nezaplacený převod: Vyřízena vypnutá s důvodem.
    const prevod = volby(vyber(await html(u.A, f.prevod)).html);
    assert.deepEqual(prevod.find((x) => x.value === 'Vyřízena'), { value: 'Vyřízena', disabled: true, popisek: 'Vyřízena (čeká na platbu)' });
    assert.deepEqual(prevod.find((x) => x.value === 'Přijata'), { value: 'Přijata', selected: true, popisek: 'Přijata' });

    // Bez e-mailu: okno storna nemá zaškrtávátko, formulář skryté pole taky ne.
    const bez = vyber(await html(u.A, f.bezEmailu));
    assert.ok(!bez.html.includes('name="send_email"'));
    const storno = volby(bez.html).find((x) => x.value === 'Stornována');
    assert.equal(storno['data-potvrdit'], 'Objednávka nemá e-mail, zákazníkovi se nic nepošle.');
    assert.equal(storno['data-potvrdit-volba'], undefined);
    assert.equal(volby(bez.html).find((x) => x.value === 'Vyřízena')['data-potvrdit'],
      'Vystaví se faktura. Objednávka nemá e-mail, zákazníkovi se nic nepošle. Faktura bude nezaplacená, zákazník platí při převzetí.');
  });

  test('Ekonomika jen s právem: bez něj záložka chybí, ?tab=ekonomika ukáže Základní informace, POST 403', async () => {
    const t = await html(u.Z, f.karta, '?tab=ekonomika');
    assert.deepEqual(zalozky(t).map(([p]) => p), ['Základní informace', 'Doklady', 'Poznámka']);
    assert.deepEqual(aktivni(t), ['Základní informace']);
    assert.ok(!t.includes('id="ekonomika"') && !t.includes('formEkonomika'));
    assert.ok(t.includes('<input type="hidden" name="tab" value="zakladni">'));
    assert.match(t, /data-rezim="zobrazeni"/);
    assert.ok(!(await html(u.Z, f.karta, '?tab=ekonomika&upravit=1')).includes('data-rezim="upravy"'), 'bez práva ani režim úprav');
    assert.equal((await u.Z.http.post(`/ucetnictvi/objednavky/${f.karta.id}/ekonomika`, { doprava_nakup: '50' })).status, 403);
    assert.deepEqual(aktivni(await html(u.A, f.karta, '?tab=constructor')), ['Základní informace'], 'neznámá záložka');
    assert.match(await html(u.A, f.karta, '?tab=ekonomika&upravit=1'), /<div class="detail" data-rezim="upravy">/, 'úpravy jen na Ekonomice');
    assert.match(await html(u.A, f.karta, '?tab=doklady&upravit=1'), /<div class="detail" data-rezim="zobrazeni">/);
  });

  test('přesměrování drží záložku: stav, poznámka, zálohová i běžná faktura, s veřejným ID', async () => {
    const kam = (o, dotaz = '') => detail(o, dotaz);

    let res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Stornována', tab: 'poznamka' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await kam(f.storno, '?tab=poznamka'));
    assert.equal((await sql`SELECT status FROM shop_orders WHERE id = ${f.storno.id}`)[0].status, 'Stornována');
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Přijata', tab: 'zakladni' });
    assert.equal(res.headers.get('location'), await kam(f.storno), 'výchozí záložka do adresy nejde');
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Přijata', tab: '<script>' });
    assert.equal(res.headers.get('location'), await kam(f.storno));
    res = await u.Z.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Přijata', tab: 'ekonomika' });
    assert.equal(res.headers.get('location'), await kam(f.storno), 'bez práva se na Ekonomiku nevrací');
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/stav`, { status: 'Přijata', tab: 'ekonomika' });
    assert.equal(res.headers.get('location'), await kam(f.storno, '?tab=ekonomika'));

    // Nezaplacený převod: vyřízení odmítne, zpět na záložku s chybou.
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.prevod.id}/stav`, { status: 'Vyřízena', tab: 'doklady' });
    assert.equal(res.headers.get('location'), await kam(f.prevod, '?tab=doklady&error=proforma-nezaplacena'));
    assert.equal((await sql`SELECT status FROM shop_orders WHERE id = ${f.prevod.id}`)[0].status, 'Přijata');
    const chyba = await u.A.http.get(res.headers.get('location'));
    assert.ok((await chyba.text()).includes('Nejprve musí být uhrazena zálohová faktura.'));

    // Poznámka: na záložku Poznámka s hláškou.
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.storno.id}/poznamka`, { notes: `poznámka ${r}` });
    assert.equal(res.headers.get('location'), await kam(f.storno, '?tab=poznamka&saved=1'));
    const poznamka = await (await u.A.http.get(res.headers.get('location'))).text();
    assert.ok(poznamka.includes('data-hlaska>✓ Uloženo') && poznamka.includes(`>poznámka ${r}</textarea>`));
    assert.deepEqual(aktivni(poznamka), ['Poznámka']);

    // Zálohová faktura (už existuje, nic nevznikne) a běžná faktura bez zaplacené zálohové: na Doklady.
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.prevod.id}/generovat-zalohovou-fakturu`);
    assert.equal(res.headers.get('location'), await kam(f.prevod, '?tab=doklady'));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM accounting_invoices WHERE order_id = ${f.prevod.id} AND type = 'proforma'`)[0].n, 1);
    res = await u.A.http.post(`/ucetnictvi/objednavky/${f.bezZalohy.id}/generovat-fakturu`);
    assert.equal(res.headers.get('location'), await kam(f.bezZalohy, '?tab=doklady&error=proforma-nezaplacena'));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM accounting_invoices WHERE order_id = ${f.bezZalohy.id}`)[0].n, 0);

    // Veřejná adresa v POST projde stejně.
    const verejny = await kam(f.storno);
    res = await u.A.http.post(`${verejny}/stav`, { status: 'Přijata', tab: 'doklady' });
    assert.equal(res.headers.get('location'), `${verejny}?tab=doklady`);
  });
});
