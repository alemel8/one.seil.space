// Stránka Marketing → Feedy a nastavení feedů v detailu e-shopu
// (src/routes/marketing.js, src/routes/settings.js, views/pages/marketing/feedy.ejs).
//
// Jede proti běžícímu serveru a testovací databázi. Feedy servíruje lokální
// HTTP server v tomhle procesu; adresa e-shopu na něj míří, takže ruční
// kontrola na serveru stahuje odsud. Hlídá: uložení a odmítnutí adresy
// v nastavení, ruční kontrolu jen pro správce, výpis nálezů s filtry,
// escapování hledání a odepření bez práva v matici. Po sobě uklidí. Detail
// e-shopu má v adrese veřejné ID (src/verejne-adresy.js).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/marketing-feedy-route.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';

const r = crypto.randomBytes(4).toString('hex');
let sql;
let feedServer;
let adresa;
const ctx = { sids: [] };

const GOOGLE = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel>
<item><g:id>OK-1</g:id><g:title>Úplný produkt</g:title><g:description>Popis</g:description><g:link>https://e.invalid/1</g:link>
<g:image_link>https://e.invalid/1.jpg</g:image_link><g:availability>in_stock</g:availability><g:price>100.00 CZK</g:price><g:gtin>8595724304395</g:gtin></item>
<item><g:id>BEZ-OBR</g:id><g:title>Produkt bez obrázku &lt;b&gt;</g:title><g:description>Popis</g:description><g:link>https://e.invalid/2</g:link>
<g:availability>in_stock</g:availability><g:price>200.00 CZK</g:price><g:gtin>8595724304396</g:gtin></item>
<item><g:id>BEZ-EAN</g:id><g:title>Produkt bez EAN</g:title><g:description>Popis</g:description><g:link>https://e.invalid/3</g:link>
<g:image_link>https://e.invalid/3.jpg</g:image_link><g:availability>out_of_stock</g:availability><g:price>300.00 CZK</g:price></item>
<item><g:id>INFO-1</g:id><g:title>Jen není skladem</g:title><g:description>Popis</g:description><g:link>https://e.invalid/4</g:link>
<g:image_link>https://e.invalid/4.jpg</g:image_link><g:availability>out_of_stock</g:availability><g:price>400.00 CZK</g:price><g:gtin>8595724304397</g:gtin></item>
</channel></rss>`;

describe('stránka Feedy proti serveru', { skip: PRESKOCIT }, () => {
  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    feedServer = http.createServer((req, res) => {
      if (req.url === '/api/feed/google') { res.writeHead(200, { 'content-type': 'application/xml' }); res.end(GOOGLE); return; }
      res.writeHead(404); res.end();
    });
    await new Promise(resolve => feedServer.listen(0, '127.0.0.1', resolve));
    adresa = `http://127.0.0.1:${feedServer.address().port}`;

    const [admin] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`feedy-admin-${r}@example.invalid`}, 'x', 'Správce', 'Feedů', TRUE, TRUE) RETURNING id`;
    const [bezny] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`feedy-bezny-${r}@example.invalid`}, 'x', 'Běžný', 'Uživatel', FALSE, TRUE) RETURNING id`;
    ctx.adminId = admin.id;
    ctx.beznyId = bezny.id;
    const [shop] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`feedy-route-${r}`}, ${`Feedy ${r}`}, ${adresa}, TRUE, 'Test', 'noreply@example.invalid') RETURNING id, slug`;
    ctx.shop = shop;
    // Adresa nastavení e-shopu se starým (číselným) id a s veřejným ID.
    ctx.stara = `/nastaveni/eshopy/${shop.id}`;
    ctx.adr = await verejna(sql, ctx.stara);
    assert.match(ctx.adr, /^\/nastaveni\/eshopy\/[0-9a-f]{32}$/);
    ctx.stareVHtml = new RegExp(`/nastaveni/eshopy/${shop.id}(?![0-9A-Za-z])`);
    const a = await prihlas(sql, admin.id);
    const b = await prihlas(sql, bezny.id);
    ctx.sids.push(a.sid, b.sid);
    ctx.admin = pozadavky(a.cookie);
    ctx.bezny = pozadavky(b.cookie);
  });

  after(async () => {
    if (!sql) return;
    if (ctx.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${ctx.sids})`;
    if (ctx.shop) await sql`DELETE FROM shops WHERE id = ${ctx.shop.id}`;
    const uzivatele = [ctx.adminId, ctx.beznyId].filter(Boolean);
    if (uzivatele.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${uzivatele})`;
      await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    }
    await new Promise(resolve => feedServer?.close(resolve));
    await sql.end();
  });

  test('nastavení: karta feedů, uložení a odmítnutí adresy', async () => {
    const presmerovani = await ctx.admin.get(`${ctx.stara}?tab=marketing`);
    assert.equal(presmerovani.status, 302, 'stará adresa přesměruje');
    assert.equal(presmerovani.headers.get('location'), `${ctx.adr}?tab=marketing`);

    const stranka = await ctx.admin.get(`${ctx.adr}?tab=marketing`);
    assert.equal(stranka.status, 200);
    const html = await stranka.text();
    assert.match(html, /Produktové feedy/);
    assert.ok(html.includes(`placeholder="${adresa}/api/feed/google"`), 'výchozí adresa v placeholderu');
    assert.ok(html.includes(`action="${ctx.adr}/marketing/feed"`), 'formulář feedu míří na veřejnou adresu');
    assert.doesNotMatch(html, ctx.stareVHtml, 'staré id v odkazech není');

    const spatna = await ctx.admin.post(`${ctx.adr}/marketing/feed`, { kanal: 'google', active: '1', url: 'javascript:alert(1)' });
    assert.equal(spatna.status, 302);
    assert.equal(spatna.headers.get('location'), `${ctx.adr}?tab=marketing&error=feed-url`);

    const ok = await ctx.admin.post(`${ctx.adr}/marketing/feed`, { kanal: 'google', active: '1', url: '' });
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get('location'), `${ctx.adr}?tab=marketing&saved=1`);
    const [f] = await sql`SELECT active, url FROM marketing_feedy WHERE shop_id = ${ctx.shop.id} AND kanal = 'google'`;
    assert.deepEqual({ ...f }, { active: true, url: '' });
  });

  test('stránka před první kontrolou', async () => {
    const res = await ctx.admin.get(`/marketing/feedy?eshop=${ctx.shop.slug}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /čeká na kontrolu/);
    assert.match(html, /Zkontrolovat teď/);
    assert.match(html, /Zatím žádná kontrola/);
    assert.ok(html.includes(`href="${ctx.adr}?tab=marketing"`), 'odkaz do nastavení feedů vede na veřejnou adresu');
    assert.doesNotMatch(html, ctx.stareVHtml, 'staré id v odkazech není');
  });

  test('ruční kontrola: běžný uživatel 403, správce ji spustí', async () => {
    const zakazano = await ctx.bezny.post('/marketing/feedy/spustit', { eshop: ctx.shop.slug });
    assert.equal(zakazano.status, 403);
    const res = await ctx.admin.post('/marketing/feedy/spustit', { eshop: ctx.shop.slug });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `/marketing/feedy?eshop=${ctx.shop.slug}&saved=1`);
    const [beh] = await sql`SELECT status, kind, started_by FROM marketing_feed_behy WHERE shop_id = ${ctx.shop.id}`;
    assert.equal(beh.status, 'hotovo');
    assert.equal(beh.kind, 'rucni');
    assert.equal(beh.started_by, ctx.adminId);
  });

  test('výpis nálezů: výchozí chyby a varování, filtry, informace na požádání', async () => {
    const html = await (await ctx.admin.get(`/marketing/feedy?eshop=${ctx.shop.slug}&saved=1`)).text();
    assert.match(html, /Kontrola proběhla/);
    assert.match(html, /BEZ-OBR/);
    assert.match(html, /Chybí obrázek/);
    assert.ok(html.includes('Produkt bez obrázku &lt;b&gt;'), 'název z feedu je escapovaný');
    assert.match(html, /BEZ-EAN/);
    assert.doesNotMatch(html, /OK-1/, 'položka bez nálezu ve výpisu není');
    assert.doesNotMatch(html, /INFO-1/, 'položka jen s informací až na požádání');

    const chyby = await (await ctx.admin.get(`/marketing/feedy?eshop=${ctx.shop.slug}&zavaznost=chyby`)).text();
    assert.match(chyby, /BEZ-OBR/);
    assert.doesNotMatch(chyby, /BEZ-EAN<\/td>/);

    const vse = await (await ctx.admin.get(`/marketing/feedy?eshop=${ctx.shop.slug}&zavaznost=vse`)).text();
    assert.match(vse, /INFO-1/);
    assert.match(vse, /Není skladem/);

    const nalez = await (await ctx.admin.get(`/marketing/feedy?eshop=${ctx.shop.slug}&nalez=bez_ean`)).text();
    assert.match(nalez, /BEZ-EAN/);
    assert.doesNotMatch(nalez, /BEZ-OBR<\/td>/);

    // Nesmyslné hodnoty filtru se ignorují, hledání se escapuje.
    const divne = await ctx.admin.get(`/marketing/feedy?eshop=${ctx.shop.slug}&kanal=__proto__&nalez=constructor&zavaznost=x&hledat=${encodeURIComponent('<script>x</script>')}`);
    assert.equal(divne.status, 200);
    const divneHtml = await divne.text();
    assert.doesNotMatch(divneHtml, /<script>x<\/script>/);
    assert.match(divneHtml, /Filtru neodpovídá žádná položka/);
  });

  test('bez práva v matici 403, bez feedu hláška', async () => {
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.beznyId}, 'marketing.feedy', FALSE)`;
    const res = await ctx.bezny.get(`/marketing/feedy?eshop=${ctx.shop.slug}`);
    assert.equal(res.status, 403);
    await sql`UPDATE marketing_feedy SET active = FALSE WHERE shop_id = ${ctx.shop.id}`;
    const zadny = await ctx.admin.post('/marketing/feedy/spustit', { eshop: ctx.shop.slug });
    assert.match(zadny.headers.get('location'), /error=zadny-feed/);
    const html = await (await ctx.admin.get(`/marketing/feedy?eshop=${ctx.shop.slug}`)).text();
    assert.match(html, /Žádný feed se nekontroluje/);
    assert.ok(html.includes(`Zapněte feedy e-shopu v <a href="${ctx.adr}?tab=marketing">`), 'odkaz na zapnutí feedů vede na veřejnou adresu');
    assert.doesNotMatch(html, ctx.stareVHtml, 'staré id v odkazech není');
  });
});
