// Marketing → Rozesílky (src/routes/marketing-rozesilky.js) a odhlášení
// přes API e-shopu (src/routes/eshop-api.js, /api/eshop/odhlaseni
// a pole odmitaObchodniSdeleni u objednávky).
//
// Jede proti běžícímu serveru a testovací databázi bez RESEND_API_KEY
// (e-maily jen do logu). Zakládá si e-shopy, pletařky, uživatele a klíč
// API, po sobě uklidí. Hlídá celý průchod rozesílky (založit, uložit,
// náhled, test, rozeslat), že Rozeslat bez testu uložené verze neprojde,
// stránky e-mailu po objednávce a odhlášených adres, escapování, odepření
// bez práva a cizí e-shop pro omezeného člověka.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/marketing-rozesilky-route.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';

const r = crypto.randomBytes(4).toString('hex');
let sql;
const ctx = { sids: [], users: [], shops: [], kontakty: [], emaily: [] };
const ZAKLAD = '/marketing/rozesilky';

const text = async (res) => ({ status: res.status, body: await res.text(), location: res.headers.get('location') });

async function eshop(nazev) {
  const [s] = await sql`
    INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to, support_email, odhlaseni_na_webu)
    VALUES (${`rzr-${nazev}-${r}`}, ${`Rozesílky ${nazev} ${r}`}, ${`https://${nazev}.example.invalid`}, TRUE,
            'Dílna test', 'noreply@example.invalid', 'info@example.invalid', 'info@example.invalid', TRUE)
    RETURNING id, slug`;
  ctx.shops.push(s.id);
  return s;
}

async function pletarka(shopId, email) {
  const n = ctx.kontakty.length + 1;
  const kontakt = `tst-rzr-c-${r}-${n}`;
  await sql`INSERT INTO crm_contacts (id, email, first_name, last_name) VALUES (${kontakt}, ${email}, 'Pletařka', ${String(n)})`;
  ctx.kontakty.push(kontakt);
  await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, active) VALUES (${kontakt}, ${shopId}, TRUE, TRUE)`;
  await sql`
    INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj, stav, email_overen_at)
    VALUES (${`tst-rzr-p-${r}-${n}`}, ${kontakt}, ${shopId}, CURRENT_DATE + 365, 'obsluha', 'spolupracuje', NOW())`;
}

async function uzivatel(prefix, { admin = false, omezeny = false } = {}) {
  const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
    VALUES (${`rzr-${prefix}-${r}@example.invalid`}, 'x', 'Test', ${prefix}, ${admin}, TRUE, ${omezeny}) RETURNING id`;
  ctx.users.push(u.id);
  const { sid, cookie } = await prihlas(sql, u.id);
  ctx.sids.push(sid);
  return { id: u.id, http: pozadavky(cookie), cookie };
}

/** Počká, až plánovač nebo tlačítko rozesílku dokončí (e-maily jdou s pauzou). */
async function pockejNaOdeslani(id, ms = 15_000) {
  const konec = Date.now() + ms;
  for (;;) {
    const [x] = await sql`SELECT stav FROM rozesilky WHERE public_id = ${id}`;
    if (x.stav === 'odeslana') return;
    if (Date.now() > konec) throw new Error(`rozesílka ${id} se nedokončila: ${x.stav}`);
    await new Promise((res) => setTimeout(res, 200));
  }
}

async function api(klic, method, path, body) {
  const headers = { authorization: `Bearer ${klic}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await res.text();
  let data;
  try { data = JSON.parse(t); } catch { data = t; }
  return { status: res.status, body: data, headers: res.headers };
}

describe('Rozesílky proti serveru', { skip: PRESKOCIT }, () => {
  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    ctx.shop = await eshop('a');
    ctx.cizi = await eshop('b');
    await pletarka(ctx.shop.id, `pletarka1-${r}@example.invalid`);
    await pletarka(ctx.shop.id, `pletarka2-${r}@example.invalid`);
    await pletarka(ctx.cizi.id, `cizi-${r}@example.invalid`);

    ctx.admin = await uzivatel('admin', { admin: true });
    ctx.bezny = await uzivatel('bezny');
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.bezny.id}, 'marketing.rozesilky', FALSE)`;
    ctx.omezeny = await uzivatel('omezeny', { omezeny: true });
    const { podprojekt } = await projektSEshopy(sql, { firmaId: `tst-rzr-f-${r}`, nazev: `Projekt rozesílek ${r}`, eshopy: [ctx.cizi.id] });
    await dejPodprojekty(sql, ctx.omezeny.id, [podprojekt.get(ctx.cizi.id)]);

    ctx.klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label) VALUES (${ctx.shop.id}, ${crypto.createHash('sha256').update(ctx.klic).digest('hex')}, 'test')`;
    ctx.klicCizi = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label) VALUES (${ctx.cizi.id}, ${crypto.createHash('sha256').update(ctx.klicCizi).digest('hex')}, 'test')`;
  });

  after(async () => {
    if (!sql) return;
    if (ctx.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${ctx.sids})`;
    if (ctx.shops.length) {
      await sql`DELETE FROM rozesilky WHERE shop_id = ANY(${ctx.shops})`;
      await sql`DELETE FROM accounting_invoices WHERE shop_id = ANY(${ctx.shops})`;
      await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${ctx.shops})`;
      await sql`DELETE FROM pletarky WHERE shop_id = ANY(${ctx.shops})`;
      await sql`DELETE FROM crm_contact_shops WHERE shop_id = ANY(${ctx.shops})`;
      await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${ctx.shops})`;
    }
    if (ctx.kontakty.length) await sql`DELETE FROM crm_contacts WHERE id = ANY(${ctx.kontakty})`;
    if (ctx.emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${ctx.emaily})`;
    await sql`DELETE FROM crm_companies WHERE id = ${`tst-rzr-f-${r}`}`;
    if (ctx.users.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${ctx.users})`;
      await sql`DELETE FROM users WHERE id = ANY(${ctx.users})`;
    }
    if (ctx.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${ctx.shops})`;
    await sql.end();
  });

  test('průchod: založit, uložit, náhled, bez testu nerozešle, test, rozeslat', async () => {
    const { http } = ctx.admin;
    const seznam = await text(await http.get(`${ZAKLAD}?eshop=${ctx.shop.slug}`));
    assert.equal(seznam.status, 200);
    assert.match(seznam.body, /Rozesílky/);
    assert.match(seznam.body, /E-mail po objednávce/);

    const novy = await http.post(`${ZAKLAD}/vytvorit`, { eshop: ctx.shop.slug, segment: 'pletarky' });
    assert.equal(novy.status, 302);
    const id = novy.headers.get('location').split('/').pop();
    assert.match(id, /^[0-9a-f]{32}$/, 'v adrese je veřejné ID, ne pořadové číslo');

    const ulozit = await http.post(`${ZAKLAD}/${id}`, {
      segment: 'pletarky', predmet: 'Chcete u nás prodávat? <b>', nadtitulek: 'Pro pletařky', nadpis: 'Chystáme sekci',
      text: 'Dobrý den,\n\n!> Stačí odpovědět.\n\n[[Odpovědět|mailto:{email}]]\n\n[zlý](javascript:alert(1))',
    });
    assert.equal(ulozit.status, 302);
    assert.equal(ulozit.headers.get('location'), `${ZAKLAD}/${id}?saved=1`);

    const detail = await text(await http.get(`${ZAKLAD}/${id}`));
    assert.equal(detail.status, 200);
    assert.match(detail.body, /Chcete u nás prodávat\? &lt;b&gt;/);
    assert.doesNotMatch(detail.body, /prodávat\? <b>/);
    assert.match(detail.body, /<strong>2 příjemci<\/strong>/, 'počet příjemců');
    assert.match(detail.body, /srcdoc=/);

    // Rozeslat bez potvrzení a bez testu neprojde.
    const bezPotvrzeni = await http.post(`${ZAKLAD}/${id}/rozeslat`, {});
    assert.match(bezPotvrzeni.headers.get('location'), /error=potvrzeni/);
    const bezTestu = await http.post(`${ZAKLAD}/${id}/rozeslat`, { potvrzeno: '1' });
    assert.match(bezTestu.headers.get('location'), /error=bez-testu/);

    // Náhled: HTML s CSP sandbox, nebezpečný odkaz zůstane textem.
    const nahled = await fetch(BASE + `${ZAKLAD}/nahled`, {
      method: 'POST', redirect: 'manual',
      headers: { cookie: ctx.admin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ eshop: ctx.shop.slug, segment: 'pletarky', predmet: 'P', nadpis: 'N <i>', text: '[zlý](javascript:alert(1))\n\n[[Web|{web}]]' }),
    });
    assert.equal(nahled.status, 200);
    assert.match(nahled.headers.get('content-security-policy'), /sandbox/);
    const nahledHtml = await nahled.text();
    assert.match(nahledHtml, /N &lt;i&gt;/);
    assert.doesNotMatch(nahledHtml, /href="javascript:/);
    assert.match(nahledHtml, /href="https:\/\/a\.example\.invalid"/);

    // Test: špatná adresa; adresa ve vyhrazené doméně neodejde (src/email.js)
    // a neodeslaný test se nepočítá.
    const spatnyTest = await http.post(`${ZAKLAD}/${id}/test`, { adresa: 'neni-adresa' });
    assert.match(spatnyTest.headers.get('location'), /error=adresa/);
    const vyhrazena = await http.post(`${ZAKLAD}/${id}/test`, { adresa: 'Info@Example.invalid' });
    assert.match(vyhrazena.headers.get('location'), /error=test/);
    const [poTestu] = await sql`SELECT posledni_test_at FROM rozesilky WHERE public_id = ${id}`;
    assert.equal(poTestu.posledni_test_at, null);

    // Odeslaný test (na skutečnou adresu test posílat nemůže) zapíše čas jako routa.
    const testOdeslan = () => sql`UPDATE rozesilky SET posledni_test_at = NOW(), posledni_test_na = 'info@example.invalid' WHERE public_id = ${id}`;
    await testOdeslan();

    // Uložení po testu chce nový test.
    await http.post(`${ZAKLAD}/${id}`, { segment: 'pletarky', predmet: 'Chcete u nás prodávat?', nadtitulek: 'Pro pletařky', nadpis: 'Chystáme sekci', text: 'Dobrý den,\n\n[[Odpovědět|mailto:{email}]]' });
    assert.match((await http.post(`${ZAKLAD}/${id}/rozeslat`, { potvrzeno: '1' })).headers.get('location'), /error=bez-testu/);
    await testOdeslan();

    const spustit = await http.post(`${ZAKLAD}/${id}/rozeslat`, { potvrzeno: '1' });
    assert.equal(spustit.status, 302);
    assert.equal(spustit.headers.get('location'), `${ZAKLAD}/${id}?spusteno=2`);
    await pockejNaOdeslani(id);
    // Výsledek (src/rozesilky-vysledky.js): bez objednávek nuly, v seznamu sloupec Objednávky.
    assert.match((await text(await ctx.admin.http.get(`${ZAKLAD}/${id}`))).body, /data-vysledek[\s\S]*Objednávky z e-mailu/);
    assert.match((await text(await ctx.admin.http.get(`${ZAKLAD}?eshop=${ctx.shop.slug}`))).body, />Objednávky<\/th>/);
    // Příjemci ve vyhrazené doméně: chyba u každého, nic neodešlo.
    const prijemci = await sql`
      SELECT p.email, p.stav, p.chyba FROM rozesilky_prijemci p JOIN rozesilky x ON x.id = p.rozesilka_id
       WHERE x.public_id = ${id} ORDER BY p.email`;
    assert.deepEqual(prijemci.map((p) => [p.email, p.stav]), [
      [`pletarka1-${r}@example.invalid`, 'chyba'], [`pletarka2-${r}@example.invalid`, 'chyba'],
    ]);
    assert.match(prijemci[0].chyba, /nemůže existovat/);

    // Zkusit znovu vrátí chybné do fronty a doběhne.
    const znovu = await http.post(`${ZAKLAD}/${id}/znovu`, {});
    assert.equal(znovu.headers.get('location'), `${ZAKLAD}/${id}?znovu=2`);
    await pockejNaOdeslani(id);

    // Rozeslanou nejde upravit, spustit znovu ani smazat; detail ukáže příjemce.
    assert.match((await http.post(`${ZAKLAD}/${id}`, { predmet: 'Jiný' })).headers.get('location'), /error=uz-spustena/);
    assert.match((await http.post(`${ZAKLAD}/${id}/rozeslat`, { potvrzeno: '1' })).headers.get('location'), /error=uz-spustena/);
    assert.match((await http.post(`${ZAKLAD}/${id}/smazat`, {})).headers.get('location'), /error=uz-spustena/);
    const [{ predmet }] = await sql`SELECT predmet FROM rozesilky WHERE public_id = ${id}`;
    assert.equal(predmet, 'Chcete u nás prodávat?');
    const odeslana = await text(await http.get(`${ZAKLAD}/${id}`));
    assert.match(odeslana.body, new RegExp(`pletarka1-${r}@example\\.invalid`));

    // Kopie je nový koncept se stejným textem; koncept jde smazat.
    const kopie = await http.post(`${ZAKLAD}/${id}/kopie`, {});
    const kopieId = kopie.headers.get('location').split('/').pop();
    const [k] = await sql`SELECT stav, predmet, posledni_test_at FROM rozesilky WHERE public_id = ${kopieId}`;
    assert.deepEqual({ ...k }, { stav: 'koncept', predmet: 'Chcete u nás prodávat?', posledni_test_at: null });
    const smazat = await http.post(`${ZAKLAD}/${kopieId}/smazat`, {});
    assert.equal(smazat.headers.get('location'), `${ZAKLAD}?eshop=${ctx.shop.slug}&smazano=1`);
    assert.equal((await sql`SELECT 1 FROM rozesilky WHERE public_id = ${kopieId}`).length, 0);
  });

  test('neznámá rozesílka, pořadové číslo i nesmysl v adrese jsou 404', async () => {
    assert.equal((await ctx.admin.http.get(`${ZAKLAD}/999999999`)).status, 404);
    assert.equal((await ctx.admin.http.get(`${ZAKLAD}/1e3`)).status, 404);
    assert.equal((await ctx.admin.http.get(`${ZAKLAD}/${'f'.repeat(32)}`)).status, 404, 'neznámé veřejné ID');
  });

  test('e-mail po objednávce: výchozí text vypnutý, kontrola dní, uložení a test', async () => {
    const { http } = ctx.admin;
    const stranka = await text(await http.get(`${ZAKLAD}/po-objednavce?eshop=${ctx.shop.slug}`));
    assert.equal(stranka.status, 200);
    assert.match(stranka.body, /Pochlubíte se, co vám vzniklo\?/);

    const dni = await http.post(`${ZAKLAD}/po-objednavce`, { eshop: ctx.shop.slug, dni: '3', predmet: 'P', nadpis: 'N', text: 'T' });
    assert.match(dni.headers.get('location'), /error=dni/);
    const bezTextu = await http.post(`${ZAKLAD}/po-objednavce`, { eshop: ctx.shop.slug, dni: '30', zapnuto: '1', predmet: 'P', nadpis: '', text: '' });
    assert.match(bezTextu.headers.get('location'), /error=zapnout/);

    const ok = await http.post(`${ZAKLAD}/po-objednavce`, { eshop: ctx.shop.slug, dni: '30', zapnuto: '1', predmet: 'Pochlubíte se?', nadtitulek: 'Z vaší dílny', nadpis: 'Co vám vzniklo?', text: 'Pošlete fotku.' });
    assert.match(ok.headers.get('location'), /saved=1/);
    const [n] = await sql`SELECT zapnuto, zapnuto_od, dni, predmet, upravil FROM automaticke_emaily WHERE shop_id = ${ctx.shop.id}`;
    assert.equal(n.zapnuto, true);
    assert.ok(n.zapnuto_od);
    assert.equal(n.predmet, 'Pochlubíte se?');
    assert.equal(n.upravil, ctx.admin.id);

    // Test na vyhrazenou doménu neodejde (src/email.js), stránka to ohlásí.
    const t = await http.post(`${ZAKLAD}/po-objednavce/test`, { eshop: ctx.shop.slug, adresa: 'info@example.invalid' });
    assert.match(t.headers.get('location'), /error=test/);
    const spatna = await http.post(`${ZAKLAD}/po-objednavce/test`, { eshop: ctx.shop.slug, adresa: 'neni' });
    assert.match(spatna.headers.get('location'), /error=adresa/);

    // Vypnout, ať plánovač testovacího serveru nic neposílá.
    await http.post(`${ZAKLAD}/po-objednavce`, { eshop: ctx.shop.slug, dni: '30', predmet: 'Pochlubíte se?', nadpis: 'Co vám vzniklo?', text: 'Pošlete fotku.' });
    const [vyp] = await sql`SELECT zapnuto FROM automaticke_emaily WHERE shop_id = ${ctx.shop.id}`;
    assert.equal(vyp.zapnuto, false);
  });

  test('odhlášené adresy: přidat, najít, escapovat, zrušit', async () => {
    const { http } = ctx.admin;
    const spatna = await http.post(`${ZAKLAD}/odhlasene/pridat`, { eshop: ctx.shop.slug, email: 'neni' });
    assert.match(spatna.headers.get('location'), /error=email/);
    const adresa = `rucne-${r}@example.invalid`;
    assert.match((await http.post(`${ZAKLAD}/odhlasene/pridat`, { eshop: ctx.shop.slug, email: adresa.toUpperCase() })).headers.get('location'), /saved=1/);
    const [a] = await sql`SELECT zdroj, odhlaseno_at FROM rozesilky_adresy WHERE shop_id = ${ctx.shop.id} AND email = ${adresa}`;
    assert.equal(a.zdroj, 'rucne');

    const stranka = await text(await http.get(`${ZAKLAD}/odhlasene?eshop=${ctx.shop.slug}&hledat=${encodeURIComponent(`rucne-${r}`)}`));
    assert.equal(stranka.status, 200);
    assert.ok(stranka.body.includes(adresa));
    const prazdna = await text(await http.get(`${ZAKLAD}/odhlasene?eshop=${ctx.shop.slug}&hledat=${encodeURIComponent('<script>%_')}`));
    assert.equal(prazdna.status, 200);
    assert.doesNotMatch(prazdna.body, /<script>%_/);
    assert.ok(!prazdna.body.includes(adresa), '% a _ v hledání nejsou zástupné znaky');

    assert.match((await http.post(`${ZAKLAD}/odhlasene/odebrat`, { eshop: ctx.shop.slug, email: adresa })).headers.get('location'), /prihlaseno=1/);
    const [b] = await sql`SELECT odhlaseno_at FROM rozesilky_adresy WHERE shop_id = ${ctx.shop.id} AND email = ${adresa}`;
    assert.equal(b.odhlaseno_at, null);
  });

  test('bez práva v matici se Rozesílky neotevřou', async () => {
    for (const cesta of [`${ZAKLAD}?eshop=${ctx.shop.slug}`, `${ZAKLAD}/po-objednavce?eshop=${ctx.shop.slug}`, `${ZAKLAD}/odhlasene?eshop=${ctx.shop.slug}`]) {
      assert.notEqual((await ctx.bezny.http.get(cesta)).status, 200, cesta);
    }
    const res = await ctx.bezny.http.post(`${ZAKLAD}/vytvorit`, { eshop: ctx.shop.slug });
    assert.notEqual(res.status, 302);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM rozesilky WHERE vytvoril = ${ctx.bezny.id}`;
    assert.equal(n, 0);
  });

  test('omezený člověk: cizí e-shop ani cizí rozesílka, svůj ano', async () => {
    const { http } = ctx.omezeny;
    const [cizi] = await sql`INSERT INTO rozesilky (shop_id, segment, predmet) VALUES (${ctx.shop.id}, 'pletarky', 'Cizí') RETURNING id, public_id`;
    assert.equal((await http.get(`${ZAKLAD}/${cizi.public_id}`)).status, 404);
    assert.equal((await http.post(`${ZAKLAD}/${cizi.public_id}`, { predmet: 'Přepsáno' })).status, 404);
    assert.equal((await http.post(`${ZAKLAD}/${cizi.public_id}/smazat`, {})).status, 404);
    assert.equal((await http.get(`${ZAKLAD}/${cizi.id}`)).status, 404, 'ani podle pořadového čísla');
    assert.equal((await http.get(`${ZAKLAD}?eshop=${ctx.shop.slug}`)).status, 404);
    assert.equal((await http.post(`${ZAKLAD}/odhlasene/pridat`, { eshop: ctx.shop.slug, email: `x-${r}@example.invalid` })).status, 404);
    const [{ predmet }] = await sql`SELECT predmet FROM rozesilky WHERE id = ${cizi.id}`;
    assert.equal(predmet, 'Cizí');

    const svuj = await text(await http.get(`${ZAKLAD}?eshop=${ctx.cizi.slug}`));
    assert.equal(svuj.status, 200);
    const novy = await http.post(`${ZAKLAD}/vytvorit`, { eshop: ctx.cizi.slug });
    assert.equal(novy.status, 302);
    const id = novy.headers.get('location').split('/').pop();
    const [r2] = await sql`SELECT shop_id FROM rozesilky WHERE public_id = ${id}`;
    assert.equal(r2.shop_id, ctx.cizi.id);
    assert.equal((await http.get(`${ZAKLAD}/${id}`)).status, 200);
  });

  test('API: stav a odhlášení tokenem, token jiného e-shopu neplatí', async () => {
    const adresa = `api-${r}@example.invalid`;
    const token = crypto.randomBytes(24).toString('base64url');
    await sql`INSERT INTO rozesilky_adresy (shop_id, email, token) VALUES (${ctx.shop.id}, ${adresa}, ${token})`;

    const stav = await api(ctx.klic, 'GET', `/api/eshop/odhlaseni/${token}`);
    assert.equal(stav.status, 200);
    assert.deepEqual(stav.body, { email: 'a***@example.invalid', odhlaseno: false });
    assert.match(stav.headers.get('cache-control'), /no-store/);
    assert.equal((await api(ctx.klicCizi, 'GET', `/api/eshop/odhlaseni/${token}`)).status, 404);
    assert.deepEqual((await api(ctx.klic, 'GET', '/api/eshop/odhlaseni/kratky')).body.kod, 'token-neplatny');

    assert.equal((await api(ctx.klic, 'POST', '/api/eshop/odhlaseni', {})).status, 400);
    assert.equal((await api(ctx.klic, 'POST', '/api/eshop/odhlaseni', { token: 123 })).status, 400);
    assert.equal((await api(ctx.klicCizi, 'POST', '/api/eshop/odhlaseni', { token })).status, 404);
    const odhlasit = await api(ctx.klic, 'POST', '/api/eshop/odhlaseni', { token });
    assert.equal(odhlasit.status, 200);
    assert.deepEqual(odhlasit.body, { ok: true, email: 'a***@example.invalid', uzOdhlaseno: false });
    assert.deepEqual((await api(ctx.klic, 'POST', '/api/eshop/odhlaseni', { token })).body.uzOdhlaseno, true);
    const [a] = await sql`SELECT zdroj, odhlaseno_at FROM rozesilky_adresy WHERE shop_id = ${ctx.shop.id} AND email = ${adresa}`;
    assert.equal(a.zdroj, 'odkaz');
    assert.ok(a.odhlaseno_at);

    const bezKlice = await fetch(BASE + `/api/eshop/odhlaseni/${token}`);
    assert.equal(bezKlice.status, 401);
  });

  test('API objednávky: odmitaObchodniSdeleni odhlásí adresu, bez pole se nic nezapíše', async () => {
    const slug = ctx.shop.slug;
    await sql`
      INSERT INTO invoice_number_series (name, prefix, format, current_number, start_number, padding, shop_id, entity_type, active)
      VALUES (${`Obj ${slug}`}, '', ${`8NNNNNNN`}, 0, 1, 4, ${ctx.shop.id}, 'objednavka', TRUE),
             (${`ZF ${slug}`}, '', ${`ZR${r}-NNNN`}, 0, 1, 4, ${ctx.shop.id}, 'zalohova_faktura', TRUE),
             (${`FV ${slug}`}, '', ${`FR${r}-NNNN`}, 0, 1, 4, ${ctx.shop.id}, 'faktura', TRUE)`;
    const objednavka = (email, extra = {}) => ({
      customer: { firstName: 'Jana', lastName: 'Testová', email, phone: '777000111', city: 'Praha' },
      shipping: { method: 'Zásilkovna', pickupPointId: '1234', pickupPointName: 'Z-BOX Praha 7' },
      paymentMethod: 'cod',
      items: [{ sku: 'PRIZE-1', supplierCode: '', name: 'Merino příze', quantity: 1, price: 149 }],
      totalPrice: 149,
      ...extra,
    });
    const odmita = `odmita-${r}@example.invalid`;
    const souhlasi = `souhlasi-${r}@example.invalid`;
    const retezec = `retezec-${r}@example.invalid`;
    ctx.emaily.push(odmita, souhlasi, retezec);

    for (const [email, extra] of [[odmita.toUpperCase(), { odmitaObchodniSdeleni: true }], [souhlasi, {}], [retezec, { odmitaObchodniSdeleni: 'true' }]]) {
      const res = await api(ctx.klic, 'POST', '/api/eshop/orders', objednavka(email, extra));
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const radky = await sql`SELECT email, zdroj, odhlaseno_at FROM rozesilky_adresy WHERE shop_id = ${ctx.shop.id} AND email = ANY(${[odmita, souhlasi, retezec]})`;
    assert.deepEqual(radky.map((x) => [x.email, x.zdroj, Boolean(x.odhlaseno_at)]), [[odmita, 'pokladna', true]],
      'jen true (boolean) odhlásí, řetězec ani chybějící pole ne');
  });
});
