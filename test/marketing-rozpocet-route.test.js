// Stránka Marketing → Návrh rozpočtu (src/routes/marketing.js,
// src/marketing/rozpocet.js, views/pages/marketing/rozpocet.ejs).
//
// Jede proti běžícímu serveru a testovací databázi: založí e-shop
// s cílovým PNO, dvěma objednávkami z Google Ads, stavem tří kampaní
// a jejich statistikami za posledních 10 dní. Hlídá návrhy na stránce,
// escapování, skrytou pozastavenou kampaň, stránku bez cílového PNO,
// položku v menu a odepření bez práva v matici. Po sobě uklidí. Odkaz do
// nastavení e-shopu má v adrese veřejné ID (src/verejne-adresy.js).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/marketing-rozpocet-route.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { prazskyCas, pridejDny } from '../src/prazsky-cas.js';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';

const r = crypto.randomBytes(4).toString('hex');
let sql;
const ctx = { sids: [] };
const VCERA = pridejDny(prazskyCas().datum, -1);
const vPoledne = (den) => new Date(`${den}T10:00:00Z`);

describe('stránka Návrh rozpočtu proti serveru', { skip: PRESKOCIT }, () => {
  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [admin] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`rozpocet-admin-${r}@example.invalid`}, 'x', 'Správce', 'Rozpočtu', TRUE, TRUE) RETURNING id`;
    const [bezny] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`rozpocet-bezny-${r}@example.invalid`}, 'x', 'Běžný', 'Uživatel', FALSE, TRUE) RETURNING id`;
    ctx.adminId = admin.id;
    ctx.beznyId = bezny.id;
    const [shop] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, marketing_target_pno_pct)
      VALUES (${`rozpocet-${r}`}, ${`Rozpočet ${r}`}, 'https://e.invalid', TRUE, 'Test', 'noreply@example.invalid', 20) RETURNING id, slug`;
    ctx.shop = shop;
    await sql`INSERT INTO marketing_sources (shop_id, platform, active, external_id) VALUES (${shop.id}, 'google_ads', TRUE, '8827181396')`;

    // Dvě objednávky z Google Ads po 1 210 Kč s DPH = 2 000 Kč bez DPH.
    for (const n of [1, 2]) {
      const id = `rz-${r}-${n}`;
      await sql`
        INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, total_price, created_at, email,
                                 click_id_kind_last, touch_last_at, attribution_consent)
        VALUES (${id}, ${shop.id}, ${id}, 'Vyřízena', 'Dobírka', 1210, ${vPoledne(VCERA)}, ${`o-${r}@example.invalid`},
                'gclid', ${vPoledne(VCERA)}, 'marketing')`;
    }

    const kampan = (id, nazev, stav, rozpocet, ztrata = null) => sql`
      INSERT INTO marketing_kampane (shop_id, platform, kampan_id, nazev, typ, stav, stav_platformy, denni_rozpocet, ztrata_rozpoctem)
      VALUES (${shop.id}, 'google_ads', ${id}, ${nazev}, 'shopping', ${stav}, ${stav === 'aktivni' ? 'ENABLED' : 'PAUSED'}, ${rozpocet}, ${ztrata})`;
    await kampan('1', 'Nakupy', 'aktivni', 300, 0.2);
    await kampan('2', 'Drahá <b>', 'aktivni', 100);
    await kampan('3', 'Canon', 'pozastavena', 200);

    // 10 dní: Nakupy 20 Kč a hodnota 150 denně, Drahá 80 Kč a hodnota 50 denně, obě 5 kliků.
    for (let i = 0; i < 10; i++) {
      const den = pridejDny(VCERA, -i);
      for (const [nazev, cost, hodnota] of [['Nakupy', 20, 150], ['Drahá <b>', 80, 50]]) {
        await sql`INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, cost, clicks, conversions, conversion_value)
          VALUES (${shop.id}, 'google_ads', ${den}, 'campaign', ${nazev}, ${cost}, 5, 1, ${hodnota})`;
      }
      await sql`INSERT INTO marketing_daily_stats (shop_id, platform, date, segment_kind, segment, cost, clicks)
        VALUES (${shop.id}, 'google_ads', ${den}, '', '', 100, 10)`;
    }

    const a = await prihlas(sql, admin.id);
    const b = await prihlas(sql, bezny.id);
    ctx.sids.push(a.sid, b.sid);
    ctx.admin = pozadavky(a.cookie);
    ctx.bezny = pozadavky(b.cookie);
  });

  after(async () => {
    if (!sql) return;
    if (ctx.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${ctx.sids})`;
    if (ctx.shop) {
      await sql`DELETE FROM shop_orders WHERE shop_id = ${ctx.shop.id}`;
      await sql`DELETE FROM shops WHERE id = ${ctx.shop.id}`;
    }
    const uzivatele = [ctx.adminId, ctx.beznyId].filter(Boolean);
    if (uzivatele.length) {
      await sql`DELETE FROM user_access WHERE user_id = ANY(${uzivatele})`;
      await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    }
    await sql.end();
  });

  const adresa = () => `/marketing/rozpocet?eshop=${ctx.shop.slug}`;

  test('návrh: zvýšit omezenou kampaň pod cílem, snížit drahou, pozastavenou bez útraty skrýt', async () => {
    const res = await ctx.admin.get(adresa());
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Marketing<\/a> \/ Návrh rozpočtu/);
    // Tržby kanálu 2 000 Kč se dělí podle hodnoty konverzí 1 500 : 500.
    assert.ok(html.includes('>Zvýšit</span>') && html.includes('>Snížit</span>'));
    assert.match(html, /360 Kč \/ den \(\+60 Kč\)/, 'Nakupy: PNO 13,3 % pod cílem 20 % a 20 % zobrazení ztraceno kvůli rozpočtu');
    assert.match(html, /80 Kč \/ den \(−20 Kč\)/, 'Drahá: PNO 160 % nad cílem');
    assert.match(html, /kvůli rozpočtu ztrácí 20 % zobrazení/);
    assert.ok(html.includes('Drahá &lt;b&gt;'), 'název kampaně je escapovaný');
    assert.ok(!html.includes('Drahá <b>'));
    assert.ok(!html.includes('>Canon<'), 'pozastavená bez útraty není v tabulce');
    assert.match(html, /1 pozastavená kampaň bez útraty není v tabulce/);
    assert.ok(html.includes('<th>Návrh a důvod</th>') && html.includes('class="rozpocet-duvod"'), 'sloupec návrhu s důvodem s cílovým PNO');
    assert.ok(html.indexOf('Drahá &lt;b&gt;') < html.indexOf('>Nakupy<'), 'snížení před zvýšením');
    assert.match(html, /href="\/marketing\/rozpocet"/, 'položka v menu Marketingu');
  });

  test('bez cílového PNO: hláška, PNO a rozpočty bez návrhu; neznámý e-shop = výchozí', async () => {
    await sql`UPDATE shops SET marketing_target_pno_pct = 0 WHERE id = ${ctx.shop.id}`;
    try {
      const html = await (await ctx.admin.get(adresa())).text();
      assert.match(html, /nemá nastavené cílové PNO/);
      const nastaveni = await verejna(sql, `/nastaveni/eshopy/${ctx.shop.id}?tab=marketing`);
      assert.match(nastaveni, /^\/nastaveni\/eshopy\/[0-9a-f]{32}\?tab=marketing$/);
      assert.ok(html.includes(`href="${nastaveni}"`), 'správce dostane odkaz do nastavení s veřejným ID');
      assert.doesNotMatch(html, new RegExp(`/nastaveni/eshopy/${ctx.shop.id}(?![0-9A-Za-z])`), 'staré id v odkazech není');
      assert.ok(!html.includes('<th>Návrh a důvod</th>') && !html.includes('>Zvýšit</span>'), 'bez sloupce návrhu a bez štítků');
      assert.ok(html.includes('300 Kč'), 'rozpočet kampaně je vidět i bez návrhu');
    } finally {
      await sql`UPDATE shops SET marketing_target_pno_pct = 20 WHERE id = ${ctx.shop.id}`;
    }
    const nesmysl = await ctx.admin.get('/marketing/rozpocet?eshop=__proto__');
    assert.equal(nesmysl.status, 200);
  });

  test('bez práva v matici stránka nejde', async () => {
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${ctx.beznyId}, 'marketing.rozpocet', FALSE)
      ON CONFLICT (user_id, access_key) DO UPDATE SET allowed = FALSE`;
    const stranka = await ctx.bezny.get(adresa());
    assert.notEqual(stranka.status, 200);
  });
});
