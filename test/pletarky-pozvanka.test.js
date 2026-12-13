// Pozvánka pletařky k nastavení hesla (src/pletarky-pozvanka.js, plán A5)
// proti falešnému e-shopu na náhodném portu 127.0.0.1.
//
// Kontrakt: One SEIL → POST {shops.url}/api/auth/pozvanka, hlavička
// x-webhook-secret, Content-Type: application/json, tělo { email }.
// E-shop odpoví 200 { ok: true }, 409 kod ma-heslo, 404 kod nenalezeno,
// 429 kod limit, 401 kod spatne-tajemstvi, 503 kod bez-tajemstvi, 502 kod
// email-neodesel nebo seil-nedostupny.
//
// Část A volá pozadejEshopOPozvanku() a poslatPozvanku() přímo s lokální
// databází; log je zachycený objekt a nesmí v něm být e-mail ani jméno.
// Část B jde přes routu POST /crm/pletarky/:id/pozvanka běžícího serveru.
// Údaje jsou smyšlené (pletarky-test.cz), test po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/pletarky-pozvanka.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { closeAll } from '../src/db.js';
import { pozadejEshopOPozvanku, poslatPozvanku, prekazkaPozvanky } from '../src/pletarky-pozvanka.js';

// Odpovědi falešného e-shopu podle režimu: [status, tělo]; tělo řetězcem = bez JSON.
const ODPOVEDI = {
  ok:                 [200, { ok: true }],
  'ma-heslo':         [409, { error: 'Účet už má heslo', kod: 'ma-heslo' }],
  nenalezeno:         [404, { error: 'Účet nenalezen', kod: 'nenalezeno' }],
  'stary-eshop':      [404, 'Not Found'],
  limit:              [429, { error: 'Příliš mnoho pozvánek', kod: 'limit' }],
  'spatne-tajemstvi': [401, { error: 'Neplatné tajemství', kod: 'spatne-tajemstvi' }],
  'bez-tajemstvi':    [503, { error: 'E-shop nemá tajemství', kod: 'bez-tajemstvi' }],
  proxy:              [502, 'Bad Gateway'],
  'email-neodesel':   [502, { error: 'E-mail neodešel', kod: 'email-neodesel' }],
  'seil-nedostupny':  [502, { error: 'One SEIL neodpověděl', kod: 'seil-nedostupny' }],
  'spatna-data':      [400, { error: 'Neplatná data', kod: 'neplatna-data' }],
};

describe('pozvánka pletařky k heslu', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const SECRET = crypto.randomBytes(32).toString('hex');
  const prijate = [];
  const uklid = { shops: [], kontakty: [], users: [], sids: [] };
  let rezim = 'ok';
  let eshop; let url; let sql;
  let shop; let bezTajemstvi; let bezAdresy; let spatnaAdresa; let zavreny; let bezPletarek;

  // Zachycený log: každé volání { uroven, data, zprava }.
  const zaznamy = [];
  const log = Object.fromEntries(['info', 'warn', 'error'].map((uroven) =>
    [uroven, (data, zprava) => zaznamy.push({ uroven, data, zprava })]));

  const nastav = (novy) => { rezim = novy; prijate.length = 0; };
  const radek = async (id) => (await sql`SELECT * FROM pletarky WHERE id = ${id}`)[0];

  /** pletarky: brána pletařek (shop_poptavky.vyrobni_kroky). */
  async function zalozEshop(nazev, { adresa = url, tajemstvi = SECRET, pletarky = true } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, webhook_secret, active, email_from_name, email_from_address)
      VALUES (${`test-plet-poz-${nazev}-${r}`}, ${`Test pozvánky ${nazev} ${r}`}, ${adresa}, ${tajemstvi}, TRUE, '', '')
      RETURNING id`;
    uklid.shops.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${s.id}, ${pletarky})`;
    return s;
  }

  /** Pletařka s registrovaným a aktivním účtem (nebo podle voleb). */
  async function pletarka(jmeno, {
    eshopId = shop.id, aktivni = true, bezEmailu = false, profilSmazan = null,
    stav = profilSmazan ? 'nespolupracuje' : 'spolupracuje',
  } = {}) {
    const email = bezEmailu ? null : `pozvanka-${jmeno}-${r}@pletarky-test.cz`;
    const contactId = `test_plet_poz_${crypto.randomBytes(6).toString('hex')}`;
    await sql`INSERT INTO crm_contacts (id, email, first_name, last_name, source)
              VALUES (${contactId}, ${email}, 'Testovací', ${`Pozvaná ${jmeno}`}, 'test')`;
    uklid.kontakty.push(contactId);
    await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, active, password_backup, first_name, last_name)
              VALUES (${contactId}, ${eshopId}, TRUE, ${aktivni}, '', 'Testovací', ${`Pozvaná ${jmeno}`})`;
    const id = `test_plet_poz_${crypto.randomBytes(6).toString('hex')}`;
    await sql`INSERT INTO pletarky ${sql({
      id, contact_id: contactId, shop_id: eshopId, zdroj: 'obsluha', smazat_po: '2028-12-31',
      stav, profil_smazan_at: profilSmazan,
    })}`;
    return { id, contactId, email };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    eshop = http.createServer((req, res) => {
      let telo = '';
      req.setEncoding('utf8');
      req.on('data', (kus) => { telo += kus; });
      req.on('end', () => {
        let body = telo;
        try { body = JSON.parse(telo); } catch { /* nechat text */ }
        prijate.push({ method: req.method, url: req.url, secret: req.headers['x-webhook-secret'], typ: req.headers['content-type'], body });
        if (rezim === 'visi') return; // časový limit: e-shop neodpoví
        if (rezim === 'presmerovani') {
          res.writeHead(302, { location: `${url}/jinam` });
          return res.end();
        }
        const [status, odpoved] = ODPOVEDI[rezim];
        res.writeHead(status, { 'content-type': typeof odpoved === 'string' ? 'text/plain' : 'application/json' });
        res.end(typeof odpoved === 'string' ? odpoved : JSON.stringify(odpoved));
      });
    });
    await new Promise((hotovo) => eshop.listen(0, '127.0.0.1', hotovo));
    url = `http://127.0.0.1:${eshop.address().port}`;

    // Port, na kterém nic neposlouchá (server se hned zavře).
    const prazdny = http.createServer();
    await new Promise((hotovo) => prazdny.listen(0, '127.0.0.1', hotovo));
    const volnyPort = prazdny.address().port;
    await new Promise((hotovo) => prazdny.close(hotovo));

    shop = await zalozEshop('dilna', { adresa: `${url}/` });
    bezTajemstvi = await zalozEshop('bez-tajemstvi', { tajemstvi: '' });
    bezAdresy = await zalozEshop('bez-adresy', { adresa: '' });
    spatnaAdresa = await zalozEshop('spatna-adresa', { adresa: 'dilna.pletarky-test.cz' });
    zavreny = await zalozEshop('zavreny', { adresa: `http://127.0.0.1:${volnyPort}` });
    // Adresa i tajemství v pořádku, jen pletařky vypnuté: bez brány by pozvánka odešla.
    bezPletarek = await zalozEshop('bez-pletarek', { pletarky: false });
  });

  after(async () => {
    eshop?.closeAllConnections();
    await new Promise((hotovo) => (eshop ? eshop.close(hotovo) : hotovo()));
    if (sql) {
      if (uklid.kontakty.length) await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
      if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
      if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
      if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
      await sql.end();
    }
    await closeAll();
  });

  // ── A) přímo ─────────────────────────────────────────────────

  test('kontrakt: POST /api/auth/pozvanka s tajemstvím, v těle jen e-mail; 200 = odesláno', async () => {
    nastav('ok');
    const email = `kontrakt-${r}@pletarky-test.cz`;
    const v = await pozadejEshopOPozvanku(log, shop.id, { email, pletarkaId: 'test-plet-kontrakt' });
    assert.deepEqual(v, { ok: true, httpStatus: 200 });
    assert.equal(prijate.length, 1);
    assert.deepEqual(prijate[0], { method: 'POST', url: '/api/auth/pozvanka', secret: SECRET, typ: 'application/json', body: { email } },
      'adresa e-shopu bez lomítka na konci');
    // E-shop jde předat i jako objekt s id.
    assert.deepEqual(await pozadejEshopOPozvanku(log, { id: shop.id }, { email, pletarkaId: 'x' }), { ok: true, httpStatus: 200 });
  });

  test('odpovědi e-shopu dají kód pro obsluhu', async () => {
    const pripady = [
      ['ma-heslo', 'ma-heslo', 409],
      ['nenalezeno', 'nenalezeno', 404],
      ['stary-eshop', 'bez-pozvanek', 404],
      ['limit', 'limit', 429],
      ['spatne-tajemstvi', 'spatne-tajemstvi', 401],
      ['bez-tajemstvi', 'eshop-bez-tajemstvi', 503],
      ['proxy', 'nedostupny', 502],
      ['email-neodesel', 'email-neodesel', 502],
      ['seil-nedostupny', 'seil-nedostupny', 502],
      ['spatna-data', 'chyba', 400],
      ['presmerovani', 'presmerovani', 302],
    ];
    for (const [novy, kod, httpStatus] of pripady) {
      nastav(novy);
      const v = await pozadejEshopOPozvanku(log, shop.id, { email: `odpovedi-${r}@pletarky-test.cz`, pletarkaId: 'test-plet-odpovedi' });
      assert.deepEqual(v, { ok: false, kod, httpStatus }, novy);
      assert.equal(prijate.length, 1, `${novy}: jeden požadavek, přesměrování se nenásleduje`);
    }
  });

  test('časový limit a nedostupný e-shop', async () => {
    nastav('visi');
    const zacatek = Date.now();
    let v = await pozadejEshopOPozvanku(log, shop.id, { email: `limit-${r}@pletarky-test.cz`, pletarkaId: 'test-plet-limit' }, { casovyLimit: 300 });
    assert.deepEqual(v, { ok: false, kod: 'casovy-limit' });
    assert.ok(Date.now() - zacatek < 5000, 'čeká se jen do časového limitu');
    assert.equal(prijate.length, 1);

    nastav('ok');
    v = await pozadejEshopOPozvanku(log, zavreny.id, { email: `zavreny-${r}@pletarky-test.cz`, pletarkaId: 'test-plet-zavreny' });
    assert.deepEqual(v, { ok: false, kod: 'nedostupny' });
  });

  test('bez adresy, tajemství nebo e-mailu nic neodejde', async () => {
    nastav('ok');
    const email = `nic-${r}@pletarky-test.cz`;
    assert.deepEqual(await pozadejEshopOPozvanku(log, bezAdresy.id, { email, pletarkaId: 'x' }), { ok: false, kod: 'chybi-adresa' });
    assert.deepEqual(await pozadejEshopOPozvanku(log, spatnaAdresa.id, { email, pletarkaId: 'x' }), { ok: false, kod: 'chybi-adresa' });
    assert.deepEqual(await pozadejEshopOPozvanku(log, 999_999_999, { email, pletarkaId: 'x' }), { ok: false, kod: 'chybi-adresa' });
    assert.deepEqual(await pozadejEshopOPozvanku(log, bezTajemstvi.id, { email, pletarkaId: 'x' }), { ok: false, kod: 'chybi-tajemstvi' });
    assert.deepEqual(await pozadejEshopOPozvanku(log, shop.id, { email: '', pletarkaId: 'x' }), { ok: false, kod: 'bez-emailu' });
    assert.deepEqual(await pozadejEshopOPozvanku(log, shop.id, { email: null, pletarkaId: 'x' }), { ok: false, kod: 'bez-emailu' });
    assert.equal(prijate.length, 0);

    assert.equal(await prekazkaPozvanky(sql, shop.id), null);
    assert.equal(await prekazkaPozvanky(sql, bezAdresy.id), 'chybi-adresa');
    assert.equal(await prekazkaPozvanky(sql, spatnaAdresa.id), 'chybi-adresa');
    assert.equal(await prekazkaPozvanky(sql, bezTajemstvi.id), 'chybi-tajemstvi');
    assert.equal(await prekazkaPozvanky(sql, bezPletarek.id), 'bez-pletarek');
  });

  test('poslatPozvanku: zapíše čas odeslání, druhý klik do minuty nic nepošle', async () => {
    const p = await pletarka('dvojklik');
    nastav('ok');
    let v = await poslatPozvanku(sql, p.id, { log });
    assert.deepEqual(v, { ok: true, httpStatus: 200 });
    assert.deepEqual(prijate.map((x) => x.body), [{ email: p.email }]);
    const cas = (await radek(p.id)).pozvanka_odeslana_at;
    assert.ok(cas instanceof Date && Math.abs(cas.getTime() - Date.now()) < 60_000);

    v = await poslatPozvanku(sql, p.id, { log });
    assert.deepEqual(v, { ok: false, kod: 'brzy' });
    assert.equal(prijate.length, 1, 'druhý klik nic neposlal');
    assert.equal((await radek(p.id)).pozvanka_odeslana_at.getTime(), cas.getTime());

    // Dva kliky naráz: zámek řádku pustí jen jeden.
    await sql`UPDATE pletarky SET pozvanka_odeslana_at = NOW() - INTERVAL '5 minutes' WHERE id = ${p.id}`;
    nastav('ok');
    const vysledky = await Promise.all([poslatPozvanku(sql, p.id, { log }), poslatPozvanku(sql, p.id, { log })]);
    assert.deepEqual(vysledky.map((x) => x.ok ? 'ok' : x.kod).sort(), ['brzy', 'ok']);
    assert.equal(prijate.length, 1);
  });

  test('poslatPozvanku: když e-shop pozvánku nepošle, vrátí se původní čas odeslání', async () => {
    const p = await pletarka('obnova');
    const puvodni = new Date(Date.now() - 10 * 60_000);
    await sql`UPDATE pletarky SET pozvanka_odeslana_at = ${puvodni} WHERE id = ${p.id}`;
    for (const novy of ['ma-heslo', 'nenalezeno', 'limit', 'spatne-tajemstvi', 'bez-tajemstvi', 'proxy', 'email-neodesel', 'presmerovani']) {
      nastav(novy);
      const v = await poslatPozvanku(sql, p.id, { log });
      assert.equal(v.ok, false, novy);
      assert.equal(prijate.length, 1, novy);
      assert.equal((await radek(p.id)).pozvanka_odeslana_at.getTime(), puvodni.getTime(), `${novy}: čas odeslání se vrátil`);
    }
    nastav('visi');
    assert.deepEqual(await poslatPozvanku(sql, p.id, { log, casovyLimit: 300 }), { ok: false, kod: 'casovy-limit' });
    assert.equal((await radek(p.id)).pozvanka_odeslana_at.getTime(), puvodni.getTime(), 'i po časovém limitu');

    // Bez dřívější pozvánky zůstane prázdný a další pokus hned projde.
    await sql`UPDATE pletarky SET pozvanka_odeslana_at = NULL WHERE id = ${p.id}`;
    nastav('limit');
    assert.deepEqual(await poslatPozvanku(sql, p.id, { log }), { ok: false, kod: 'limit', httpStatus: 429 });
    assert.equal((await radek(p.id)).pozvanka_odeslana_at, null);
    nastav('ok');
    assert.deepEqual(await poslatPozvanku(sql, p.id, { log }), { ok: true, httpStatus: 200 });
    assert.ok((await radek(p.id)).pozvanka_odeslana_at instanceof Date);
  });

  test('poslatPozvanku: záznam, neaktivní účet, kontakt bez e-mailu a e-shop bez tajemství nic nepošlou ani nezapíšou', async () => {
    nastav('ok');
    const pripady = [
      [await pletarka('zaznam', { profilSmazan: new Date() }), 'zaznam'],
      [await pletarka('neaktivni', { aktivni: false }), 'ucet'],
      [await pletarka('bez-emailu', { bezEmailu: true }), 'bez-emailu'],
      [await pletarka('bez-tajemstvi', { eshopId: bezTajemstvi.id }), 'chybi-tajemstvi'],
      [await pletarka('bez-adresy', { eshopId: bezAdresy.id }), 'chybi-adresa'],
    ];
    for (const [p, kod] of pripady) {
      assert.deepEqual(await poslatPozvanku(sql, p.id, { log }), { ok: false, kod }, kod);
      assert.equal((await radek(p.id)).pozvanka_odeslana_at, null, kod);
    }
    assert.equal(prijate.length, 0);
    assert.equal(await poslatPozvanku(sql, 'neexistuje', { log }), null);
  });

  test('poslatPozvanku: e-shop s vypnutými pletařkami a pletařka Nespolupracuje nic nepošlou ani nezapíšou', async () => {
    nastav('ok');
    const brana = await pletarka('bez-pletarek', { eshopId: bezPletarek.id });
    const drive = new Date(Date.now() - 10 * 60_000);
    await sql`UPDATE pletarky SET pozvanka_odeslana_at = ${drive} WHERE id = ${brana.id}`;
    assert.deepEqual(await poslatPozvanku(sql, brana.id, { log }), { ok: false, kod: 'bez-pletarek' });
    assert.equal((await radek(brana.id)).pozvanka_odeslana_at.getTime(), drive.getTime(), 'čas odeslání se nezměnil');

    const vyrazena = await pletarka('nespolupracuje', { stav: 'nespolupracuje' });
    assert.deepEqual(await poslatPozvanku(sql, vyrazena.id, { log }), { ok: false, kod: 'nespolupracuje' });
    assert.equal((await radek(vyrazena.id)).pozvanka_odeslana_at, null, 'pojistka proti dvojkliku se nezapsala');
    assert.equal(prijate.length, 0, 'falešný e-shop nedostal žádné volání');
  });

  test('log: jen id pletařky, HTTP stav a kód, nikdy e-mail ani jméno', () => {
    assert.ok(zaznamy.length >= 10, `zachyceno ${zaznamy.length} záznamů`);
    const text = JSON.stringify(zaznamy);
    assert.ok(!text.includes('@'), 'v logu není e-mail');
    assert.ok(!/Testovací|Pozvaná/.test(text), 'v logu není jméno');
    for (const { data } of zaznamy) {
      for (const klic of Object.keys(data)) assert.ok(['pletarka', 'status', 'kod', 'shopId', 'chyba', 'err'].includes(klic), klic);
    }
  });

  // ── B) přes routu běžícího serveru ───────────────────────────

  test('routa: tlačítko na detailu, odeslání, druhý klik a odpověď ma-heslo', async () => {
    await serverBezi();
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`plet-poz-${r}@example.invalid`}, 'x', 'Test', 'Pozvánky', TRUE) RETURNING id`;
    uklid.users.push(u.id);
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    const { get, post } = pozadavky(cookie);
    const p = await pletarka('routa');
    // Detail má v adrese veřejné ID (src/verejne-adresy.js), i v přesměrování po akci.
    const detail = await verejna(sql, `/crm/pletarky/${encodeURIComponent(p.id)}`);
    assert.notEqual(detail, `/crm/pletarky/${encodeURIComponent(p.id)}`, 'pletařka má veřejné ID');

    let html = await (await get(detail)).text();
    assert.ok(html.includes('Poslat pozvánku k heslu</button>'));
    assert.ok(html.includes(`Poslat na ${p.email} e-mail s odkazem k nastavení hesla?`));

    nastav('ok');
    let res = await post(`${detail}/pozvanka`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${detail}?pozvanka=odeslana`);
    assert.equal(prijate.length, 1);
    assert.deepEqual([prijate[0].secret, prijate[0].body], [SECRET, { email: p.email }]);
    html = await (await get(res.headers.get('location'))).text();
    assert.ok(html.includes('Pozvánka k nastavení hesla odešla.'));

    res = await post(`${detail}/pozvanka`);
    assert.equal(res.headers.get('location'), `${detail}?pozvanka=brzy`);
    assert.equal(prijate.length, 1);

    await sql`UPDATE pletarky SET pozvanka_odeslana_at = NOW() - INTERVAL '5 minutes' WHERE id = ${p.id}`;
    const [{ puvodni }] = await sql`SELECT pozvanka_odeslana_at::text AS puvodni FROM pletarky WHERE id = ${p.id}`;
    nastav('ma-heslo');
    res = await post(`${detail}/pozvanka`);
    assert.equal(res.headers.get('location'), `${detail}?pozvanka=ma-heslo`);
    const [{ ted }] = await sql`SELECT pozvanka_odeslana_at::text AS ted FROM pletarky WHERE id = ${p.id}`;
    assert.equal(ted, puvodni, 'čas odeslání se vrátil i s mikrosekundami');
    html = await (await get(res.headers.get('location'))).text();
    assert.ok(html.includes('Heslo už má, pozvánka neodešla.'));

    nastav('email-neodesel');
    res = await post(`${detail}/pozvanka`);
    assert.equal(res.headers.get('location'), `${detail}?pozvanka=email-neodesel`);
    html = await (await get(res.headers.get('location'))).text();
    assert.ok(html.includes('E-mail s pozvánkou z e-shopu neodešel a dřívější odkazy přestaly platit.'));
    assert.equal((await post('/crm/pletarky/neexistuje/pozvanka')).status, 404);

    // Vyřazená pletařka: místo tlačítka vysvětlení, routa nic nepošle.
    const vyrazena = await pletarka('routa-vyrazena', { stav: 'nespolupracuje' });
    const detailVyrazene = await verejna(sql, `/crm/pletarky/${encodeURIComponent(vyrazena.id)}`);
    html = await (await get(detailVyrazene)).text();
    assert.ok(!html.includes('Poslat pozvánku k heslu</button>'));
    assert.ok(html.includes('Pletařka nespolupracuje, pozvánka pro pletařky se jí neposílá.'));
    nastav('ok');
    res = await post(`${detailVyrazene}/pozvanka`);
    assert.equal(res.headers.get('location'), `${detailVyrazene}?pozvanka=nespolupracuje`);
    html = await (await get(res.headers.get('location'))).text();
    assert.ok(html.includes('K zákaznickému účtu se dostane přes Zapomenuté heslo.'));
    assert.equal((await radek(vyrazena.id)).pozvanka_odeslana_at, null);

    // E-shop s vypnutými pletařkami: tlačítko řekne proč, routa nic nepošle.
    const brana = await pletarka('routa-brana', { eshopId: bezPletarek.id });
    const detailBrany = await verejna(sql, `/crm/pletarky/${encodeURIComponent(brana.id)}`);
    html = await (await get(detailBrany)).text();
    assert.ok(!html.includes('Poslat pozvánku k heslu</button>'));
    assert.ok(html.includes('E-shop nemá zapnuté pletařky (Nastavení → Eshopy → Poptávky → Výrobní kroky), pozvánka by profil nenašla.'));
    res = await post(`${detailBrany}/pozvanka`);
    assert.equal(res.headers.get('location'), `${detailBrany}?pozvanka=bez-pletarek`);
    assert.equal((await radek(brana.id)).pozvanka_odeslana_at, null);
    assert.equal(prijate.length, 0, 'falešný e-shop nedostal žádné volání');
  });
});
