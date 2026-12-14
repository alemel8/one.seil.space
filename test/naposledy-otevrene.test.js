// Naposledy otevřené stránky: dlaždice rychlého přístupu na domovské stránce
// (src/naposledy-otevrene.js, zápis v src/server.js, migrace 091).
//
// Čisté funkce běží vždy. Serverová část jen proti lokální databázi
// a běžícímu serveru (test/pomocnici/server.js):
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/naposledy-otevrene.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { ACCESS_ITEMS, isAllowed } from '../src/access.js';
import { POCET_DLAZDIC, jeZobrazeniStranky, strankaAdresy, vyberDlazdice } from '../src/naposledy-otevrene.js';
import { ikonaSekce } from '../src/ikony-sekci.js';
import { BASE, PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

const spravce = { id: 1, is_admin: true, access: {} };
spravce.can = klic => isAllowed(spravce, klic);

// Člen týmu s maticí jako v src/server.js: can vyhodnocuje isAllowed.
function clen(access = {}, prepis = {}) {
  const user = { id: 2, is_admin: false, access, ...prepis };
  user.can = klic => isAllowed(user, klic);
  return user;
}

describe('stránka podle adresy', () => {
  test('seznam, detail záznamu i ?… a #… patří ke stránce menu', () => {
    assert.equal(strankaAdresy(spravce, '/ucetnictvi/prijate-faktury'), 'ucetnictvi.prijate-faktury');
    assert.equal(strankaAdresy(spravce, '/ucetnictvi/prijate-faktury/0f3c5d2a9b8e4c1d8e7f6a5b4c3d2e1f?tab=platby#x'), 'ucetnictvi.prijate-faktury');
    assert.equal(strankaAdresy(spravce, '/crm/firmy?hledat=abc'), 'crm.firmy');
    assert.equal(strankaAdresy(spravce, '/prace'), 'prace.muj-cas');
    assert.equal(strankaAdresy(spravce, '/prace/ukoly/12'), 'prace.ukoly');
  });

  test('odkaz menu s vlastní adresou je vlastní stránka', () => {
    assert.equal(strankaAdresy(spravce, '/ucetnictvi/zalohove-faktury'), 'ucetnictvi.zalohove-faktury');
  });

  test('mimo menu: položka katalogu podle adresy včetně vedlejších', () => {
    assert.equal(strankaAdresy(spravce, '/trade'), 'trade.prehled');
    assert.equal(strankaAdresy(spravce, '/crm/smlouvy/5'), 'crm.firmy');
    assert.equal(strankaAdresy(spravce, '/nastaveni/notifikace'), 'monitoring.healthchecky');
  });

  test('stránka schovaná v menu pod jinou se počítá jako ta druhá, kdo vidí obě', () => {
    const zbozi = '/ucetnictvi/vydane-objednavky/zbozi';
    assert.equal(strankaAdresy(spravce, zbozi), 'ucetnictvi.vydane-objednavky');
    const jenZbozi = clen({ 'ucetnictvi.vydane-objednavky': false }, { is_admin: true });
    assert.equal(strankaAdresy(jenZbozi, zbozi), 'ucetnictvi.vydane-objednavky-zbozi');
  });

  test('domovská stránka, profil, hledání, API a nesmysl nejsou stránka', () => {
    for (const url of ['/', '/?strana=monitoring', '/profil', '/hledat?q=x', '/api/prehled/finance', '/neexistuje', '', null]) {
      assert.equal(strankaAdresy(spravce, url), null, String(url));
    }
  });

  test('každá stránka menu i katalogu se dá zapsat a vykreslit', () => {
    // Správce s každým právem výslovně (Obchod má stránky defaultDeny).
    const vse = { id: 1, is_admin: true, access: Object.fromEntries(ACCESS_ITEMS.map(i => [i.key, true])) };
    vse.can = klic => isAllowed(vse, klic);
    for (const item of ACCESS_ITEMS) {
      if (item.key === 'home.prehled') continue;
      const klic = strankaAdresy(vse, item.path);
      assert.ok(klic, `${item.key}: ${item.path}`);
      assert.equal(vyberDlazdice(vse, [klic]).length, 1, `${item.key}: dlaždice`);
    }
  });
});

describe('zobrazení stránky', () => {
  const zaklad = { method: 'GET', statusCode: 200, contentType: 'text/html; charset=utf-8', secFetchDest: undefined };

  test('celá stránka HTML načtená prohlížečem (i bez hlavičky)', () => {
    assert.equal(jeZobrazeniStranky(zaklad), true);
    assert.equal(jeZobrazeniStranky({ ...zaklad, secFetchDest: 'document' }), true);
  });

  test('ne fetch, iframe, JSON, přesměrování, chyba ani POST', () => {
    assert.equal(jeZobrazeniStranky({ ...zaklad, secFetchDest: 'empty' }), false);
    assert.equal(jeZobrazeniStranky({ ...zaklad, secFetchDest: 'iframe' }), false);
    assert.equal(jeZobrazeniStranky({ ...zaklad, contentType: 'application/json; charset=utf-8' }), false);
    assert.equal(jeZobrazeniStranky({ ...zaklad, contentType: undefined }), false);
    for (const statusCode of [302, 403, 404, 500]) assert.equal(jeZobrazeniStranky({ ...zaklad, statusCode }), false, String(statusCode));
    assert.equal(jeZobrazeniStranky({ ...zaklad, method: 'POST' }), false);
    assert.equal(jeZobrazeniStranky({ ...zaklad, method: 'HEAD' }), false);
  });
});

describe('výběr dlaždic', () => {
  const NAVSTEVY = ['crm.firmy', 'ucetnictvi.uctenky', 'nastaveni.firma', 'neznama.stranka', 'trade.prehled', 'obchod.katalog', 'prace.ukoly', 'crm.kontakty'];

  test('od nejnovější, nejvýš jeden řádek, s popisem sekce a ikonou', () => {
    const d = vyberDlazdice(spravce, NAVSTEVY);
    assert.equal(d.length, POCET_DLAZDIC);
    assert.deepEqual(d.map(x => x.href), ['/crm/firmy', '/ucetnictvi/uctenky', '/nastaveni/firma', '/trade']);
    assert.deepEqual(d[0], { href: '/crm/firmy', nazev: 'Firmy', popis: 'CRM', sekce: 'crm', ikona: ikonaSekce('crm') });
    assert.equal(vyberDlazdice(spravce, ['ucetnictvi.prijate-faktury'])[0].popis, 'Účetnictví · Faktury');
    assert.equal(vyberDlazdice(spravce, ['projekty.seznam'])[0].popis, '', 'samostatná sekce název neopakuje');
  });

  test('jen stránky, které člověk teď smí', () => {
    // Člen bez role správce: Nastavení je adminOnly, Katalog defaultDeny,
    // Účtenky výslovně zakázané.
    const d = vyberDlazdice(clen({ 'ucetnictvi.uctenky': false }), NAVSTEVY);
    assert.deepEqual(d.map(x => x.href), ['/crm/firmy', '/trade', '/prace/ukoly', '/crm/kontakty']);
  });

  test('omezený na podprojekty nevidí stránky bez dat e-shopu', () => {
    const d = vyberDlazdice(clen({}, { jen_vybrane_eshopy: true }), ['ucetnictvi.banka', 'monitoring.vps', 'ucetnictvi.objednavky']);
    assert.deepEqual(d.map(x => x.href), ['/ucetnictvi/objednavky']);
  });

  test('odkaz menu se řídí svým právem', () => {
    assert.equal(vyberDlazdice(clen(), ['ucetnictvi.zalohove-faktury']).length, 1);
    assert.equal(vyberDlazdice(clen({ 'ucetnictvi.vydane-faktury': false }), ['ucetnictvi.zalohove-faktury']).length, 0);
  });

  test('výjimka z can dlaždici jen schová', () => {
    const vadny = { id: 3, is_admin: true, can: () => { throw new Error('x'); } };
    assert.deepEqual(vyberDlazdice(vadny, NAVSTEVY), []);
  });
});

describe('proti serveru', { skip: PRESKOCIT }, () => {
  let sql;
  const sid = [];
  const uzivatele = [];

  const zaloz = async (jmeno, { admin = false, zakazane = [] } = {}) => {
    const r = crypto.randomBytes(4).toString('hex');
    const [u] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin, first_name)
                          VALUES (${`${jmeno}-${r}@example.invalid`}, 'x', TRUE, ${admin}, ${jmeno}) RETURNING id`;
    uzivatele.push(u.id);
    for (const klic of zakazane) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, FALSE)`;
    const p = await prihlas(sql, u.id);
    sid.push(p.sid);
    return { id: u.id, ...pozadavky(p.cookie), cookie: p.cookie };
  };
  const navstevy = async (id) => (await sql`
    SELECT stranka FROM user_naposledy WHERE user_id = ${id} ORDER BY otevreno DESC, stranka`).map(r => r.stranka);
  // Zápis běží v onResponse, po odeslání odpovědi: chvíli na něj počkat.
  const pockej = async (id, pocet) => {
    for (let i = 0; i < 50; i++) {
      const v = await navstevy(id);
      if (v.length >= pocet) return v;
      await new Promise(r => setTimeout(r, 20));
    }
    return navstevy(id);
  };
  const dlazdice = html => [...(html.split('class="dod"')[1] ?? '').split('</div>')[0].matchAll(/<a href="([^"]+)"/g)].map(m => m[1]);

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
  });

  after(async () => {
    if (!sql) return;
    for (const s of sid) await sql`DELETE FROM session WHERE sid = ${s}`;
    for (const id of uzivatele) {
      await sql`DELETE FROM user_access WHERE user_id = ${id}`;
      await sql`DELETE FROM users WHERE id = ${id}`;
    }
    await sql.end();
  });

  test('nový člověk: prázdný řádek s vysvětlením', async () => {
    const novy = await zaloz('novy', { zakazane: ['monitoring.vps'] });
    const html = await (await novy.get('/')).text();
    assert.match(html, /domov-sekce-nazev">Naposledy otevřené</);
    assert.match(html, /class="dod-prazdne"/);
    assert.doesNotMatch(html, /Rychlé odkazy|coolify\.seil\.space|platform\.claude\.com/, 'bez Monitoringu ani nástroje správy');
    assert.deepEqual(await navstevy(novy.id), [], 'domovská stránka sama se nezapíše');
  });

  test('otevřené stránky se zapíšou a domovská stránka je ukáže od nejnovější', async () => {
    const u = await zaloz('navstevnik', { zakazane: ['monitoring.vps'] });
    for (const p of ['/crm/firmy', '/prace/ukoly', '/crm/kontakty', '/crm/firmy?hledat=x']) {
      const res = await u.get(p);
      assert.equal(res.status, 200, p);
      await res.text();
      await new Promise(r => setTimeout(r, 15));   // otevreno se liší, pořadí je jednoznačné
    }
    assert.deepEqual(await pockej(u.id, 3), ['crm.firmy', 'crm.kontakty', 'prace.ukoly']);
    const html = await (await u.get('/')).text();
    assert.deepEqual(dlazdice(html), ['/crm/firmy', '/crm/kontakty', '/prace/ukoly']);
    assert.doesNotMatch(html, /class="dod-prazdne"/);
  });

  test('fetch z prohlížeče, JSON, 403 a 404 se nezapíšou', async () => {
    const u = await zaloz('fetch', { zakazane: ['monitoring.vps', 'crm.kontakty'] });
    await (await fetch(BASE + '/crm/firmy', { headers: { cookie: u.cookie, 'sec-fetch-dest': 'empty' }, redirect: 'manual' })).text();
    assert.equal((await u.get('/crm/kontakty')).status, 403);
    assert.equal((await u.get('/crm/firmy/neexistuje-0000')).status, 404);
    await (await u.get('/api/prehled/finance')).text();
    await (await u.get('/prace/ukoly')).text();   // značka: po ní už nic nečeká
    assert.deepEqual(await pockej(u.id, 1), ['prace.ukoly']);
  });

  test('o právo přijde: dlaždice hned zmizí, záznam zůstane', async () => {
    const u = await zaloz('ztrata', { zakazane: ['monitoring.vps'] });
    await (await u.get('/crm/kontakty')).text();
    await pockej(u.id, 1);
    await (await u.get('/crm/firmy')).text();
    await pockej(u.id, 2);
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, 'crm.kontakty', FALSE)`;
    const html = await (await u.get('/')).text();
    assert.deepEqual(dlazdice(html), ['/crm/firmy']);
    assert.equal((await navstevy(u.id)).length, 2);
  });

  test('s Monitoringem: dlaždice na stránce Monitoring, nástroje správy v její hlavičce', async () => {
    const s = await zaloz('spravce', { admin: true });
    await (await s.get('/ucetnictvi/uctenky')).text();
    await pockej(s.id, 1);
    const html = await (await s.get('/')).text();
    const monitoring = html.split('id="strana-monitoring"')[1];
    assert.ok(monitoring, 'správce má stránku Monitoring');
    assert.deepEqual(dlazdice(monitoring), ['/ucetnictvi/uctenky']);
    assert.match(monitoring, /class="dc-pozn dod-nastroje"><a href="https:\/\/coolify\.seil\.space\/"/);
    assert.match(monitoring, /platform\.claude\.com/);
  });
});
