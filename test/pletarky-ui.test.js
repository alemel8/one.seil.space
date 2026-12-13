// CRM → Pletařky proti běžícímu serveru a lokální databázi: práva, seznam
// (záložky, filtry, nákupy se slevou za 90 dní), ruční založení, uložení
// detailu (jen sloupce formuláře), ruční potvrzení e-mailu, ukázky práce,
// smazání profilu (i s rozpracovanou zakázkou) a záložka Pletařka s odznaky
// v Kontaktech.
//
// Pozvánku k heslu s falešným e-shopem testuje test/pletarky-pozvanka.test.js,
// šablony bez serveru test/render-pletarky.test.js. Data jsou smyšlená
// (adresy na pletarky-test.cz) a test je po sobě uklidí i se soubory ukázek.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/pletarky-ui.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { LHUTA_MESICU } from '../src/pletarky.js';
import { pridejMesice, zalozPoptavku } from '../src/poptavky.js';
import { prazskeDatum } from '../src/prazsky-cas.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';
import { upsertCustomerToCRM } from '../src/routes/eshop-api.js';
import { closeAll } from '../src/db.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const DEN = 86_400_000;
const pred = (dni) => new Date(Date.now() - dni * DEN);
const denPred = (dni) => prazskeDatum(pred(dni));
const BADGE_PLETARKA = />Pletařka<\/span>/;

describe('CRM → Pletařky proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], kontakty: [], emaily: [] };
  let sql; let shop; let spravce; let bezPrava;

  const email = (jmeno) => {
    const e = `${jmeno}-${r}@pletarky-test.cz`;
    uklid.emaily.push(e);
    return e;
  };
  const radek = async (id) => (await sql`SELECT *, smazat_po::text AS smazat_po_text FROM pletarky WHERE id = ${id}`)[0];
  // Detail pletařky i kontaktu má v adrese veřejné ID (src/verejne-adresy.js).
  // Testovací záznamy si ho pamatují podle id, detail() a kontaktAdr() skládají
  // adresu jako server, stara() je adresa se starým id.
  const verejnePletarky = new Map();
  const verejneKontakty = new Map();
  const vypis = (mapa, id) => mapa.get(id) ?? assert.fail(`veřejné ID pro ${id} test nezná`);
  const detail = (id) => `/crm/pletarky/${vypis(verejnePletarky, id)}`;
  const stara = (id) => `/crm/pletarky/${encodeURIComponent(id)}`;
  const kontaktAdr = (id) => `/crm/kontakty/${vypis(verejneKontakty, id)}`;
  /** Id pletařky z přesměrování po založení (Location s veřejným ID). */
  const idZAdresy = async (res) => {
    const verejne = (res.headers.get('location') || '').split('?')[0].split('/').pop();
    const [p] = await sql`SELECT id, public_id FROM pletarky WHERE public_id = ${verejne}`;
    assert.ok(p, `Location ${res.headers.get('location')} nemá veřejné ID pletařky`);
    verejnePletarky.set(p.id, p.public_id);
    return p.id;
  };

  async function uzivatel(jmeno, { admin = false, zakazat = [] } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`plet-${jmeno}-${r}@example.invalid`}, 'x', 'Test', ${jmeno}, ${admin}) RETURNING id`;
    uklid.users.push(u.id);
    for (const klic of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { id: u.id, cookie, req: pozadavky(cookie) };
  }

  /** Kontakt s účtem v testovacím e-shopu: ucet 'registrovany', 'host' (objednávka bez registrace), nebo null. */
  async function kontakt(jmeno, { ucet = 'registrovany', heslo = '', krestni = 'Testovací', telefon = '+420 777 000 111' } = {}) {
    const mail = email(jmeno);
    const contactId = `test_plet_${crypto.randomBytes(6).toString('hex')}`;
    const [c] = await sql`INSERT INTO crm_contacts (id, email, first_name, last_name, source)
              VALUES (${contactId}, ${mail}, ${krestni}, ${`Pletařka ${jmeno}`}, 'test') RETURNING public_id`;
    uklid.kontakty.push(contactId);
    verejneKontakty.set(contactId, c.public_id);
    if (ucet) {
      await sql`
        INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, active, password_backup, first_name, last_name, phone)
        VALUES (${contactId}, ${shop.id}, ${ucet === 'registrovany'}, TRUE, ${heslo}, ${krestni}, ${`Pletařka ${jmeno}`}, ${telefon})`;
    }
    return { contactId, email: mail };
  }

  /** Profil pletařky k registrovanému účtu, jak ho zakládá import nebo obsluha. */
  async function pletarka(jmeno, {
    stav = 'spolupracuje', registrovana = new Date(), smazatPo = '2028-12-31', dovednosti = ['ponozky'],
    kapacita = '1', region = 'Vysočina', heslo = '', overen = null, profilSmazan = null,
  } = {}) {
    const k = await kontakt(jmeno, { heslo });
    const id = `test_plet_${crypto.randomBytes(6).toString('hex')}`;
    const [p] = await sql`INSERT INTO pletarky ${sql({
      id, contact_id: k.contactId, shop_id: shop.id, stav, zdroj: 'obsluha', dovednosti, kapacita, region,
      registrovana_at: registrovana, smazat_po: smazatPo, email_overen_at: overen, profil_smazan_at: profilSmazan,
      souhlas_text: 'telefonicky (test)', souhlas_at: registrovana,
    })} RETURNING public_id`;
    verejnePletarky.set(id, p.public_id);
    return { ...k, id };
  }

  /** Nahrání ukázek jako formulář na detailu (multipart, pole soubory). */
  const nahraj = (id, soubory) => {
    const fd = new FormData();
    for (const s of soubory) fd.append('soubory', new Blob([s.buf], { type: s.mime }), s.nazev);
    return fetch(`${BASE}${detail(id)}/prilohy`, { method: 'POST', headers: { cookie: spravce.cookie }, body: fd, redirect: 'manual' });
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-plet-ui-${r}`}, ${`Test Dílna ${r}`}, 'https://dilna.pletarky-test.cz', TRUE, '', '')
      RETURNING id, name`;
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shop.id}, TRUE)`;
    spravce = await uzivatel('spravce', { admin: true });
    bezPrava = await uzivatel('bez-prava', { zakazat: ['crm.pletarky'] });
  });

  after(async () => {
    if (!sql) return;
    if (shop) {
      const soubory = await sql`
        SELECT a.path FROM attachments a JOIN pletarky p ON p.id = a.pletarka_id WHERE p.shop_id = ${shop.id}`;
      await sql`DELETE FROM shop_orders WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM poptavky WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty}) OR LOWER(email) = ANY(${uklid.emaily})`;
      await sql`DELETE FROM shops WHERE id = ${shop.id}`;
      for (const { path: soubor } of soubory) await deleteAttachment(soubor).catch(() => {});
    }
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
    await closeAll();
  });

  test('bez práva crm.pletarky: seznam, detail i akce 403, v Kontaktech ani záložka, ani odznak', async () => {
    const p = await pletarka('prava');
    const { get, post } = bezPrava.req;
    // Stará i veřejná adresa: 403, žádné přesměrování na veřejné ID.
    const adresy = [stara(p.id), detail(p.id)];
    for (const cesta of ['/crm/pletarky', `/crm/pletarky?tab=vse&q=${r}`, ...adresy.flatMap((d) => [d, `${d}?upravit=1`])]) {
      assert.equal((await get(cesta)).status, 403, cesta);
    }
    for (const cesta of ['/crm/pletarky/vytvorit', ...adresy.flatMap((d) => [d, `${d}/potvrdit-email`, `${d}/pozvanka`,
      `${d}/smazat`, `${d}/prilohy/1/smazat`])]) {
      assert.equal((await post(cesta, { region: 'Jinde', email: email('prava-nova'), jmeno: 'X', souhlas_text: 'x' })).status, 403, cesta);
    }
    const ulozena = await radek(p.id);
    assert.ok(ulozena, 'profil zůstal');
    assert.equal(ulozena.region, 'Vysočina');
    assert.equal(ulozena.email_overen_at, null);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM crm_contacts WHERE email = ${`prava-nova-${r}@pletarky-test.cz`}`)[0].n, 0);

    let html = await (await get(`${kontaktAdr(p.contactId)}?tab=pletarka`)).text();
    assert.ok(!html.includes('tab=pletarka'), 'bez práva záložka Pletařka není');
    assert.ok(!html.includes('Detail pletařky'));
    assert.doesNotMatch(html, BADGE_PLETARKA);
    assert.ok(html.includes('>Registrovaný</span>'), 'registrace v Dílně dá odznak Registrovaný');
    assert.ok(!html.includes('href="/crm/pletarky"'), 'bez práva ani položka v menu');

    html = await (await get(`/crm/kontakty?q=${encodeURIComponent(p.email)}`)).text();
    assert.ok(html.includes(kontaktAdr(p.contactId)));
    assert.doesNotMatch(html, BADGE_PLETARKA);
  });

  test('seznam: záložky, filtry a nákupy se slevou za 90 dní', async () => {
    const nova = await pletarka('nova', {
      heslo: 'PWDHASH:$2b$04$jen-pro-test', overen: new Date(), dovednosti: ['svetry', 'cepice'], kapacita: '4+', region: 'Jihomoravský kraj',
    });
    const bezNakupu = await pletarka('bez-nakupu');
    const vyrazena = await pletarka('vyrazena', { stav: 'nespolupracuje', registrovana: pred(60) });
    const stara = await pletarka('stara', { registrovana: pred(800), smazatPo: denPred(2) });

    // Se slevou pro pletařky za 90 dní: jedna objednávka podle kontaktu, druhá
    // podle e-mailu (host). Starší, stornovaná a jiná sleva se nepočítají.
    const objednavka = async (cislo, { kontaktId = null, mail = '', vytvoreno = new Date(), stav = 'Nová', polozky }) => {
      const id = `test_plet_obj_${r}_${cislo}`;
      await sql`
        INSERT INTO shop_orders (id, shop_id, order_number, crm_contact_id, email, created_at, status)
        VALUES (${id}, ${shop.id}, ${`PL${r}${cislo}`}, ${kontaktId}, ${mail}, ${vytvoreno}, ${stav})`;
      for (const [sku, name, price, quantity = 1] of polozky) {
        await sql`INSERT INTO shop_order_items (order_id, sku, name, price, quantity) VALUES (${id}, ${sku}, ${name}, ${price}, ${quantity})`;
      }
    };
    const sleva = (castka) => ['SLEVA-REG', 'Sleva pro pletařky (8 %)', -castka];
    await objednavka(1, { kontaktId: nova.contactId, polozky: [['VLNA-1', 'Vlna merino', 500, 2], sleva(200)] });
    await objednavka(2, { mail: nova.email.toUpperCase(), polozky: [sleva(140)] });
    await objednavka(3, { kontaktId: nova.contactId, vytvoreno: pred(100), polozky: [sleva(50)] });
    await objednavka(4, { kontaktId: nova.contactId, stav: 'Stornována', polozky: [sleva(70)] });
    await objednavka(5, { kontaktId: nova.contactId, polozky: [['SLEVA-REG', 'Sleva za registraci', -30]] });

    const seznam = async (dotaz = '') => {
      const res = await spravce.req.get(`/crm/pletarky?q=${r}${dotaz ? '&' + dotaz : ''}`);
      assert.equal(res.status, 200, dotaz);
      return res.text();
    };
    const ma = (html, ...p) => p.every((x) => html.includes(x.email));
    const nema = (html, ...p) => p.every((x) => !html.includes(x.email));

    // Výchozí záložka Nové: registrace za 30 dní, od nejnovější
    let html = await seznam();
    assert.ok(ma(html, nova, bezNakupu) && nema(html, vyrazena, stara));
    assert.ok(html.indexOf(bezNakupu.email) < html.indexOf(nova.email), 'od nejnovější registrace');
    assert.ok(html.includes('340 Kč<br><span class="plet-pocet">2 objednávky</span>'), 'dvě objednávky se slevou 200 + 140 Kč');
    assert.ok(html.includes('<td class="hide-mobile sekundarni">Ano</td>') && html.includes('<td class="hide-mobile sekundarni">Ne</td>'),
      'heslo podle zálohy');
    assert.ok(html.includes('Svetry, Čepice'));
    assert.ok(html.includes('href="/crm/pletarky" class="nav-sub-link'), 'položka Pletařky v menu CRM');

    html = await seznam('tab=spolupracuje');
    assert.ok(ma(html, nova, stara) && nema(html, vyrazena));
    html = await seznam('tab=nespolupracuje');
    assert.ok(ma(html, vyrazena) && nema(html, nova, stara));
    html = await seznam('tab=ke-smazani');
    assert.ok(ma(html, stara) && nema(html, nova, vyrazena));
    assert.ok(html.includes('Po lhůtě'));
    html = await seznam('tab=vse');
    assert.ok(ma(html, nova, bezNakupu, vyrazena, stara));

    html = await seznam('nakupy=1');
    assert.ok(ma(html, nova) && nema(html, bezNakupu));
    html = await seznam('tab=vse&dovednost=svetry');
    assert.ok(ma(html, nova) && nema(html, bezNakupu, vyrazena));
    html = await seznam('tab=vse&kapacita=4%2B');
    assert.ok(ma(html, nova) && nema(html, bezNakupu));
    html = await seznam('tab=vse&region=jihomorav');
    assert.ok(ma(html, nova) && nema(html, bezNakupu));
    // Neznámý kód filtru se nepoužije.
    html = await seznam('tab=vse&dovednost=plavky&kapacita=5');
    assert.ok(ma(html, nova, bezNakupu));
  });

  test('ruční založení: účet bez hesla, profil se zdrojem obsluha a souhlasem', async () => {
    const mail = email('zalozena');
    const dnes = prazskeDatum(new Date());
    const res = await spravce.req.post('/crm/pletarky/vytvorit', [
      ['eshop', String(shop.id)], ['email', mail.toUpperCase()], ['jmeno', 'Testovací'], ['prijmeni', 'Založená'],
      ['telefon', '+420 777 123 456'], ['souhlas_text', 'telefonicky, souhlasila se zpracováním údajů'], ['souhlas_den', dnes],
      ['dovednosti', 'ponozky'], ['dovednosti', 'svetry'], ['kapacita', '2-3'], ['region', 'Vysočina'], ['ico', '12345679'],
      ['vydejni_misto_id', '1234'], ['vydejni_misto', 'Z-BOX Testov'], ['poznamka_obsluhy', 'Volala sama'],
    ]);
    assert.equal(res.status, 302);
    const misto = res.headers.get('location');
    assert.match(misto, /^\/crm\/pletarky\/[0-9a-f]{32}\?saved=zalozeno$/);
    const p = await radek(await idZAdresy(res));
    assert.equal(p.zdroj, 'obsluha');
    assert.equal(p.stav, 'spolupracuje');
    assert.deepEqual(p.dovednosti, ['svetry', 'ponozky'], 'v pořadí číselníku');
    assert.equal(p.kapacita, '2-3');
    assert.equal(p.ico, '12345679');
    assert.equal(p.vydejni_misto_id, '1234');
    assert.equal(p.souhlas_text, 'telefonicky, souhlasila se zpracováním údajů');
    assert.ok(Math.abs(p.souhlas_at.getTime() - Date.now()) < 120_000, 'dnešní souhlas dostane čas zápisu');
    assert.equal(p.email_overen_at, null);
    assert.equal(p.poznamka_obsluhy, 'Volala sama');
    assert.equal(p.novy_ucet, true);
    assert.equal(p.created_by, spravce.id);
    assert.equal(p.smazat_po_text, pridejMesice(dnes, LHUTA_MESICU));

    const [k] = await sql`
      SELECT c.email, cs.is_registered, cs.active, cs.password_backup, cs.first_name, cs.last_name, cs.phone
        FROM crm_contacts c JOIN crm_contact_shops cs ON cs.contact_id = c.id AND cs.shop_id = ${shop.id}
       WHERE c.id = ${p.contact_id}`;
    assert.deepEqual({ ...k }, {
      email: mail, is_registered: true, active: true, password_backup: '',
      first_name: 'Testovací', last_name: 'Založená', phone: '+420 777 123 456',
    });

    const html = await (await spravce.req.get(misto)).text();
    assert.ok(html.includes('Pletařka založena i s účtem v e-shopu'));
    // Testovací e-shop nemá tajemství: místo tlačítka vysvětlení.
    assert.ok(html.includes('E-shop nemá tajemství pro volání e-shopu'));
    assert.ok(!html.includes('Poslat pozvánku k heslu</button>'));
  });

  test('ruční založení: chyba vrátí modal s vyplněnými údaji a nic nezaloží', async () => {
    const mail = email('chybna');
    const zaklad = {
      eshop: String(shop.id), email: mail, jmeno: 'Testovací', prijmeni: 'Chybná', telefon: '',
      souhlas_text: 'osobně na trhu', souhlas_den: prazskeDatum(new Date()), region: 'Vysočina <b>',
    };
    const pripady = [
      [{ souhlas_text: '  ' }, 'Vyplňte, jak a kdy pletařka dala souhlas'],
      [{ souhlas_den: prazskeDatum(new Date(Date.now() + 2 * DEN)) }, 'Den souhlasu musí být skutečný kalendářní den, nejpozději dnes.'],
      [{ souhlas_den: '2026-02-30' }, 'Den souhlasu musí být skutečný kalendářní den'],
      [{ email: 'bez-zavinace' }, 'Vyplňte platný e-mail pletařky'],
      [{ jmeno: ' ' }, 'Vyplňte jméno pletařky.'],
      [{ telefon: 'volat večer' }, 'Telefon může mít jen číslice'],
      [{ ico: '12345678' }, 'IČO neprošlo kontrolou'],
      [{ kapacita: '5' }, 'Vybraná dovednost nebo kapacita není v nabídce.'],
      [{ eshop: '999999999' }, 'Vyberte e-shop, ke kterému pletařka patří.'],
    ];
    for (const [zmena, text] of pripady) {
      const res = await spravce.req.post('/crm/pletarky/vytvorit', { ...zaklad, ...zmena });
      const co = JSON.stringify(zmena);
      assert.equal(res.status, 400, co);
      const html = await res.text();
      assert.ok(html.includes('Pletařka se nezaložila'), co);
      assert.ok(html.includes(text), `${text} (${co})`);
      assert.ok(html.includes('class="modal-backdrop open" id="modalNovaPletarka"'), `modal je otevřený (${co})`);
      assert.ok(html.includes('value="Vysočina &lt;b&gt;"'), `vyplněné údaje se vrátí escapované (${co})`);
    }
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM crm_contacts WHERE LOWER(email) = ${mail}`)[0].n, 0);
  });

  test('ruční založení k existujícímu účtu: účet beze změny, podruhé vede na existující profil, host se povýší a nechá si údaje', async () => {
    const ucet = await kontakt('ucet', { heslo: 'PWDHASH:$2b$04$puvodni', krestni: 'Původní', telefon: '+420 777 999 888' });
    const telo = {
      eshop: String(shop.id), email: ucet.email.toUpperCase(), jmeno: 'Jiné', prijmeni: 'Jméno', telefon: '+420 777 000 000',
      souhlas_text: 'e-mailem (test)', souhlas_den: denPred(6),
    };
    let res = await spravce.req.post('/crm/pletarky/vytvorit', telo);
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\?saved=zalozeno-ucet$/);
    const id = await idZAdresy(res);
    const [u] = await sql`
      SELECT is_registered, password_backup, first_name, phone FROM crm_contact_shops
       WHERE contact_id = ${ucet.contactId} AND shop_id = ${shop.id}`;
    assert.deepEqual({ ...u }, { is_registered: true, password_backup: 'PWDHASH:$2b$04$puvodni', first_name: 'Původní', phone: '+420 777 999 888' });
    const p = await radek(id);
    assert.equal(p.contact_id, ucet.contactId);
    assert.equal(p.novy_ucet, false);
    assert.equal(p.souhlas_at.toISOString(), `${denPred(6)}T12:00:00.000Z`, 'starší souhlas dostane poledne svého dne');

    res = await spravce.req.post('/crm/pletarky/vytvorit', telo);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${detail(id)}?error=existuje`);
    const html = await (await spravce.req.get(res.headers.get('location'))).text();
    assert.ok(html.includes('Pletařka s tímto e-mailem už v CRM je'));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM pletarky WHERE contact_id = ${ucet.contactId}`)[0].n, 1);

    // Host z objednávky přesně jako z API e-shopu (upsertCustomerToCRM):
    // údaje jen v kontaktu, profil účtu prázdný (NULL = z kontaktu).
    const host = async (jmeno) => {
      const mail = email(jmeno);
      const { contactId } = await upsertCustomerToCRM(sql, shop, {
        email: mail, firstName: 'Objednávková', lastName: `Hostka ${jmeno}`, phone: '+420 777 555 444',
      });
      uklid.kontakty.push(contactId);
      return { contactId, email: mail };
    };
    const kontaktHosta = async (contactId) => ({ ...(await sql`SELECT * FROM crm_contacts WHERE id = ${contactId}`)[0] });
    const ucetHosta = async (contactId) => ({ ...(await sql`
      SELECT cs.is_registered, cs.active, cs.password_backup, cs.marketing_consent,
             COALESCE(cs.first_name, c.first_name) AS jmeno, COALESCE(cs.last_name, c.last_name) AS prijmeni,
             COALESCE(cs.phone, c.phone) AS telefon
        FROM crm_contact_shops cs JOIN crm_contacts c ON c.id = cs.contact_id
       WHERE cs.contact_id = ${contactId} AND cs.shop_id = ${shop.id}`)[0] });

    // Prázdné příjmení a telefon v modalu: zůstanou podle účtu, kontakt beze změny.
    const h1 = await host('host');
    const kontaktPred = await kontaktHosta(h1.contactId);
    assert.deepEqual(await ucetHosta(h1.contactId), {
      is_registered: false, active: true, password_backup: '', marketing_consent: false,
      jmeno: 'Objednávková', prijmeni: 'Hostka host', telefon: '+420 777 555 444',
    }, 'host jako z objednávky');
    res = await spravce.req.post('/crm/pletarky/vytvorit', { ...telo, email: h1.email.toUpperCase(), prijmeni: '', telefon: '' });
    assert.match(res.headers.get('location'), /\?saved=zalozeno$/);
    assert.deepEqual(await ucetHosta(h1.contactId), {
      is_registered: true, active: true, password_backup: '', marketing_consent: false,
      jmeno: 'Jiné', prijmeni: kontaktPred.last_name, telefon: kontaktPred.phone,
    });
    assert.deepEqual(await kontaktHosta(h1.contactId), kontaktPred, 'crm_contacts se nezměnil');
    assert.equal((await radek(await idZAdresy(res))).novy_ucet, true);

    // Vyplněné příjmení a telefon: v účtu e-shopu jsou hodnoty z modalu.
    const h2 = await host('host-vyplneny');
    const kontaktPred2 = await kontaktHosta(h2.contactId);
    res = await spravce.req.post('/crm/pletarky/vytvorit', { ...telo, email: h2.email });
    assert.match(res.headers.get('location'), /\?saved=zalozeno$/);
    const [h] = await sql`
      SELECT first_name, last_name, phone FROM crm_contact_shops
       WHERE contact_id = ${h2.contactId} AND shop_id = ${shop.id}`;
    assert.deepEqual({ ...h }, { first_name: 'Jiné', last_name: 'Jméno', phone: '+420 777 000 000' });
    assert.deepEqual(await kontaktHosta(h2.contactId), kontaktPred2, 'crm_contacts se nezměnil');
  });

  test('ruční založení ke kontaktu z CRM bez účtu v e-shopu: nový účet, prázdná pole z kontaktu, firma ani marketing ne', async () => {
    const mail = email('kontakt-crm');
    const contactId = `test_plet_${crypto.randomBytes(6).toString('hex')}`;
    await sql`
      INSERT INTO crm_contacts (id, email, first_name, last_name, phone, company_name, address, city, zip, marketing_consent, source)
      VALUES (${contactId}, ${mail}, 'Kontaktová', 'Z CRM', '+420 777 333 222', 'Firma kontaktu (test)', 'Testovací 1', 'Testov',
              '11000', TRUE, 'test')`;
    uklid.kontakty.push(contactId);
    const kontaktPred = { ...(await sql`SELECT * FROM crm_contacts WHERE id = ${contactId}`)[0] };
    const res = await spravce.req.post('/crm/pletarky/vytvorit', {
      eshop: String(shop.id), email: mail, jmeno: 'Modalová', prijmeni: '', telefon: '',
      souhlas_text: 'e-mailem (test)', souhlas_den: denPred(1),
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\?saved=zalozeno$/);
    const [u] = await sql`
      SELECT is_registered, active, password_backup, first_name, last_name, phone, company_name, address, city, zip, marketing_consent
        FROM crm_contact_shops WHERE contact_id = ${contactId} AND shop_id = ${shop.id}`;
    assert.deepEqual({ ...u }, {
      is_registered: true, active: true, password_backup: '', first_name: 'Modalová', last_name: 'Z CRM', phone: '+420 777 333 222',
      company_name: '', address: '', city: '', zip: '', marketing_consent: false,
    }, 'vyplněné jméno z modalu, prázdné příjmení a telefon z kontaktu');
    assert.deepEqual({ ...(await sql`SELECT * FROM crm_contacts WHERE id = ${contactId}`)[0] }, kontaktPred, 'crm_contacts se nezměnil');
    const p = await radek(await idZAdresy(res));
    assert.deepEqual([p.contact_id, p.novy_ucet], [contactId, true]);
  });

  test('detail: uložení zapíše jen sloupce formuláře, chyba vrátí režim úprav a nic neuloží', async () => {
    const p = await pletarka('ulozeni');
    const pred1 = await radek(p.id);
    // Zkrácená lhůta (posunout za registraci + 2 roky nejde, viz test lhůty).
    const kratsi = pridejMesice(prazskeDatum(new Date()), 12);
    const { get, post } = spravce.req;
    let res = await post(detail(p.id), [
      ['dovednosti', ''], ['dovednosti', 'cepice'], ['dovednosti', 'svetry'],
      ['kapacita', '4+'], ['region', 'Jižní Morava'], ['zkusenost', 'Pletu 5 let'], ['o_sobe', 'Ráda pletu.\r\nHlavně čepice.'],
      ['ico', '12345679'], ['firma_ares', 'Testovací Pletařka'], ['vydejni_misto_id', '4321'], ['vydejni_misto', 'Z-BOX Testov'],
      ['stav', 'nespolupracuje'], ['smazat_po', kratsi], ['poznamka_obsluhy', 'Volat odpoledne'],
      // Sloupce jen ke čtení: routa je nečte.
      ['souhlas_text', 'podvrh'], ['souhlas_at', '2020-01-01'], ['email_overen_at', '2020-01-01'], ['registrovana_at', '2020-01-01'],
      ['zdroj', 'import'], ['externi_id', 'podvrh'], ['airtable_ids', 'recPodvrh'], ['pozvanka_odeslana_at', '2020-01-01'],
      ['profil_smazan_at', '2020-01-01'], ['contact_id', 'jiny'], ['shop_id', '1'], ['novy_ucet', 'true'],
    ]);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=1`);
    const u = await radek(p.id);
    assert.deepEqual(u.dovednosti, ['svetry', 'cepice']);
    assert.deepEqual(
      [u.kapacita, u.region, u.zkusenost, u.o_sobe, u.ico, u.firma_ares, u.vydejni_misto_id, u.vydejni_misto, u.stav, u.smazat_po_text, u.poznamka_obsluhy],
      ['4+', 'Jižní Morava', 'Pletu 5 let', 'Ráda pletu.\nHlavně čepice.', '12345679', 'Testovací Pletařka', '4321', 'Z-BOX Testov',
        'nespolupracuje', kratsi, 'Volat odpoledne']);
    assert.equal(u.modified_by, spravce.id);
    for (const sloupec of ['souhlas_text', 'souhlas_at', 'email_overen_at', 'registrovana_at', 'zdroj', 'externi_id', 'airtable_ids',
      'pozvanka_odeslana_at', 'profil_smazan_at', 'contact_id', 'shop_id', 'novy_ucet']) {
      assert.deepEqual(u[sloupec], pred1[sloupec], `${sloupec} se nezměnil`);
    }

    // Prázdný výběr dovedností (jen skryté prázdné pole) a prázdná kapacita.
    res = await post(detail(p.id), [['dovednosti', ''], ['kapacita', '']]);
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=1`);
    assert.deepEqual([(await radek(p.id)).dovednosti, (await radek(p.id)).kapacita], [[], '']);

    // Vadné IČO: nic se neuloží a detail se otevře v režimu úprav s hláškou.
    res = await post(detail(p.id), { ico: '12345678', region: 'Jinde' });
    assert.equal(res.headers.get('location'), `${detail(p.id)}?error=ico&upravit=1`);
    assert.equal((await radek(p.id)).region, 'Jižní Morava');
    const html = await (await get(res.headers.get('location'))).text();
    assert.ok(html.includes('data-rezim="upravy"'));
    assert.ok(html.includes('IČO neprošlo kontrolou'));

    res = await post(detail(p.id), { smazat_po: '' });
    assert.equal(res.headers.get('location'), `${detail(p.id)}?error=smazat-po&upravit=1`);
    res = await post(detail(p.id), { stav: 'nova' });
    assert.equal(res.headers.get('location'), `${detail(p.id)}?error=ciselnik&upravit=1`);
    assert.equal((await radek(p.id)).stav, 'nespolupracuje');

    assert.equal((await get('/crm/pletarky/neexistuje')).status, 404);
    assert.equal((await post('/crm/pletarky/neexistuje', { region: 'x' })).status, 404);
  });

  test('detail: lhůta uchování jde zkrátit, ne posunout za registraci + 2 roky', async () => {
    const registrovana = pred(100);
    const nejpozdeji = pridejMesice(prazskeDatum(registrovana), LHUTA_MESICU);
    // Datum za lhůtou, jaké může přinést import z Airtable.
    const p = await pletarka('lhuta', { registrovana, smazatPo: pridejMesice(nejpozdeji, 1) });
    const { get, post } = spravce.req;
    const puvodni = await radek(p.id);

    // Jiné pole jde uložit dál, formulář datum pošle beze změny.
    let res = await post(detail(p.id), { region: 'Pardubický kraj', smazat_po: puvodni.smazat_po_text });
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=1`);
    const ulozena = await radek(p.id);
    assert.equal(ulozena.region, 'Pardubický kraj');
    assert.equal(ulozena.smazat_po_text, puvodni.smazat_po_text);

    // Posun za registraci + 2 roky: chyba a nic se neuloží, ani ostatní pole.
    res = await post(detail(p.id), { smazat_po: pridejMesice(nejpozdeji, 6), region: 'Jinde', stav: 'nespolupracuje' });
    assert.equal(res.headers.get('location'), `${detail(p.id)}?error=smazat-po-lhute&upravit=1`);
    assert.deepEqual(await radek(p.id), ulozena, 'řádek se nezměnil');
    const html = await (await get(res.headers.get('location'))).text();
    assert.ok(html.includes('Smazat nejpozději může být nejvýš 2 roky od registrace, lhůta se neposouvá. Nic se neuložilo.'));
    assert.ok(html.includes('data-rezim="upravy"'));

    // Zkrácení projde, přesně registrace + 2 roky také.
    const kratsi = pridejMesice(prazskeDatum(registrovana), 12);
    res = await post(detail(p.id), { smazat_po: kratsi });
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=1`);
    assert.equal((await radek(p.id)).smazat_po_text, kratsi);
    res = await post(detail(p.id), { smazat_po: nejpozdeji });
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=1`);
    assert.equal((await radek(p.id)).smazat_po_text, nejpozdeji);
    res = await post(detail(p.id), { smazat_po: pridejMesice(nejpozdeji, 1) });
    assert.equal(res.headers.get('location'), `${detail(p.id)}?error=smazat-po-lhute&upravit=1`);
    assert.equal((await radek(p.id)).smazat_po_text, nejpozdeji, 'zpět za lhůtu už ne');
  });

  test('ruční potvrzení e-mailu: zapíše čas jednou, tlačítko pak zmizí', async () => {
    const p = await pletarka('potvrzeni');
    const { get, post } = spravce.req;
    let html = await (await get(detail(p.id))).text();
    assert.ok(html.includes('Potvrdit e-mail ručně</button>'));

    let res = await post(`${detail(p.id)}/potvrdit-email`);
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=email`);
    const prvni = (await radek(p.id)).email_overen_at;
    assert.ok(prvni instanceof Date);
    res = await post(`${detail(p.id)}/potvrdit-email`);
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=email`);
    assert.equal((await radek(p.id)).email_overen_at.getTime(), prvni.getTime(), 'druhé potvrzení čas nepřepíše');

    html = await (await get(`${detail(p.id)}?saved=email`)).text();
    assert.ok(html.includes('E-mail potvrzen ručně'));
    assert.ok(!html.includes('Potvrdit e-mail ručně</button>'));
    assert.equal((await post('/crm/pletarky/neexistuje/potvrdit-email')).status, 404);
  });

  test('ukázky práce: obrázek se nahraje pod náhodným jménem, jiný typ ne, smazání smaže i soubor', async () => {
    const p = await pletarka('ukazky');
    const { get, post } = spravce.req;
    let res = await nahraj(p.id, [{ buf: PNG, mime: 'image/png', nazev: 'svetr.png' }]);
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=ukazky`);
    const [a] = await sql`SELECT * FROM attachments WHERE pletarka_id = ${p.id}`;
    assert.match(a.path, /^pletarka-[0-9a-f]{16}_\d+(-\d+)?\.png$/, 'jméno souboru nejde uhodnout');
    assert.deepEqual([a.category, a.original_name, a.uploaded_by], ['ukazka', 'svetr.png', spravce.id]);
    assert.ok(existsSync(path.join(MEDIA_DIR, a.path)));

    let html = await (await get(detail(p.id))).text();
    const prilohaUrl = await verejna(sql, `/doklady/priloha/${a.id}`);
    assert.match(prilohaUrl, /^\/doklady\/priloha\/[0-9a-f]{32}$/);
    assert.ok(html.includes(prilohaUrl));
    assert.ok(!html.includes(`/media/${a.path}`), 'náhled jen přes /doklady/priloha');
    res = await get(prilohaUrl);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^image\/png/);
    assert.equal((await bezPrava.req.get(`/doklady/priloha/${a.id}`)).status, 403);

    res = await nahraj(p.id, [{ buf: PDF, mime: 'image/png', nazev: 'podvrh.png' }]);
    assert.equal(res.headers.get('location'), `${detail(p.id)}?error=typ`, 'typ podle obsahu, ne podle přípony');
    res = await nahraj(p.id, [{ buf: Buffer.alloc(0), mime: 'application/octet-stream', nazev: '' }]);
    assert.equal(res.headers.get('location'), `${detail(p.id)}?error=soubor`);
    res = await post(`${detail(p.id)}/prilohy`, {});
    assert.equal(res.headers.get('location'), `${detail(p.id)}?error=soubor`);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE pletarka_id = ${p.id}`)[0].n, 1);
    html = await (await get(`${detail(p.id)}?error=typ`)).text();
    assert.ok(html.includes('Ukázka práce musí být obrázek JPEG, PNG nebo WebP'));

    // Ukázku jiné pletařky přes cizí adresu smazat nejde.
    const jina = await pletarka('ukazky-jina');
    assert.equal((await post(`${detail(jina.id)}/prilohy/${a.id}/smazat`)).status, 404);
    res = await post(`${detail(p.id)}/prilohy/${a.id}/smazat`);
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=ukazka`);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE id = ${a.id}`)[0].n, 0);
    assert.ok(!existsSync(path.join(MEDIA_DIR, a.path)), 'soubor se smazal z disku');
  });

  test('smazání profilu: spolupracující zmizí celá, vyřazená nechá záznam, záznam se smaže až po lhůtě', async () => {
    const { get, post } = spravce.req;

    // Spolupracuje: profil zmizí i s ukázkou a souborem, účet v e-shopu zůstane.
    const s = await pletarka('smazat-spol');
    await nahraj(s.id, [{ buf: PNG, mime: 'image/png', nazev: 'a.png' }]);
    const [a] = await sql`SELECT path FROM attachments WHERE pletarka_id = ${s.id}`;
    let res = await post(`${detail(s.id)}/smazat`);
    assert.equal(res.headers.get('location'), '/crm/pletarky?smazano=1');
    assert.equal(await radek(s.id), undefined);
    assert.ok(!existsSync(path.join(MEDIA_DIR, a.path)));
    const [ucet] = await sql`SELECT is_registered FROM crm_contact_shops WHERE contact_id = ${s.contactId} AND shop_id = ${shop.id}`;
    assert.equal(ucet.is_registered, true, 'zákaznický účet zůstal');
    let html = await (await get('/crm/pletarky?smazano=1')).text();
    assert.ok(html.includes('Profil pletařky byl smazán'));

    // Nespolupracuje: zůstane záznam se stavem a lhůtou, bez osobních údajů profilu.
    const n = await pletarka('smazat-vyr', { stav: 'nespolupracuje', dovednosti: ['svetry'], overen: new Date() });
    res = await post(`${detail(n.id)}/smazat`);
    assert.equal(res.headers.get('location'), `${detail(n.id)}?saved=zaznam`);
    const z = await radek(n.id);
    assert.ok(z.profil_smazan_at instanceof Date);
    assert.deepEqual([z.stav, z.smazat_po_text, z.dovednosti, z.region, z.souhlas_text, z.email_overen_at],
      ['nespolupracuje', '2028-12-31', [], '', '', null]);
    html = await (await get(detail(n.id))).text();
    assert.ok(html.includes('Záznam vyřazené pletařky'));
    assert.ok(!html.includes('id="formPletarka"'), 'záznam se neupravuje');
    assert.ok(!html.includes('Smazat záznam'), 'před lhůtou tlačítko Smazat není');

    for (const [cesta, cil] of [
      ['', 'error=profil-smazan'], ['/potvrdit-email', 'error=profil-smazan'], ['/pozvanka', 'pozvanka=zaznam'], ['/smazat', 'error=zaznam-lhuta'],
    ]) {
      res = await post(`${detail(n.id)}${cesta}`, { region: 'Jinde' });
      assert.equal(res.headers.get('location'), `${detail(n.id)}?${cil}`, cesta || 'uložení');
    }
    res = await nahraj(n.id, [{ buf: PNG, mime: 'image/png', nazev: 'a.png' }]);
    assert.equal(res.headers.get('location'), `${detail(n.id)}?error=profil-smazan`);
    const z2 = await radek(n.id);
    assert.deepEqual([z2.region, z2.email_overen_at, z2.profil_smazan_at.getTime()], ['', null, z.profil_smazan_at.getTime()]);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE pletarka_id = ${n.id}`)[0].n, 0);

    // Po lhůtě jde záznam smazat celý.
    await sql`UPDATE pletarky SET smazat_po = ${denPred(1)} WHERE id = ${n.id}`;
    html = await (await get(detail(n.id))).text();
    assert.ok(html.includes('Smazat záznam'));
    res = await post(`${detail(n.id)}/smazat`);
    assert.equal(res.headers.get('location'), '/crm/pletarky?smazano=1');
    assert.equal(await radek(n.id), undefined);

    // Vyřazená po lhůtě se smaže rovnou celá, bez záznamu.
    const v = await pletarka('smazat-po-lhute', { stav: 'nespolupracuje', smazatPo: denPred(1) });
    res = await post(`${detail(v.id)}/smazat`);
    assert.equal(res.headers.get('location'), '/crm/pletarky?smazano=1');
    assert.equal(await radek(v.id), undefined);
    assert.equal((await post('/crm/pletarky/neexistuje/smazat')).status, 404);
  });

  test('Nespolupracuje s rozpracovanou zakázkou: detail na ni upozorní, profil se smaže až po dokončení poptávky', async () => {
    const { get, post } = spravce.req;
    const HLASKA = 'Pletařka už nespolupracuje, ale má rozpracovanou zakázku.';
    const n = await pletarka('zakazka', { stav: 'nespolupracuje' });
    // Ruční poptávka (bez rozeslání) a oslovení vybrané pletařky přímo v tabulce.
    const q = await zalozPoptavku(sql, {
      shopId: shop.id, zdroj: 'rucne', prijatoAt: pred(30), typ: 'Upletení', nazev: 'Svetr',
      jmeno: 'Testovací Zákaznice', email: email('zakaznice'),
    });
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, odeslano_at) VALUES (${q.id}, ${n.id}, 'vybrana', NOW())`;

    assert.ok((await (await get(detail(n.id))).text()).includes(HLASKA));
    let res = await post(`${detail(n.id)}/smazat`);
    assert.equal(res.headers.get('location'), `${detail(n.id)}?error=aktivni-zakazka`);
    assert.equal((await radek(n.id)).profil_smazan_at, null, 'nic se nesmazalo');
    assert.ok((await (await get(`${detail(n.id)}?error=aktivni-zakazka`)).text()).includes('Pletařka má rozpracovanou zakázku.'));

    // Hotová poptávka: hláška zmizí a vyřazená pletařka se smaže na záznam.
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${q.id}`;
    assert.ok(!(await (await get(detail(n.id))).text()).includes(HLASKA));
    res = await post(`${detail(n.id)}/smazat`);
    assert.equal(res.headers.get('location'), `${detail(n.id)}?saved=zaznam`);
    assert.ok((await radek(n.id)).profil_smazan_at instanceof Date);
  });

  test('detail: historie oslovení jen s právem k Poptávkám a jen poptávky v rozsahu uživatele', async () => {
    const p = await pletarka('historie', { overen: new Date() });
    // Dvě ruční poptávky: jednu vyřizuje správce (bez Všech systémů vidí jen ji), druhou nikdo.
    const poptavka = async (jmeno, vyrizuje) => {
      const q = await zalozPoptavku(sql, {
        shopId: shop.id, zdroj: 'rucne', prijatoAt: pred(3), typ: 'Upletení', nazev: 'Svetr',
        jmeno: 'Testovací Zákaznice', email: email(jmeno),
      });
      await sql`UPDATE poptavky SET vyrizuje = ${vyrizuje} WHERE id = ${q.id}`;
      return (await sql`SELECT id, cislo FROM poptavky WHERE id = ${q.id}`)[0];
    };
    const moje = await poptavka('historie-moje', spravce.id);
    const cizi = await poptavka('historie-cizi', null);
    const termin = pridejMesice(prazskeDatum(new Date()), 1);
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, odeslano_at, cena_prace, termin)
              VALUES (${moje.id}, ${p.id}, 'nabidla', NOW(), 1200, ${termin})`;
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, odeslano_at) VALUES (${cizi.id}, ${p.id}, 'odeslano', NOW())`;
    // Odkaz na poptávku nese v odpovědi veřejné ID (src/verejne-adresy.js).
    const odkazy = new Map(await Promise.all([moje, cizi].map(async (q) =>
      [q.id, `href="${await verejna(sql, `/ucetnictvi/poptavky/${encodeURIComponent(q.id)}#pletarky`)}"`])));
    const odkaz = (q) => odkazy.get(q.id);
    const karta = async (u) => {
      const res = await u.req.get(detail(p.id));
      assert.equal(res.status, 200);
      const html = await res.text();
      const od = html.indexOf('id="osloveni"');
      return od < 0 ? null : html.slice(od, html.indexOf('</table>', od) + 8);
    };

    let k = await karta(spravce);
    assert.ok(k.includes('Oslovení poptávkami') && k.includes(odkaz(moje)) && k.includes(moje.cislo));
    assert.match(k, /badge badge-varovani">Nabídla</);
    assert.match(k, /<td class="num">\s*1\s200 Kč\s*<div class="sekundarni">termín/);
    assert.ok(!k.includes(odkaz(cizi)) && !k.includes(cizi.cislo), 'poptávka mimo rozsah se neukáže');

    const vse = await uzivatel('historie-vse', { admin: true });
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${vse.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    k = await karta(vse);
    assert.ok(k.includes(odkaz(moje)) && k.includes(odkaz(cizi)), 'se Všemi systémy obě');
    assert.ok(k.indexOf(cizi.cislo) < k.indexOf(moje.cislo), 'od nejnovějšího oslovení');

    const bezPoptavek = await uzivatel('historie-bez', { admin: true, zakazat: ['ucetnictvi.poptavky'] });
    assert.equal(await karta(bezPoptavek), null, 'bez práva k Poptávkám karta není');
    const html = await (await bezPoptavek.req.get(detail(p.id))).text();
    assert.ok(!html.includes(`/ucetnictvi/poptavky/${encodeURIComponent(moje.id)}`));
    assert.ok(!html.includes(odkaz(moje)), 'ani odkaz s veřejným ID');
  });

  test('detail: záznam vyřazené pletařky historii oslovení neukáže (jako historie poptávky)', async () => {
    const p = await pletarka('zaznam-osloveni', { stav: 'nespolupracuje', overen: new Date() });
    const q = await zalozPoptavku(sql, {
      shopId: shop.id, zdroj: 'rucne', prijatoAt: pred(3), typ: 'Upletení', nazev: 'Svetr',
      jmeno: 'Testovací Zákaznice', email: email('zaznam-osloveni-zakaznice'),
    });
    // Správce v tomto souboru nemá Všechny systémy: poptávku vyřizuje on, ať je v jeho rozsahu.
    const [{ cislo }] = await sql`UPDATE poptavky SET vyrizuje = ${spravce.id} WHERE id = ${q.id} RETURNING cislo`;
    await sql`
      INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, odeslano_at, odpoved_at)
      VALUES (${q.id}, ${p.id}, 'odmitla', NOW(), NOW())`;
    let html = await (await spravce.req.get(detail(p.id))).text();
    assert.ok(html.includes('id="osloveni"') && html.includes(cislo), 'profil historii má');
    const res = await spravce.req.post(`${detail(p.id)}/smazat`);
    assert.equal(res.headers.get('location'), `${detail(p.id)}?saved=zaznam`);
    html = await (await spravce.req.get(detail(p.id))).text();
    assert.ok(html.includes('Profil smazán'));
    assert.ok(!html.includes('id="osloveni"') && !html.includes(cislo), 'záznam historii oslovení nemá');
  });

  test('Kontakty: záložka Pletařka jen ke čtení a odznaky Registrovaný a Pletařka', async () => {
    const { get } = spravce.req;
    const p = await pletarka('kontakt', { dovednosti: ['svetry', 'ponozky'], heslo: 'PWDHASH:x', overen: new Date() });
    let html = await (await get(kontaktAdr(p.contactId))).text();
    assert.ok(html.includes(`${kontaktAdr(p.contactId)}?tab=pletarka`));
    assert.match(html, BADGE_PLETARKA);
    assert.ok(html.includes('>Registrovaný</span>'));

    html = await (await get(`${kontaktAdr(p.contactId)}?tab=pletarka`)).text();
    assert.ok(html.includes(`href="${detail(p.id)}"`));
    assert.ok(html.includes('Svetry, Ponožky'));
    assert.ok(html.includes('Nastavené'));
    assert.ok(!html.includes('data-rezim'), 'detail kontaktu nemá režim úprav');
    assert.ok(!html.includes('name="dovednosti"'));

    // Kontakt bez profilu záložku nemá, ?tab=pletarka otevře Přehled.
    const host = await kontakt('bez-profilu', { ucet: 'host' });
    html = await (await get(`${kontaktAdr(host.contactId)}?tab=pletarka`)).text();
    assert.ok(!html.includes('tab=pletarka'));
    assert.ok(!html.includes('Detail pletařky'));
    assert.ok(html.includes('>Host</span>'));

    html = await (await get(`/crm/kontakty?q=${encodeURIComponent(p.email)}`)).text();
    assert.ok(html.includes('>Registrovaný</span>'));
    assert.match(html, BADGE_PLETARKA);

    // Záznam vyřazené pletařky odznak Pletařka nedává, záložka ukáže jen stav.
    const zaznam = await pletarka('kontakt-zaznam', { stav: 'nespolupracuje', profilSmazan: new Date(), dovednosti: [], region: '' });
    html = await (await get(`/crm/kontakty?q=${encodeURIComponent(zaznam.email)}`)).text();
    assert.ok(html.includes('>Registrovaný</span>'));
    assert.doesNotMatch(html, BADGE_PLETARKA);
    html = await (await get(`${kontaktAdr(zaznam.contactId)}?tab=pletarka`)).text();
    assert.ok(html.includes('Profil smazán'));
    assert.doesNotMatch(html, BADGE_PLETARKA);
  });
});
