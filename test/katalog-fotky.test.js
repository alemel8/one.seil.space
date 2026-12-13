// Fotky katalogu (src/katalog-fotky.js, Obchod → Katalog a
// GET /api/eshop/katalog/fotky/:nazev). Bez serveru: zpracování (otočení
// podle EXIF, bez EXIF a GPS, sRGB, velikosti, jména podle obsahu),
// odmítnuté soubory, atrapa bez sharpu, zámek. Proti serveru: nahrání víc
// fotek, duplicita, strop 12 fotek, popisky a zveřejnění, náhled
// v administraci, API pro web (jen zveřejněné, svého e-shopu, 304),
// smazání fotky i produktu se soubory (sdílený soubor zůstane), kontroly.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/katalog-fotky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile, utimes, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';
import sharp from 'sharp';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import {
  zpracujFotku, podZamkemFotek, kontrolaSouboruKatalogu, uklidSirotku, FOTKY_DIR, MASTER_DIR, MAX_FOTEK_PRODUKTU,
} from '../src/katalog-fotky.js';
import { VZOR_SOUBORU_FOTKY } from '../src/katalog.js';

const K = '/obchod/katalog';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** JPEG z jedné barvy; `exif` přidá autora, GPS a orientaci jako z mobilu. */
async function obrazek(sirka, vyska, { barva = { r: 120, g: 80, b: 40 }, exif = false, format = 'jpeg' } = {}) {
  let s = sharp({ create: { width: sirka, height: vyska, channels: 3, background: barva } });
  if (exif) {
    s = s.withMetadata({ orientation: 6 })
      .withExifMerge({ IFD0: { Copyright: 'SEIL test' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '50/1 5/1 0/1' } });
  }
  return format === 'png' ? s.png().toBuffer() : s.jpeg().toBuffer();
}

/** PNG, který v hlavičce tvrdí rozměry `w`×`h` (dekompresní bomba bez dat). */
async function pngSRozmery(w, h) {
  const buf = Buffer.from(await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } }).png().toBuffer());
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  // CRC chunku IHDR (typ + data, 17 bajtů od offsetu 12)
  let c = ~0;
  for (const b of buf.subarray(12, 29)) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  buf.writeUInt32BE((~c) >>> 0, 29);
  return buf;
}

describe('zpracování fotky', () => {
  test('otočení podle EXIF, bez EXIF a GPS, sRGB, master 2400 a velikosti pro web', async () => {
    const vstup = await obrazek(3000, 2000, { exif: true });
    assert.ok((await sharp(vstup).metadata()).exif, 'vstup EXIF má');
    const z = await zpracujFotku(vstup);
    assert.equal(z.chyba, undefined);
    assert.equal(z.zdrojSha256, sha(vstup));
    assert.deepEqual([z.master.sirka, z.master.vyska], [1600, 2400], 'na výšku podle orientace, delší strana 2400');
    assert.equal(z.master.nazev, `${sha(z.master.buf).slice(0, 32)}.jpg`);
    const mm = await sharp(z.master.buf).metadata();
    assert.equal(mm.exif, undefined, 'master bez EXIF (ani GPS)');
    assert.equal(mm.orientation, undefined);
    assert.equal(mm.space, 'srgb');
    assert.deepEqual(z.soubory.map((s) => [s.typ, s.sirka]), [['image/webp', 400], ['image/webp', 800], ['image/webp', 1600], ['image/jpeg', 1200]]);
    for (const s of z.soubory) {
      assert.match(s.nazev, VZOR_SOUBORU_FOTKY);
      assert.equal(s.nazev.slice(0, 32), sha(s.buf).slice(0, 32), 'jméno podle obsahu');
      assert.equal(s.bajtu, s.buf.length);
      const m = await sharp(s.buf).metadata();
      assert.equal(m.exif, undefined, `${s.nazev} bez EXIF`);
      assert.equal(m.width, s.sirka);
      assert.equal(s.vyska, Math.round(s.sirka * 1.5));
    }
    const znovu = await zpracujFotku(vstup);
    assert.deepEqual(znovu.soubory.map((s) => s.nazev), z.soubory.map((s) => s.nazev), 'stejný vstup = stejná jména');
  });

  test('menší fotka se nezvětšuje a stejná šířka i typ vznikne jen jednou', async () => {
    const z = await zpracujFotku(await obrazek(900, 1200, { format: 'png' }));
    assert.deepEqual([z.master.sirka, z.master.vyska], [900, 1200]);
    assert.deepEqual(z.soubory.map((s) => [s.typ, s.sirka]), [['image/webp', 400], ['image/webp', 800], ['image/webp', 900], ['image/jpeg', 900]]);
  });

  test('odmítnuté soubory: PDF, HTML, malá, přes 40 Mpx, poškozená, prázdná; bez sharpu nic', async () => {
    assert.deepEqual(await zpracujFotku(Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n')), { chyba: 'typ' });
    assert.deepEqual(await zpracujFotku(Buffer.from('<!doctype html><html><body>x</body></html>')), { chyba: 'typ' });
    assert.deepEqual(await zpracujFotku(await obrazek(1200, 700)), { chyba: 'mala' });
    assert.deepEqual(await zpracujFotku(await pngSRozmery(9000, 9000)), { chyba: 'velka' });
    const useknuta = (await obrazek(1200, 900)).subarray(0, 400);
    assert.deepEqual(await zpracujFotku(useknuta), { chyba: 'poskozena' });
    assert.deepEqual(await zpracujFotku(Buffer.alloc(0)), { chyba: 'soubor' });
    assert.deepEqual(await zpracujFotku(await obrazek(1200, 900), { sharp: null }), { chyba: 'sharp-chybi' });
  });

  test('zámek: práce s fotkami běží po jedné a chyba frontu nezastaví', async () => {
    const poradi = [];
    const prace = (n, ms, chyba = false) => podZamkemFotek(async () => {
      poradi.push(`start ${n}`);
      await new Promise((r) => setTimeout(r, ms));
      poradi.push(`konec ${n}`);
      if (chyba) throw new Error('x');
      return n;
    });
    const vysledky = await Promise.allSettled([prace(1, 30), prace(2, 5, true), prace(3, 1)]);
    assert.deepEqual(poradi, ['start 1', 'konec 1', 'start 2', 'konec 2', 'start 3', 'konec 3']);
    assert.deepEqual(vysledky.map((v) => v.status), ['fulfilled', 'rejected', 'fulfilled']);
  });
});

describe('fotky katalogu proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [] };
  const u = {};
  const f = {};
  let sql;

  const misto = (res) => res.headers.get('location');
  /** Karta produktu podle veřejného ID (migrace 081) s dotazem, jak ji vrací přesměrování. */
  const karta = async (id, dotaz = '') => `${K}/${(await sql`SELECT public_id FROM katalog_produkty WHERE id = ${id}`)[0].public_id}${dotaz}`;
  const fotkyProduktu = (id) => sql`SELECT id, popisek, druh, poradi, master FROM katalog_fotky WHERE produkt_id = ${id} ORDER BY poradi, id`;
  const souboryFotky = async (id) => (await sql`SELECT nazev, sirka, typ FROM katalog_fotky_soubory WHERE fotka_id = ${id} ORDER BY typ, sirka`);
  const verze = async () => Number((await sql`SELECT verze FROM shop_katalog WHERE shop_id = ${f.shop}`)[0].verze);

  async function uzivatel(klic, { admin = false, povolit = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`kf-${klic}-${r}@example.invalid`}, 'x', 'Kf', ${`${klic} ${r}`}, ${admin}, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, cookie, req: pozadavky(cookie) };
  }

  /** Nahraje soubory jako formulář s `multiple`. */
  async function nahraj(produktId, soubory, kdo = u.A) {
    const fd = new FormData();
    soubory.forEach((buf, i) => fd.append('fotky', new Blob([buf]), `fotka-${i}.jpg`));
    return fetch(`${BASE}${K}/${produktId}/fotky`, { method: 'POST', body: fd, headers: { cookie: kdo.cookie }, redirect: 'manual' });
  }

  async function api(cesta, klic, headers = {}) {
    return fetch(BASE + cesta, { headers: { authorization: `Bearer ${klic}`, ...headers } });
  }

  async function eshopSKlicem(nazev) {
    const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`${nazev}-${r}`}, ${`${nazev} ${r}`}, 'https://example.invalid', TRUE) RETURNING id`;
    uklid.shops.push(s.id);
    const klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label) VALUES (${s.id}, ${sha(klic)}, 'test')`;
    await sql`INSERT INTO shop_katalog (shop_id) VALUES (${s.id})`;
    return { id: s.id, klic };
  }

  async function produkt(shopId, sku, sloupce = {}) {
    const [p] = await sql`
      INSERT INTO katalog_produkty ${sql({ shop_id: shopId, sku, slug: sku.toLowerCase(), nazev: sku, cena: 9990, ...sloupce })} RETURNING id`;
    return p.id;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    u.A = await uzivatel('A', { admin: true, povolit: ['obchod.katalog'] });
    u.B = await uzivatel('B', { admin: true });
    const osa = await eshopSKlicem('kf-osa');
    const jiny = await eshopSKlicem('kf-jiny');
    f.shop = osa.id; f.klic = osa.klic; f.shop2 = jiny.id; f.klic2 = jiny.klic;
    f.aka = await produkt(f.shop, `KF-AKA`);
    f.shiro = await produkt(f.shop, `KF-SHIRO`);
    f.dalsi = await produkt(f.shop, `KF-DALSI`);
    f.obr1 = await obrazek(3000, 2000, { exif: true });
    f.obr2 = await obrazek(1600, 1200, { barva: { r: 20, g: 120, b: 200 } });
  });

  after(async () => {
    if (!sql) return;
    // Soubory testu: jména z DB, smažou se, když na ně neukazuje řádek jiného e-shopu.
    const jmena = await sql`
      SELECT f.master, s.nazev FROM katalog_fotky f
        JOIN katalog_produkty p ON p.id = f.produkt_id
        LEFT JOIN katalog_fotky_soubory s ON s.fotka_id = f.id
       WHERE p.shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    for (const j of jmena) {
      for (const [adresar, nazev] of [[MASTER_DIR, j.master], [FOTKY_DIR, j.nazev]]) {
        if (!nazev) continue;
        const jinde = adresar === MASTER_DIR
          ? await sql`SELECT 1 FROM katalog_fotky WHERE master = ${nazev} LIMIT 1`
          : await sql`SELECT 1 FROM katalog_fotky_soubory WHERE nazev = ${nazev} LIMIT 1`;
        if (!jinde.length) await unlink(path.join(adresar, nazev)).catch(() => {});
      }
    }
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('nahrání dvou fotek: řádky, soubory na disku, událost a verze', async () => {
    const v0 = await verze();
    const res = await nahraj(f.aka, [f.obr1, f.obr2]);
    assert.equal(res.status, 302);
    assert.equal(misto(res), await karta(f.aka, '?tab=fotky&saved=fotky&nahrano=2'));
    const fotky = await fotkyProduktu(f.aka);
    assert.equal(fotky.length, 2);
    assert.deepEqual(fotky.map((x) => x.poradi), [10, 20]);
    for (const x of fotky) {
      assert.ok(existsSync(path.join(MASTER_DIR, x.master)), 'master na disku');
      const soubory = await souboryFotky(x.id);
      assert.equal(soubory.length, 4);
      for (const s of soubory) assert.ok(existsSync(path.join(FOTKY_DIR, s.nazev)), `${s.nazev} na disku`);
    }
    f.fotka1 = fotky[0].id; f.fotka2 = fotky[1].id;
    f.soubory1 = (await souboryFotky(f.fotka1)).map((s) => s.nazev);
    assert.equal(await verze(), v0 + 2, 'každá fotka zvýší verzi');
    assert.equal((await sql`SELECT count(*)::int AS n FROM katalog_udalosti WHERE produkt_id = ${f.aka} AND druh = 'fotka'`)[0].n, 2);
    const [{ puvodni_nazev: puvodni }] = await sql`SELECT puvodni_nazev FROM katalog_fotky WHERE id = ${f.fotka1}`;
    assert.equal(puvodni, 'fotka-0.jpg');

    const html = await (await u.A.req.get(await karta(f.aka, '?tab=fotky&saved=fotky&nahrano=2'))).text();
    assert.ok(html.includes('Nahráno fotek: 2.'));
    assert.ok(html.includes(`src="/obchod/katalog/fotky/${(await souboryFotky(f.fotka1)).find((s) => s.sirka === 400).nazev}"`), 'náhled WebP 400');
    assert.ok(html.includes('bez popisku'));
  });

  test('odmítnuté nahrání: duplicita, PDF, nic vybraného, bez práva 403', async () => {
    assert.equal(misto(await nahraj(f.aka, [f.obr1])), await karta(f.aka, '?tab=fotky&error=duplicita&nahrano=0'));
    assert.equal(misto(await nahraj(f.aka, [Buffer.from('%PDF-1.4\n%%EOF\n')])), await karta(f.aka, '?tab=fotky&error=typ&nahrano=0'));
    assert.equal(misto(await nahraj(f.aka, [Buffer.alloc(0)])), await karta(f.aka, '?tab=fotky&error=soubor'));
    assert.equal((await nahraj(f.aka, [f.obr2], u.B)).status, 403);
    assert.equal((await fotkyProduktu(f.aka)).length, 2);
    // Víc souborů v jednom požadavku, než smí produkt mít: zbytek se neuloží, server běží dál.
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
    const res = await nahraj(f.dalsi, Array.from({ length: MAX_FOTEK_PRODUKTU + 1 }, () => pdf));
    assert.equal(res.status, 302);
    assert.match(misto(res), /error=typ&nahrano=0/);
  });

  test('strop 12 fotek na produkt', async () => {
    const obrazky = [];
    for (let i = 0; i < 11; i++) obrazky.push(await obrazek(800, 800, { barva: { r: 10 * i, g: 200 - 10 * i, b: 90 } }));
    const res = await nahraj(f.aka, obrazky);
    assert.equal(misto(res), await karta(f.aka, '?tab=fotky&error=fotek&nahrano=10'));
    assert.equal((await fotkyProduktu(f.aka)).length, MAX_FOTEK_PRODUKTU);
    // Fotky navíc smazat, ať zbytek testu pracuje se dvěma.
    for (const x of (await fotkyProduktu(f.aka)).slice(2)) {
      assert.equal(misto(await u.A.req.post(`${K}/${f.aka}/fotky/${x.id}/smazat`)), await karta(f.aka, '?tab=fotky&saved=fotkaSmazana'));
    }
    assert.equal((await fotkyProduktu(f.aka)).length, 2);
  });

  test('popisky, druh a pořadí se uloží s kartou; pak jde produkt zveřejnit', async () => {
    const p = (await sql`SELECT * FROM katalog_produkty WHERE id = ${f.aka}`)[0];
    const res = await u.A.req.post(`${K}/${f.aka}`, {
      nazev: p.nazev, cena: String(p.cena), poradi: '0', kolekce: '', sku: p.sku, slug: p.slug,
      [`fotka_${f.fotka1}_popisek`]: 'Sada Aka na prkénku', [`fotka_${f.fotka1}_druh`]: 'sada', [`fotka_${f.fotka1}_poradi`]: '20',
      [`fotka_${f.fotka2}_popisek`]: 'Detail čepele', [`fotka_${f.fotka2}_druh`]: 'cepel', [`fotka_${f.fotka2}_poradi`]: '10',
    });
    assert.equal(misto(res), await karta(f.aka, '?saved=1'));
    const fotky = await fotkyProduktu(f.aka);
    assert.deepEqual(fotky.map((x) => [x.id, x.popisek, x.druh]), [[f.fotka2, 'Detail čepele', 'cepel'], [f.fotka1, 'Sada Aka na prkénku', 'sada']]);
    const [e] = await sql`SELECT text FROM katalog_udalosti WHERE produkt_id = ${f.aka} AND druh = 'uprava' ORDER BY id DESC LIMIT 1`;
    assert.match(e.text, /popisky fotek/);
    assert.equal(misto(await u.A.req.post(`${K}/${f.aka}`, {
      nazev: p.nazev, cena: String(p.cena), [`fotka_${f.fotka1}_popisek`]: 'x', [`fotka_${f.fotka1}_druh`]: 'neznamy',
    })), await karta(f.aka, '?error=fotka&upravit=1'));
    // Fotka jiného produktu se přes kartu Aky nezmění.
    await nahraj(f.shiro, [f.obr2]);
    const [shiroFotka] = await fotkyProduktu(f.shiro);
    await u.A.req.post(`${K}/${f.aka}`, { nazev: p.nazev, cena: String(p.cena), [`fotka_${shiroFotka.id}_popisek`]: 'cizí' });
    assert.equal((await fotkyProduktu(f.shiro))[0].popisek, '');

    assert.equal(misto(await u.A.req.post(`${K}/${f.aka}/zverejnit`)), await karta(f.aka, '?tab=zverejneni&saved=zverejnen'));
  });

  test('náhled v administraci: hlavičky, 304, neznámé jméno 404, bez práva 403', async () => {
    const nazev = f.soubory1.find((n) => n.endsWith('-400.webp'));
    const res = await u.A.req.get(`${K}/fotky/${nazev}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/webp');
    assert.equal(res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('etag'), `"${nazev}"`);
    const telo = Buffer.from(await res.arrayBuffer());
    assert.equal(sha(telo).slice(0, 32), nazev.slice(0, 32));
    const podminene = await fetch(`${BASE}${K}/fotky/${nazev}`, { headers: { cookie: u.A.cookie, 'if-none-match': `"${nazev}"` } });
    assert.equal(podminene.status, 304);
    assert.equal((await u.A.req.get(`${K}/fotky/${'0'.repeat(32)}-400.webp`)).status, 404);
    assert.equal((await u.A.req.get(`${K}/fotky/..%2F..%2Fpackage.json`)).status, 404);
    assert.equal((await u.B.req.get(`${K}/fotky/${nazev}`)).status, 403);
  });

  test('API pro web: jen zveřejněný produkt svého e-shopu se zapnutým katalogem', async () => {
    const nazev = f.soubory1.find((n) => n.endsWith('-1200.jpg'));
    const cesta = `/api/eshop/katalog/fotky/${nazev}`;
    assert.equal((await api(cesta, f.klic)).status, 404, 'katalog vypnutý');
    await sql`UPDATE shop_katalog SET aktivni = TRUE, aktivni_od = NOW() WHERE shop_id IN (${f.shop}, ${f.shop2})`;
    const res = await api(cesta, f.klic);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const telo = Buffer.from(await res.arrayBuffer());
    assert.equal(Number(res.headers.get('content-length')), telo.length);
    assert.equal(sha(telo).slice(0, 32), nazev.slice(0, 32));
    assert.equal((await api(cesta, f.klic, { 'if-none-match': `"${nazev}"` })).status, 304);
    assert.equal((await api(cesta, f.klic2)).status, 404, 'cizí e-shop');
    assert.equal((await fetch(BASE + cesta)).status, 401, 'bez klíče');
    assert.equal((await api('/api/eshop/katalog/fotky/neplatne.jpg', f.klic)).status, 404);
    // Koncept s vlastní fotkou: 404. Shiro má stejný soubor jako zveřejněná Aka, ten se vydá.
    await nahraj(f.dalsi, [await obrazek(1000, 800, { barva: { r: 5, g: 5, b: 250 } })]);
    const koncept = (await souboryFotky((await fotkyProduktu(f.dalsi))[0].id)).find((s) => s.typ === 'image/jpeg').nazev;
    assert.equal((await api(`/api/eshop/katalog/fotky/${koncept}`, f.klic)).status, 404, 'koncept');
    const shiro = (await souboryFotky((await fotkyProduktu(f.shiro))[0].id)).find((s) => s.typ === 'image/jpeg').nazev;
    assert.equal((await api(`/api/eshop/katalog/fotky/${shiro}`, f.klic)).status, 200, 'soubor sdílený se zveřejněnou Akou');

    // Katalog pro web nese jména souborů, ze kterých si web fotky stáhne.
    const katalog = await (await api('/api/eshop/katalog', f.klic)).json();
    const aka = katalog.produkty.find((x) => x.sku === 'KF-AKA');
    assert.deepEqual(aka.fotky.map((x) => x.popisek), ['Detail čepele', 'Sada Aka na prkénku']);
    assert.ok(aka.fotky[1].soubory.some((s) => s.nazev === nazev));
  });

  test('smazání fotky: soubor, který používá jiný produkt, zůstane; nepoužitý zmizí', async () => {
    // obr2 je u Aky (fotka2) i u Shiro: stejné soubory.
    const spolecne = (await souboryFotky(f.fotka2)).map((s) => s.nazev);
    const [shiroFotka] = await fotkyProduktu(f.shiro);
    assert.deepEqual((await souboryFotky(shiroFotka.id)).map((s) => s.nazev), spolecne, 'stejný obsah, stejná jména');
    const v0 = await verze();
    assert.equal(misto(await u.A.req.post(`${K}/${f.shiro}/fotky/${shiroFotka.id}/smazat`)), await karta(f.shiro, '?tab=fotky&saved=fotkaSmazana'));
    assert.equal(await verze(), v0 + 1);
    for (const n of spolecne) assert.ok(existsSync(path.join(FOTKY_DIR, n)), `${n} zůstal, používá ho Aka`);
    assert.equal(misto(await u.A.req.post(`${K}/${f.shiro}/fotky/${shiroFotka.id}/smazat`)), await karta(f.shiro, '?tab=fotky&error=smazaniFotky'));
    assert.equal(misto(await u.A.req.post(`${K}/${f.aka}/fotky/${shiroFotka.id}/smazat`)), await karta(f.aka, '?tab=fotky&error=smazaniFotky'), 'cizí fotka přes jiný produkt ne');

    // Koncept se dvěma fotkami smazat: jeho soubory zmizí, Aky zůstanou.
    const novy = await produkt(f.shop, 'KF-KONCEPT');
    const vlastni = await obrazek(1000, 1000, { barva: { r: 250, g: 10, b: 10 } });
    await nahraj(novy, [vlastni, f.obr2]);
    const jeho = (await souboryFotky((await fotkyProduktu(novy))[0].id)).map((s) => s.nazev);
    assert.equal(misto(await u.A.req.post(`${K}/${novy}/smazat`)), `${K}?eshop=kf-osa-${r}&saved=smazan`);
    for (const n of jeho) assert.ok(!existsSync(path.join(FOTKY_DIR, n)), `${n} smazaného konceptu zmizel`);
    for (const n of spolecne) assert.ok(existsSync(path.join(FOTKY_DIR, n)), `${n} Aky zůstal`);
  });

  test('kontrola po startu a úklid sirotků starších 24 h', async () => {
    const k = await kontrolaSouboruKatalogu(sql, null);
    assert.equal(k.chybi, 0, 'všechny soubory z DB jsou na disku');
    await mkdir(FOTKY_DIR, { recursive: true });
    const stary = `${crypto.randomBytes(16).toString('hex')}-400.webp`;
    const novy = `${crypto.randomBytes(16).toString('hex')}-400.webp`;
    await writeFile(path.join(FOTKY_DIR, stary), 'x');
    await writeFile(path.join(FOTKY_DIR, novy), 'x');
    const predDvemaDny = new Date(Date.now() - 48 * 3600_000);
    await utimes(path.join(FOTKY_DIR, stary), predDvemaDny, predDvemaDny);
    const pouzity = f.soubory1[0];
    await utimes(path.join(FOTKY_DIR, pouzity), predDvemaDny, predDvemaDny);
    await uklidSirotku(sql, null);
    assert.ok(!existsSync(path.join(FOTKY_DIR, stary)), 'starý sirotek zmizel');
    assert.ok(existsSync(path.join(FOTKY_DIR, novy)), 'čerstvý zůstal (může vznikat)');
    assert.ok(existsSync(path.join(FOTKY_DIR, pouzity)), 'použitý zůstal, i když je starý');
    await unlink(path.join(FOTKY_DIR, novy));
  });
});
