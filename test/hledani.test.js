// Globální hledání (src/hledani.js, GET /hledat).
//
// Část A jde bez serveru i databáze: escapování, normalizace, práva skupin
// a falešný `sql`, který jen počítá dotazy. Část B jede proti běžícímu
// serveru a lokální testovací databázi (vzor test/eshop-nastaveni.test.js)
// a bez DATABASE_URL se přeskočí.
//
//   node --test test/hledani.test.js
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/hledani.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { ACCESS_KEYS } from '../src/access.js';
import { SKUPINY, escapujLike, normalizujDotaz, hledej, hledejStranky } from '../src/hledani.js';
import { verejna, verejne } from './pomocnici/verejne.js';

// ── A) bez serveru ──────────────────────────────────────────

test('escapujLike zneškodní zástupné znaky LIKE', () => {
  assert.equal(escapujLike('50%_x\\'), '50\\%\\_x\\\\');
  assert.equal(escapujLike('bez'), 'bez');
});

test('normalizujDotaz bere jen řetězec, bez NUL a nadbytečných mezer', () => {
  assert.equal(normalizujDotaz(['a', 'b']), '');
  assert.equal(normalizujDotaz(undefined), '');
  assert.equal(normalizujDotaz('  ab\0c   d  '), 'abc d');
  assert.equal(normalizujDotaz('x'.repeat(200)).length, 100);
});

test('každá skupina má právo z katalogu matice', () => {
  for (const s of SKUPINY) assert.ok(ACCESS_KEYS.includes(s.pravo), `${s.klic}: ${s.pravo}`);
});

// Klíč bez skupiny by prošel bez varování a doklady nové agendy by hledání
// nenašlo. Klíče bez seznamu (přehled, banka, upomínky) skupinu mít nemusí.
test('nové seznamy dokladů mají skupinu hledání pod svým klíčem', () => {
  const nove = [
    ['ucetnictvi.vydane-nabidky', 'vydane-nabidky', 'Vydané nabídky'],
    ['ucetnictvi.vydane-poptavky', 'vydane-poptavky', 'Vydané poptávky'],
    ['ucetnictvi.prijate-nabidky', 'prijate-nabidky', 'Přijaté nabídky'],
  ];
  for (const [pravo, klic, nazev] of nove) {
    assert.ok(ACCESS_KEYS.includes(pravo), `${pravo} je v katalogu`);
    const skupina = SKUPINY.find((s) => s.pravo === pravo);
    assert.ok(skupina, `${pravo} nemá skupinu v src/hledani.js`);
    assert.equal(skupina.klic, klic);
    assert.equal(skupina.nazev, nazev);
  }
});

function falesnySql() {
  const zachyceno = [];
  const sql = (strings) => { zachyceno.push(strings.join('?')); return Promise.resolve([]); };
  return { sql, zachyceno };
}

test('krátký dotaz nejde do databáze', async () => {
  const { sql, zachyceno } = falesnySql();
  assert.deepEqual(await hledej(sql, { is_admin: true, access: {} }, 'a'), []);
  assert.deepEqual(await hledej(sql, { is_admin: true, access: {} }, ['ab', 'cd']), []);
  assert.equal(zachyceno.length, 0);
});

test('skupiny se ptají jen tam, kam uživatel smí', async () => {
  const { sql, zachyceno } = falesnySql();
  await hledej(sql, { is_admin: false, access: { 'crm.firmy': false } }, 'ab');
  const vse = zachyceno.join('\n');
  assert.ok(!vse.includes('FROM crm_companies'), 'firmy bez práva se nedotazují');
  assert.ok(!vse.includes('FROM users'), 'tým je jen pro správce');
  assert.ok(vse.includes('FROM crm_contacts'), 'kontakty jsou povolené');

  const spravce = falesnySql();
  await hledej(spravce.sql, { is_admin: true, access: {} }, 'ab');
  // Dotaz skupiny má LIMIT; vnořené části (rozsah poptávek, poslední
  // zálohovka objednávky) se nepočítají.
  assert.equal(spravce.zachyceno.filter((s) => /^\s*SELECT\b[^]*LIMIT/.test(s)).length, SKUPINY.length, 'správce se ptá všech skupin');
});

test('Všechny v seznamu: samé zálohové faktury vedou na Zálohové faktury, jinak na Vydané', () => {
  const faktury = SKUPINY.find((s) => s.klic === 'vydane-faktury');
  const q = 'ZF 26/č&x=1';
  const k = encodeURIComponent(q);
  assert.equal(faktury.odkazSeznam(q, [{ type: 'proforma' }, { type: 'proforma' }]), `/ucetnictvi/zalohove-faktury?q=${k}`);
  assert.equal(faktury.odkazSeznam(q, [{ type: 'proforma' }, { type: 'issued' }]), `/ucetnictvi/vydane-faktury?q=${k}`);
  // Bez řádků (prázdná stránka hledání nabízí oblasti) vede na Vydané.
  assert.equal(faktury.odkazSeznam(q, []), `/ucetnictvi/vydane-faktury?q=${k}`);
  assert.equal(faktury.odkazSeznam(q), `/ucetnictvi/vydane-faktury?q=${k}`);
});

test('stránky menu se hledají bez diakritiky a podle práv', () => {
  const polozky = hledejStranky({ is_admin: true, access: {} }, 'ucetnictvi');
  assert.ok(polozky.some((p) => p.url === '/ucetnictvi/prehled'), 'Finanční přehled pod Účetnictvím');
  assert.ok(polozky.every((p) => p.popis === 'Účetnictví'));
  const bez = hledejStranky({ is_admin: false, access: { 'ucetnictvi.prehled': false } }, 'financni prehled');
  assert.equal(bez.length, 0, 'zakázaná stránka se nenabízí');
});

test('poptávky: skupina výsledků i stránka se jmenují Přijaté poptávky', () => {
  assert.equal(SKUPINY.find((s) => s.klic === 'poptavky').nazev, 'Přijaté poptávky');
  // Stránku najde i dosavadní název, ukáže ale popisek z katalogu. Vydané
  // poptávky (nákup, migrace 068) jsou druhá stránka téhož slova.
  const stranky = hledejStranky({ is_admin: true, access: {} }, 'poptavky');
  assert.deepEqual(stranky.map((p) => [p.titulek, p.popis, p.url]), [
    ['Přijaté poptávky', 'Účetnictví', '/ucetnictvi/poptavky'],
    ['Vydané poptávky', 'Účetnictví', '/ucetnictvi/vydane-poptavky'],
  ]);
});

// ── B) proti serveru a lokální databázi ─────────────────────

const BASE   = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const SECRET = process.env.SESSION_SECRET || 'one-seil-space-secret-change-in-production-32chars';
const r = crypto.randomBytes(4).toString('hex');
const T = `hledtest${r}`;

function lokalniDatabaze() {
  const url = process.env.DATABASE_URL || '';
  const host = url ? new URL(url).hostname : '';
  if (!['127.0.0.1', 'localhost'].includes(host) && process.env.TEST_DB_ALLOW_REMOTE !== '1') {
    throw new Error(`Test zakládá firmy a objednávky – DATABASE_URL musí mířit na 127.0.0.1/localhost, ne na "${host}"`);
  }
  return url;
}

describe('hledání proti serveru', { skip: !process.env.DATABASE_URL && 'bez DATABASE_URL se integrační část přeskakuje' }, () => {
  let sql;
  const uklid = { users: [], sids: [], shops: [] };
  const ctx = {};

  async function prihlas(userId) {
    const sid = 'test' + crypto.randomBytes(12).toString('hex');
    const sig = crypto.createHmac('sha256', SECRET).update(sid).digest('base64').replace(/=/g, '');
    uklid.sids.push(sid);
    await sql`
      INSERT INTO session (sid, sess, expire) VALUES (${sid},
        ${{ cookie: { originalMaxAge: 28800000, httpOnly: true, path: '/', sameSite: 'lax', secure: false }, userId }},
        ${new Date(Date.now() + 3600_000)})
    `;
    return `sessionId=${sid}.${sig}`;
  }
  const get = (p, cookie = ctx.cookie) => fetch(BASE + p, { headers: cookie ? { cookie } : {}, redirect: 'manual' });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    const health = await fetch(BASE + '/health').catch(() => null);
    assert.ok(health?.ok, `server neběží na ${BASE}`);

    const [admin] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`hled-admin-${r}@example.invalid`}, 'x', 'Test', 'Správce', TRUE) RETURNING id`;
    const [bezny] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`hled-bezny-${r}@example.invalid`}, 'x', 'Test', 'Běžný', FALSE) RETURNING id`;
    uklid.users.push(admin.id, bezny.id);
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${bezny.id}, 'crm.firmy', FALSE)`;
    ctx.cookie = await prihlas(admin.id);
    ctx.beznyCookie = await prihlas(bezny.id);

    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-hled-${r}`}, ${`Hledací e-shop ${r}`}, 'https://example.invalid', TRUE, 'Test', 'noreply@example.invalid')
      RETURNING id, slug`;
    uklid.shops.push(shop.id);
    ctx.shop = shop;
    ctx.firma = `test_hled_f_${r}`; ctx.kontakt = `test_hled_k_${r}`; ctx.objednavka = `test_hled_o_${r}`;
    ctx.zalohova = `test_hled_z_${r}`;
    await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${ctx.firma}, ${`Firma ${T}`}, 'Zákazník')`;
    await sql`INSERT INTO crm_contacts (id, first_name, last_name, email, company_id)
              VALUES (${ctx.kontakt}, 'Kontakt', ${T}, ${`k-${r}@example.invalid`}, ${ctx.firma})`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, email, first_name, last_name, total_price)
              VALUES (${ctx.objednavka}, ${shop.id}, ${T}, 'Přijata', ${`o-${r}@example.invalid`}, 'Objednávka', 'Test', 100)`;
    // Jediná faktura s T je zálohová: Všechny v seznamu má vést na Zálohové faktury.
    await sql`INSERT INTO accounting_invoices (id, type, number, client_name, status, issue_date, amount, vat_amount, total_amount)
              VALUES (${ctx.zalohova}, 'proforma', ${`ZF-${T}`}, 'Klient hledání', 'Zaplacena', '2026-01-15', 100, 21, 121)`;
    // Šest objednávek celkem – našeptávač má limit 5 na skupinu, stránka 10.
    for (let i = 1; i <= 5; i++) {
      await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, email, first_name, last_name, total_price)
                VALUES (${`${ctx.objednavka}-${i}`}, ${shop.id}, ${`${T}-${i}`}, 'Přijata', ${`o-${r}@example.invalid`}, 'Objednávka', 'Test', 100)`;
    }
    // Odkazy na detail mají veřejné ID (src/verejne-adresy.js), první je ctx.objednavka.
    ctx.adresyObjednavek = await verejne(sql, [ctx.objednavka, ...[1, 2, 3, 4, 5].map((i) => `${ctx.objednavka}-${i}`)].map((id) => `/ucetnictvi/objednavky/${id}`));
    ctx.adresaObjednavky = ctx.adresyObjednavek[0];
    ctx.adresaZalohove = await verejna(sql, `/ucetnictvi/vydane-faktury/${ctx.zalohova}`);
    // Firma a kontakt v CRM také (stará adresa se hlídá v negativních kontrolách).
    ctx.staraFirmy = `/crm/firmy/${ctx.firma}`;
    ctx.adresaFirmy = await verejna(sql, ctx.staraFirmy);
    ctx.adresaKontaktu = await verejna(sql, `/crm/kontakty/${ctx.kontakt}`);
    assert.notEqual(ctx.adresaFirmy, ctx.staraFirmy, 'firma má veřejné ID');
  });
  // Odkaz na firmu není ani pod veřejnou, ani pod starou adresou.
  const bezFirmy = (html) => !html.includes(ctx.adresaFirmy) && !html.includes(ctx.staraFirmy);
  const vyskytu = (text, hledane) => text.split(hledane).length - 1;

  after(async () => {
    if (!sql) return;
    if (uklid.shops.length) await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM accounting_invoices WHERE id = ${ctx.zalohova ?? ''}`;
    await sql`DELETE FROM crm_contacts WHERE id = ${ctx.kontakt ?? ''}`;
    await sql`DELETE FROM crm_companies WHERE id = ${ctx.firma ?? ''}`;
    if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    if (uklid.sids.length)  await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('objednávka převodem: stav a barva jako v přehledu', async () => {
    const zalohova = `hz-${ctx.objednavka}`;
    const [{ payment_method: puvodni }] = await sql`SELECT payment_method FROM shop_orders WHERE id = ${ctx.objednavka}`;
    const odznak = async () => {
      const html = await (await get(`/hledat?q=${encodeURIComponent(T)}`)).text();
      return /badge (badge-\S+)">(Čeká na platbu|Zaplaceno)</.exec(html)?.slice(1).join(' ');
    };
    try {
      await sql`UPDATE shop_orders SET payment_method = 'Bankovní převod' WHERE id = ${ctx.objednavka}`;
      assert.equal(await odznak(), 'badge-varovani Čeká na platbu');
      await sql`INSERT INTO accounting_invoices (id, type, number, status, total_amount, order_id) VALUES (${zalohova}, 'proforma', ${zalohova}, 'Zaplacena', 100, ${ctx.objednavka})`;
      assert.equal(await odznak(), 'badge-ok Zaplaceno');
    } finally {
      await sql`DELETE FROM accounting_invoices WHERE id = ${zalohova}`;
      await sql`UPDATE shop_orders SET payment_method = ${puvodni} WHERE id = ${ctx.objednavka}`;
    }
  });

  test('správce najde firmu, kontakt i objednávku a odkaz do seznamu', async () => {
    const res = await get(`/hledat?q=${encodeURIComponent(T)}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const html = await res.text();
    assert.ok(html.includes('Výsledky pro'));
    assert.ok(html.includes(ctx.adresaFirmy), 'firma');
    assert.ok(html.includes(ctx.adresaKontaktu), 'kontakt');
    assert.ok(html.includes(ctx.adresaObjednavky), 'objednávka');
    assert.equal(ctx.adresyObjednavek.reduce((n, a) => n + vyskytu(html, a), 0), 6, 'stránka ukáže všech šest objednávek (limit 10)');
    assert.ok(html.includes(`/crm/firmy?q=${encodeURIComponent(T)}`), 'odkaz na seznam firem');
    assert.ok(html.includes(`eshop=${encodeURIComponent(ctx.shop.slug)}`), 'seznam objednávek dostane e-shop, když jsou všechny z jednoho');
  });

  test('samé zálohové faktury: Všechny v seznamu vede na Zálohové faktury a ty je najdou', async () => {
    const html = await (await get(`/hledat?q=${encodeURIComponent(T)}`)).text();
    assert.ok(html.includes(ctx.adresaZalohove), 'zálohová ve výsledcích, detail pod Vydanými');
    const seznam = `/ucetnictvi/zalohove-faktury?q=${encodeURIComponent(T)}`;
    assert.ok(html.includes(`href="${seznam}"`), 'odkaz na seznam zálohových');
    assert.ok(!html.includes('typ=zalohove'), 'stará záložka se už nevyrábí');
    const res = await get(seznam);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes(ctx.adresaZalohove), 'seznam najde totéž co hledání');
  });

  test('běžný uživatel bez práva na firmy firmu nedostane, ostatní ano', async () => {
    const html = await (await get(`/hledat?q=${encodeURIComponent(T)}`, ctx.beznyCookie)).text();
    assert.ok(bezFirmy(html), 'firma bez práva');
    assert.ok(html.includes(ctx.adresaKontaktu), 'kontakt ano');
    assert.ok(html.includes(ctx.adresaObjednavky), 'objednávka ano');
    assert.ok(!html.includes('/lide/tym/'), 'tým jen správce');
    assert.equal((await get('/crm/firmy', ctx.beznyCookie)).status, 403, 'matice a hledání říkají totéž');
  });

  test('krátký dotaz, zástupné znaky a NUL nic nerozbijí', async () => {
    const kratky = await get('/hledat?q=h');
    assert.equal(kratky.status, 200);
    assert.ok((await kratky.text()).includes('alespoň 2 znaky'));

    const procento = await get(`/hledat?q=${encodeURIComponent('%' + T.slice(2))}`);
    assert.equal(procento.status, 200);
    assert.ok(bezFirmy(await procento.text()), '% je doslovný znak, ne zástupný');

    for (const q of ['%25%25', '__', '%00ab', '%5C']) {
      assert.equal((await get(`/hledat?q=${q}`)).status, 200, q);
    }
  });

  test('našeptávač dostane JSON se skupinami, nejvýš pět položek na skupinu', async () => {
    const res = await get(`/api/hledat?q=${encodeURIComponent(T)}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const data = await res.json();
    assert.equal(data.q, T);
    const klice = data.skupiny.map((g) => g.klic);
    for (const k of ['firmy', 'kontakty', 'objednavky']) assert.ok(klice.includes(k), k);
    const objednavky = data.skupiny.find((g) => g.klic === 'objednavky');
    assert.equal(objednavky.polozky.length, 5, 'limit 5 na skupinu');
    assert.equal(objednavky.plny, true, 'šest objednávek – seznam má víc');
    assert.equal(data.skupiny.find((g) => g.klic === 'firmy').plny, false, 'jedna firma limit nedosáhne');
    assert.equal(data.skupiny.find((g) => g.klic === 'firmy').polozky[0].url, ctx.adresaFirmy);

    const kratky = await get('/api/hledat?q=a');
    assert.equal(kratky.status, 200);
    assert.deepEqual((await kratky.json()).skupiny, []);

    const bezny = await (await get(`/api/hledat?q=${encodeURIComponent(T)}`, ctx.beznyCookie)).json();
    assert.ok(!bezny.skupiny.some((g) => g.klic === 'firmy'), 'bez práva na firmy ani v JSON');
    assert.equal((await get('/api/hledat?q=ab', null)).status, 302, 'bez přihlášení přesměruje');
  });

  test('bez přihlášení se jde na login', async () => {
    const res = await get('/hledat?q=ab', null);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/prihlasit');
  });
});
