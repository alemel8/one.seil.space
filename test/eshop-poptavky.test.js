// API poptávek pro e-shopy: POST /api/eshop/poptavky (Účetnictví → Poptávky).
//
// Část A jde bez serveru: převod těla (poptavkaZApi) s vnořeným zákazníkem,
// mírný režim, klíč odesílatele a přílohy podle prvních bajtů a limitů.
// Část B jede proti běžícímu serveru a lokální databázi: klíč, typ obsahu
// a velikost se hlídají dřív, než se tělo čte; 201 a při opakování (i souběžném)
// 200 s jedním souborem na disku; klíč odesílatele platí po e-shopech; 400 jen
// bez kontaktu; upozornění v odpovědi i v historii; řádek rozeslání pletařkám
// (migrace 066) jen u e-shopu s výrobními kroky a se zapnutou automatikou
// rozeslání hned po přijetí. Část C: komu přijde push.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/eshop-poptavky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { poptavkaZApi, API_PRILOHY, LIMITY } from '../src/poptavky.js';
import { prijemciPushe } from '../src/push.js';
import { jeCasRozesilat } from '../src/pletarky-rozeslani.js';
import { MEDIA_DIR, compressImage, deleteAttachment } from '../src/attachments.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(60, 1)]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const b64 = (buf) => buf.toString('base64');
/** PNG s náhodným koncem: soubor jde na disku najít podle obsahu. */
const jedinecnyPng = () => Buffer.concat([PNG, crypto.randomBytes(16)]);

// ── A) bez serveru ──────────────────────────────────────────

describe('převod těla API na poptávku', () => {
  test('vnořený zákazník, souhlas, řádky a údaje', () => {
    const v = poptavkaZApi({
      externiId: '6f1c2a9e-3b7d-4c55-9a0e-1f2b3c4d5e6f', typ: 'Upletení', nazev: '',
      zakaznik: { jmeno: '  Jana  Nováková ', email: 'jana@example.invalid', telefon: '+420 777 000 111', firma: '', ico: '' },
      zprava: 'Dobrý den,\r\nsvetr prosím', jazyk: 'EN',
      udaje: [{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' }, { klic: 'prazdne', popisek: 'Nic', hodnota: '' }],
      polozky: [{ sku: 'MER-1', nazev: 'Merino', pocet: 6, cenaZaKus: 149.4 }],
      souhlas: { text: 'Souhlasím se zpracováním.', cas: '2026-12-04T10:00:00Z' },
      zdrojUrl: 'https://www.dilnavlnenka.cz/upleteme-za-vas',
    });
    assert.equal(v.chyba, undefined);
    assert.equal(v.externiId, '6f1c2a9e-3b7d-4c55-9a0e-1f2b3c4d5e6f');
    assert.equal(v.data.jmeno, 'Jana  Nováková');
    assert.equal(v.data.nazev, 'Upletení: Jana  Nováková');
    assert.equal(v.data.jazyk, 'en');
    assert.equal(v.data.zprava, 'Dobrý den,\nsvetr prosím');
    assert.deepEqual(v.data.udaje, [{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' }]);
    assert.deepEqual(v.data.polozky, [{ sku: 'MER-1', nazev: 'Merino', pocet: 6, cenaZaKus: 149, poznamka: '' }]);
    assert.equal(v.data.souhlasText, 'Souhlasím se zpracováním.');
    assert.equal(v.data.souhlasAt.toISOString(), '2026-12-04T10:00:00.000Z');
    assert.equal(v.data.zdrojUrl, 'https://www.dilnavlnenka.cz/upleteme-za-vas');
    assert.deepEqual(v.prilohy, []);
    assert.deepEqual(v.upozorneni, []);
  });

  test('odmítne jen poptávku, na kterou není kam odpovědět', () => {
    for (const telo of [undefined, null, 'text', [], {}, { zakaznik: { jmeno: 'Jen jméno' } }, { zakaznik: { email: 'neni-email' } }]) {
      const v = poptavkaZApi(telo);
      assert.deepEqual(v.chyba?.pole, ['zakaznik.email', 'zakaznik.telefon'], JSON.stringify(telo));
      assert.equal(typeof v.chyba.error, 'string');
    }
    // Neplatný e-mail s telefonem projde, e-mail zůstane v údajích.
    const v = poptavkaZApi({ zakaznik: { email: 'neni-email', telefon: '777000111' } });
    assert.equal(v.chyba, undefined);
    assert.equal(v.data.email, '');
    assert.ok(v.data.udaje.some(u => u.klic === 'email_neplatny' && u.hodnota === 'neni-email'));
    assert.equal(v.upozorneni.length, 1);
  });

  test('mírný režim: dlouhé zkrátí, objekt místo textu nevezme, cizí adresu odkud neuloží', () => {
    const v = poptavkaZApi({
      zakaznik: { email: 'a@example.invalid', jmeno: 'x'.repeat(LIMITY.jmeno + 50), firma: { nazev: 'F' }, telefon: ['777'] },
      typ: { a: 1 }, zdrojUrl: 'javascript:alert(1)',
    });
    assert.equal(v.data.jmeno.length, LIMITY.jmeno);
    assert.equal(v.data.firma, '');
    assert.equal(v.data.telefon, '');
    assert.equal(v.data.typ, '');
    assert.equal(v.data.zdrojUrl, '');
    assert.ok(v.upozorneni.includes(`Pole „Jméno“ bylo delší než ${LIMITY.jmeno} znaků a je zkrácené.`));
    assert.ok(v.upozorneni.some(u => u.includes('http(s)')));
  });

  test('klíč odesílatele: platný se vezme, jiný se ohlásí a nepoužije', () => {
    const zakaznik = { email: 'a@example.invalid' };
    assert.equal(poptavkaZApi({ zakaznik, externiId: 'abc-123_x.y:z' }).externiId, 'abc-123_x.y:z');
    for (const spatny of ['a b', 'x'.repeat(101), 123, { id: 1 }, 'čeština']) {
      const v = poptavkaZApi({ zakaznik, externiId: spatny });
      assert.equal(v.externiId, null, String(spatny));
      assert.equal(v.upozorneni.length, 1, String(spatny));
    }
    for (const zadny of [undefined, null, '']) {
      const v = poptavkaZApi({ zakaznik, externiId: zadny });
      assert.equal(v.externiId, null);
      assert.deepEqual(v.upozorneni, []);
    }
  });

  test('přílohy: typ podle bajtů, nejvýš tři, vadné vynechá s upozorněním', () => {
    const v = poptavkaZApi({
      zakaznik: { telefon: '777000111' },
      prilohy: [
        { nazev: 'a.png', typ: 'application/pdf', obsahBase64: b64(PNG) },
        { nazev: 'b.jpg', puvodniNazev: 'Fotka svetru.jpg', obsahBase64: `data:image/jpeg;base64,${b64(JPEG)}` },
        { nazev: 'text.txt', obsahBase64: b64(Buffer.from('jen text, ne obrázek')) },
        { nazev: 'rozbite.png', obsahBase64: '!!!' },
        { nazev: 'bez-obsahu.png' },
        { nazev: 'c.pdf', obsahBase64: b64(PDF).replace(/(.{20})/g, '$1\n') },
        { nazev: 'ctvrta.png', obsahBase64: b64(PNG) },
      ],
    });
    assert.deepEqual(v.prilohy.map(p => [p.originalName, p.mime, p.category]), [
      ['a.png', 'image/png', 'predloha'],
      ['Fotka svetru.jpg', 'image/jpeg', 'predloha'],
      ['c.pdf', 'application/pdf', 'predloha'],
    ]);
    assert.ok(v.prilohy[0].buf.equals(PNG), 'uložená beze změny');
    assert.equal(v.upozorneni.length, 4);
    assert.ok(v.upozorneni.some(u => u.includes('„text.txt“') && u.includes('není JPEG')));
    assert.ok(v.upozorneni.some(u => u.includes('„rozbite.png“') && u.includes('base64')));
    assert.ok(v.upozorneni.some(u => u.includes('„bez-obsahu.png“')));
    assert.ok(v.upozorneni.some(u => u.includes('„ctvrta.png“') && u.includes(`víc než ${API_PRILOHY.pocet}`)));
  });

  test('příznak predlohaPletarkam platí jen jako true (starý e-shop ho neposílá)', () => {
    const zaklad = { zakaznik: { telefon: '777000111' } };
    assert.equal(poptavkaZApi({ ...zaklad, predlohaPletarkam: true }).data.predlohaPletarkam, true);
    for (const hodnota of [undefined, null, false, 'true', 1, {}, []]) {
      assert.equal(poptavkaZApi({ ...zaklad, predlohaPletarkam: hodnota }).data.predlohaPletarkam, false, JSON.stringify(hodnota));
    }
  });

  test('přílohy dohromady nejvýš 5 MB: co se nevejde, vynechá', () => {
    const velka = Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]);
    const v = poptavkaZApi({
      zakaznik: { telefon: '777000111' },
      prilohy: [{ nazev: 'prvni.png', obsahBase64: b64(velka) }, { nazev: 'druha.png', obsahBase64: b64(velka) }, { nazev: 'mala.png', obsahBase64: b64(PNG) }],
    });
    assert.deepEqual(v.prilohy.map(p => p.originalName), ['prvni.png', 'mala.png']);
    assert.ok(v.upozorneni.some(u => u.includes('„druha.png“') && u.includes('5 MB')));
  });
});

// ── B) proti serveru ────────────────────────────────────────

/** Soubory v data/media s přesně tímto obsahem (souběžné testy přidávají jiné). */
function souboryS(obsah) {
  return readdirSync(MEDIA_DIR).filter((jmeno) => {
    const cesta = path.join(MEDIA_DIR, jmeno);
    return statSync(cesta).size === obsah.length && readFileSync(cesta).equals(obsah);
  });
}

describe('POST /api/eshop/poptavky', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const shops = [];
  let sql; let dilna; let druhy;

  /** E-shop s klíčem a schválně bez identity e-mailů: poptávku přijmout musí i tak. */
  async function zalozEshop(nazev) {
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-pop-${nazev.toLowerCase()}-${r}`}, ${`Test ${nazev} ${r}`}, 'https://example.invalid', TRUE, '', '')
      RETURNING *`;
    shops.push(shop.id);
    const klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label)
              VALUES (${shop.id}, ${crypto.createHash('sha256').update(klic).digest('hex')}, 'test')`;
    return { ...shop, klic };
  }

  async function posli(klic, telo, { typ = 'application/json', surove } = {}) {
    const headers = {};
    if (klic) headers.authorization = `Bearer ${klic}`;
    if (typ) headers['content-type'] = typ;
    const res = await fetch(`${BASE}/api/eshop/poptavky`, { method: 'POST', headers, body: surove ?? JSON.stringify(telo) });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  }

  const pocet = async (shop) => (await sql`SELECT COUNT(*)::int AS n FROM poptavky WHERE shop_id = ${shop.id}`)[0].n;

  /**
   * Jen hlavičky s ohlášenou délkou těla, bez těla: server má odmítnout podle
   * Content-Length dřív, než tělo čte. (fetch s opravdovými 9 MB by po odpovědi
   * dál posílal do zavřeného spojení a místo 413 by občas skončil chybou sítě.)
   */
  function jenHlavicky(klic, delka) {
    return new Promise((resolve, reject) => {
      const req = http.request(`${BASE}/api/eshop/poptavky`, {
        method: 'POST',
        headers: { authorization: `Bearer ${klic}`, 'content-type': 'application/json', 'content-length': delka },
      });
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (kus) => { text += kus; });
        res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, body: JSON.parse(text) }); });
      });
      req.on('error', reject);
      req.flushHeaders();
    });
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    dilna = await zalozEshop('Dilna');
    druhy = await zalozEshop('Druhy');
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`
      SELECT a.path FROM attachments a JOIN poptavky p ON p.id = a.poptavka_id WHERE p.shop_id = ANY(${shops})`;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shops})`;
    for (const { path: soubor } of soubory) await deleteAttachment(soubor).catch(() => {});
    await sql`DELETE FROM shops WHERE id = ANY(${shops})`;
    await sql.end();
  });

  test('bez klíče 401, cizí typ obsahu 415, velké tělo 413, rozbitý JSON 400; nic nevznikne', async () => {
    let res = await posli(null, { zakaznik: { email: 'a@example.invalid' } });
    assert.equal(res.status, 401);
    res = await posli('spatny-klic', { zakaznik: { email: 'a@example.invalid' } });
    assert.equal(res.status, 401);

    res = await posli(dilna.klic, null, { typ: 'text/plain', surove: JSON.stringify({ zakaznik: { email: 'a@example.invalid' } }) });
    assert.equal(res.status, 415);
    assert.equal(typeof res.body.error, 'string');
    const fd = new FormData();
    fd.set('zakaznik[email]', 'a@example.invalid');
    fd.set('soubor', new Blob([PNG], { type: 'image/png' }), 'a.png');
    res = await posli(dilna.klic, null, { typ: null, surove: fd });
    assert.equal(res.status, 415);
    assert.equal(typeof res.body.error, 'string');

    res = await jenHlavicky(dilna.klic, 8 * 1024 * 1024 + 1);
    assert.equal(res.status, 413);
    assert.match(res.body.error, /8 MB/);

    res = await posli(dilna.klic, null, { surove: '{"zakaznik": {' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'Tělo požadavku není platný JSON');

    res = await posli(dilna.klic, { zakaznik: { jmeno: 'Bez kontaktu' } });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body.pole, ['zakaznik.email', 'zakaznik.telefon']);

    assert.equal(await pocet(dilna), 0);
  });

  test('tělo do 8 MB projde (výchozí limit serveru je 1 MB), dlouhá zpráva se zkrátí', async () => {
    const res = await posli(druhy.klic, { zakaznik: { telefon: '603000222' }, zprava: 'x'.repeat(7 * 1024 * 1024) });
    assert.equal(res.status, 201, JSON.stringify(res.body).slice(0, 200));
    assert.deepEqual(res.body.upozorneni, [`Pole „Zpráva“ bylo delší než ${LIMITY.zprava} znaků a je zkrácené.`]);
    const [p] = await sql`SELECT length(zprava) AS delka FROM poptavky WHERE id = ${res.body.id}`;
    assert.equal(p.delka, LIMITY.zprava);
  });

  test('201 s řádky, přílohou a historií; opakování 200 bez nového čísla a souboru', async () => {
    const obsah = jedinecnyPng();
    const telo = {
      externiId: crypto.randomUUID(), typ: 'Upletení',
      zakaznik: { jmeno: 'Jana Testová', email: `jana-${r}@example.invalid`, telefon: '+420 777 000 111' },
      zprava: 'Svetr podle fotky', jazyk: 'cs',
      udaje: [{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' }],
      polozky: [{ sku: 'MER-1', nazev: 'Merino šedá', pocet: 6, cenaZaKus: 189 }],
      souhlas: { text: 'Souhlasím.', cas: new Date().toISOString() },
      zdrojUrl: 'https://www.example.invalid/upleteme-za-vas',
      prilohy: [{ nazev: 'predloha.png', typ: 'image/png', obsahBase64: b64(obsah) }],
    };
    const res = await posli(dilna.klic, telo);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const { id, cislo } = res.body;
    assert.match(cislo, /^POP\d{2}-\d{4,}$/);
    assert.deepEqual(res.body, { id, cislo, stav: 'nova', adresa: `/ucetnictvi/poptavky/${id}`, upozorneni: [] });

    const [p] = await sql`SELECT * FROM poptavky WHERE id = ${id}`;
    assert.equal(p.shop_id, dilna.id);
    assert.equal(p.zdroj, 'eshop');
    assert.equal(p.externi_id, telo.externiId);
    assert.equal(p.nazev, 'Upletení: Jana Testová');
    assert.equal(p.zdroj_url, telo.zdrojUrl);
    assert.ok(p.smazat_po, 'lhůta uchování podle e-shopu');
    assert.deepEqual(p.udaje, telo.udaje);
    const radky = await sql`SELECT sku, nazev, pocet, cena_za_kus FROM poptavky_polozky WHERE poptavka_id = ${id}`;
    assert.deepEqual(radky.map(x => ({ ...x })), [{ sku: 'MER-1', nazev: 'Merino šedá', pocet: 6, cena_za_kus: 189 }]);
    const prilohy = await sql`SELECT path, mime, category, original_name FROM attachments WHERE poptavka_id = ${id}`;
    assert.equal(prilohy.length, 1);
    assert.deepEqual({ ...prilohy[0], path: undefined }, { path: undefined, mime: 'image/png', category: 'predloha', original_name: 'predloha.png' });
    assert.match(prilohy[0].path, /^poptavka-[0-9a-f]{16}_/);
    assert.deepEqual(souboryS(obsah), [prilohy[0].path]);
    const udalosti = await sql`SELECT druh, text FROM poptavky_udalosti WHERE poptavka_id = ${id}`;
    assert.ok(udalosti.some(u => u.druh === 'prijata' && u.text === `Poptávka přijata z e-shopu ${dilna.name}`));

    const znovu = await posli(dilna.klic, telo);
    assert.equal(znovu.status, 200);
    assert.deepEqual(znovu.body, { id, cislo, stav: 'nova', adresa: `/ucetnictvi/poptavky/${id}`, upozorneni: [] });
    assert.equal(await pocet(dilna), 1);
    assert.deepEqual(souboryS(obsah), [prilohy[0].path], 'opakování nenechá na disku další soubor');
  });

  test('fotka JPEG se uloží beze změny, i když by ji zmenšování dokladů přeuložilo', async () => {
    const sharp = (await import('sharp').catch(() => null))?.default;
    if (!sharp) return; // bez sharpu se nezmenšuje nic, není co ověřit
    const barva = () => crypto.randomInt(256); // jiný obsah než soubory souběžných běhů
    const obsah = await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: barva(), g: barva(), b: barva() } } })
      .jpeg({ quality: 100 }).toBuffer();
    assert.ok((await compressImage(obsah, 'image/jpeg')).compressed, 'fixtura: ruční nahrání by ji přeuložilo menší');
    const res = await posli(dilna.klic, {
      externiId: crypto.randomUUID(), zakaznik: { telefon: '603000222' },
      prilohy: [{ nazev: 'predloha.jpg', obsahBase64: b64(obsah) }],
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const [priloha] = await sql`SELECT path, mime, size, sha256 FROM attachments WHERE poptavka_id = ${res.body.id}`;
    assert.deepEqual([priloha.mime, priloha.size], ['image/jpeg', obsah.length]);
    assert.equal(priloha.sha256, crypto.createHash('sha256').update(obsah).digest('hex'));
    assert.deepEqual(souboryS(obsah), [priloha.path], 'na disku přesně poslané bajty');
  });

  test('souběžně se stejným klíčem jedna poptávka a jeden soubor', async () => {
    const obsah = jedinecnyPng();
    const telo = { externiId: crypto.randomUUID(), zakaznik: { telefon: '603000111' }, prilohy: [{ nazev: 'a.png', obsahBase64: b64(obsah) }] };
    const vysledky = await Promise.all([1, 2, 3].map(() => posli(dilna.klic, telo)));
    assert.deepEqual(vysledky.map(v => v.status).sort(), [200, 200, 201]);
    assert.equal(new Set(vysledky.map(v => v.body.id)).size, 1);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM poptavky WHERE externi_id = ${telo.externiId}`;
    assert.equal(n, 1);
    assert.equal(souboryS(obsah).length, 1, 'soubory souběžných pokusů jsou smazané');
  });

  test('klíč odesílatele platí jen v rámci e-shopu', async () => {
    const telo = { externiId: crypto.randomUUID(), zakaznik: { email: `k-${r}@example.invalid` } };
    const a = await posli(dilna.klic, telo);
    const b = await posli(druhy.klic, telo);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.body.id, b.body.id);
    const [p] = await sql`SELECT shop_id FROM poptavky WHERE id = ${b.body.id}`;
    assert.equal(p.shop_id, druhy.id, 'e-shop jen z klíče');
  });

  test('upozornění mírného režimu v odpovědi i v historii', async () => {
    const res = await posli(druhy.klic, {
      shopId: dilna.id,
      zakaznik: { email: `u-${r}@example.invalid`, jmeno: 'J'.repeat(LIMITY.jmeno + 1) },
      prilohy: [{ nazev: 'virus.exe', obsahBase64: b64(Buffer.from('MZ' + 'x'.repeat(40))) }],
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.upozorneni.length, 2);
    const [p] = await sql`SELECT shop_id, jmeno FROM poptavky WHERE id = ${res.body.id}`;
    assert.equal(p.shop_id, druhy.id, 'shopId v těle se nečte');
    assert.equal(p.jmeno.length, LIMITY.jmeno);
    const [u] = await sql`SELECT text FROM poptavky_udalosti WHERE poptavka_id = ${res.body.id} AND druh = 'upozorneni'`;
    assert.equal(u.text, res.body.upozorneni.join('\n'));
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE poptavka_id = ${res.body.id}`;
    assert.equal(n, 0);
  });

  const rozeslani = async (id) => {
    const [x] = await sql`SELECT rozeslat, predloha_pletarkam, rozeslano_at FROM poptavky_rozeslani WHERE poptavka_id = ${id}`;
    return x ? { ...x } : null;
  };

  test('řádek rozeslání pletařkám jen u e-shopu s výrobními kroky, příznaky podle přepínače a těla', async () => {
    const vyrobni = await zalozEshop('Vyrobni');
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky) VALUES (${vyrobni.id}, TRUE, FALSE)`;
    const telo = { externiId: crypto.randomUUID(), zakaznik: { telefon: '603000333' }, predlohaPletarkam: true };
    const a = await posli(vyrobni.klic, telo);
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.deepEqual(await rozeslani(a.body.id), { rozeslat: false, predloha_pletarkam: true, rozeslano_at: null });

    // Opakování řádek nezdvojí ani nepřepíše.
    const znovu = await posli(vyrobni.klic, { ...telo, predlohaPletarkam: false });
    assert.equal(znovu.status, 200);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM poptavky_rozeslani WHERE poptavka_id = ${a.body.id}`;
    assert.equal(n, 1);
    assert.equal((await rozeslani(a.body.id)).predloha_pletarkam, true);

    const bezPriznaku = await posli(vyrobni.klic, { externiId: crypto.randomUUID(), zakaznik: { telefon: '603000333' } });
    assert.deepEqual(await rozeslani(bezPriznaku.body.id), { rozeslat: false, predloha_pletarkam: false, rozeslano_at: null }, 'starý e-shop bez příznaku');

    const bezKroku = await posli(druhy.klic, { externiId: crypto.randomUUID(), zakaznik: { telefon: '603000333' }, predlohaPletarkam: true });
    assert.equal(bezKroku.status, 201);
    assert.equal(await rozeslani(bezKroku.body.id), null, 'e-shop bez výrobních kroků');
  });

  test('zapnutá automatika: v okně 8–20 h rozeslání hned po přijetí (tady bez pletařek), mimo okno počká', async () => {
    const auto = await zalozEshop('Auto');
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky) VALUES (${auto.id}, TRUE, TRUE)`;
    const predtim = jeCasRozesilat(new Date());
    const res = await posli(auto.klic, { externiId: crypto.randomUUID(), zakaznik: { telefon: '603000444' }, predlohaPletarkam: true });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const potom = jeCasRozesilat(new Date());
    assert.equal((await rozeslani(res.body.id)).rozeslat, true);

    if (predtim && potom) {
      let r2 = null;
      for (let i = 0; i < 100 && !r2?.rozeslano_at; i++) {
        if (i) await new Promise((hotovo) => setTimeout(hotovo, 50));
        r2 = await rozeslani(res.body.id);
      }
      assert.ok(r2.rozeslano_at, 'rozesláno hned po přijetí, ne až plánovačem');
      const u = await sql`SELECT text, detail FROM poptavky_udalosti WHERE poptavka_id = ${res.body.id} AND druh = 'pletarky'`;
      assert.deepEqual(u.map((x) => [x.text, x.detail]), [['Žádná pletařka ke spolupráci', { pletarka_ids: [], odeslano: 0, chyby: 0 }]]);
    } else if (!predtim && !potom) {
      await new Promise((hotovo) => setTimeout(hotovo, 300));
      assert.equal((await rozeslani(res.body.id)).rozeslano_at, null, 'mimo okno čeká na plánovač');
    }
  });
});

// ── C) komu přijde push o nové poptávce ─────────────────────

describe('příjemci pushe o nové poptávce', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql;
  const u = {};

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    const zaloz = async (klic, { aktivni = true, admin = false, zarizeni = true } = {}) => {
      const [x] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin)
                            VALUES (${`push-${klic}-${r}@example.invalid`}, 'x', ${aktivni}, ${admin}) RETURNING id`;
      if (zarizeni) {
        await sql`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
                  VALUES (${x.id}, ${`https://push.example.invalid/${klic}-${r}`}, 'p', 'a')`;
      }
      u[klic] = x.id;
    };
    await zaloz('smi');
    await zaloz('spravce', { admin: true });
    await zaloz('bezPrava');
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.bezPrava}, 'ucetnictvi.poptavky', FALSE)`;
    await zaloz('vypnuto');
    await sql`INSERT INTO user_notification_prefs (user_id, notify_nova_poptavka) VALUES (${u.vypnuto}, FALSE)`;
    await zaloz('jenObjednavky');
    await sql`INSERT INTO user_notification_prefs (user_id, notify_new_order) VALUES (${u.jenObjednavky}, FALSE)`;
    await zaloz('neaktivni', { aktivni: false });
    await zaloz('bezZarizeni', { zarizeni: false });
    await zaloz('autor');
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM users WHERE id = ANY(${Object.values(u)})`;
    await sql.end();
  });

  test('aktivní s právem, zapnutým typem a zařízením; autor ne', async () => {
    const ids = await prijemciPushe(sql, { pravo: 'ucetnictvi.poptavky', pref: 'nova_poptavka', krome: u.autor });
    const nasi = ids.filter(id => Object.values(u).includes(id)).sort((a, b) => a - b);
    assert.deepEqual(nasi, [u.smi, u.spravce, u.jenObjednavky].sort((a, b) => a - b));
    const bezAutora = await prijemciPushe(sql, { pravo: 'ucetnictvi.poptavky', pref: 'nova_poptavka' });
    assert.ok(bezAutora.includes(u.autor), 'bez krome dostane push i autor');
  });

  test('neznámý typ notifikace je chyba, ne tichý push všem', async () => {
    await assert.rejects(prijemciPushe(sql, { pravo: 'ucetnictvi.poptavky', pref: 'neco' }), /Neznámá preference/);
  });
});
