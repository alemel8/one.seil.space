// API pletařek pro e-shop (/api/eshop/pletarky…, smlouva v docs/api.md).
//
// Část A jde bez serveru: převod těla registrace (registraceZApi) a kontrola
// polí profilu (normalizujPole) podle číselníků a limitů e-shopu.
// Část B jede proti běžícímu serveru a lokální databázi a volá API přesně
// jako e-shop: Authorization: Bearer, Content-Type: application/json
// u každého volání, POST bez dat s tělem {}. Zakládá si vlastní e-shopy
// (Dílna s výrobními kroky, druhý pro izolaci, třetí bez nich) a smyšlené
// účty na doméně pletarky-test.cz a po sobě je uklidí i se soubory ukázek.
// Zakázky pletařky (etapa 2, src/pletarky-zakazky.js): poptávky „přijaté“
// před 30 dny (plánovač serveru je nevezme) s oslovením zapsaným přímo
// v tabulce; seznam, detail, předloha a odpověď, cizí :rid a :aid, přístup
// podle stavu a potvrzené adresy, počty a odvolání s rozpracovanou zakázkou.
// Podmínky spolupráce (src/pletarky-smlouva.js): souhlas z účtu, odpověď se
// zněním podmínek, prodloužení nabídky a co účet řekne o vybrané a zrušené
// zakázce se závazným potvrzením; pravidla hlídá test/pletarky-smlouva.test.js
// a test/pletarky-postup.test.js.
// Hotový kus (src/pletarky-kus.js): pět rout od příze po Mám upleteno, chyby
// a stropy těl, fotka a náhled a kdo co smí; pravidla a souběhy hlídá
// test/pletarky-kus.test.js.
// Dotazy k zakázkám (src/pletarky-otazky.js): zápis, opakování a chyby, nové
// odpovědi a jejich zobrazení, vlastní text s cenou a odvolání s dotazem.
// Práce pletařky (src/pletarky-reference.js): sedm rout, chyby a stropy těl,
// fotka a náhled, práce ze zakázky, kdo smí co a odvolání s pracemi; pravidla
// a souběhy hlídá test/pletarky-reference.test.js.
// Peněženka (src/pletarky-penezenka.js) má vlastní test/pletarky-penezenka.test.js.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/pletarky-api.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { bezOdmen } from './pomocnici/odmeny.js';
import { registraceZApi, normalizujPole, nastavStav, LIMITY_PLETARKY, DOVEDNOSTI, KAPACITY, LHUTA_MESICU } from '../src/pletarky.js';
import { pridejMesice, zalozPoptavku, typSouboru } from '../src/poptavky.js';
import { odpovedetNaOtazku, MAX_OTAZKA, MAX_NEZODPOVEZENYCH } from '../src/pletarky-otazky.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';
import { closeAll } from '../src/db.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const b64 = (buf) => buf.toString('base64');
/** PNG s náhodným koncem: soubor jde na disku poznat podle obsahu. */
const jedinecnyPng = () => Buffer.concat([PNG, crypto.randomBytes(16)]);
const HASH = bcrypt.hashSync('heslo-jen-pro-test', 4);
const PLATNE_ICO = '12345679';
const ted = () => new Date().toISOString();
/** Souhlas v profilu a v detailu zakázky u pletařky bez IČO, která podmínky ještě neodsouhlasila. */
const BEZ_SOUHLASU = Object.freeze({ verze: null, potvrzeno: null, prohlaseni: false, prohlaseniDo: null, bezIco: true, platceDph: false });
/** Co má detail zakázky navíc i po rozhodnutí bez výběru. */
const BEZ_SMLOUVY = Object.freeze({ podminky: BEZ_SOUHLASU, lzeProdlouzit: false, zavazna: null, odmenaStav: null });

/** Platné tělo registrace (varianta novy), `over` přepíše klíče nejvyšší úrovně. */
function teloNove(mail, over = {}) {
  return {
    externiId: crypto.randomUUID(),
    varianta: 'novy',
    ucet: { email: mail, jmeno: 'Testovací', prijmeni: 'Pletařka', telefon: '+420 777 000 111', pwdhash: HASH },
    profil: {
      dovednosti: ['ponozky', 'svetry'], kapacita: '2-3', region: 'Vysočina', zkusenost: 'Pletu 10 let',
      oSobe: 'Pletu ráda.\nHlavně ponožky.', ico: null, firmaAres: null, vydejniMistoId: '1234', vydejniMisto: 'Z-BOX Testov',
    },
    souhlas: { text: `udělen ${ted()} přes formulář na webu`, cas: ted() },
    zdrojUrl: 'https://www.pletarky-test.cz/pro-pletarky',
    ukazka: null,
    ...over,
  };
}

/** Platné tělo registrace přihlášené zákaznice (varianta ucet). */
function teloUcet(userId, over = {}) {
  const { ucet, ...zbytek } = teloNove('nepouzije@pletarky-test.cz');
  return { ...zbytek, varianta: 'ucet', userId, telefon: '', emailOveren: false, ...over };
}

// ── A) bez serveru ──────────────────────────────────────────

describe('převod těla registrace pletařky', () => {
  test('číselníky a limity jsou kopie e-shopu', () => {
    assert.deepEqual(DOVEDNOSTI.map(([k]) => k), ['svetry', 'cardigany', 'cepice', 'ponozky', 'saly', 'amigurumi', 'detske']);
    assert.deepEqual(KAPACITY.map(([k]) => k), ['1', '2-3', '4+']);
    for (const [klic, delka] of Object.entries({ jmeno: 100, email: 254, telefon: 30, region: 100, zkusenost: 100, oSobe: 2000, vydejniMistoId: 12, vydejniMisto: 300 })) {
      assert.equal(LIMITY_PLETARKY[klic], delka, klic);
    }
    assert.equal(LIMITY_PLETARKY.prijmeni, 100);
  });

  test('platná nová registrace: e-mail malými, dovednosti v pořadí číselníku, prázdná nepovinná pole', () => {
    const telo = teloNove('Testovaci.Pletarka@Pletarky-Test.cz');
    const v = registraceZApi(telo);
    assert.equal(v.chyba, undefined, JSON.stringify(v.chyba));
    assert.equal(v.data.varianta, 'novy');
    assert.equal(v.data.externiId, telo.externiId);
    assert.deepEqual(v.data.ucet, { email: 'testovaci.pletarka@pletarky-test.cz', jmeno: 'Testovací', prijmeni: 'Pletařka', telefon: '+420 777 000 111', pwdhash: HASH });
    assert.deepEqual(v.data.profil, {
      dovednosti: ['svetry', 'ponozky'], kapacita: '2-3', region: 'Vysočina', zkusenost: 'Pletu 10 let',
      o_sobe: 'Pletu ráda.\nHlavně ponožky.', ico: '', firma_ares: '', vydejni_misto_id: '1234', vydejni_misto: 'Z-BOX Testov',
    });
    assert.equal(v.data.souhlasAt.toISOString(), telo.souhlas.cas);
    assert.equal(v.data.ukazka, null);
    assert.equal('zdrojUrl' in v.data, false, 'zdrojUrl se neukládá');
  });

  test('hash hesla jen bcrypt $2a$, $2b$ nebo $2y$ o 60 znacích', () => {
    for (const pwdhash of [HASH, HASH.replace(/^\$2b\$/, '$2a$'), HASH.replace(/^\$2b\$/, '$2y$')]) {
      const v = registraceZApi(teloNove('a@pletarky-test.cz', { ucet: { email: 'a@pletarky-test.cz', jmeno: 'A', prijmeni: '', telefon: '', pwdhash } }));
      assert.equal(v.chyba, undefined, pwdhash);
    }
    for (const pwdhash of ['', 'heslo', HASH.slice(0, 59), HASH.replace(/^\$2b\$/, '$2x$'), 123]) {
      const v = registraceZApi(teloNove('a@pletarky-test.cz', { ucet: { email: 'a@pletarky-test.cz', jmeno: 'A', prijmeni: '', telefon: '', pwdhash } }));
      assert.equal(v.chyba?.status, 400, String(pwdhash));
      assert.match(v.chyba.error, /ucet\.pwdhash/);
    }
  });

  test('vadná data dají 400 neplatna-data s cestou pole', () => {
    const mail = 'a@pletarky-test.cz';
    const pripady = [
      [{ externiId: 'kratke' }, 'externiId'],
      [{ externiId: 'má mezery a diakritiku' }, 'externiId'],
      [{ varianta: 'jina' }, 'varianta'],
      [{ ucet: { email: 'bez-zavinace', jmeno: 'A', prijmeni: '', telefon: '', pwdhash: HASH } }, 'ucet.email'],
      [{ ucet: { email: mail, jmeno: '', prijmeni: '', telefon: '', pwdhash: HASH } }, 'ucet.jmeno'],
      [{ ucet: { email: mail, jmeno: 'A', prijmeni: 'x'.repeat(101), telefon: '', pwdhash: HASH } }, 'ucet.prijmeni'],
      [{ ucet: { email: mail, jmeno: 'A', prijmeni: '', telefon: '123', pwdhash: HASH } }, 'ucet.telefon'],
      [{ profil: { dovednosti: ['plavky'], kapacita: '1' } }, 'profil.dovednosti'],
      [{ profil: { dovednosti: ['svetry', 'svetry'], kapacita: '1' } }, 'profil.dovednosti'],
      [{ profil: { dovednosti: [], kapacita: '1' } }, 'profil.dovednosti'],
      [{ profil: { dovednosti: ['svetry'], kapacita: '5' } }, 'profil.kapacita'],
      [{ profil: { dovednosti: ['svetry'], kapacita: 1 } }, 'profil.kapacita'],
      [{ profil: { dovednosti: ['svetry'], kapacita: '1', ico: '12345678' } }, 'profil.ico'],
      [{ profil: { dovednosti: ['svetry'], kapacita: '1', vydejniMistoId: 'Z-123' } }, 'profil.vydejniMistoId'],
      [{ profil: { dovednosti: ['svetry'], kapacita: '1', oSobe: 'x'.repeat(2001) } }, 'profil.oSobe'],
      [{ profil: { dovednosti: ['svetry'], kapacita: '1', region: { a: 1 } } }, 'profil.region'],
      [{ profil: 'svetry' }, 'profil'],
      [{ souhlas: { text: '', cas: ted() } }, 'souhlas.text'],
      [{ souhlas: { text: 'udělen', cas: 'včera' } }, 'souhlas.cas'],
      [{ ukazka: { nazev: 'a.png', typ: 'image/png', obsahBase64: '' } }, 'ukazka.obsahBase64'],
    ];
    for (const [over, pole] of pripady) {
      const v = registraceZApi(teloNove(mail, over));
      assert.equal(v.chyba?.status, 400, JSON.stringify(over).slice(0, 80));
      assert.equal(v.chyba.kod, 'neplatna-data');
      assert.ok(v.chyba.error.split(': ')[1].split(', ').includes(pole), `${pole} v „${v.chyba.error}“`);
    }
    assert.equal(registraceZApi(teloNove(mail, { profil: { dovednosti: ['svetry'], kapacita: '1', ico: PLATNE_ICO } })).chyba, undefined);
    // Na kapacitu se web už neptá: chybějící i prázdná projde a uloží se prázdná.
    for (const profil of [{ dovednosti: ['svetry'] }, { dovednosti: ['svetry'], kapacita: '' }, { dovednosti: ['svetry'], kapacita: null }]) {
      const v = registraceZApi(teloNove(mail, { profil }));
      assert.equal(v.chyba, undefined, JSON.stringify(profil));
      assert.equal(v.data.profil.kapacita, '', JSON.stringify(profil));
    }
  });

  test('varianta ucet: userId, telefon a emailOveren', () => {
    let v = registraceZApi(teloUcet('abc123def', { telefon: '+420 777 123 456', emailOveren: true }));
    assert.equal(v.chyba, undefined);
    assert.equal(v.data.userId, 'abc123def');
    assert.equal(v.data.telefon, '+420 777 123 456');
    assert.equal(v.data.emailOveren, true);
    assert.equal(v.data.ucet, null);

    v = registraceZApi(teloUcet('abc123def', { telefon: undefined, emailOveren: undefined }));
    assert.equal(v.chyba, undefined);
    assert.equal(v.data.telefon, '');
    assert.equal(v.data.emailOveren, false);

    for (const [over, pole] of [[{ userId: '' }, 'userId'], [{ userId: 'a b' }, 'userId'], [{ emailOveren: 'ano' }, 'emailOveren'], [{ telefon: 'volat večer' }, 'telefon']]) {
      v = registraceZApi(teloUcet('abc123def', over));
      assert.equal(v.chyba?.status, 400, pole);
      assert.match(v.chyba.error, new RegExp(pole));
    }
  });

  test('ukázka: jen JPEG, PNG a WebP podle prvních bajtů, nejvýš 5 MB', () => {
    const mail = 'a@pletarky-test.cz';
    let v = registraceZApi(teloNove(mail, { ukazka: { nazev: 'svetr.png', typ: 'image/png', obsahBase64: b64(PNG) } }));
    assert.equal(v.chyba, undefined);
    assert.equal(v.data.ukazka.mime, 'image/png');
    assert.equal(v.data.ukazka.nazev, 'svetr.png');
    assert.ok(v.data.ukazka.buf.equals(PNG));

    v = registraceZApi(teloNove(mail, { ukazka: { nazev: 'a.pdf', typ: 'application/pdf', obsahBase64: b64(PDF) } }));
    assert.deepEqual([v.chyba?.status, v.chyba?.kod], [415, 'nepodporovany-typ']);
    v = registraceZApi(teloNove(mail, { ukazka: { nazev: 'a.png', typ: 'image/png', obsahBase64: b64(PDF) } }));
    assert.deepEqual([v.chyba?.status, v.chyba?.kod], [415, 'nepodporovany-typ'], 'typ podle obsahu, ne podle hlavičky');
    v = registraceZApi(teloNove(mail, { ukazka: { nazev: 'a.png', typ: 'image/png', obsahBase64: b64(Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)])) } }));
    assert.deepEqual([v.chyba?.status, v.chyba?.kod], [413, 'prilis-velke']);
  });

  test('pole formuláře obsluhy: prázdný výběr, kapacita, stav a lhůta', () => {
    let v = normalizujPole({ dovednosti: '', kapacita: '', stav: 'nespolupracuje', smazat_po: '2028-12-07', poznamka_obsluhy: ' a\r\nb ' });
    assert.deepEqual(v, { data: { dovednosti: [], kapacita: '', stav: 'nespolupracuje', smazat_po: '2028-12-07', poznamka_obsluhy: 'a\nb' }, chyby: {} });
    v = normalizujPole({ dovednosti: 'cepice', stav: 'nova', smazat_po: '2026-02-30', email_overen_at: 'x', externi_id: 'x' });
    assert.deepEqual(v.data, { dovednosti: ['cepice'] }, 'sloupce mimo formulář se nečtou');
    assert.deepEqual(v.chyby, { stav: 'neznamy-kod', smazat_po: 'datum' });
    // Skryté prázdné pole vedle zaškrtávátek: prázdná hodnota se vynechá.
    assert.deepEqual(normalizujPole({ dovednosti: ['', 'saly', 'cepice'] }).data, { dovednosti: ['cepice', 'saly'] });
    assert.deepEqual(normalizujPole({ dovednosti: [''] }).data, { dovednosti: [] });
    assert.deepEqual(normalizujPole({ dovednosti: [''] }, { minDovednosti: 1 }).chyby, { dovednosti: 'povinne' });
  });
});

// ── B) proti serveru ────────────────────────────────────────

describe('API pletařek /api/eshop/pletarky', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const shops = [];
  const emaily = [];
  let sql; let dilna; let druha; let bez; let vypnuto; let smluvni;

  const email = (jmeno) => {
    const e = `pletarka-${jmeno}-${r}@pletarky-test.cz`;
    emaily.push(e);
    return e;
  };

  async function zalozEshop(nazev, { vyrobniKroky = null } = {}) {
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-plet-${nazev.toLowerCase()}-${r}`}, ${`Test ${nazev} ${r}`}, 'https://www.pletarky-test.cz', TRUE, '', '')
      RETURNING *`;
    shops.push(shop.id);
    const klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label)
              VALUES (${shop.id}, ${crypto.createHash('sha256').update(klic).digest('hex')}, 'test')`;
    if (vyrobniKroky !== null) await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shop.id}, ${vyrobniKroky})`;
    return { ...shop, klic };
  }

  /** Volání jako z e-shopu: Bearer a Content-Type: application/json vždy, i bez těla. */
  async function api(shop, method, cesta, telo, { typ = 'application/json', surove } = {}) {
    const headers = { authorization: `Bearer ${shop?.klic ?? 'bez-klice'}` };
    if (typ) headers['content-type'] = typ;
    const res = await fetch(`${BASE}/api/eshop/pletarky${cesta}`, {
      method, headers, body: surove ?? (telo === undefined ? undefined : JSON.stringify(telo)),
    });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  }

  /** Jen hlavičky s ohlášenou délkou: 413 musí přijít dřív, než server tělo čte. */
  function jenHlavicky(shop, delka, cesta = '') {
    return new Promise((resolve, reject) => {
      const req = http.request(`${BASE}/api/eshop/pletarky${cesta}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${shop.klic}`, 'content-type': 'application/json', 'content-length': delka },
      });
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (kus) => { text += kus; });
        res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, body: JSON.parse(text) }); });
      });
      req.on('error', reject);
      req.setTimeout(5000, () => req.destroy(new Error('server místo 413 čeká na tělo')));
      req.flushHeaders();
    });
  }

  /** Registrovaný účet e-shopu, jak ho zakládá e-shop (POST /api/eshop/users). */
  async function zalozUcet(shop, mail, { telefon = '777000111' } = {}) {
    const res = await fetch(`${BASE}/api/eshop/users`, {
      method: 'POST',
      headers: { authorization: `Bearer ${shop.klic}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: mail, jmeno: 'Testovací', prijmeni: 'Zákaznice', telefon }),
    });
    assert.equal(res.status, 201);
    return (await res.json()).id;
  }

  /** Host: kontakt s neregistrovaným řádkem účtu (objednávka bez registrace). */
  async function zalozHosta(shop, mail) {
    const id = `test_host_${crypto.randomBytes(6).toString('hex')}`;
    await sql`INSERT INTO crm_contacts (id, email, first_name, last_name, source)
              VALUES (${id}, ${mail}, 'Hostující', 'Zákaznice', 'test')`;
    await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, password_backup)
              VALUES (${id}, ${shop.id}, FALSE, '')`;
    return id;
  }

  const ucetDb = async (shop, contactId) => (await sql`
    SELECT is_registered, active, password_backup, phone FROM crm_contact_shops
     WHERE contact_id = ${contactId} AND shop_id = ${shop.id}`)[0];
  const profilDb = async (shop, contactId) => (await sql`
    SELECT * FROM pletarky WHERE contact_id = ${contactId} AND shop_id = ${shop.id}`)[0];
  const prilohyDb = (pletarkaId) => sql`SELECT * FROM attachments WHERE pletarka_id = ${pletarkaId} ORDER BY id`;
  const naDisku = (soubor) => existsSync(path.join(MEDIA_DIR, soubor));
  /** Soubory v data/media s přesně tímto obsahem (jiné testy přidávají jiné). */
  const souboryS = (obsah) => readdirSync(MEDIA_DIR).filter((jmeno) => {
    const cesta = path.join(MEDIA_DIR, jmeno);
    return statSync(cesta).size === obsah.length && readFileSync(cesta).equals(obsah);
  });

  /** Tělo nové práce s novým ID odeslání. */
  const novaPrace = (over = {}) => ({
    externiId: crypto.randomUUID(), nazev: 'Svetr s kapucí', druh: 'svetry', rok: 2025, popis: 'Merino.\nKruhové sedlo.', ...over,
  });
  /** Všech sedm rout prací pletařky. */
  function cestyPraci(userId, ref = 'a'.repeat(32), fid = 'b'.repeat(32)) {
    const { externiId, ...udaje } = novaPrace();
    return [
      ['GET', `/${userId}/reference`], ['POST', `/${userId}/reference`, { externiId, ...udaje }], ['PATCH', `/${userId}/reference/${ref}`, udaje],
      ['POST', `/${userId}/reference/${ref}/smazat`, {}], ['POST', `/${userId}/reference/${ref}/fotky`, { obsahBase64: b64(jedinecnyPng()) }],
      ['POST', `/${userId}/reference/${ref}/fotky/${fid}/smazat`, {}], ['GET', `/${userId}/reference/${ref}/fotky/${fid}`],
    ];
  }

  /** Všech pět rout hotového kusu u zakázky. */
  function cestyKusu(userId, rid = 1, fid = 'b'.repeat(32)) {
    const kam = `/${userId}/poptavky/${rid}`;
    return [
      ['POST', `${kam}/prize`, { dne: prazskeDatum(new Date()) }], ['POST', `${kam}/fotky`, { druh: 'kus', obsahBase64: b64(jedinecnyPng()) }],
      ['POST', `${kam}/upleteno`, {}], ['POST', `${kam}/fotky/${fid}/smazat`, {}], ['GET', `${kam}/fotky/${fid}`],
    ];
  }

  /** Všechny klíče odpovědi včetně vnořených. */
  function klice(hodnota, vysledek = []) {
    if (hodnota && typeof hodnota === 'object') {
      for (const [k, v] of Object.entries(hodnota)) {
        if (!Array.isArray(hodnota)) vysledek.push(k);
        klice(v, vysledek);
      }
    }
    return vysledek;
  }
  const ZAKAZANE = /poznamk|airtable|extern|created|modified|souhlas|zdroj|contact|shop/i;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    dilna = await zalozEshop('Dilna', { vyrobniKroky: true });
    druha = await zalozEshop('Druha', { vyrobniKroky: true });
    bez = await zalozEshop('Bez');
    vypnuto = await zalozEshop('Vypnuto', { vyrobniKroky: false });
    smluvni = await zalozEshop('Smluvni', { vyrobniKroky: true });
    await sql`UPDATE shops SET email_from_name = 'Dílna', email_from_address = ${`dilna-${r}@pletarky-test.cz`}, email_reply_to = ${`obchod-${r}@pletarky-test.cz`} WHERE id = ${smluvni.id}`;
    await sql`
      UPDATE shop_poptavky SET pletarky_odkaz = 'https://www.pletarky-test.cz/muj-ucet/zakazky', podminky_odkaz = 'https://www.pletarky-test.cz/podminky'
       WHERE shop_id = ${smluvni.id}`;
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`
      SELECT a.path FROM attachments a JOIN pletarky p ON p.id = a.pletarka_id WHERE p.shop_id = ANY(${shops})`;
    // Poptávky zakázek dřív než e-shopy (poptavky.shop_id je ON DELETE SET NULL, samy by zůstaly).
    const souboryPoptavek = await sql`
      SELECT a.path FROM attachments a JOIN poptavky q ON q.id = a.poptavka_id WHERE q.shop_id = ANY(${shops})`;
    await sql`DELETE FROM pletarky_odmeny WHERE shop_id = ANY(${shops})`;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shops})`;
    await sql`DELETE FROM pletarky_archiv WHERE shop_id = ANY(${shops})`;
    await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${shops})`;
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shops})`;
    for (const { path: soubor } of [...soubory, ...souboryPoptavek]) await deleteAttachment(soubor).catch(() => {});
    await sql.end();
    await closeAll();
  });

  test('bez klíče 401; e-shop bez výrobních kroků dostane 404 nepodporovano na všech cestách', async () => {
    let res = await api(null, 'GET', '/seznam');
    assert.equal(res.status, 401);

    const userId = await zalozUcet(bez, email('bez'));
    for (const shop of [bez, vypnuto]) {
      const cesty = [
        ['POST', '', teloNove(email(`bez-${shop.id}`))],
        ['GET', '/seznam'],
        ['POST', `/${userId}/overeno`, {}],
        ['GET', `/${userId}`],
        ['PATCH', `/${userId}`, { profil: { region: 'Jinde' } }],
        ['POST', `/${userId}/podminky`, {}],
        ['POST', `/${userId}/odvolat`, {}],
      ];
      for (const [method, cesta, telo] of cesty) {
        res = await api(shop, method, cesta, telo);
        assert.equal(res.status, 404, `${method} ${cesta}`);
        assert.equal(res.body.kod, 'nepodporovano');
        assert.equal(typeof res.body.error, 'string');
      }
      // Brána platí dřív než kontrola typu obsahu.
      res = await api(shop, 'POST', '', null, { typ: 'text/plain', surove: 'x' });
      assert.deepEqual([res.status, res.body.kod], [404, 'nepodporovano']);
    }
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM pletarky WHERE shop_id = ANY(${[bez.id, vypnuto.id]})`)[0].n, 0);
  });

  test('cizí typ obsahu 415, velké tělo 413, rozbitý JSON a neznámá dovednost 400; nic nevznikne', async () => {
    const mail = email('vadna');
    let res = await api(dilna, 'POST', '', null, { typ: 'text/plain', surove: JSON.stringify(teloNove(mail)) });
    assert.deepEqual([res.status, res.body.kod], [415, 'nepodporovany-typ']);
    res = await api(dilna, 'POST', '/neco/overeno', null, { typ: null, surove: '{}' });
    assert.deepEqual([res.status, res.body.kod], [415, 'nepodporovany-typ']);

    res = await jenHlavicky(dilna, 8 * 1024 * 1024 + 1);
    assert.deepEqual([res.status, res.body.kod, res.body.error], [413, 'prilis-velke', 'Požadavek je příliš velký (nejvýš 8 MB)']);
    res = await api(dilna, 'POST', '', teloNove(mail, {
      ukazka: { nazev: 'velka.png', typ: 'image/png', obsahBase64: b64(Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)])) },
    }));
    assert.deepEqual([res.status, res.body.kod], [413, 'prilis-velke'], 'ukázka nad 5 MB');
    res = await api(dilna, 'POST', '', teloNove(mail, { ukazka: { nazev: 'a.pdf', typ: 'application/pdf', obsahBase64: b64(PDF) } }));
    assert.deepEqual([res.status, res.body.kod], [415, 'nepodporovany-typ']);

    res = await api(dilna, 'POST', '', null, { surove: '{"externiId": ' });
    assert.deepEqual([res.status, res.body.kod], [400, 'neplatna-data']);
    res = await api(dilna, 'POST', '', teloNove(mail, { profil: { dovednosti: ['svetry', 'plavky'], kapacita: '1' } }));
    assert.deepEqual([res.status, res.body.kod], [400, 'neplatna-data']);
    assert.match(res.body.error, /profil\.dovednosti/);

    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM crm_contacts WHERE email = ${mail}`)[0].n, 0);
  });

  test('nová pletařka: účet s hashem hesla, profil a ukázka v jedné registraci; opakování 200 se stejným tělem', async () => {
    const mail = email('nova');
    const obsah = jedinecnyPng();
    const telo = teloNove(mail, { ukazka: { nazev: 'muj svetr.png', typ: 'image/png', obsahBase64: b64(obsah) } });
    const res = await api(dilna, 'POST', '', telo);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), ['adresa', 'id', 'novyUcet', 'stav', 'userId']);
    assert.equal(res.body.novyUcet, true);
    assert.equal(res.body.stav, 'spolupracuje');
    assert.equal(res.body.adresa, `/crm/pletarky/${res.body.id}`);

    const [kontakt] = await sql`SELECT id, is_registered, first_name, source FROM crm_contacts WHERE email = ${mail}`;
    assert.equal(kontakt.id, res.body.userId);
    assert.equal(kontakt.is_registered, false, 'sdílený příznak Toneráčku se nemění');
    const ucet = await ucetDb(dilna, kontakt.id);
    assert.equal(ucet.is_registered, true);
    assert.equal(ucet.password_backup, `PWDHASH:${HASH}`);
    assert.equal(ucet.phone, '+420 777 000 111');

    const p = await profilDb(dilna, kontakt.id);
    assert.equal(p.id, res.body.id);
    assert.equal(p.stav, 'spolupracuje');
    assert.equal(p.zdroj, 'formular-novy');
    assert.equal(p.email_overen_at, null, 'e-mail potvrdí až /overeno');
    assert.equal(p.novy_ucet, true);
    assert.equal(p.externi_id, telo.externiId);
    assert.deepEqual(p.dovednosti, ['svetry', 'ponozky']);
    assert.equal(p.o_sobe, 'Pletu ráda.\nHlavně ponožky.');
    assert.equal(p.souhlas_text, telo.souhlas.text);
    assert.equal(p.souhlas_at.toISOString(), new Date(telo.souhlas.cas).toISOString());
    assert.equal(p.smazat_po.toISOString().slice(0, 10), pridejMesice(prazskeDatum(p.registrovana_at), LHUTA_MESICU));

    const prilohy = await prilohyDb(p.id);
    assert.equal(prilohy.length, 1);
    assert.equal(prilohy[0].category, 'ukazka');
    assert.equal(prilohy[0].original_name, 'muj svetr.png');
    assert.match(prilohy[0].path, /^pletarka-[0-9a-f]{16}_\d+(-\d+)?\.png$/, 'jméno souboru s náhodnou částí');
    assert.ok(readFileSync(path.join(MEDIA_DIR, prilohy[0].path)).equals(obsah), 'na disku přesně poslané bajty');

    const znovu = await api(dilna, 'POST', '', telo);
    assert.equal(znovu.status, 200);
    assert.deepEqual(znovu.body, res.body);
    assert.equal((await prilohyDb(p.id)).length, 1, 'opakování nepřidá ukázku');

    const jinyEmail = await api(dilna, 'POST', '', { ...telo, ucet: { ...telo.ucet, email: email('jina') } });
    assert.deepEqual([jinyEmail.status, jinyEmail.body.kod], [409, 'externi-id-obsazeno']);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM crm_contacts WHERE email = ${emaily.at(-1)}`)[0].n, 0, 'odmítnutí nic nezaloží');
  });

  test('host z objednávky se registrací povýší: novyUcet true a hash; kontakt Toneráčku zůstane, jak byl', async () => {
    const mailHost = email('host');
    const hostId = await zalozHosta(dilna, mailHost);
    let res = await api(dilna, 'POST', '', teloNove(mailHost));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.userId, hostId);
    assert.equal(res.body.novyUcet, true);
    let ucet = await ucetDb(dilna, hostId);
    assert.equal(ucet.is_registered, true);
    assert.equal(ucet.password_backup, `PWDHASH:${HASH}`);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM crm_contacts WHERE LOWER(email) = ${mailHost}`)[0].n, 1);

    // Kontakt z jiného e-shopu (bez řádku účtu tady): nový účet, sdílené údaje beze změny.
    const mailJinde = email('jinde');
    const jindeId = await zalozUcet(druha, mailJinde, { telefon: '777999888' });
    res = await api(dilna, 'POST', '', teloNove(mailJinde));
    assert.equal(res.status, 201);
    assert.equal(res.body.userId, jindeId);
    assert.equal(res.body.novyUcet, true);
    ucet = await ucetDb(dilna, jindeId);
    assert.equal(ucet.password_backup, `PWDHASH:${HASH}`);
    const druhyUcet = await ucetDb(druha, jindeId);
    assert.equal(druhyUcet.password_backup, '', 'účet druhého e-shopu se nemění');
    assert.equal(druhyUcet.phone, '777999888');
  });

  test('registrovaný účet (i bez hesla, i pletařka) dostane 409 ucet-existuje a záložní hash se nezmění', async () => {
    const mail = email('ucet-bez-hesla');
    const userId = await zalozUcet(dilna, mail);
    assert.equal((await ucetDb(dilna, userId)).password_backup, '');
    let res = await api(dilna, 'POST', '', teloNove(mail));
    assert.deepEqual([res.status, res.body.kod], [409, 'ucet-existuje']);
    assert.equal((await ucetDb(dilna, userId)).password_backup, '', 'bez hesla zůstane bez hesla');
    assert.equal(await profilDb(dilna, userId), undefined, 'profil nevznikne');

    await sql`UPDATE crm_contact_shops SET password_backup = 'PWDHASH:puvodni' WHERE contact_id = ${userId} AND shop_id = ${dilna.id}`;
    res = await api(dilna, 'POST', '', teloNove(mail.toUpperCase()));
    assert.deepEqual([res.status, res.body.kod], [409, 'ucet-existuje']);
    assert.equal((await ucetDb(dilna, userId)).password_backup, 'PWDHASH:puvodni');

    // Pletařka: nová registrace se stejným e-mailem neprozradí profil.
    const mailPletarky = email('uz-je');
    const prvni = await api(dilna, 'POST', '', teloNove(mailPletarky));
    assert.equal(prvni.status, 201);
    res = await api(dilna, 'POST', '', teloNove(mailPletarky));
    assert.deepEqual([res.status, res.body.kod], [409, 'ucet-existuje']);
    assert.equal((await ucetDb(dilna, prvni.body.userId)).password_backup, `PWDHASH:${HASH}`);
  });

  test('přihlášená zákaznice: telefon do účtu e-shopu, potvrzený e-mail; uz-pletarka jen s userId', async () => {
    const mail = email('prihlasena');
    const userId = await zalozUcet(dilna, mail, { telefon: '777000111' });
    await sql`UPDATE crm_contact_shops SET password_backup = 'PWDHASH:jeji' WHERE contact_id = ${userId} AND shop_id = ${dilna.id}`;
    const [predtim] = await sql`SELECT phone FROM crm_contacts WHERE id = ${userId}`;

    const telo = teloUcet(userId, { telefon: '+420 777 123 456', emailOveren: true });
    const res = await api(dilna, 'POST', '', telo);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(res.body, { id: res.body.id, userId, novyUcet: false, stav: 'spolupracuje', adresa: `/crm/pletarky/${res.body.id}` });
    const ucet = await ucetDb(dilna, userId);
    assert.equal(ucet.phone, '+420 777 123 456');
    assert.equal(ucet.password_backup, 'PWDHASH:jeji', 'heslo přihlášené zákaznice se nemění');
    assert.equal((await sql`SELECT phone FROM crm_contacts WHERE id = ${userId}`)[0].phone, predtim.phone, 'do kontaktu nic');
    const p = await profilDb(dilna, userId);
    assert.equal(p.zdroj, 'formular-ucet');
    assert.ok(p.email_overen_at instanceof Date);
    assert.equal(p.novy_ucet, false);

    let znovu = await api(dilna, 'POST', '', telo);
    assert.equal(znovu.status, 200);
    assert.deepEqual(znovu.body, res.body);

    znovu = await api(dilna, 'POST', '', teloUcet(userId));
    assert.deepEqual([znovu.status, znovu.body.kod], [409, 'uz-pletarka']);

    // Bez telefonu a potvrzení: telefon účtu zůstane, e-mail nepotvrzený.
    const mail2 = email('prihlasena-2');
    const userId2 = await zalozUcet(dilna, mail2, { telefon: '777222333' });
    const res2 = await api(dilna, 'POST', '', teloUcet(userId2, { telefon: '', emailOveren: false }));
    assert.equal(res2.status, 201);
    assert.equal((await ucetDb(dilna, userId2)).phone, '777222333');
    assert.equal((await profilDb(dilna, userId2)).email_overen_at, null);

    // Stejné externiId s jiným userId.
    const obsazeno = await api(dilna, 'POST', '', { ...telo, userId: userId2 });
    assert.deepEqual([obsazeno.status, obsazeno.body.kod], [409, 'externi-id-obsazeno']);
  });

  test('userId mimo registrované a aktivní účty e-shopu: 404 ucet-nenalezen', async () => {
    const hostId = await zalozHosta(dilna, email('host-ucet'));
    const ciziId = await zalozUcet(druha, email('cizi-ucet'));
    const neaktivniId = await zalozUcet(dilna, email('neaktivni-ucet'));
    await sql`UPDATE crm_contact_shops SET active = FALSE WHERE contact_id = ${neaktivniId} AND shop_id = ${dilna.id}`;
    for (const userId of [hostId, ciziId, neaktivniId, 'neexistuje123']) {
      const res = await api(dilna, 'POST', '', teloUcet(userId));
      assert.deepEqual([res.status, res.body.kod], [404, 'ucet-nenalezen'], userId);
    }
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM pletarky WHERE contact_id = ANY(${[hostId, ciziId, neaktivniId]})`)[0].n, 0);
  });

  test('dva souběžné požadavky se stejným externiId: 201 a 200 se stejným id a novyUcet, žádné 409', async () => {
    const mail = email('soubezna');
    const obsah = jedinecnyPng();
    const telo = teloNove(mail, { ukazka: { nazev: 'a.png', typ: 'image/png', obsahBase64: b64(obsah) } });
    const vysledky = await Promise.all([api(dilna, 'POST', '', telo), api(dilna, 'POST', '', telo)]);
    assert.deepEqual(vysledky.map((v) => v.status).sort(), [200, 201], JSON.stringify(vysledky.map((v) => v.body)));
    assert.deepEqual(vysledky[0].body, vysledky[1].body);
    assert.equal(vysledky[0].body.novyUcet, true);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM pletarky p JOIN crm_contacts c ON c.id = p.contact_id WHERE c.email = ${mail}`;
    assert.equal(n, 1);
    const prilohy = await prilohyDb(vysledky[0].body.id);
    assert.equal(prilohy.length, 1);
    assert.deepEqual(souboryS(obsah), [prilohy[0].path], 'soubor druhého pokusu je smazaný');
  });

  test('seznam pro slevu: e-mail malými, sleva jen Spolupracuje v lhůtě, bez záznamů po odvolání a neaktivních účtů', async () => {
    const zaloz = async (jmeno) => {
      const res = await api(dilna, 'POST', '', teloNove(email(jmeno)));
      assert.equal(res.status, 201);
      return res.body;
    };
    const spolupracuje = await zaloz('sez-ano');
    const nespolupracuje = await zaloz('sez-ne');
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${nespolupracuje.id}`;
    const poLhute = await zaloz('sez-lhuta');
    await sql`UPDATE pletarky SET smazat_po = '2020-01-01' WHERE id = ${poLhute.id}`;
    const odvolala = await zaloz('sez-odvolala');
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${odvolala.id}`;
    assert.equal((await api(dilna, 'POST', `/${odvolala.userId}/odvolat`, {})).status, 200);
    const neaktivni = await zaloz('sez-neaktivni');
    await sql`UPDATE crm_contact_shops SET active = FALSE WHERE contact_id = ${neaktivni.userId} AND shop_id = ${dilna.id}`;

    // E-mail kontaktu s velkými písmeny (starý kontakt) vrací seznam malými.
    const velka = await zaloz('sez-velka');
    const velkyEmail = `Pletarka-Sez-Velka-${r}@Pletarky-Test.cz`;
    await sql`UPDATE crm_contacts SET email = ${velkyEmail} WHERE id = ${velka.userId}`;

    const vDruhem = await api(druha, 'POST', '', teloNove(email('sez-druha')));
    assert.equal(vDruhem.status, 201);

    const res = await api(dilna, 'GET', '/seznam');
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body), ['pletarky']);
    const mapa = new Map(res.body.pletarky.map((p) => [p.email, p]));
    for (const p of res.body.pletarky) assert.deepEqual(Object.keys(p).sort(), ['email', 'sleva']);
    assert.equal(mapa.get(email('sez-ano'))?.sleva, true);
    assert.equal(mapa.get(email('sez-ne'))?.sleva, false);
    assert.equal(mapa.get(email('sez-lhuta'))?.sleva, false);
    assert.equal(mapa.has(email('sez-odvolala')), false, 'záznam po odvolání v seznamu není');
    assert.equal(mapa.has(email('sez-neaktivni')), false, 'neaktivní účet v seznamu není');
    assert.equal(mapa.get(velkyEmail.toLowerCase())?.sleva, true);
    assert.equal(mapa.has(email('sez-druha')), false, 'pletařka jiného e-shopu v seznamu není');
    assert.ok(spolupracuje.id);
  });

  test('overeno, profil, PATCH a odvolání s hlavičkami jako z e-shopu; odpovědi bez zakázaných polí', async () => {
    const obsah = jedinecnyPng();
    const reg = await api(dilna, 'POST', '', teloNove(email('profil'), { ukazka: { nazev: 'u.png', typ: 'image/png', obsahBase64: b64(obsah) } }));
    assert.equal(reg.status, 201);
    const { id, userId } = reg.body;
    await sql`UPDATE pletarky SET poznamka_obsluhy = 'Jen pro obsluhu', airtable_ids = '{recTEST}' WHERE id = ${id}`;

    let res = await api(dilna, 'GET', `/${userId}`);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['emailOveren', 'id', 'pocty', 'podminky', 'profil', 'registrovana', 'smazatPo', 'stav']);
    assert.deepEqual(res.body.podminky, BEZ_SOUHLASU);
    assert.deepEqual(Object.keys(res.body.profil).sort(), ['dovednosti', 'firmaAres', 'ico', 'kapacita', 'oSobe', 'region', 'vydejniMisto', 'vydejniMistoId', 'zkusenost']);
    assert.deepEqual(res.body.pocty, { cekaNaOdpoved: 0, rozpracovane: 0, kVyrizeni: 0 });
    assert.equal(res.body.id, id);
    assert.equal(res.body.stav, 'spolupracuje');
    assert.equal(res.body.emailOveren, false);
    assert.match(res.body.registrovana, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(res.body.smazatPo, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(res.body.smazatPo, pridejMesice(prazskeDatum(res.body.registrovana), LHUTA_MESICU));
    assert.deepEqual(res.body.profil.dovednosti, ['svetry', 'ponozky']);
    assert.deepEqual(klice(res.body).filter((k) => ZAKAZANE.test(k)), []);
    assert.doesNotMatch(JSON.stringify(res.body), /Jen pro obsluhu|recTEST|udělen/);

    // Potvrzení e-mailu: tělo {} a JSON typ jako z e-shopu; podruhé se čas nemění.
    res = await api(dilna, 'POST', `/${userId}/overeno`, {});
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
    const [{ email_overen_at: overeno }] = await sql`SELECT email_overen_at FROM pletarky WHERE id = ${id}`;
    assert.ok(overeno instanceof Date);
    res = await api(dilna, 'POST', `/${userId}/overeno`, {});
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
    assert.equal((await sql`SELECT email_overen_at FROM pletarky WHERE id = ${id}`)[0].email_overen_at.getTime(), overeno.getTime());
    assert.equal((await api(dilna, 'GET', `/${userId}`)).body.emailOveren, true);

    // PATCH mění jen pole profilu; stav, lhůtu, poznámku ani nic jiného ne.
    res = await api(dilna, 'PATCH', `/${userId}`, {
      profil: { region: '  Jižní   Morava ', dovednosti: ['cepice', 'svetry'], kapacita: '4+', ico: PLATNE_ICO, firmaAres: 'Testovací Pletařka', stav: 'nespolupracuje', poznamkaObsluhy: 'přepsáno', smazatPo: '2099-01-01' },
      stav: 'nespolupracuje', smazatPo: '2099-01-01', poznamkaObsluhy: 'přepsáno', emailOveren: false,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.profil.region, 'Jižní Morava');
    assert.deepEqual(res.body.profil.dovednosti, ['svetry', 'cepice']);
    assert.equal(res.body.profil.kapacita, '4+');
    assert.equal(res.body.profil.ico, PLATNE_ICO);
    assert.equal(res.body.profil.zkusenost, 'Pletu 10 let', 'pole, které nepřišlo, zůstane');
    assert.equal(res.body.stav, 'spolupracuje');
    assert.equal(res.body.emailOveren, true);
    assert.deepEqual(klice(res.body).filter((k) => ZAKAZANE.test(k)), []);
    let [radek] = await sql`SELECT stav, smazat_po, poznamka_obsluhy, email_overen_at FROM pletarky WHERE id = ${id}`;
    assert.equal(radek.stav, 'spolupracuje');
    assert.equal(radek.poznamka_obsluhy, 'Jen pro obsluhu');
    assert.notEqual(radek.smazat_po.toISOString().slice(0, 10), '2099-01-01');

    // Stejná kontrola jako registrace; vadný PATCH nic nezmění.
    for (const profil of [{ dovednosti: ['plavky'] }, { dovednosti: [] }, { kapacita: '5' }, { ico: '12345678' }, { vydejniMistoId: 'abc' }, { oSobe: 'x'.repeat(2001) }]) {
      res = await api(dilna, 'PATCH', `/${userId}`, { profil: { region: 'Nemá se uložit', ...profil } });
      assert.deepEqual([res.status, res.body.kod], [400, 'neplatna-data'], JSON.stringify(profil).slice(0, 40));
    }
    assert.equal((await api(dilna, 'GET', `/${userId}`)).body.profil.region, 'Jižní Morava', 'vadný PATCH nic neuložil');
    res = await api(dilna, 'PATCH', `/${userId}`, { profil: 'svetry' });
    assert.deepEqual([res.status, res.body.kod], [400, 'neplatna-data']);
    res = await api(dilna, 'PATCH', `/${userId}`, {});
    assert.deepEqual([res.status, res.body.kod], [400, 'neplatna-data']);
    res = await api(dilna, 'PATCH', `/${userId}`, { profil: { region: null } });
    assert.equal(res.status, 200, 'null = prázdné nepovinné pole');
    assert.equal(res.body.profil.region, '');
    assert.equal(res.body.profil.kapacita, '4+', 'kapacita, která nepřišla, zůstane');
    res = await api(dilna, 'PATCH', `/${userId}`, { profil: { kapacita: '' } });
    assert.deepEqual([res.status, res.body.profil.kapacita], [200, ''], 'prázdná kapacita projde');

    // Odvolání souhlasu: profil, ukázka i soubor pryč, zákaznický účet zůstává.
    const [ukazka] = await prilohyDb(id);
    assert.ok(naDisku(ukazka.path));
    res = await api(dilna, 'POST', `/${userId}/odvolat`, {});
    assert.deepEqual([res.status, res.body], [200, { ok: true, archivovano: false }]);
    assert.equal(await profilDb(dilna, userId), undefined);
    assert.equal((await prilohyDb(id)).length, 0);
    assert.equal(naDisku(ukazka.path), false, 'soubor ukázky je smazaný');
    const ucet = await ucetDb(dilna, userId);
    assert.deepEqual([ucet.is_registered, ucet.active], [true, true]);

    for (const [method, cesta, telo] of [['GET', `/${userId}`], ['POST', `/${userId}/overeno`, {}], ['PATCH', `/${userId}`, { profil: { region: 'x' } }], ['POST', `/${userId}/odvolat`, {}]]) {
      res = await api(dilna, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena'], `${method} ${cesta}`);
    }

    // Po odvolání ze stavu Spolupracuje se jde z účtu registrovat znovu.
    res = await api(dilna, 'POST', '', teloUcet(userId));
    assert.equal(res.status, 201);
    assert.notEqual(res.body.id, id);
    [radek] = await sql`SELECT zdroj FROM pletarky WHERE id = ${res.body.id}`;
    assert.equal(radek.zdroj, 'formular-ucet');
  });

  test('záznam vyřazené pletařky po odvolání blokuje novou registraci a nenese osobní údaje', async () => {
    const reg = await api(dilna, 'POST', '', teloNove(email('vyrazena'), { ukazka: { nazev: 'v.png', typ: 'image/png', obsahBase64: b64(jedinecnyPng()) } }));
    assert.equal(reg.status, 201);
    const { id, userId } = reg.body;
    await sql`UPDATE pletarky SET stav = 'nespolupracuje', poznamka_obsluhy = 'Zneužila slevu' WHERE id = ${id}`;
    const [ukazka] = await prilohyDb(id);

    let res = await api(dilna, 'GET', `/${userId}`);
    assert.equal(res.body.stav, 'nespolupracuje', 'vyřazená pletařka profil vidí');
    res = await api(dilna, 'POST', `/${userId}/odvolat`, {});
    assert.deepEqual([res.status, res.body], [200, { ok: true, archivovano: false }]);

    const p = await profilDb(dilna, userId);
    assert.equal(p.id, id);
    assert.equal(p.stav, 'nespolupracuje');
    assert.ok(p.profil_smazan_at instanceof Date);
    assert.ok(p.smazat_po instanceof Date, 'lhůta zůstává');
    for (const sloupec of ['kapacita', 'region', 'zkusenost', 'o_sobe', 'ico', 'firma_ares', 'vydejni_misto_id', 'vydejni_misto', 'souhlas_text', 'poznamka_obsluhy']) {
      assert.equal(p[sloupec], '', sloupec);
    }
    assert.deepEqual(p.dovednosti, []);
    assert.equal(p.externi_id, null);
    assert.equal(p.souhlas_at, null);
    assert.equal((await prilohyDb(id)).length, 0);
    assert.equal(naDisku(ukazka.path), false);

    res = await api(dilna, 'POST', '', teloUcet(userId));
    assert.deepEqual([res.status, res.body.kod], [409, 'uz-pletarka']);
    res = await api(dilna, 'GET', `/${userId}`);
    assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena']);
    const seznam = await api(dilna, 'GET', '/seznam');
    assert.equal(seznam.body.pletarky.some((x) => x.email === email('vyrazena')), false);
  });

  test('izolace e-shopů: klíč jiného e-shopu pletařku nevidí ani nezmění', async () => {
    const reg = await api(dilna, 'POST', '', teloNove(email('izolace')));
    assert.equal(reg.status, 201);
    const { id, userId } = reg.body;
    for (const [method, cesta, telo] of [['GET', `/${userId}`], ['POST', `/${userId}/overeno`, {}], ['PATCH', `/${userId}`, { profil: { region: 'Cizí' } }], ['POST', `/${userId}/odvolat`, {}]]) {
      const res = await api(druha, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena'], `${method} ${cesta}`);
    }
    const p = await profilDb(dilna, userId);
    assert.equal(p.id, id);
    assert.equal(p.region, 'Vysočina');
    assert.equal(p.email_overen_at, null);

    let res = await api(druha, 'POST', '', teloUcet(userId));
    assert.deepEqual([res.status, res.body.kod], [404, 'ucet-nenalezen'], 'účet Dílny není účet druhého e-shopu');
    // Klíč odesílatele platí po e-shopech: stejné externiId jinde je jiná registrace.
    const [{ externi_id: externiId }] = await sql`SELECT externi_id FROM pletarky WHERE id = ${id}`;
    res = await api(druha, 'POST', '', teloNove(email('izolace-druha'), { externiId }));
    assert.equal(res.status, 201);
    assert.notEqual(res.body.id, id);
    res = await api(druha, 'GET', '/seznam');
    assert.equal(res.body.pletarky.some((x) => x.email === email('izolace')), false);
  });

  test(':userId s bajtem NUL: všech 24 rout k profilu vrátí 404 pletarka-nenalezena, ne 500', async () => {
    for (const [method, cesta, telo] of [
      ['GET', '/%00'], ['GET', '/%00/poptavky'], ['GET', '/%00/poptavky/1'], ['GET', '/%00/poptavky/1/prilohy/1'],
      ['POST', '/%00/poptavky/1/odpoved', { zajem: false }],
      ['POST', '/%00/poptavky/1/otazky', { externiId: 'odeslani-1', text: 'Dotaz' }],
      ['POST', '/%00/poptavky/1/otazky/videno', { do: ted() }], ['POST', '/%00/poptavky/1/prodlouzit', {}],
      ['POST', '/%00/podminky', {}], ['POST', '/%00/overeno', {}],
      ['PATCH', '/%00', { profil: { region: 'x' } }], ['POST', '/%00/odvolat', {}], ...cestyPraci('%00'), ...cestyKusu('%00'),
    ]) {
      const res = await api(dilna, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena'], `${method} ${cesta}`);
    }
  });

  // ── Zakázky pletařky (etapa 2) ──────────────────────────────

  /** Poptávka „přijatá“ před 30 dny (plánovač serveru ji nevezme) se smyšleným zákazníkem. */
  const PRIJATO = new Date(Date.now() - 30 * 86_400_000);
  function zakazka(shop = dilna, prilohy = []) {
    return zalozPoptavku(sql, {
      shopId: shop.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: PRIJATO, predlohaPletarkam: false,
      typ: 'Upletení', nazev: 'Svetr: Jana Nováková', jmeno: 'Jana Nováková', email: 'zakaznice.novakova@pletarky-test.cz',
      telefon: '+420 777 123 456', firma: 'Pletení Nováková s.r.o.', ico: '12345678',
      zprava: 'Jsem Jana Nováková, volejte na 777 123 456. Rozpočet do 2 000 Kč.',
      udaje: [
        { klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' },
        { klic: 'termin', popisek: 'Termín', hodnota: 'do konce měsíce' },
        { klic: 'kosik', popisek: 'Zboží z košíku', hodnota: 'Merino šedá 100 g × 6 = 1 134 Kč' },
      ],
      polozky: [{ sku: 'MER-1', nazev: 'Merino šedá 100 g', pocet: 6, cenaZaKus: 189, poznamka: 'cena 189 Kč' }],
    }, { prilohy });
  }
  const souborPoptavky = (buf, mime, category = 'predloha') => ({ buf, mime, originalName: 'Jana Nováková.bin', category, bezeZmeny: true });
  /** Oslovení přímo v tabulce (rozeslání testuje test/pletarky-rozeslani.test.js). */
  const oslov = async (poptavkaId, pletarkaId, stav = 'odeslano') => Number((await sql`
    INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, odeslano_at)
    VALUES (${poptavkaId}, ${pletarkaId}, ${stav}, NOW()) RETURNING id`)[0].id);
  /** Tělo dotazu k zakázce s novým ID odeslání. */
  const novyDotaz = (text) => ({ externiId: crypto.randomUUID(), text });
  /** Pletařka registrovaná přes API, volitelně s potvrzenou adresou: { id, userId }. */
  async function pletarkaApi(jmeno, { shop = dilna, overit = true } = {}) {
    const res = await api(shop, 'POST', '', teloNove(email(jmeno)));
    assert.equal(res.status, 201);
    if (overit) assert.equal((await api(shop, 'POST', `/${res.body.userId}/overeno`, {})).status, 200);
    return res.body;
  }
  const POLE_ZAKAZKY = ['cekaNaDilnu', 'cislo', 'coUplest', 'id', 'jeZavazna', 'krok', 'lzeOdpovedet', 'nabidkaPlatiDo', 'noveOdpovedi', 'odeslano',
    'odpoved', 'rozhodnuto', 'stavRozeslani', 'stavZakazky', 'termin'];
  const POLE_DETAILU = [...POLE_ZAKAZKY, 'doplnit', 'fotky', 'lzePrize', 'lzeProdlouzit', 'lzeReference', 'lzeSePtat', 'lzeUpleteno', 'odmenaStav', 'otazky',
    'podminky', 'predlohaPoVyberu', 'predlohaZvlast', 'predlohy', 'prizePrijata', 'reference', 'splatnost', 'stitekPovinny', 'upleteno', 'zadani',
    'zasilka', 'zavazna'].sort();
  /** Nic o zákazníkovi, žádné ceny zboží ani Kč, žádné klíče s údaji, poznámkou obsluhy nebo historií. */
  function bezZakaznika(body, popis) {
    const json = JSON.stringify(body);
    const slozeny = json.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
    for (const zakazane of ['jana', 'novakova', 'zakaznice', '777 123 456', '777123456', '12345678', 'pleteni novakova', '1 134', '2 000', 'kosik']) {
      assert.ok(!slozeny.includes(zakazane), `${popis}: obsahuje „${zakazane}“`);
    }
    assert.doesNotMatch(json, /kč|czk/i, popis);
    const zakazane = /jmeno|email|telefon|firma|ico|udaje|udalost|histori|obsluh|zaKus|za_kus|sku|shop|contact|kontakt|airtable|extern|created|modified|zapsal|chyba/i;
    // zapsalaDilna je jen ano/ne pro štítek „zapsala Dílna“, ne kdo to zapsal; bezIco říká, že IČO nemá pletařka.
    assert.deepEqual(klice(body).filter((k) => !['zapsalaDilna', 'bezIco'].includes(k) && zakazane.test(k)), [], popis);
  }

  test('zakázky: seznam, detail, předloha a odpověď s hlavičkami jako z e-shopu; bez údajů zákazníka a cen zboží', async () => {
    const { id: pid, userId } = await pletarkaApi('zakazky');
    let res = await api(dilna, 'GET', `/${userId}/poptavky`);
    assert.deepEqual([res.status, res.body], [200, { zakazky: [] }]);

    const q = await zakazka(dilna, [souborPoptavky(PNG, 'image/png'), souborPoptavky(PDF, 'application/pdf'), souborPoptavky(PNG, 'image/png', 'podklad')]);
    const o = await oslov(q.id, pid);
    res = await api(dilna, 'GET', `/${userId}/poptavky`);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body), ['zakazky']);
    assert.equal(res.body.zakazky.length, 1);
    const [z] = res.body.zakazky;
    assert.deepEqual(Object.keys(z).sort(), POLE_ZAKAZKY);
    assert.deepEqual([z.id, z.cislo, z.coUplest, z.termin, z.stavRozeslani, z.stavZakazky, z.rozhodnuto, z.lzeOdpovedet, z.odpoved],
      [o, q.cislo, 'Svetr', 'do konce měsíce', 'odeslano', null, false, true, null]);
    assert.deepEqual([z.noveOdpovedi, z.cekaNaDilnu], [0, false]);
    assert.match(z.odeslano, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    bezZakaznika(res.body, 'seznam');

    res = await api(dilna, 'GET', `/${userId}/poptavky/${o}`);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), POLE_DETAILU);
    assert.deepEqual(Object.keys(res.body.zadani).sort(), ['cislo', 'coUplest', 'poznamka', 'prize', 'termin', 'velikost', 'zbozi']);
    assert.deepEqual(res.body.zadani.zbozi, [{ nazev: 'Merino šedá 100 g', pocet: 6 }]);
    assert.ok(res.body.zadani.poznamka.startsWith('Jsem …'), res.body.zadani.poznamka);
    assert.deepEqual([res.body.predlohy, res.body.predlohaPoVyberu], [[], true], 'předlohu dostane až vybraná');
    assert.deepEqual([res.body.lzeSePtat, res.body.predlohaZvlast, res.body.otazky], [true, false, []]);
    assert.deepEqual([res.body.reference, res.body.lzeReference], [null, false]);
    bezZakaznika(res.body, 'detail');
    const [obrazek] = await sql`SELECT id FROM attachments WHERE poptavka_id = ${q.id} ORDER BY sort_order, id LIMIT 1`;
    res = await api(dilna, 'GET', `/${userId}/poptavky/${o}/prilohy/${obrazek.id}`);
    assert.deepEqual([res.status, res.body.kod], [404, 'priloha-nenalezena']);

    // Nabídka: cena za práci a termín; odpověď vrací detail.
    const termin = pridejDny(prazskeDatum(new Date()), 14);
    res = await api(dilna, 'POST', `/${userId}/poptavky/${o}/odpoved`, { zajem: true, cena: 1500, termin, zprava: 'Zvládnu do Vánoc.' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.id, res.body.stavRozeslani, res.body.lzeOdpovedet, Boolean(res.body.zadani)], [o, 'nabidla', true, true]);
    assert.deepEqual({ ...res.body.odpoved, kdy: null },
      { zajem: true, cena: 1500, termin, zprava: 'Zvládnu do Vánoc.', kdy: null, zapsalaDilna: false });
    let [radek] = await sql`SELECT stav, cena_prace, zapsal FROM poptavky_pletarky WHERE id = ${o}`;
    assert.deepEqual([radek.stav, radek.cena_prace, radek.zapsal], ['nabidla', 1500, null]);
    const [u] = await sql`
      SELECT detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${q.id} AND druh = 'pletarky' ORDER BY id DESC LIMIT 1`;
    assert.deepEqual([u.detail.akce, u.detail.pletarka_ids, u.detail.zapsala_obsluha, u.created_by], ['odpoved', [pid], false, null]);

    // Vadná data 400 se seznamem polí, cizí typ obsahu 415; nic se nezmění.
    res = await api(dilna, 'POST', `/${userId}/poptavky/${o}/odpoved`, { zajem: true, cena: '1 500 Kč', termin: '2020-01-01' });
    assert.deepEqual([res.status, res.body.kod, res.body.error], [400, 'neplatna-data', 'Neplatná odpověď: cena, termin']);
    res = await api(dilna, 'POST', `/${userId}/poptavky/${o}/odpoved`, 'ano');
    assert.deepEqual([res.status, res.body.kod, res.body.error], [400, 'neplatna-data', 'Neplatná odpověď: zajem']);
    res = await api(dilna, 'POST', `/${userId}/poptavky/${o}/odpoved`, null, { typ: 'text/plain', surove: 'ano' });
    assert.deepEqual([res.status, res.body.kod], [415, 'nepodporovany-typ']);
    [radek] = await sql`SELECT stav, cena_prace FROM poptavky_pletarky WHERE id = ${o}`;
    assert.deepEqual([radek.stav, radek.cena_prace], ['nabidla', 1500]);

    // Změna názoru, dokud nikdo není vybraný.
    res = await api(dilna, 'POST', `/${userId}/poptavky/${o}/odpoved`, { zajem: false, zprava: '' });
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.stavRozeslani, res.body.odpoved.zajem, res.body.odpoved.cena, res.body.odpoved.termin], ['odmitla', false, null, null]);
    bezZakaznika(res.body, 'odpověď');

    // Tělo odpovědi nejvýš 64 KB: 413 dřív, než server tělo čte, s limitem té routy v textu.
    res = await jenHlavicky(dilna, 64 * 1024 + 1, `/${userId}/poptavky/${o}/odpoved`);
    assert.deepEqual([res.status, res.body.kod, res.body.error], [413, 'prilis-velke', 'Požadavek je příliš velký (nejvýš 64 KB)']);
  });

  test('zakázky: cizí :rid a :aid 404; po rozhodnutí nevybraná jen číslo a výsledek, vybraná předlohu jako v e-mailu', async () => {
    const a = await pletarkaApi('zak-a');
    const b = await pletarkaApi('zak-b');
    const c = await pletarkaApi('zak-c', { shop: druha });
    const q = await zakazka(dilna, [souborPoptavky(PNG, 'image/png'), souborPoptavky(PDF, 'application/pdf'), souborPoptavky(PNG, 'image/png', 'podklad')]);
    const oA = await oslov(q.id, a.id, 'nabidla');
    const oB = await oslov(q.id, b.id);
    const oC = await oslov((await zakazka(druha)).id, c.id);
    const [obrazek, pdf, podklad] = await sql`SELECT id FROM attachments WHERE poptavka_id = ${q.id} ORDER BY sort_order, id`;

    for (const rid of [oB, oC, 'abc', '0', '999999999999']) {
      for (const [method, cesta, telo] of [
        ['GET', `/${a.userId}/poptavky/${rid}`],
        ['POST', `/${a.userId}/poptavky/${rid}/odpoved`, { zajem: false }],
        ['POST', `/${a.userId}/poptavky/${rid}/prodlouzit`, {}],
        ['POST', `/${a.userId}/poptavky/${rid}/otazky`, novyDotaz('Dotaz')],
        ['POST', `/${a.userId}/poptavky/${rid}/otazky/videno`, { do: ted() }],
        ['GET', `/${a.userId}/poptavky/${rid}/prilohy/${obrazek.id}`], ...cestyKusu(a.userId, rid),
      ]) {
        const res = await api(dilna, method, cesta, telo);
        assert.deepEqual([res.status, res.body.kod], [404, 'zakazka-nenalezena'], `${method} ${cesta}`);
      }
    }
    // Klíč druhého e-shopu pletařku Dílny nezná a jeho pletařka oslovení Dílny nevidí.
    let res = await api(druha, 'GET', `/${a.userId}/poptavky`);
    assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena']);
    res = await api(druha, 'GET', `/${c.userId}/poptavky/${oA}`);
    assert.deepEqual([res.status, res.body.kod], [404, 'zakazka-nenalezena']);
    res = await api(dilna, 'GET', `/${a.userId}/poptavky`);
    assert.deepEqual(res.body.zakazky.map((z) => z.id), [oA]);
    assert.equal((await sql`SELECT stav FROM poptavky_pletarky WHERE id = ${oB}`)[0].stav, 'odeslano', 'cizí odpověď nic nezměnila');

    // Rozhodnuto (výběr dělá obsluha na kartě poptávky): a vybraná, b nevybraná.
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana', rozhodnuto_at = NOW() WHERE id = ${oA}`;
    await sql`UPDATE poptavky_pletarky SET stav = 'nevybrana', rozhodnuto_at = NOW() WHERE id = ${oB}`;
    const zuzena = { id: oB, cislo: q.cislo, coUplest: 'Svetr', stavRozeslani: 'nevybrana', rozhodnuto: true, krok: null, nabidkaPlatiDo: null, jeZavazna: false };
    res = await api(dilna, 'GET', `/${b.userId}/poptavky/${oB}`);
    assert.deepEqual([res.status, res.body], [200, { ...zuzena, ...BEZ_SMLOUVY }]);
    res = await api(dilna, 'GET', `/${b.userId}/poptavky`);
    assert.deepEqual(res.body.zakazky, [zuzena]);
    res = await api(dilna, 'POST', `/${b.userId}/poptavky/${oB}/odpoved`, { zajem: false });
    assert.deepEqual([res.status, res.body.kod], [409, 'zakazka-uzavrena']);
    res = await api(dilna, 'GET', `/${b.userId}/poptavky/${oB}/prilohy/${obrazek.id}`);
    assert.deepEqual([res.status, res.body.kod], [404, 'priloha-nenalezena']);

    // Vybraná: stav zakázky a předloha jako v e-mailu (přeuložený obrázek); PDF ani podklad ne.
    res = await api(dilna, 'GET', `/${a.userId}/poptavky/${oA}`);
    assert.deepEqual([res.body.stavRozeslani, res.body.stavZakazky, res.body.rozhodnuto, res.body.lzeOdpovedet, res.body.predlohaPoVyberu],
      ['vybrana', 'ceka', true, false, false]);
    assert.deepEqual(res.body.predlohy, [{ id: Number(obrazek.id), nazev: 'predloha-1.png', typ: 'image/png' }]);
    assert.deepEqual([res.body.predlohaZvlast, res.body.lzeSePtat], [true, true], 'PDF nejde vydat, předlohu dostane zvlášť');
    bezZakaznika(res.body, 'vybraná');
    const soubor = await fetch(`${BASE}/api/eshop/pletarky/${a.userId}/poptavky/${oA}/prilohy/${obrazek.id}`, {
      headers: { authorization: `Bearer ${dilna.klic}`, 'content-type': 'application/json' },
    });
    assert.equal(soubor.status, 200);
    const obsah = Buffer.from(await soubor.arrayBuffer());
    assert.equal(typSouboru(obsah), 'image/png');
    assert.deepEqual(
      ['content-type', 'content-length', 'content-disposition', 'x-content-type-options', 'cache-control'].map((h) => soubor.headers.get(h)),
      ['image/png', String(obsah.length), 'inline; filename="predloha-1.png"; filename*=UTF-8\'\'predloha-1.png', 'nosniff', 'private, max-age=3600']);
    for (const aid of [pdf.id, podklad.id, 'abc']) {
      res = await api(dilna, 'GET', `/${a.userId}/poptavky/${oA}/prilohy/${aid}`);
      assert.deepEqual([res.status, res.body.kod], [404, 'priloha-nenalezena'], String(aid));
    }
    res = await api(dilna, 'POST', `/${a.userId}/poptavky/${oA}/odpoved`, { zajem: false });
    assert.deepEqual([res.status, res.body.kod], [409, 'zakazka-uzavrena'], 'vybraná odpověď už nemění');
  });

  test('zakázky: nepotvrzená adresa a Nespolupracuje vidí jen rozpracovanou vybranou; odvolání s ní 409; počty v profilu', async () => {
    const { id: pid, userId } = await pletarkaApi('zak-pristup', { overit: false });
    const q1 = await zakazka();
    const o1 = await oslov(q1.id, pid);
    let res = await api(dilna, 'GET', `/${userId}/poptavky`);
    assert.deepEqual([res.status, res.body.kod], [404, 'zakazky-nedostupne'], 'nepotvrzená adresa');
    for (const [method, cesta, telo] of [
      ['GET', `/${userId}/poptavky/${o1}`], ['POST', `/${userId}/poptavky/${o1}/odpoved`, { zajem: false }],
      ['POST', `/${userId}/poptavky/${o1}/otazky`, novyDotaz('Dotaz')], ['POST', `/${userId}/poptavky/${o1}/otazky/videno`, { do: ted() }],
      ['POST', `/${userId}/poptavky/${o1}/prodlouzit`, {}],
    ]) {
      res = await api(dilna, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [404, 'zakazka-nenalezena'], `${method} ${cesta}`);
    }
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM poptavky_otazky WHERE poptavka_id = ${q1.id}`)[0].n, 0);

    // Rozpracovanou vybranou zakázku vidí i bez potvrzené adresy.
    const q2 = await zakazka();
    const o2 = await oslov(q2.id, pid, 'vybrana');
    res = await api(dilna, 'GET', `/${userId}/poptavky`);
    assert.deepEqual(res.body.zakazky.map((z) => [z.id, z.stavRozeslani, z.stavZakazky]), [[o2, 'vybrana', 'ceka']]);
    assert.equal((await api(dilna, 'GET', `/${userId}/poptavky/${o1}`)).status, 404);
    assert.equal((await api(dilna, 'GET', `/${userId}/poptavky/${o2}`)).status, 200);

    // Po potvrzení vidí všechno; počty v profilu.
    assert.equal((await api(dilna, 'POST', `/${userId}/overeno`, {})).status, 200);
    res = await api(dilna, 'GET', `/${userId}/poptavky`);
    assert.deepEqual(res.body.zakazky.map((z) => z.id).sort(), [o1, o2].sort());
    assert.deepEqual((await api(dilna, 'GET', `/${userId}`)).body.pocty, { cekaNaOdpoved: 1, rozpracovane: 1, kVyrizeni: 1 });

    // Nespolupracuje (obsluha v CRM): otevřené oslovení se uzavře, rozpracovanou zakázku dokončí.
    assert.deepEqual(await nastavStav(sql, pid, 'nespolupracuje'), { zmeneno: true, zruseno: 1 });
    res = await api(dilna, 'GET', `/${userId}/poptavky`);
    assert.deepEqual(res.body.zakazky.map((z) => z.id), [o2]);
    assert.equal((await api(dilna, 'GET', `/${userId}/poptavky/${o1}`)).status, 404);
    assert.deepEqual((await api(dilna, 'GET', `/${userId}`)).body.pocty, { cekaNaOdpoved: 0, rozpracovane: 1, kVyrizeni: 0 });
    res = await api(dilna, 'POST', `/${userId}/odvolat`, {});
    assert.deepEqual([res.status, res.body.kod], [409, 'aktivni-zakazka']);
    const profil = await profilDb(dilna, userId);
    assert.ok(profil.souhlas_at && !profil.profil_smazan_at, 'nic se nesmazalo');

    // Poptávka hotová: zakázky nejsou, odvolání projde, až když je vyřízená i odměna.
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${q2.id}`;
    res = await api(dilna, 'GET', `/${userId}/poptavky`);
    assert.deepEqual([res.status, res.body.kod], [404, 'zakazky-nedostupne']);
    assert.deepEqual((await api(dilna, 'GET', `/${userId}`)).body.pocty, { cekaNaOdpoved: 0, rozpracovane: 0, kVyrizeni: 0 });
    res = await api(dilna, 'POST', `/${userId}/odvolat`, {});
    assert.deepEqual([res.status, res.body], [409, { error: 'Pletařka má rozpracovanou zakázku nebo nevyplacenou odměnu', kod: 'aktivni-zakazka' }]);
    await bezOdmen(sql, pid);
    res = await api(dilna, 'POST', `/${userId}/odvolat`, {});
    assert.deepEqual([res.status, res.body], [200, { ok: true, archivovano: false }]);
  });

  // ── Podmínky spolupráce, platnost nabídky a smlouva ─────────

  const DNES = prazskeDatum(new Date());
  const den = (n) => pridejDny(DNES, n);
  const kdy = (n) => new Date(Date.now() + n * 86_400_000);
  const ZNENI = den(-60);
  const ISO_CAS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
  /** Tělo souhlasu pletařky bez IČO. */
  const souhlas = (over = {}) => ({ verze: ZNENI, podminky: true, vlastnictvi: true, prohlaseni: true, ...over });
  const uprav = (o, sloupce) => sql`UPDATE poptavky_pletarky SET ${sql(sloupce)} WHERE id = ${o}`;

  test('podmínky: souhlas z účtu 200, stejný v profilu i u zakázky; starší znění projde, vadný a cizí nic nezapíše', async () => {
    const { id: pid, userId } = await pletarkaApi('podminky');
    const o = await oslov((await zakazka()).id, pid);
    const kam = `/${userId}/podminky`;
    const vUctu = async () => [(await api(dilna, 'GET', `/${userId}`)).body.podminky, (await api(dilna, 'GET', `/${userId}/poptavky/${o}`)).body.podminky];
    const ulozene = () => sql`
      SELECT verze::text AS verze, zdroj, zapsal, vlastnictvi, prohlaseni, ico FROM pletarky_podminky WHERE pletarka_id = ${pid} ORDER BY id`;
    assert.deepEqual(await vUctu(), [BEZ_SOUHLASU, BEZ_SOUHLASU]);

    let res;
    for (const [telo, pole] of [
      [{}, 'podminky, vlastnictvi, verze, prohlaseni'], ['souhlasím', 'podminky, vlastnictvi, verze, prohlaseni'],
      [souhlas({ podminky: 'true' }), 'podminky'], [souhlas({ vlastnictvi: 1 }), 'vlastnictvi'], [souhlas({ prohlaseni: false }), 'prohlaseni'],
      [souhlas({ verze: 'poslední' }), 'verze'], [souhlas({ verze: den(1) }), 'verze'],
    ]) {
      res = await api(dilna, 'POST', kam, telo);
      assert.deepEqual([res.status, res.body], [400, { error: `Neplatný souhlas: ${pole}`, kod: 'neplatna-data' }], JSON.stringify(telo));
    }
    res = await api(dilna, 'POST', kam, null, { typ: 'text/plain', surove: 'ano' });
    assert.deepEqual([res.status, res.body.kod], [415, 'nepodporovany-typ']);
    res = await jenHlavicky(dilna, 64 * 1024 + 1, kam);
    assert.deepEqual([res.status, res.body], [413, { error: 'Požadavek je příliš velký (nejvýš 64 KB)', kod: 'prilis-velke' }]);
    res = await api(druha, 'POST', kam, souhlas());
    assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena']);
    assert.equal((await ulozene()).length, 0);

    res = await api(dilna, 'POST', kam, souhlas());
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const { podminky } = res.body;
    assert.match(podminky.potvrzeno, ISO_CAS);
    assert.deepEqual(res.body, {
      podminky: { verze: ZNENI, potvrzeno: podminky.potvrzeno, prohlaseni: true, prohlaseniDo: pridejMesice(DNES, 12), bezIco: true, platceDph: false },
    });
    assert.deepEqual(await vUctu(), [podminky, podminky]);

    // S IČO prohlášení nepotřebuje, dřívější ale zůstane. Platí znění, které odsouhlasila naposled, i když je starší.
    assert.equal((await api(dilna, 'PATCH', `/${userId}`, { profil: { ico: PLATNE_ICO } })).body.podminky.bezIco, false);
    await sql`UPDATE pletarky SET platce_dph = TRUE WHERE id = ${pid}`;
    res = await api(dilna, 'POST', kam, souhlas({ verze: den(-10), prohlaseni: undefined }));
    assert.deepEqual([res.status, { ...res.body.podminky, potvrzeno: null }],
      [200, { verze: den(-10), potvrzeno: null, prohlaseni: false, prohlaseniDo: pridejMesice(DNES, 12), bezIco: false, platceDph: true }]);
    res = await api(dilna, 'POST', kam, souhlas());
    assert.deepEqual([res.status, res.body.podminky?.verze], [200, ZNENI], JSON.stringify(res.body));
    assert.deepEqual((await vUctu()).map((p) => p.verze), [ZNENI, ZNENI]);
    const zUctu = { zdroj: 'ucet', zapsal: null, vlastnictvi: true };
    assert.deepEqual((await ulozene()).map((s) => ({ ...s })), [
      { verze: ZNENI, ...zUctu, prohlaseni: true, ico: '' }, { verze: den(-10), ...zUctu, prohlaseni: false, ico: PLATNE_ICO },
      { verze: ZNENI, ...zUctu, prohlaseni: false, ico: PLATNE_ICO },
    ]);
  });

  test('odpověď se zněním podmínek: bez souhlasu 409 a nic se nezapíše, po něm projde a platí 30 dnů; starší web znění neposílá', async () => {
    const { id: pid, userId } = await pletarkaApi('zneni');
    const o = await oslov((await zakazka()).id, pid);
    const odpovez = (telo) => api(dilna, 'POST', `/${userId}/poptavky/${o}/odpoved`, telo);
    const radek = async () => ({ ...(await sql`
      SELECT stav, cena_prace, podminky_verze::text AS verze, plati_do::text AS plati_do FROM poptavky_pletarky WHERE id = ${o}`)[0] });
    const nabidka = { zajem: true, cena: 1500, termin: den(40), zprava: '', podminky: ZNENI };
    const nejde = [409, { error: 'S tímhle zněním podmínek spolupráce pletařka nesouhlasila, nebo jí chybí platné prohlášení', kod: 'podminky' }];

    let res = await odpovez(nabidka);
    assert.deepEqual([res.status, res.body], nejde);
    res = await odpovez({ ...nabidka, podminky: 'poslední' });
    assert.deepEqual([res.status, res.body], [400, { error: 'Neplatná odpověď: podminky', kod: 'neplatna-data' }]);
    assert.deepEqual(await radek(), { stav: 'odeslano', cena_prace: null, verze: null, plati_do: null });

    assert.equal((await api(dilna, 'POST', `/${userId}/podminky`, souhlas())).status, 200);
    res = await odpovez({ ...nabidka, podminky: den(-1) });
    assert.deepEqual([res.status, res.body], nejde, 'jiné znění, než odsouhlasila');
    res = await odpovez(nabidka);
    assert.deepEqual([res.status, Object.keys(res.body).sort()], [200, POLE_DETAILU], JSON.stringify(res.body));
    assert.deepEqual([res.body.stavRozeslani, res.body.nabidkaPlatiDo, res.body.lzeProdlouzit, res.body.podminky.verze], ['nabidla', den(30), true, ZNENI]);
    const ulozena = { stav: 'nabidla', cena_prace: 1500, verze: ZNENI, plati_do: den(30) };
    assert.deepEqual(await radek(), ulozena);

    const { podminky, ...stara } = nabidka;
    assert.equal((await odpovez(stara)).status, 200);
    assert.deepEqual(await radek(), ulozena, 'tatáž odpověď bez znění nic nesmaže');
    res = await odpovez({ zajem: false, podminky: den(-1) });
    assert.deepEqual([res.status, res.body.stavRozeslani, res.body.nabidkaPlatiDo, res.body.lzeProdlouzit], [200, 'odmitla', null, false], 'nezájem souhlas nepotřebuje');
  });

  test('prodloužení nabídky: ode dneška 30 dnů; bez nabídky, po uběhlém termínu a po závazném potvrzení 409', async () => {
    const { id: pid, userId } = await pletarkaApi('prodlouzeni');
    const q = await zakazka();
    const o = await oslov(q.id, pid);
    const kam = `/${userId}/poptavky/${o}`;
    const prodluz = async () => { const res = await api(dilna, 'POST', `${kam}/prodlouzit`, {}); return [res.status, res.body]; };
    const platnost = async () => { const { body } = await api(dilna, 'GET', kam); return [body.nabidkaPlatiDo, body.lzeProdlouzit]; };
    const uzavrena = [409, { error: 'Na zakázku už nejde odpovědět (pletařka je vybraná nebo poptávka uzavřená)', kod: 'zakazka-uzavrena' }];
    assert.deepEqual([await platnost(), await prodluz()], [[null, false], uzavrena], 'ještě nic nenabídla');

    await uprav(o, { stav: 'nabidla', cena_prace: 1500, termin: DNES, odpoved_at: kdy(-25) });
    assert.deepEqual(await platnost(), [den(5), true], 'termín je dnes, prodloužit ještě jde');
    const [status, detail] = await prodluz();
    assert.deepEqual([status, Object.keys(detail).sort(), detail.id, detail.nabidkaPlatiDo], [200, POLE_DETAILU, o, den(30)]);
    bezZakaznika(detail, 'prodloužená');
    assert.deepEqual(await platnost(), [den(30), true]);

    await uprav(o, { termin: den(-1), plati_do: den(-3) });
    assert.deepEqual([await platnost(), await prodluz()],
      [[den(-3), false], [409, { error: 'Termín z nabídky už uběhl, nabídka potřebuje nový', kod: 'termin-uplynul' }]]);

    // Vybraná nabídku prodlouží taky, dokud nemá závazné potvrzení.
    await uprav(o, { stav: 'vybrana', rozhodnuto_at: kdy(-1), termin: den(40) });
    assert.deepEqual(await platnost(), [den(-3), true]);
    assert.equal((await prodluz())[1].krok, 'rezervace');
    await uprav(o, { potvrzeno_at: kdy(0), potvrzeni: sql.json({ cena: 1500, termin: den(40), prize: '', prizeDo: den(10), verze: ZNENI }) });
    assert.deepEqual([await platnost(), await prodluz()], [[null, false], uzavrena]);
    await uprav(o, { potvrzeno_at: null, potvrzeni: null });
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${q.id}`;
    assert.deepEqual([await platnost(), await prodluz()], [[null, false], uzavrena], 'poptávka je hotová');

    let res = await api(dilna, 'POST', `${kam}/prodlouzit`, null, { typ: 'text/plain', surove: 'ano' });
    assert.deepEqual([res.status, res.body.kod], [415, 'nepodporovany-typ']);
    res = await jenHlavicky(dilna, 64 * 1024 + 1, `${kam}/prodlouzit`);
    assert.deepEqual([res.status, res.body], [413, { error: 'Požadavek je příliš velký (nejvýš 64 KB)', kod: 'prilis-velke' }]);
  });

  /** Zaplacená zakázka na míru, ve které je pletařka vybraná a zbývá jen její souhlas: { q, o }. */
  async function zaplacena(pid) {
    const q = await zakazka(smluvni);
    const c = crypto.randomBytes(4).toString('hex');
    const o = await oslov(q.id, pid, 'nabidla');
    await uprav(o, { stav: 'vybrana', cena_prace: 1500, termin: den(40), odpoved_at: kdy(-5), rozhodnuto_at: kdy(-4) });
    await sql`UPDATE poptavky SET stav = 'objednana' WHERE id = ${q.id}`;
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price)
      VALUES (${`api-o-${c}`}, ${smluvni.id}, ${`A${c}`}, 'Přijata', 'Bankovní převod', 'zakaznice.novakova@pletarky-test.cz', 4600)`;
    await sql`
      INSERT INTO nabidky (id, cislo, poptavka_id, stav, shop_order_id, na_miru, rozhodnuto_at, zaplaceno_at)
      VALUES (${`api-n-${c}`}, ${`N${c}`}, ${q.id}, 'schvalena', ${`api-o-${c}`}, TRUE, ${kdy(-3)}, ${kdy(-1)})`;
    await sql`INSERT INTO nabidky_polozky (nabidka_id, poradi, sku, nazev, pocet) VALUES (${`api-n-${c}`}, 0, 'MER-1', 'Merino šedá 100 g', 6), (${`api-n-${c}`}, 1, 'PRACE', 'Práce pletařky', 1)`;
    return { q, o, order: `api-o-${c}` };
  }

  test('vybraná zakázka: souhlas a prodloužení, na které čekala, pošlou závazné potvrzení; účet má krok, smlouvu, přízi, kus i odměnu', async () => {
    const { id: pid, userId } = await pletarkaApi('smlouva', { shop: smluvni });
    const { q, o, order } = await zaplacena(pid);
    const nacti = async (cesta = `/poptavky/${o}`) => (await api(smluvni, 'GET', `/${userId}${cesta}`)).body;
    const kVyrizeni = async () => (await nacti('')).pocty.kVyrizeni;
    const cast = (body, ...pole) => pole.map((p) => body[p]);
    const vSeznamu = async () => cast((await nacti('/poptavky')).zakazky[0], 'krok', 'nabidkaPlatiDo', 'jeZavazna');

    let d = await nacti();
    assert.deepEqual(Object.keys(d).sort(), POLE_DETAILU);
    assert.deepEqual(cast(d, 'krok', 'nabidkaPlatiDo', 'lzeProdlouzit', 'jeZavazna', 'zavazna', 'stitekPovinny', 'splatnost'),
      ['souhlas', den(25), true, false, null, false, null]);
    assert.deepEqual(cast(d, 'fotky', 'lzePrize', 'lzeUpleteno', 'zasilka'), [[], false, false, null], 'práce začíná závazným potvrzením');
    assert.deepEqual([await vSeznamu(), await kVyrizeni()], [['souhlas', den(25), false], 1]);
    await sql`INSERT INTO poptavky_otazky (poptavka_id, osloveni_id, text, odpoved, odpoved_at) VALUES (${q.id}, ${o}, 'Rukáv?', 'Dlouhý.', NOW())`;
    assert.deepEqual([(await nacti('/poptavky')).zakazky[0].noveOdpovedi, await kVyrizeni()], [1, 1], 'nová odpověď a chybějící souhlas: jedna zakázka jednou');
    await uprav(o, { otazky_videno_at: kdy(1) });

    await uprav(o, { plati_do: den(-1) });
    assert.equal((await api(smluvni, 'POST', `/${userId}/podminky`, souhlas())).status, 200);
    assert.deepEqual([await vSeznamu(), await kVyrizeni()], [['platnost', den(-1), false], 1], 'souhlas máme, nabídka mezitím vypršela');
    assert.equal((await api(smluvni, 'POST', `/${userId}/poptavky/${o}/prodlouzit`, {})).status, 200);
    for (let i = 0; i < 100 && !d.jeZavazna; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      d = await nacti();
    }
    const { kdy: potvrzeno, ...smlouva } = d.zavazna;
    assert.match(potvrzeno, ISO_CAS);
    const puvodni = { cena: 1500, termin: den(40), terminPosunuty: false, terminDomluveny: false, prize: 'Merino šedá 100 g × 6', prizeDo: den(10), verze: ZNENI };
    assert.deepEqual(smlouva, puvodni);
    assert.deepEqual(cast(d, 'krok', 'nabidkaPlatiDo', 'lzeProdlouzit', 'jeZavazna', 'stitekPovinny', 'prizePrijata', 'upleteno', 'doplnit', 'splatnost'),
      ['zavazna', null, false, true, true, null, null, '', null]);
    assert.deepEqual(cast(d, 'fotky', 'lzePrize', 'lzeUpleteno', 'zasilka'), [[], true, true, null]);
    assert.deepEqual([await vSeznamu(), await kVyrizeni()], [['zavazna', null, true], 0]);
    bezZakaznika(d, 'se závazným potvrzením');

    // Příze přišla o dva dny později, termín se posunul. Domluvený se už neposouvá.
    await uprav(o, { prize_prijata_dne: den(12) });
    d = await nacti();
    assert.deepEqual([d.krok, d.prizePrijata, d.zavazna], ['plete', den(12), { ...puvodni, kdy: potvrzeno, termin: den(42), terminPosunuty: true }]);
    await uprav(o, { zmeny: sql.json([{ cena: 1700, termin: den(50), kdy: kdy(0), kdo: null }]) });
    assert.deepEqual((await nacti()).zavazna, { ...puvodni, kdy: potvrzeno, cena: 1700, termin: den(50), terminDomluveny: true });
    await uprav(o, { zmeny: sql.json([{ cena: 1700, termin: den(40), kdy: kdy(0), kdo: null }]) });
    assert.deepEqual((await nacti()).zavazna, { ...puvodni, kdy: potvrzeno, cena: 1700, termin: den(42), terminPosunuty: true }, 'jen jiná cena: termín dál posouvá příze');

    // Hotový kus: fotky čekají na Dílnu, doplnit je znovu na ní. Odměna do 14 dnů od převzetí.
    const upleteno = kdy(-2);
    await uprav(o, { upleteno_at: upleteno });
    d = await nacti();
    assert.deepEqual([d.krok, d.upleteno, d.lzePrize, d.lzeUpleteno, await kVyrizeni()], ['kontrola', upleteno.toISOString(), false, false, 0]);
    await uprav(o, { upleteno_at: null, doplnit_text: 'Vyfoťte prosím lem.' });
    d = await nacti();
    assert.deepEqual([d.krok, d.doplnit, d.upleteno, d.lzeUpleteno, await kVyrizeni()], ['doplnit', 'Vyfoťte prosím lem.', null, true, 1]);
    await uprav(o, { upleteno_at: upleteno, doplnit_text: '' });
    await sql`UPDATE poptavky SET stav = 'poslat_zakaznikovi' WHERE id = ${q.id}`;
    assert.deepEqual([(await nacti()).krok, (await nacti()).zasilka, await kVyrizeni()], ['schvaleno', null, 0], 'na čísle zásilky pracuje Dílna');
    await sql`UPDATE shop_orders SET tracking_number = 'Z4455667788' WHERE id = ${order}`;
    d = await nacti();
    assert.deepEqual([d.krok, d.zasilka, d.lzePrize, d.lzeUpleteno, await kVyrizeni()],
      ['poslat', { cislo: 'Z4455667788', predano: null, doruceno: null }, false, false, 1]);
    const [predano, doruceno] = [kdy(-1), kdy(0)];
    await uprav(o, { predano_at: predano, doruceno_at: doruceno });
    await sql`UPDATE poptavky SET stav = 'odeslana_zakaznikovi' WHERE id = ${q.id}`;
    d = await nacti();
    assert.deepEqual([d.krok, d.stavZakazky, d.splatnost], ['doruceno', 'upleteno', den(14)]);
    assert.deepEqual(d.zasilka, { cislo: 'Z4455667788', predano: predano.toISOString(), doruceno: doruceno.toISOString() });
    bezZakaznika(d, 'předaná');
  });

  test('zrušená se závazným potvrzením: v účtu dál smlouva, odměna a příze, zadání ne; bez potvrzení jen výsledek', async () => {
    const { id: pid, userId } = await pletarkaApi('zrusena', { shop: smluvni });
    const { q, o } = await zaplacena(pid);
    const potvrzeno = kdy(-3);
    const nacti = async (cesta = `/poptavky/${o}`) => (await api(smluvni, 'GET', `/${userId}${cesta}`)).body;
    await uprav(o, {
      stav: 'zrusena', rozhodnuto_at: kdy(-1), potvrzeno_at: potvrzeno,
      potvrzeni: sql.json({ cena: 1500, termin: den(20), prize: 'Merino šedá 100 g × 6', prizeDo: den(5), verze: ZNENI, zadani: { coUplest: 'Svetr' } }),
    });
    const polozka = {
      id: o, cislo: q.cislo, coUplest: 'Svetr', stavRozeslani: 'zrusena', rozhodnuto: true, lzeOdpovedet: false, krok: 'zruseno', nabidkaPlatiDo: null, jeZavazna: true,
    };
    const detail = {
      ...polozka, podminky: BEZ_SOUHLASU, lzeProdlouzit: false, odmenaStav: null,
      zavazna: {
        kdy: potvrzeno.toISOString(), cena: 1500, termin: den(20), terminPosunuty: false, terminDomluveny: false,
        prize: 'Merino šedá 100 g × 6', prizeDo: den(5), verze: ZNENI,
      },
    };
    const zprava = { osloveni_id: o, druh: 'kod', klic: 'Z1234567890', data: sql.json({}), odeslano_at: kdy(-2) };
    for (const [popis, sloupce, konec] of [
      ['zrušená poptávka, příze ještě neodešla', { prize_prijata_dne: null }, ['zruseni', 'cast', false]],
      ['zrušená poptávka, přízi má', { prize_prijata_dne: den(-2) }, ['zruseni', 'cast', true]],
      ['přízi už vrátila', { prize_zpet_at: kdy(0) }, ['zruseni', 'cast', false]],
      ['výměna po dohodě', { duvod_zruseni: 'dohoda', prize_zpet_at: null }, ['vymena', 'dohoda', true]],
      ['výměna pro prodlení', { duvod_zruseni: 'neozyva', potvrzeni: sql.json({ ...detail.zavazna, termin: den(-20) }) }, ['vymena', null, true]],
      ['předala ho dopravci', { predano_at: kdy(-2) }, ['vymena', 'cela', false]],
    ]) {
      await uprav(o, sloupce);
      const [duvodZruseni, odmena, vratitPrizi] = konec;
      const d = await nacti();
      const { termin } = d.zavazna;
      assert.deepEqual(d, { ...detail, zavazna: { ...detail.zavazna, termin }, duvodZruseni, odmena, vratitPrizi }, popis);
    }
    await uprav(o, { predano_at: null, duvod_zruseni: '' });
    await sql`INSERT INTO pletarky_zpravy ${sql(zprava)}`;
    assert.deepEqual([(await nacti()).odmena, (await nacti('/poptavky')).zakazky, (await nacti('')).pocty],
      ['cela', [polozka], { cekaNaOdpoved: 0, rozpracovane: 0, kVyrizeni: 0 }], 'číslo zásilky má, kus je hotový');
    bezZakaznika(await nacti(), 'zrušená se smlouvou');

    await uprav(o, { potvrzeno_at: null, potvrzeni: null });
    const { lzeOdpovedet, ...zuzena } = polozka;
    assert.deepEqual(await nacti(), { ...zuzena, krok: null, jeZavazna: false, ...BEZ_SMLOUVY });
  });

  // ── Hotový kus ──────────────────────────────────────────────

  /** Závazně potvrzená zakázka, kterou pletařka plete: { id, userId, q, o, order, kam }. */
  async function pletena(jmeno) {
    const { id, userId } = await pletarkaApi(jmeno, { shop: smluvni });
    const z = await zaplacena(id);
    await uprav(z.o, { potvrzeno_at: kdy(-3), potvrzeni: sql.json({ cena: 1500, termin: den(40), prize: 'Merino', prizeDo: den(-1), verze: ZNENI }) });
    return { id, userId, ...z, kam: `/${userId}/poptavky/${z.o}` };
  }
  const fotkyDb = (o) => sql`SELECT path, category, public_id FROM attachments WHERE osloveni_id = ${o} ORDER BY sort_order, id`;

  test('hotový kus: příze, fotky, Mám upleteno a každá odpověď s čerstvým detailem; bez údajů zákazníka', async () => {
    const { q, o, kam } = await pletena('kus');
    const detail = async () => (await api(smluvni, 'GET', kam)).body;
    let res = await api(smluvni, 'POST', `${kam}/prize`, { dne: den(1) });
    assert.deepEqual([res.status, res.body], [400, { error: 'Neplatná data zakázky: dne', kod: 'neplatna-data' }]);
    res = await api(smluvni, 'POST', `${kam}/prize`, {});
    assert.deepEqual([res.status, res.body.kod], [400, 'neplatna-data'], 'chybějící den zápis neruší');
    res = await api(smluvni, 'POST', `${kam}/prize`, { dne: den(0) });
    assert.deepEqual([res.status, res.body], [200, await detail()]);
    assert.deepEqual([res.body.prizePrijata, res.body.krok, res.body.zavazna.termin, res.body.zavazna.terminPosunuty], [den(0), 'plete', den(41), true]);
    assert.equal((await sql`SELECT stav FROM poptavky WHERE id = ${q.id}`)[0].stav, 'prize_odeslana');
    res = await api(smluvni, 'POST', `${kam}/prize`, { dne: null });
    assert.deepEqual([res.status, res.body.prizePrijata, res.body.zavazna.termin], [200, null, den(40)]);

    res = await api(smluvni, 'POST', `${kam}/upleteno`, {});
    assert.deepEqual([res.status, res.body], [409, { error: 'K oznámení, že je upleteno, chybí fotka hotového kusu nebo přišitého štítku', kod: 'fotky-chybi' }]);

    const obrazek = await sharp({ create: { width: 1500, height: 1000, channels: 3, background: '#7a4a2a' } }).png().toBuffer();
    res = await api(smluvni, 'POST', `${kam}/fotky`, { druh: 'kus', obsahBase64: b64(obrazek) });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const [{ id: fid }] = res.body.fotky;
    assert.match(fid, /^[0-9a-f]{32}$/);
    assert.deepEqual([res.body, res.body.fotky], [await detail(), [{ id: fid, druh: 'kus' }]]);
    res = await api(smluvni, 'POST', `${kam}/fotky`, { druh: 'kus', obsahBase64: b64(obrazek) });
    assert.deepEqual([res.status, res.body.fotky], [200, [{ id: fid, druh: 'kus' }]], 'táž fotka podruhé');
    res = await api(smluvni, 'POST', `${kam}/fotky`, { druh: 'stitek', obsahBase64: b64(obrazek) });
    assert.deepEqual([res.status, res.body.fotky.map((f) => f.druh)], [201, ['kus', 'stitek']]);
    const stitek = res.body.fotky[1].id;

    const cela = await fotka(smluvni, `${kam}/fotky/${fid}`);
    const [ulozena] = await fotkyDb(o);
    assert.ok(cela.obsah.equals(readFileSync(path.join(MEDIA_DIR, ulozena.path))));
    assert.deepEqual([cela.status, cela.hlavicky], [200, [
      'image/jpeg', String(cela.obsah.length), 'inline; filename="fotka.jpg"; filename*=UTF-8\'\'fotka.jpg', 'nosniff', 'private, max-age=3600',
    ]]);
    const nahled = await fotka(smluvni, `${kam}/fotky/${fid}?velikost=nahled`);
    const rozmery = async ({ obsah }) => { const m = await sharp(obsah).metadata(); return [m.format, m.width, m.height]; };
    assert.deepEqual([nahled.status, await rozmery(cela), await rozmery(nahled)], [200, ['jpeg', 1500, 1000], ['jpeg', 720, 480]]);

    res = await api(smluvni, 'POST', `${kam}/fotky/${stitek}/smazat`, {});
    assert.deepEqual([res.status, res.body.fotky], [200, [{ id: fid, druh: 'kus' }]]);
    res = await api(smluvni, 'POST', `${kam}/fotky/${stitek}/smazat`, {});
    assert.deepEqual([res.status, res.body], [404, { error: 'Fotka nenalezena', kod: 'nenalezeno' }]);
    res = await api(smluvni, 'POST', `${kam}/upleteno`, {});
    assert.deepEqual([res.status, res.body.kod], [409, 'fotky-chybi'], 'štítek jsme slíbili');
    assert.equal((await api(smluvni, 'POST', `${kam}/fotky`, { druh: 'stitek', obsahBase64: b64(jedinecnyPng()) })).status, 201);

    res = await api(smluvni, 'POST', `${kam}/upleteno`, {});
    assert.deepEqual([res.status, res.body], [200, await detail()]);
    assert.deepEqual([res.body.krok, res.body.lzePrize, res.body.lzeUpleteno, res.body.fotky.length], ['kontrola', false, false, 2]);
    assert.match(res.body.upleteno, ISO_CAS);
    bezZakaznika(res.body, 'upletená');
    const poprve = res.body;
    res = await api(smluvni, 'POST', `${kam}/upleteno`, {});
    assert.deepEqual([res.status, res.body], [200, poprve], 'druhé klepnutí nic nezmění');

    // Upletená: co už nejde, je 409, a fotky zůstávají vidět.
    const uzavrena = [409, { error: 'U zakázky už to nejde (pletařka ji nemá, kus je upletený nebo je poptávka uzavřená)', kod: 'zakazka-uzavrena' }];
    for (const [cesta, telo] of [['/prize', { dne: den(0) }], ['/fotky', { druh: 'kus', obsahBase64: b64(jedinecnyPng()) }], [`/fotky/${fid}/smazat`, {}]]) {
      res = await api(smluvni, 'POST', `${kam}${cesta}`, telo);
      assert.deepEqual([res.status, res.body], uzavrena, cesta);
    }
    assert.equal((await fotka(smluvni, `${kam}/fotky/${fid}`)).status, 200);
    // Opakované odeslání fotky, která už je uložená, projde i teď.
    assert.equal((await api(smluvni, 'POST', `${kam}/fotky`, { druh: 'kus', obsahBase64: b64(obrazek) })).status, 200);
  });

  test('hotový kus: fotka do 5 MB projde i v base64, větší a nečitelná mají svůj kód, plno 409 pro kus i štítek zvlášť', async () => {
    const { o, kam } = await pletena('kus-stropy');
    const nahraj = (druh, obsah) => api(smluvni, 'POST', `${kam}/fotky`, { druh, obsahBase64: b64(obsah) });
    const presne = (delka) => Buffer.concat([PNG, crypto.randomBytes(16), Buffer.alloc(delka - PNG.length - 16)]);
    const MB5 = 5 * 1024 * 1024;
    assert.equal((await nahraj('kus', presne(MB5))).status, 201, 'největší povolená fotka se do limitu těla vejde');
    for (const [obsah, cekano] of [
      [presne(MB5 + 1), [413, { error: 'Fotka je větší než 5 MB', kod: 'prilis-velke' }]],
      [PDF, [415, { error: 'Obrázek nejde přečíst (jen JPEG, PNG a WebP do 50 Mpx)', kod: 'obrazek-nejde' }]],
      [Buffer.from(`${PNG.subarray(0, 20).toString('latin1')}useknuto`, 'latin1'), [415, { error: 'Obrázek nejde přečíst (jen JPEG, PNG a WebP do 50 Mpx)', kod: 'obrazek-nejde' }]],
    ]) {
      const res = await nahraj('kus', obsah);
      assert.deepEqual([res.status, res.body], cekano);
    }
    for (const [telo, pole] of [
      [{ druh: 'kus' }, 'obsahBase64'], [{ druh: 'lem', obsahBase64: b64(PNG) }, 'druh'], [{ obsahBase64: b64(PNG) }, 'druh'],
      [{ druh: 'toString', obsahBase64: 'není base64!' }, 'druh, obsahBase64'], [null, 'druh, obsahBase64'], [[], 'druh, obsahBase64'],
    ]) {
      const res = await api(smluvni, 'POST', `${kam}/fotky`, telo);
      assert.deepEqual([res.status, res.body], [400, { error: `Neplatná data zakázky: ${pole}`, kod: 'neplatna-data' }], JSON.stringify(telo));
    }
    // Celé tělo: fotky do 8 MB, ostatní do 64 KB. 413 dřív, než server tělo čte.
    for (const [cesta, limit, kolik] of [['/fotky', 8 * 1024 * 1024, '8 MB'], ['/prize', 64 * 1024, '64 KB'], ['/upleteno', 64 * 1024, '64 KB'], [`/fotky/${'a'.repeat(32)}/smazat`, 64 * 1024, '64 KB']]) {
      const res = await jenHlavicky(smluvni, limit + 1, `${kam}${cesta}`);
      assert.deepEqual([res.status, res.body], [413, { error: `Požadavek je příliš velký (nejvýš ${kolik})`, kod: 'prilis-velke' }], cesta);
      const typ = await api(smluvni, 'POST', `${kam}${cesta}`, null, { typ: 'text/plain', surove: 'x' });
      assert.deepEqual([typ.status, typ.body.kod], [415, 'nepodporovany-typ'], cesta);
    }

    const plno = [409, { error: 'K zakázce patří nejvýš 6 fotek hotového kusu a 2 fotky přišitého štítku', kod: 'fotky-plno' }];
    for (let i = 2; i <= 6; i++) assert.equal((await nahraj('kus', jedinecnyPng())).status, 201);
    let res = await nahraj('kus', jedinecnyPng());
    assert.deepEqual([res.status, res.body], plno);
    for (let i = 1; i <= 2; i++) assert.equal((await nahraj('stitek', jedinecnyPng())).status, 201, 'plný kus štítku nevadí');
    res = await nahraj('stitek', jedinecnyPng());
    assert.deepEqual([res.status, res.body], plno);

    // Soubor na disku chybí: 404, řádek zůstane.
    const [prvni] = await fotkyDb(o);
    await deleteAttachment(prvni.path);
    for (const dotaz of ['', '?velikost=nahled']) {
      res = await api(smluvni, 'GET', `${kam}/fotky/${prvni.public_id}${dotaz}`);
      assert.deepEqual([res.status, res.body.kod], [404, 'nenalezeno']);
    }
    assert.equal((await fotkyDb(o)).length, 8);
  });

  test('hotový kus: cizí a vadné :fid 404, cizí zakázku nevidí ani nezmění; bez spolupráce dokončí, po uzavření ne', async () => {
    const { id, userId, q, o, kam } = await pletena('kus-a');
    const b = await pletena('kus-b');
    const { body: { fotky: [{ id: fid }] } } = await api(smluvni, 'POST', `${kam}/fotky`, { druh: 'kus', obsahBase64: b64(jedinecnyPng()) });
    const stav = async () => JSON.stringify((await api(smluvni, 'GET', kam)).body);
    const predtim = await stav();
    for (const [method, cesta, telo] of cestyKusu(b.userId, o, fid)) {
      const res = await api(smluvni, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [404, 'zakazka-nenalezena'], `${method} ${cesta}`);
    }
    // Cizí fotku přes vlastní zakázku taky ne, a vadné ID není chyba serveru.
    for (const jina of [fid, '1', '%00', 'A'.repeat(32), `${fid}0`]) {
      for (const [method, cesta, telo] of cestyKusu(b.userId, b.o, jina).slice(3)) {
        const res = await api(smluvni, method, cesta, telo);
        assert.deepEqual([res.status, res.body], [404, { error: 'Fotka nenalezena', kod: 'nenalezeno' }], `${method} ${cesta}`);
      }
    }
    for (const [method, cesta, telo] of cestyKusu(userId, o, fid)) {
      const res = await api(druha, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena'], `${method} ${cesta}`);
    }
    assert.equal(await stav(), predtim);

    // Přestala spolupracovat: rozpletené dokončí, jiné zakázky nevidí.
    assert.deepEqual(await nastavStav(sql, id, 'nespolupracuje'), { zmeneno: true });
    let res = await api(smluvni, 'POST', `${kam}/prize`, { dne: den(0) });
    assert.deepEqual([res.status, res.body.prizePrijata], [200, den(0)]);
    assert.equal((await api(smluvni, 'POST', `${kam}/fotky`, { druh: 'stitek', obsahBase64: b64(jedinecnyPng()) })).status, 201);
    res = await api(smluvni, 'POST', `${kam}/upleteno`, {});
    assert.deepEqual([res.status, res.body.krok], [200, 'kontrola']);
    // Uzavřená poptávka: kdo spolupracuje, ji v účtu má, ale nic na ní nezmění.
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ANY(${[q.id, b.q.id]})`;
    res = await api(smluvni, 'GET', `${kam}/fotky/${fid}`);
    assert.deepEqual([res.status, res.body.kod], [404, 'zakazka-nenalezena']);
    for (const [method, cesta, telo] of cestyKusu(b.userId, b.o).slice(0, 3)) {
      res = await api(smluvni, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [409, 'zakazka-uzavrena'], `${method} ${cesta}`);
    }
  });

  test('každý kód chyby hotového kusu má v API stav i text', () => {
    const zdroj = (soubor) => readFileSync(new URL(`../src/${soubor}`, import.meta.url), 'utf8');
    const blok = (nazev) => zdroj('routes/eshop-api.js').match(new RegExp(`const ${nazev} = Object\\.freeze\\(\\{([\\s\\S]*?)\\n\\}\\);`))[1];
    const kody = (text) => [...text.matchAll(/'([a-z-]+)': +\d{3}/g)].map((m) => m[1]);
    const texty = `${blok('CHYBY_PLETAREK')}${blok('CHYBY_KUSU')}`;
    assert.deepEqual(kody(blok('STAVY_KUSU')).sort(), [
      'fotky-chybi', 'fotky-plno', 'nenalezeno', 'obrazek-nejde', 'obrazky-nedostupne', 'prilis-velke', 'zakazka-nenalezena', 'zakazka-uzavrena',
    ]);
    for (const kod of kody(blok('STAVY_KUSU'))) assert.ok(texty.includes(`'${kod}':`), `text k ${kod}`);
    // Chybějící knihovnu na běžícím serveru vyzkoušet nejde.
    assert.match(blok('STAVY_KUSU'), /'obrazky-nedostupne': 503/);
  });

  // ── Dotazy k zakázkám ───────────────────────────────────────

  /** Odpověď obsluhy na dotaz (karta poptávky), jen bez odeslání e-mailů. */
  const odpovez = (q, otazka, odpoved, volby = {}) => odpovedetNaOtazku(sql, {
    otazka, poptavkaId: q.id, odpoved, proVsechny: false, potvrzeno: true, posli: async () => {},
    znacka: async () => ({ brand: dilna }), odstupMs: 0, ...volby,
  });

  test('dotaz k zakázce: 201 s detailem, opakování 200, chyby s kódem; opakování po rozhodnutí vrátí zúženou', async () => {
    const a = await pletarkaApi('dot-a');
    const b = await pletarkaApi('dot-b');
    const c = await pletarkaApi('dot-c', { shop: druha });
    const q = await zakazka();
    const oA = await oslov(q.id, a.id);
    const oB = await oslov(q.id, b.id, 'nabidla');
    const oC = await oslov((await zakazka(druha)).id, c.id);
    const cesta = (rid = oA, kdo = a) => `/${kdo.userId}/poptavky/${rid}/otazky`;
    const telo = novyDotaz(' Jaký má být límec?\r\nStačí stojáček? ');

    const prvni = await api(dilna, 'POST', cesta(), telo);
    assert.equal(prvni.status, 201, JSON.stringify(prvni.body));
    assert.deepEqual(Object.keys(prvni.body).sort(), POLE_DETAILU);
    assert.deepEqual([prvni.body.id, prvni.body.cekaNaDilnu, prvni.body.noveOdpovedi, prvni.body.lzeSePtat, prvni.body.lzeOdpovedet],
      [oA, true, 0, true, true]);
    const [dotaz] = prvni.body.otazky;
    assert.deepEqual({ ...dotaz, id: null, polozena: null }, {
      id: null, text: 'Jaký má být límec?\nStačí stojáček?', polozena: null, vlastni: true, zapsalaDilna: false, odpoved: null, odpovezeno: null, nova: false,
    });
    assert.match(dotaz.id, /^[0-9a-f]{32}$/);
    assert.match(dotaz.polozena, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    bezZakaznika(prvni.body, 'dotaz');

    let res = await api(dilna, 'POST', cesta(), telo);
    assert.deepEqual([res.status, res.body], [200, prvni.body], 'opakované odeslání nic nezdvojí');
    res = await api(dilna, 'POST', cesta(), { ...telo, text: 'Jiný dotaz' });
    assert.deepEqual([res.status, res.body.kod, res.body.error], [409, 'externi-id-obsazeno', 'Tohle externiId už je použité']);

    for (const [vadne, pole] of [
      [{}, 'text, externiId'], ['dotaz', 'text, externiId'], [novyDotaz(' \n'), 'text'], [novyDotaz(12), 'text'],
      [novyDotaz('x'.repeat(MAX_OTAZKA + 1)), 'text'], [{ externiId: 'kratke', text: 'Dotaz' }, 'externiId'], [{ text: 'Dotaz' }, 'externiId'],
    ]) {
      res = await api(dilna, 'POST', cesta(), vadne);
      assert.deepEqual([res.status, res.body], [400, { error: `Neplatný dotaz: ${pole}`, kod: 'neplatna-data' }], JSON.stringify(vadne).slice(0, 60));
    }
    res = await api(dilna, 'POST', cesta(), null, { typ: 'text/plain', surove: 'Dotaz' });
    assert.deepEqual([res.status, res.body.kod], [415, 'nepodporovany-typ']);
    res = await jenHlavicky(dilna, 64 * 1024 + 1, cesta());
    assert.deepEqual([res.status, res.body.kod, res.body.error], [413, 'prilis-velke', 'Požadavek je příliš velký (nejvýš 64 KB)']);

    // Cizí oslovení, nesmyslné id a cizí e-shop.
    for (const rid of [oB, oC, 'abc', '0', '999999999999']) {
      res = await api(dilna, 'POST', cesta(rid), novyDotaz('Dotaz'));
      assert.deepEqual([res.status, res.body.kod], [404, 'zakazka-nenalezena'], String(rid));
    }
    res = await api(druha, 'POST', cesta(), novyDotaz('Dotaz'));
    assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena']);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM poptavky_otazky WHERE poptavka_id = ${q.id}`)[0].n, 1);

    // Nejvýš pět dotazů bez odpovědi.
    for (let i = 1; i < MAX_NEZODPOVEZENYCH; i++) assert.equal((await api(dilna, 'POST', cesta(), novyDotaz(`Dotaz ${i}`))).status, 201);
    res = await api(dilna, 'POST', cesta(), novyDotaz('Šestý'));
    assert.deepEqual([res.status, res.body.kod, res.body.error], [409, 'mnoho-otazek', 'Na odpověď čeká už 5 dotazů']);

    // Vybraná je jiná: nový dotaz 409, opakování dřívějšího 200 se zúženou zakázkou. Vybraná se ptá dál.
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana', rozhodnuto_at = NOW() WHERE id = ${oB}`;
    res = await api(dilna, 'POST', cesta(), novyDotaz('Pozdě'));
    assert.deepEqual([res.status, res.body.kod], [409, 'zakazka-uzavrena']);
    res = await api(dilna, 'POST', cesta(), telo);
    assert.deepEqual([res.status, res.body], [200, {
      id: oA, cislo: q.cislo, coUplest: 'Svetr', stavRozeslani: 'odeslano', rozhodnuto: true, krok: null, nabidkaPlatiDo: null, jeZavazna: false, ...BEZ_SMLOUVY,
    }]);
    res = await api(dilna, 'POST', cesta(oB, b), novyDotaz('Mám začít?'));
    assert.deepEqual([res.status, res.body.stavRozeslani, res.body.otazky.map((t) => t.text)], [201, 'vybrana', ['Mám začít?']]);
  });

  test('odpověď v účtu: k vyřízení v profilu, zobrazení jen vpřed a i u hotové; zúžená a cizí 404', async () => {
    const a = await pletarkaApi('vid-a');
    const b = await pletarkaApi('vid-b');
    const q = await zakazka();
    const oA = await oslov(q.id, a.id);
    const oB = await oslov(q.id, b.id);
    const kVyrizeni = async (kdo) => (await api(dilna, 'GET', `/${kdo.userId}`)).body.pocty.kVyrizeni;
    const detail = async (o = oA, kdo = a) => (await api(dilna, 'GET', `/${kdo.userId}/poptavky/${o}`)).body;
    const videno = (co, o = oA, kdo = a) => api(dilna, 'POST', `/${kdo.userId}/poptavky/${o}/otazky/videno`, { do: co });

    assert.equal(await kVyrizeni(a), 1, 'má odpovědět na zadání');
    let res = await api(dilna, 'POST', `/${a.userId}/poptavky/${oA}/otazky`, novyDotaz('Jaký má být límec?'));
    assert.equal(res.status, 201);
    assert.equal(await kVyrizeni(a), 0, 'čeká se na Dílnu');
    const odpoved = await odpovez(q, res.body.otazky[0].id, 'Stojáček.', { proVsechny: true, textOstatnim: 'Jaký límec?' });
    assert.deepEqual([odpoved.ok, odpoved.ostatnim], [true, 1]);
    await odpoved.pozadi;

    let d = await detail();
    assert.deepEqual([d.noveOdpovedi, d.cekaNaDilnu, d.otazky.map((t) => [t.text, t.odpoved, t.vlastni, t.nova])],
      [1, false, [['Jaký má být límec?', 'Stojáček.', true, true]]]);
    assert.equal(await kVyrizeni(a), 1);
    const dB = await detail(oB, b);
    assert.deepEqual([dB.noveOdpovedi, dB.otazky.map((t) => [t.text, t.odpoved, t.vlastni, t.zapsalaDilna, t.nova])],
      [1, [['Jaký límec?', 'Stojáček.', false, false, true]]]);
    assert.notEqual(dB.otazky[0].id, d.otazky[0].id);
    assert.equal(dB.otazky[0].polozena, dB.otazky[0].odpovezeno, 'kdy se ptala jiná, z upřesnění nejde poznat');

    const kdy = d.otazky[0].odpovezeno;
    res = await videno(kdy);
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
    assert.equal((await videno('2020-01-01T00:00:00Z')).status, 200);
    d = await detail();
    assert.deepEqual([d.noveOdpovedi, d.otazky[0].nova], [0, false], 'starší čas nic nevrátí');
    assert.equal((await videno('2999-12-31T00:00:00.000Z', oB, b)).status, 200);
    const [{ v }] = await sql`SELECT otazky_videno_at <= NOW() AS v FROM poptavky_pletarky WHERE id = ${oB}`;
    assert.equal(v, true, 'čas z budoucnosti se zkrátí na teď');
    assert.equal((await detail(oB, b)).noveOdpovedi, 0);

    for (const co of [undefined, null, '', 'včera', 5, '2026-02-30T10:00:00Z', ' 2026-12-27T10:00:00Z']) {
      res = await videno(co);
      assert.deepEqual([res.status, res.body], [400, { error: 'Neplatný čas: do', kod: 'neplatna-data' }], String(co));
    }
    for (const o of [oB, 'abc', '999999999999']) {
      res = await videno(kdy, o);
      assert.deepEqual([res.status, res.body.kod], [404, 'zakazka-nenalezena'], String(o));
    }
    res = await api(dilna, 'POST', `/${a.userId}/poptavky/${oA}/otazky/videno`, null, { typ: 'text/plain', surove: kdy });
    assert.deepEqual([res.status, res.body.kod], [415, 'nepodporovany-typ']);

    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana', rozhodnuto_at = NOW() WHERE id = ${oB}`;
    res = await videno(kdy);
    assert.deepEqual([res.status, res.body.kod], [404, 'zakazka-nenalezena'], 'zúžená odpovědi neukazuje');
    assert.equal(await kVyrizeni(a), 0);
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${q.id}`;
    assert.deepEqual([(await videno(kdy, oB, b)).status, (await detail(oB, b)).lzeSePtat], [200, false], 'hotová zakázka vybrané');
  });

  test('vlastní text pletařky a odpověď Dílny projdou i s cenou beze změny; zadání dál bez údajů zákazníka a částek', async () => {
    const { id: pid, userId } = await pletarkaApi('vlastni-text');
    const q = await zakazka();
    const o = await oslov(q.id, pid);
    const zprava = 'Cena 1 500 Kč platí do pátku.\nUkázky: www.vzor.test/plete_ona';
    let res = await api(dilna, 'POST', `/${userId}/poptavky/${o}/odpoved`, {
      zajem: true, cena: 1500, termin: pridejDny(prazskeDatum(new Date()), 14), zprava,
    });
    assert.deepEqual([res.status, res.body.odpoved.zprava], [200, zprava]);
    const dotaz = novyDotaz('Proplatíte mi i 300 Kč za poštovné?');
    res = await api(dilna, 'POST', `/${userId}/poptavky/${o}/otazky`, dotaz);
    assert.deepEqual([res.status, res.body.otazky[0].text], [201, dotaz.text]);
    assert.equal((await odpovez(q, res.body.otazky[0].id, 'Ano, 300 Kč proplatíme.')).ok, true);

    const { otazky, odpoved, ...zbytek } = (await api(dilna, 'GET', `/${userId}/poptavky/${o}`)).body;
    assert.deepEqual([otazky[0].text, otazky[0].odpoved, odpoved.zprava, odpoved.cena], [dotaz.text, 'Ano, 300 Kč proplatíme.', zprava, 1500]);
    assert.ok(zbytek.zadani.poznamka.includes('Rozpočet do …'), zbytek.zadani.poznamka);
    bezZakaznika(zbytek, 'zadání');
  });

  test('odvolání s nabídkou a dotazem: v historii poptávky jen událost bez jména, text dotazu ani zprávy nikde', async () => {
    const { id: pid, userId } = await pletarkaApi('odvolani-dotaz');
    const q = await zakazka();
    const o = await oslov(q.id, pid);
    const tajne = `tajne-${r}`;
    let res = await api(dilna, 'POST', `/${userId}/poptavky/${o}/odpoved`, {
      zajem: true, cena: 1500, termin: pridejDny(prazskeDatum(new Date()), 14), zprava: `Zpráva ${tajne}`,
    });
    assert.equal(res.status, 200);
    assert.equal((await api(dilna, 'POST', `/${userId}/poptavky/${o}/otazky`, novyDotaz(`Dotaz ${tajne}`))).status, 201);
    res = await api(dilna, 'POST', `/${userId}/odvolat`, {});
    assert.deepEqual([res.status, res.body], [200, { ok: true, archivovano: false }]);

    const kde = `%${tajne}%`;
    const zbylo = await sql`
      SELECT id::text FROM poptavky_otazky WHERE text LIKE ${kde}
      UNION ALL SELECT id::text FROM poptavky_pletarky WHERE zprava LIKE ${kde}
      UNION ALL SELECT id::text FROM poptavky_udalosti WHERE text LIKE ${kde} OR detail::text LIKE ${kde}`;
    assert.equal(zbylo.length, 0);
    const [u] = await sql`
      SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${q.id} AND druh = 'pletarky' ORDER BY id DESC LIMIT 1`;
    assert.deepEqual([u.text, u.detail, u.created_by], [
      'Pletařka zrušila registraci, její oslovení už neplatí', { akce: 'smazani-profilu', pletarka: pid, nabidka: true, dotaz: true, prize: false }, null,
    ]);
    res = await api(dilna, 'POST', `/${userId}/poptavky/${o}/otazky`, novyDotaz('Dotaz'));
    assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena']);
  });

  test('odvolání po souhlasu s podmínkami: nabídka se uloží do archivu a odpověď to řekne; samotný souhlas ne', async () => {
    const odvolej = async (userId) => {
      const res = await api(dilna, 'POST', `/${userId}/odvolat`, {});
      return [res.status, res.body];
    };
    const vArchivu = async (pid) => [...await sql`
      SELECT druh, shop_id, poptavka_cislo, uchovat_do::text AS uchovat_do, data FROM pletarky_archiv WHERE pletarka_id = ${pid} ORDER BY id`];

    const jenSouhlas = await pletarkaApi('odvolani-souhlas');
    assert.equal((await api(dilna, 'POST', `/${jenSouhlas.userId}/podminky`, souhlas())).status, 200);
    assert.deepEqual(await odvolej(jenSouhlas.userId), [200, { ok: true, archivovano: false }]);
    assert.deepEqual(await vArchivu(jenSouhlas.id), []);

    const { id: pid, userId } = await pletarkaApi('odvolani-archiv');
    assert.equal((await api(dilna, 'POST', `/${userId}/podminky`, souhlas())).status, 200);
    const q = await zakazka();
    const o = await oslov(q.id, pid);
    const zprava = `Zpráva jen pro obchod ${r}`;
    assert.equal((await api(dilna, 'POST', `/${userId}/poptavky/${o}/odpoved`, { zajem: true, cena: 1500, termin: den(40), zprava, podminky: ZNENI })).status, 200);
    assert.deepEqual(await odvolej(userId), [200, { ok: true, archivovano: true }]);
    const doKdy = `${Number(den(0).slice(0, 4)) + 5}-12-31`;
    assert.deepEqual(await vArchivu(pid), [
      { druh: 'nabidka', shop_id: dilna.id, poptavka_cislo: q.cislo, uchovat_do: doKdy, data: { cena: 1500, termin: den(40) } },
      { druh: 'souhlas', shop_id: dilna.id, poptavka_cislo: '', uchovat_do: doKdy, data: { verze: ZNENI, vlastnictvi: true, prohlaseni: true, zdroj: 'ucet', zapsal: null } },
    ]);
  });

  // ── Práce pletařky ──────────────────────────────────────────

  const praceDb = (pletarkaId) => sql`SELECT * FROM pletarky_reference WHERE pletarka_id = ${pletarkaId} ORDER BY id`;
  /** Soubor fotky: stav, bajty a hlavičky, jak je dostane e-shop. */
  async function fotka(shop, cesta) {
    const res = await fetch(`${BASE}/api/eshop/pletarky${cesta}`, { headers: { authorization: `Bearer ${shop.klic}`, 'content-type': 'application/json' } });
    const obsah = Buffer.from(await res.arrayBuffer());
    const hlavicky = ['content-type', 'content-length', 'content-disposition', 'x-content-type-options', 'cache-control'].map((h) => res.headers.get(h));
    return { status: res.status, obsah, hlavicky };
  }

  test('práce: založení 201, opakování 200, úprava, seznam od nejnovější a smazání; výslovný seznam polí', async () => {
    const { id: pid, userId } = await pletarkaApi('prace');
    let res = await api(dilna, 'GET', `/${userId}/reference`);
    assert.deepEqual([res.status, res.body], [200, { reference: [], lzeMenit: true }]);

    const telo = novaPrace();
    const { externiId, ...udaje } = telo;
    res = await api(dilna, 'POST', `/${userId}/reference`, telo);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const prvni = res.body.reference;
    assert.match(prvni.id, /^[0-9a-f]{32}$/);
    assert.deepEqual(res.body, { reference: { id: prvni.id, ...udaje, fotky: [] } });
    res = await api(dilna, 'POST', `/${userId}/reference`, telo);
    assert.deepEqual([res.status, res.body], [200, { reference: prvni }], 'opakované odeslání práci nezdvojí');
    res = await api(dilna, 'POST', `/${userId}/reference`, { ...telo, popis: '', rok: null });
    assert.deepEqual([res.status, res.body], [200, { reference: { ...prvni, popis: '', rok: null } }], 'jiný text ji přepíše');

    res = await api(dilna, 'POST', `/${userId}/reference`, novaPrace({ nazev: 'Čepice', druh: 'jine' }));
    assert.equal(res.status, 201);
    const druha = res.body.reference;
    const zmena = { nazev: ' Svetr  bez kapuce ', druh: 'cardigany', rok: 2024, popis: 'Jiná příze.' };
    res = await api(dilna, 'PATCH', `/${userId}/reference/${prvni.id}`, zmena);
    assert.deepEqual([res.status, res.body], [200, { reference: { id: prvni.id, ...zmena, nazev: 'Svetr bez kapuce', fotky: [] } }]);
    const upravena = res.body.reference;
    res = await api(dilna, 'GET', `/${userId}/reference`);
    assert.deepEqual([res.status, res.body], [200, { reference: [druha, upravena], lzeMenit: true }]);
    assert.deepEqual((await praceDb(pid)).map((w) => [w.public_id, w.externi_id, w.osloveni_id]).slice(0, 1), [[prvni.id, externiId, null]]);

    res = await api(dilna, 'POST', `/${userId}/reference/${druha.id}/smazat`, {});
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
    res = await api(dilna, 'POST', `/${userId}/reference/${druha.id}/smazat`, {});
    assert.deepEqual([res.status, res.body], [404, { error: 'Práce nenalezena', kod: 'reference-nenalezena' }]);
    assert.deepEqual((await api(dilna, 'GET', `/${userId}/reference`)).body.reference, [upravena]);
  });

  test('práce: vadná data 400 s výčtem jen v textu, cizí typ obsahu 415, velké tělo 413, plno 409', async () => {
    const { id: pid, userId } = await pletarkaApi('prace-chyby');
    const { body: { reference: { id: ref } } } = await api(dilna, 'POST', `/${userId}/reference`, novaPrace());
    const kam = `/${userId}/reference`;
    for (const [method, cesta, telo, pole] of [
      ['POST', kam, {}, 'nazev, popis, druh, rok, externiId'], ['POST', kam, 'práce', 'nazev, popis, druh, rok, externiId'],
      ['POST', kam, novaPrace({ externiId: 'kratke' }), 'externiId'], ['POST', kam, novaPrace({ nazev: ' ', rok: 2999 }), 'nazev, rok'],
      ['PATCH', `${kam}/${ref}`, { nazev: 'Jen název' }, 'popis, druh, rok'],
      ['PATCH', `${kam}/${ref}`, novaPrace({ nazev: 'x'.repeat(121), popis: 'x'.repeat(1001), druh: 'plavky' }), 'nazev, popis, druh'],
      ['POST', `${kam}/${ref}/fotky`, {}, 'obsahBase64'], ['POST', `${kam}/${ref}/fotky`, { obsahBase64: 'není to base64' }, 'obsahBase64'],
    ]) {
      const res = await api(dilna, method, cesta, telo);
      assert.deepEqual([res.status, res.body], [400, { error: `Neplatná data práce: ${pole}`, kod: 'neplatna-data' }], `${method} ${pole}`);
    }
    let res = await api(dilna, 'POST', kam, null, { surove: '{"nazev": ' });
    assert.deepEqual([res.status, res.body.kod], [400, 'neplatna-data']);

    for (const [method, cesta] of cestyPraci(userId, ref).filter(([m]) => m !== 'GET')) {
      res = await api(dilna, method, cesta, null, { typ: 'image/jpeg', surove: 'x' });
      assert.deepEqual([res.status, res.body.kod], [415, 'nepodporovany-typ'], `${method} ${cesta}`);
    }
    // 413 dřív, než server tělo čte, s limitem té routy v textu.
    for (const [cesta, limit, text] of [
      [kam, 64 * 1024, '64 KB'], [`${kam}/${ref}/smazat`, 64 * 1024, '64 KB'], [`${kam}/${ref}/fotky/${ref}/smazat`, 64 * 1024, '64 KB'],
      [`${kam}/${ref}/fotky`, 8 * 1024 * 1024, '8 MB'],
    ]) {
      res = await jenHlavicky(dilna, limit + 1, cesta);
      assert.deepEqual([res.status, res.body], [413, { error: `Požadavek je příliš velký (nejvýš ${text})`, kod: 'prilis-velke' }], cesta);
    }
    res = await api(dilna, 'PATCH', `${kam}/${ref}`, { ...novaPrace(), navic: 'x'.repeat(64 * 1024) });
    assert.deepEqual([res.status, res.body.kod], [413, 'prilis-velke']);

    assert.deepEqual((await praceDb(pid)).map((w) => [w.public_id, w.nazev]), [[ref, 'Svetr s kapucí']], 'nic se neuložilo ani nezměnilo');
    await sql`
      INSERT INTO pletarky_reference (pletarka_id, externi_id, nazev, druh)
      SELECT ${pid}, 'napln-' || i, 'Práce', 'jine' FROM generate_series(1, 19) i`;
    res = await api(dilna, 'POST', kam, novaPrace());
    assert.deepEqual([res.status, res.body], [409, { error: 'Pletařka už má 20 prací, víc jich být nemůže', kod: 'reference-plno' }]);
  });

  test('fotky prací: uložený JPEG, opakování 200, výdej celé a náhledu, stropy, plno a smazání', async () => {
    const { id: pid, userId } = await pletarkaApi('prace-fotky');
    const { body: { reference: prazdna } } = await api(dilna, 'POST', `/${userId}/reference`, novaPrace());
    const kam = `/${userId}/reference/${prazdna.id}/fotky`;
    const velka = await sharp({ create: { width: 1500, height: 1000, channels: 3, background: '#7a4a2a' } }).png().toBuffer();
    let res = await api(dilna, 'POST', kam, { obsahBase64: b64(velka) });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const [fid] = res.body.reference.fotky;
    assert.match(fid, /^[0-9a-f]{32}$/);
    assert.deepEqual(res.body, { reference: { ...prazdna, fotky: [fid] } });
    const sFotkou = res.body;
    res = await api(dilna, 'POST', kam, { obsahBase64: b64(velka) });
    assert.deepEqual([res.status, res.body], [200, sFotkou], 'táž fotka podruhé');

    const cela = await fotka(dilna, `${kam}/${fid}`);
    const [priloha] = await prilohyDb(pid);
    assert.ok(cela.obsah.equals(readFileSync(path.join(MEDIA_DIR, priloha.path))));
    assert.deepEqual([cela.status, cela.hlavicky], [200, [
      'image/jpeg', String(cela.obsah.length), 'inline; filename="fotka.jpg"; filename*=UTF-8\'\'fotka.jpg', 'nosniff', 'private, max-age=3600',
    ]]);
    const nahled = await fotka(dilna, `${kam}/${fid}?velikost=nahled`);
    assert.deepEqual([nahled.status, nahled.hlavicky], [200, ['image/jpeg', String(nahled.obsah.length), ...cela.hlavicky.slice(2)]]);
    const rozmery = async ({ obsah }) => { const m = await sharp(obsah).metadata(); return [m.format, m.width, m.height]; };
    assert.deepEqual([await rozmery(cela), await rozmery(nahled)], [['jpeg', 1500, 1000], ['jpeg', 720, 480]]);
    assert.ok((await fotka(dilna, `${kam}/${fid}?velikost=mala`)).obsah.equals(cela.obsah), 'jiná velikost = celá');

    for (const [obsah, cekano] of [
      [Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]), [413, { error: 'Fotka je větší než 5 MB', kod: 'prilis-velke' }]],
      [PDF, [415, { error: 'Obrázek nejde přečíst (jen JPEG, PNG a WebP do 50 Mpx)', kod: 'obrazek-nejde' }]],
      [velka.subarray(0, 200), [415, { error: 'Obrázek nejde přečíst (jen JPEG, PNG a WebP do 50 Mpx)', kod: 'obrazek-nejde' }]],
    ]) {
      res = await api(dilna, 'POST', kam, { obsahBase64: b64(obsah) });
      assert.deepEqual([res.status, res.body], cekano);
    }
    for (let i = 2; i <= 6; i++) assert.equal((await api(dilna, 'POST', kam, { obsahBase64: b64(jedinecnyPng()) })).status, 201);
    res = await api(dilna, 'POST', kam, { obsahBase64: b64(jedinecnyPng()) });
    assert.deepEqual([res.status, res.body], [409, { error: 'Práce už má 6 fotek, víc jich být nemůže', kod: 'fotky-plno' }]);
    const plna = (await api(dilna, 'GET', `/${userId}/reference`)).body.reference[0];
    assert.deepEqual([plna.fotky.length, plna.fotky[0]], [6, fid]);

    // Soubor na disku chybí: 404, řádek zůstane.
    const prilohy = await prilohyDb(pid);
    await deleteAttachment(prilohy[5].path);
    for (const dotaz of ['', '?velikost=nahled']) {
      res = await api(dilna, 'GET', `${kam}/${plna.fotky[5]}${dotaz}`);
      assert.deepEqual([res.status, res.body], [404, { error: 'Příloha nenalezena', kod: 'priloha-nenalezena' }]);
    }

    res = await api(dilna, 'POST', `${kam}/${fid}/smazat`, {});
    assert.deepEqual([res.status, res.body], [200, { reference: { ...plna, fotky: plna.fotky.slice(1) } }]);
    assert.equal(naDisku(priloha.path), false);
    res = await api(dilna, 'POST', `${kam}/${fid}/smazat`, {});
    assert.deepEqual([res.status, res.body.kod], [404, 'priloha-nenalezena']);
    res = await api(dilna, 'POST', `/${userId}/reference/${prazdna.id}/smazat`, {});
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
    assert.deepEqual([(await prilohyDb(pid)).length, prilohy.some((f) => naDisku(f.path))], [0, false]);
  });

  test('práce: cizí a vadné :ref i :fid 404 na všech cestách, klíč jiného e-shopu pletařku nenajde', async () => {
    const a = await pletarkaApi('prace-a');
    const b = await pletarkaApi('prace-b');
    const c = await pletarkaApi('prace-c', { shop: druha });
    const { body: { reference: jeji } } = await api(dilna, 'POST', `/${a.userId}/reference`, novaPrace());
    const { body: { reference: { fotky: [fid] } } } = await api(dilna, 'POST', `/${a.userId}/reference/${jeji.id}/fotky`, { obsahBase64: b64(jedinecnyPng()) });
    const stav = async () => JSON.stringify((await api(dilna, 'GET', `/${a.userId}/reference`)).body);
    const predtim = await stav();

    for (const [shop, kdo] of [[dilna, b], [druha, c]]) {
      for (const [method, cesta, telo] of cestyPraci(kdo.userId, jeji.id, fid).slice(2)) {
        const res = await api(shop, method, cesta, telo);
        assert.deepEqual([res.status, res.body.kod], [404, 'reference-nenalezena'], `${method} ${cesta}`);
      }
      assert.deepEqual((await api(shop, 'GET', `/${kdo.userId}/reference`)).body, { reference: [], lzeMenit: true });
    }
    for (const ref of ['1', 'A'.repeat(32), `${jeji.id}0`, '%00', 'a'.repeat(32)]) {
      for (const [method, cesta, telo] of cestyPraci(a.userId, ref, fid).slice(2)) {
        const res = await api(dilna, method, cesta, telo);
        assert.deepEqual([res.status, res.body.kod], [404, 'reference-nenalezena'], `${method} ${cesta}`);
      }
    }
    for (const jina of ['1', '%00', 'a'.repeat(32)]) {
      for (const [method, cesta, telo] of cestyPraci(a.userId, jeji.id, jina).slice(5)) {
        const res = await api(dilna, method, cesta, telo);
        assert.deepEqual([res.status, res.body.kod], [404, 'priloha-nenalezena'], `${method} ${cesta}`);
      }
    }
    for (const [method, cesta, telo] of cestyPraci(a.userId, jeji.id, fid)) {
      const res = await api(druha, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena'], `${method} ${cesta}`);
    }
    assert.equal(await stav(), predtim);
  });

  test('práce ze zakázky: detail nabídne uložení, potom vrátí její id; cizí a neupletená 404, podruhé 409', async () => {
    const { id: pid, userId } = await pletarkaApi('prace-zakazka');
    const jina = await pletarkaApi('prace-zakazka-jina');
    const q = await zakazka();
    const o = await oslov(q.id, pid, 'vybrana');
    const uloz = (id, over = {}) => api(dilna, 'POST', `/${userId}/reference`, novaPrace({ zakazka: id, ...over }));
    const pole = async () => {
      const { body } = await api(dilna, 'GET', `/${userId}/poptavky/${o}`);
      return [body.reference, body.lzeReference];
    };
    const neni = { error: 'Zakázka nenalezena', kod: 'zakazka-nenalezena' };

    let res = await uloz(o);
    assert.deepEqual([await pole(), res.status, res.body], [[null, false], 404, neni], 'ještě ji neupletla');
    await sql`UPDATE poptavky SET stav = 'poslat_zakaznikovi' WHERE id = ${q.id}`;
    assert.deepEqual(await pole(), [null, true]);
    for (const id of [await oslov((await zakazka()).id, jina.id, 'vybrana'), 'abc', 999999999999]) {
      res = await uloz(id);
      assert.deepEqual([res.status, res.body], [404, neni], String(id));
    }
    res = await uloz(o);
    assert.equal(res.status, 201);
    const { id: ref } = res.body.reference;
    assert.deepEqual(await pole(), [ref, false]);
    res = await uloz(o);
    assert.deepEqual([res.status, res.body], [409, { error: 'K zakázce už práce uložená je', kod: 'zakazka-ma-referenci' }]);
    assert.equal((await uloz(null)).status, 201, 'zakázka je nepovinná');
    assert.equal((await api(dilna, 'POST', `/${userId}/reference/${ref}/smazat`, {})).status, 200);
    assert.deepEqual(await pole(), [null, true]);
  });

  test('práce: nepotvrzená adresa a Nespolupracuje jen čtou a mažou; odvolání smaže práce i s fotkami', async () => {
    const { id: pid, userId } = await pletarkaApi('prace-pristup', { overit: false });
    const zamceno = [409, { error: 'Práce přidává a mění jen spolupracující pletařka s potvrzeným e-mailem', kod: 'reference-zamcene' }];
    let res = await api(dilna, 'POST', `/${userId}/reference`, novaPrace());
    assert.deepEqual([res.status, res.body], zamceno);
    assert.deepEqual((await api(dilna, 'GET', `/${userId}/reference`)).body, { reference: [], lzeMenit: false });

    assert.equal((await api(dilna, 'POST', `/${userId}/overeno`, {})).status, 200);
    const odeslana = novaPrace();
    const { body: { reference: { id: ref } } } = await api(dilna, 'POST', `/${userId}/reference`, odeslana);
    for (let i = 0; i < 2; i++) assert.equal((await api(dilna, 'POST', `/${userId}/reference/${ref}/fotky`, { obsahBase64: b64(jedinecnyPng()) })).status, 201);
    await api(dilna, 'POST', `/${userId}/reference`, novaPrace({ nazev: 'Druhá' }));

    assert.deepEqual(await nastavStav(sql, pid, 'nespolupracuje'), { zmeneno: true });
    res = await api(dilna, 'GET', `/${userId}/reference`);
    assert.deepEqual([res.body.lzeMenit, res.body.reference.length], [false, 2]);
    const prace = res.body.reference[1];
    res = await api(dilna, 'POST', `/${userId}/reference`, odeslana);
    assert.deepEqual([res.status, res.body], [200, { reference: prace }], 'opakované odeslání projde i teď');
    for (const [method, cesta, telo] of cestyPraci(userId, ref).slice(1, 5).filter(([, c]) => !c.endsWith('/smazat'))) {
      res = await api(dilna, method, cesta, telo);
      assert.deepEqual([res.status, res.body], zamceno, `${method} ${cesta}`);
    }
    assert.equal((await fotka(dilna, `/${userId}/reference/${ref}/fotky/${prace.fotky[0]}`)).status, 200);
    res = await api(dilna, 'POST', `/${userId}/reference/${ref}/fotky/${prace.fotky[0]}/smazat`, {});
    assert.deepEqual([res.status, res.body.reference.fotky], [200, [prace.fotky[1]]]);

    const [zbyla] = await prilohyDb(pid);
    assert.ok(naDisku(zbyla.path));
    res = await api(dilna, 'POST', `/${userId}/odvolat`, {});
    assert.deepEqual([res.status, res.body], [200, { ok: true, archivovano: false }]);
    assert.ok((await profilDb(dilna, userId)).profil_smazan_at, 'záznam vyřazené zůstává');
    assert.deepEqual([(await praceDb(pid)).length, (await prilohyDb(pid)).length, naDisku(zbyla.path)], [0, 0, false]);
    for (const [method, cesta, telo] of cestyPraci(userId, ref, prace.fotky[1])) {
      res = await api(dilna, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [404, 'pletarka-nenalezena'], `${method} ${cesta}`);
    }
  });

  test('zakázky a práce na e-shopu bez výrobních kroků: 404 nepodporovano', async () => {
    for (const [method, cesta, telo] of [
      ['GET', '/x/poptavky'], ['GET', '/x/poptavky/1'], ['GET', '/x/poptavky/1/prilohy/1'], ['POST', '/x/poptavky/1/odpoved', { zajem: false }],
      ['POST', '/x/poptavky/1/otazky', { externiId: 'odeslani-1', text: 'Dotaz' }], ['POST', '/x/poptavky/1/otazky/videno', { do: ted() }],
      ['POST', '/x/poptavky/1/prodlouzit', {}], ['POST', '/x/podminky', {}], ...cestyPraci('x'), ...cestyKusu('x'),
    ]) {
      const res = await api(vypnuto, method, cesta, telo);
      assert.deepEqual([res.status, res.body.kod], [404, 'nepodporovano'], `${method} ${cesta}`);
    }
  });
});
