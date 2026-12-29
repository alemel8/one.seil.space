// Práce pletařek a jejich fotky (src/pletarky-reference.js,
// src/pletarky-fotky.js, migrace 107 a 108). API nad nimi hlídá
// test/pletarky-api.test.js.
//
// Bez databáze:
//   • druhy prací, kontrola údajů, rok podle pražského času;
//   • převod fotky: poloha pryč u JPEG, PNG i WebP, otočení, bílé pozadí,
//     meze, chybějící sharp; náhled; obojí po jednom ve společné frontě;
//   • ID cizího tvaru skončí dřív, než se databáze na něco zeptá.
// Nad lokální databází:
//   • založení, úprava, smazání a kdo smí co;
//   • opakované odeslání, i když je plno, po přepnutí na Nespolupracuje
//     a s jiným textem; pořadí kontrol u práce i u fotky;
//   • vazba na upletenou zakázku a co o ní řekne detail zakázky;
//   • uložení fotky; odmítnutá nenechá nic v databázi ani na disku, zapsaná
//     nepřijde o soubor, ani když při potvrzení spadne spojení;
//   • čtení pro kartu pletařky a pro kartu poptávky;
//   • smazání profilu v obou větvích i se soubory;
//   • souběhy na skutečných zámcích: dvě založení, dvě nahrání, smazání
//     profilu s nahráním a se smazáním práce v obou pořadích, smazání
//     poptávky při založení, změny během převodu fotky.
//
// Poptávky jsou „přijaté“ před 30 dny, plánovač serveru je nevezme. Jen
// smyšlené údaje na doméně pletarky-test.cz, po sobě uklidí řádky i soubory.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-reference.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import sharp from 'sharp';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import {
  DRUHY_PRACE, popisDruhuPrace, normalizujPraci, praceProApi, fotkaPraceProApi, praceProObsluhu, ukazkyPletarek,
  zalozPraci, upravitPraci, smazatPraci, pridatFotku, smazatFotkuPrace,
} from '../src/pletarky-reference.js';
import { prevedFotku, nahledFotky } from '../src/pletarky-fotky.js';
import { podZamkemFotek } from '../src/katalog-fotky.js';
import {
  DOVEDNOSTI, registrujUcetEshopu, zalozPletarku, pletarkaProEshop, nastavStav, smazatPletarku, pridejUkazku,
} from '../src/pletarky.js';
import { zakazkyProApi, zakazkaDetailProApi } from '../src/pletarky-zakazky.js';
import { zalozPoptavku } from '../src/poptavky.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';
import { closeAll } from '../src/db.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const otisk = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const pauza = (ms) => new Promise((res) => setTimeout(res, ms));

/** Jednobarevný obrázek. */
const plocha = (width, height, background = '#aa3322') => sharp({ create: { width, height, channels: 3, background } });
/** Fotka s náhodnými body: každá je jiná i po převodu, soubor jde na disku poznat podle obsahu. */
const fotka = (format = 'jpeg') => sharp(crypto.randomBytes(48 * 32 * 3), { raw: { width: 48, height: 32, channels: 3 } })
  .toFormat(format).toBuffer();
/** Barva bodu [r, g, b]. */
const bod = async (buf, left, top) => [...await sharp(buf).extract({ left, top, width: 1, height: 1 }).raw().toBuffer()];

/** Kolik souborů v data/media má přesně tenhle obsah (jiné testy přidávají jiné). */
function souboru(obsah) {
  if (!existsSync(MEDIA_DIR)) return 0;
  return readdirSync(MEDIA_DIR).filter((jmeno) => {
    try {
      const cesta = path.join(MEDIA_DIR, jmeno);
      return statSync(cesta).size === obsah.length && readFileSync(cesta).equals(obsah);
    } catch {
      return false;
    }
  }).length;
}
/** Kolikrát je na disku tahle fotka tak, jak se ukládá (převedená). */
const ulozena = async (vstup) => souboru((await prevedFotku(vstup)).buf);

/** sharp, který před dokončením obrázku udělá ještě něco jiného. */
const sharpS = (pred) => (vstup, volby) => {
  const s = sharp(vstup, volby);
  const dokonci = s.toBuffer.bind(s);
  s.toBuffer = async () => { await pred(); return dokonci(); };
  return s;
};

// ── Bez databáze ───────────────────────────────────────────────

describe('údaje práce', () => {
  const plna = Object.freeze({ nazev: 'Dětský svetr', druh: 'detske', rok: 2024, popis: 'Merino.' });
  const chyby = (over, volby) => normalizujPraci({ ...plna, ...over }, volby).chyby;

  test('druhy prací jsou dovednosti pletařky a „něco jiného“, popisky v jednotném čísle', () => {
    assert.deepEqual(DRUHY_PRACE.map(([kod]) => kod), [...DOVEDNOSTI.map(([kod]) => kod), 'jine']);
    assert.deepEqual(DRUHY_PRACE.map(([, popisek]) => popisek), [
      'Svetr', 'Svetr na zip nebo cardigan', 'Čepice', 'Ponožky', 'Šála nebo nákrčník', 'Amigurumi', 'Dětské oblečení', 'Něco jiného',
    ]);
    assert.equal(popisDruhuPrace('jine'), 'Něco jiného');
  });

  test('název na jednom řádku do 120 znaků, popis na víc řádků do 1 000, druh z číselníku; nic nesmí chybět', () => {
    assert.deepEqual(normalizujPraci({ ...plna, nazev: ' Dětský\n svetr ', popis: ' Merino.\r\nKruhové sedlo. ', navic: 1 }),
      { data: { ...plna, popis: 'Merino.\nKruhové sedlo.' }, chyby: {} });
    assert.deepEqual(normalizujPraci({ ...plna, popis: '', rok: null }), { data: { ...plna, popis: '', rok: null }, chyby: {} });

    assert.deepEqual(chyby({ nazev: 'x'.repeat(120), popis: 'x'.repeat(1000) }), {});
    assert.deepEqual(chyby({ nazev: 'x'.repeat(121), popis: 'x'.repeat(1001) }), { nazev: 'dlouhe', popis: 'dlouhe' });
    assert.deepEqual(chyby({ nazev: ' \n ' }), { nazev: 'povinne' });
    for (const [druh] of DRUHY_PRACE) assert.deepEqual(chyby({ druh }), {}, druh);
    for (const druh of ['', 'plavky', 'DETSKE', null, undefined, 1, ['detske']]) assert.deepEqual(chyby({ druh }), { druh: 'neplatne' }, String(druh));
    for (const vadny of [null, undefined, {}, ['a'], true]) {
      assert.deepEqual(chyby({ nazev: vadny, popis: vadny }), { nazev: 'neplatne', popis: 'neplatne' }, JSON.stringify(vadny));
    }
    const vsechna = { nazev: 'neplatne', druh: 'neplatne', rok: 'neplatne', popis: 'neplatne' };
    for (const telo of [{}, null, undefined, 'práce', [plna]]) assert.deepEqual(normalizujPraci(telo).chyby, vsechna, JSON.stringify(telo));
  });

  test('rok je celé číslo od 1950 do letoška podle pražského času, nebo nevyplněný', () => {
    const silvestr = { now: new Date('2026-12-31T22:59:59Z') };
    const novyRok = { now: new Date('2026-12-31T23:00:00Z') };
    for (const rok of [null, 1950, 2026]) assert.deepEqual(chyby({ rok }, silvestr), {}, String(rok));
    for (const rok of [1949, 2027, undefined, '2020', '', 2020.5, NaN, true, [2020]]) {
      assert.deepEqual(chyby({ rok }, silvestr), { rok: 'neplatne' }, String(rok));
    }
    assert.deepEqual(chyby({ rok: 2027 }, novyRok), {}, 'v Praze už je nový rok');
    assert.equal(normalizujPraci({ ...plna, rok: 2026 }, silvestr).data.rok, 2026);
  });

  test('ID práce a fotky jiného tvaru se neptá databáze', async () => {
    const sql = Object.assign(() => { throw new Error('dotaz do databáze'); }, { begin: () => { throw new Error('transakce'); } });
    const p = { id: 'x', stav: 'spolupracuje', email_overen_at: new Date() };
    const id = 'a'.repeat(32);
    for (const jine of ['', '1', 'A'.repeat(32), 'g'.repeat(32), `${id}0`, `${id}\n`, `${id.slice(1)}\0`, null, undefined, 5, [id]]) {
      const popis = JSON.stringify(jine);
      const prace = { chyba: 'reference-nenalezena' };
      const priloha = { chyba: 'priloha-nenalezena' };
      assert.deepEqual(await fotkaPraceProApi(sql, p, jine, id), prace, popis);
      assert.deepEqual(await upravitPraci(sql, p, jine, plna), prace, popis);
      assert.deepEqual(await smazatPraci(sql, p.id, jine), prace, popis);
      assert.deepEqual(await pridatFotku(sql, p, jine, {}), prace, popis);
      assert.deepEqual(await smazatFotkuPrace(sql, p, jine, id), prace, popis);
      assert.deepEqual(await fotkaPraceProApi(sql, p, id, jine), priloha, popis);
      assert.deepEqual(await smazatFotkuPrace(sql, p, id, jine), priloha, popis);
    }
  });

  test('každý kód chyby má v API stav i text', () => {
    const zdroj = (soubor) => readFileSync(new URL(`../src/${soubor}`, import.meta.url), 'utf8');
    const kody = new Set([...`${zdroj('pletarky-reference.js')}${zdroj('pletarky-fotky.js')}`.matchAll(/chyba: '([a-z-]+)'/g)].map((m) => m[1]));
    assert.ok(kody.delete('neplatna-data'), 'vadná data skládá routa sama');
    assert.deepEqual([...kody].sort(), [
      'fotky-plno', 'obrazek-nejde', 'obrazky-nedostupne', 'pletarka-nenalezena', 'prilis-velke', 'priloha-nenalezena',
      'reference-nenalezena', 'reference-plno', 'reference-zamcene', 'zakazka-ma-referenci', 'zakazka-nenalezena',
    ]);
    const blok = (nazev) => zdroj('routes/eshop-api.js').match(new RegExp(`const ${nazev} = Object\\.freeze\\(\\{([\\s\\S]*?)\\n\\}\\);`))[1];
    const [texty, stavy] = [blok('CHYBY_PLETAREK'), blok('STAVY_PRACI')];
    for (const kod of kody) {
      assert.ok(texty.includes(`'${kod}':`), `text k ${kod}`);
      assert.ok(stavy.includes(`'${kod}':`), `stav k ${kod}`);
    }
    // Chybějící knihovnu na běžícím serveru vyzkoušet nejde.
    assert.match(stavy, /'obrazky-nedostupne': 503/);
  });
});

describe('převod fotky', () => {
  const ZNACKA = 'POLOHA-49-195';
  /** Fotka jako z telefonu: poloha a výrobce v EXIF i XMP. */
  const zTelefonu = (format) => plocha(60, 40)
    .withExif({
      IFD0: { Make: `Telefon ${ZNACKA}` },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '49/1 11/1 42/1', GPSLongitudeRef: 'E', GPSLongitude: '16/1 36/1 30/1', GPSMapDatum: ZNACKA },
    })
    .withXmp('<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF '
      + 'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" '
      + `exif:GPSLatitude="${ZNACKA}"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`)
    .toFormat(format).toBuffer();

  test('poloha a údaje o telefonu zmizí u JPEG, PNG i WebP, výsledek je vždycky JPEG', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'prace-'));
    try {
      for (const format of ['jpeg', 'png', 'webp']) {
        const vstup = await zTelefonu(format);
        const pred = await sharp(vstup).metadata();
        assert.deepEqual([pred.format, Boolean(pred.exif), Boolean(pred.xmp), pred.exif.includes(ZNACKA)], [format, true, true, true], `${format} má polohu`);

        const { buf } = await prevedFotku(vstup);
        const po = await sharp(buf).metadata();
        assert.deepEqual([po.format, po.width, po.height, po.exif, po.xmp, po.iptc, po.icc, po.comments],
          ['jpeg', 60, 40, undefined, undefined, undefined, undefined, undefined], format);
        for (const stopa of [ZNACKA, 'Exif', 'Telefon', 'xmpmeta']) assert.ok(!buf.includes(stopa), `${format}: ve výsledku je ${stopa}`);

        // Náhled se dělá i ze souboru, který převodem neprošel (dřívější ukázka práce).
        await writeFile(path.join(dir, format), vstup);
        const nahled = await nahledFotky(path.join(dir, format), 30);
        assert.ok(!nahled.includes(ZNACKA) && !(await sharp(nahled).metadata()).exif, `${format}: náhled bez polohy`);
      }
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test('otočí se podle EXIF, průhledné je bílé, delší strana nejvýš 2 400 px a malá fotka se nezvětší', async () => {
    // Levá půlka červená, pravá modrá; EXIF říká otočit o 90° doprava, levá strana je tedy nahoře.
    const nalezato = await plocha(200, 100, '#ff0000')
      .composite([{ input: await plocha(100, 100, '#0000ff').png().toBuffer(), left: 100, top: 0 }])
      .withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const { buf: otocena } = await prevedFotku(nalezato);
    const m = await sharp(otocena).metadata();
    assert.deepEqual([m.width, m.height, m.orientation], [100, 200, undefined]);
    const [nahore, dole] = [await bod(otocena, 50, 40), await bod(otocena, 50, 160)];
    assert.ok(nahore[0] > 200 && nahore[2] < 60, `nahoře červená: ${nahore}`);
    assert.ok(dole[2] > 200 && dole[0] < 60, `dole modrá: ${dole}`);

    const pruhledna = await sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const barva = await bod((await prevedFotku(pruhledna)).buf, 20, 20);
    assert.ok(barva.every((slozka) => slozka > 250), `průhledné místo je bílé: ${barva}`);

    for (const [sirka, vyska, cekano] of [[3000, 1500, [2400, 1200]], [1500, 3000, [1200, 2400]], [300, 200, [300, 200]]]) {
      const v = await sharp((await prevedFotku(await plocha(sirka, vyska).jpeg().toBuffer())).buf).metadata();
      assert.deepEqual([v.width, v.height], cekano, `${sirka} × ${vyska}`);
    }
  });

  test('přes 50 Mpx, uříznutá, bez obrázku ani bez sharpu z fotky nic nevznikne', async () => {
    // Jen kód: výpis rozdílu nad celým obrázkem by trval minuty.
    const kod = async (vstup, volby) => (await prevedFotku(vstup, volby)).chyba ?? 'prošla';
    assert.equal(await kod(await plocha(10000, 5000).jpeg().toBuffer()), 'prošla', 'přesně 50 Mpx');
    assert.equal(await kod(await plocha(10000, 5001).jpeg().toBuffer()), 'obrazek-nejde');

    const cela = await fotka();
    assert.equal(await kod(cela.subarray(0, Math.round(cela.length / 2))), 'obrazek-nejde', 'uříznutá');
    for (const vadna of [Buffer.alloc(0), PDF, Buffer.concat([cela.subarray(0, 3), crypto.randomBytes(500)])]) {
      assert.equal(await kod(vadna), 'obrazek-nejde');
    }
    assert.deepEqual(await prevedFotku(cela, { sharp: null }), { chyba: 'obrazky-nedostupne' });

    // Čas a rozměry hlídá knihovna, tady jen že je dostala.
    const meze = [];
    const knihovna = (vstup, volby) => {
      const s = sharp(vstup, volby);
      const { timeout } = s;
      s.timeout = (cas) => { meze.push(volby, cas); return timeout.call(s, cas); };
      return s;
    };
    assert.ok((await prevedFotku(cela, { sharp: knihovna })).buf);
    assert.deepEqual(meze, [{ failOn: 'error', limitInputPixels: 50_000_000 }, { seconds: 15 }]);
    assert.equal(await kod(cela, { sharp: sharpS(async () => { throw new Error('timeout: 53% complete'); }) }), 'obrazek-nejde', 'převod, který nestihl doběhnout');
  });

  test('náhled nepřesáhne danou delší stranu; co nejde, je null', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'prace-'));
    try {
      const soubor = path.join(dir, 'fotka.jpg');
      await writeFile(soubor, await plocha(600, 900).jpeg().toBuffer());
      for (const [hrana, cekano] of [[300, [200, 300]], [720, [480, 720]], [2000, [600, 900]]]) {
        const m = await sharp(await nahledFotky(soubor, hrana)).metadata();
        assert.deepEqual([m.format, m.width, m.height], ['jpeg', ...cekano], String(hrana));
      }
      await writeFile(path.join(dir, 'pdf.jpg'), PDF);
      assert.equal(await nahledFotky(path.join(dir, 'pdf.jpg'), 300), null);
      assert.equal(await nahledFotky(path.join(dir, 'neni.jpg'), 300), null);
      assert.equal(await nahledFotky(soubor, 300, { sharp: null }), null);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test('převod i náhled čekají ve frontě fotek katalogu a běží po jednom, chyba frontu nezastaví', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'prace-'));
    try {
      const vstup = await fotka();
      const soubor = path.join(dir, 'fotka.jpg');
      await writeFile(soubor, vstup);
      let zacalo = 0; let bezi = 0; let nejvic = 0;
      const knihovna = sharpS(async () => {
        zacalo += 1; bezi += 1; nejvic = Math.max(nejvic, bezi);
        await pauza(15);
        bezi -= 1;
      });
      let pust;
      const katalog = podZamkemFotek(() => new Promise((res) => { pust = res; }));
      const prace = [
        prevedFotku(vstup, { sharp: knihovna }), prevedFotku(PDF, { sharp: knihovna }),
        nahledFotky(soubor, 40, { sharp: knihovna }), prevedFotku(vstup, { sharp: knihovna }),
      ];
      await pauza(40);
      const zacaloPodZamkem = zacalo;
      pust();
      await katalog;
      const [prvni, vadna, nahled, druha] = await Promise.all(prace);
      assert.equal(zacaloPodZamkem, 0, 'dokud se zpracovává fotka katalogu, nic jiného nezačne');
      assert.ok(prvni.buf && nahled && druha.buf);
      assert.deepEqual([vadna, zacalo, nejvic], [{ chyba: 'obrazek-nejde' }, 4, 1]);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

// ── Nad databází ───────────────────────────────────────────────

describe('práce pletařek nad databází', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const emaily = [];
  const uzivatele = [];
  let sql;
  let shop;

  // 30 dní zpátky v 9:00 UTC: plánovač serveru tyhle poptávky nevezme.
  const T0 = (() => {
    const d = new Date(Date.now() - 30 * 86_400_000);
    d.setUTCHours(9, 0, 0, 0);
    return d;
  })();

  /** Profil, jak ho API najde k účtu; výchozí spolupracuje a má potvrzenou adresu. */
  async function pletarka(klic, volby = {}) {
    const email = `prace-${klic}-${r}@pletarky-test.cz`;
    emaily.push(email);
    const { contactId } = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, shop, { email, jmeno: 'Testovací', prijmeni: `Pletařka ${klic}`, telefon: '+420 608 000 111' });
      await zalozPletarku(tx, {
        contactId: ucet.contactId, shopId: shop.id, zdroj: 'obsluha', stav: 'spolupracuje', emailOverenAt: new Date(),
        profil: { dovednosti: ['svetry'], kapacita: '1', region: 'Vysočina' }, ...volby,
      });
      return ucet;
    });
    return pletarkaProEshop(sql, shop.id, contactId);
  }
  /** Týž profil, jak vypadá teď (další požadavek z účtu). */
  const znovu = (p) => pletarkaProEshop(sql, shop.id, p.contact_id);
  async function vyrad(p) {
    await nastavStav(sql, p.id, 'nespolupracuje');
    return znovu(p);
  }

  let poradi = 0;
  const noveId = () => `odeslani-${r}-${poradi++}`;
  const udaje = (over = {}) => ({ nazev: 'Svetr s kapucí', druh: 'svetry', rok: 2025, popis: 'Merino.\nNejtěžší byla kapuce.', ...over });
  const nova = (over = {}) => ({ externiId: noveId(), ...udaje(), ...over });
  const telo = (buf) => ({ obsahBase64: buf.toString('base64') });

  /** Uložená práce, jak ji vrátilo založení. */
  async function prace(p, over = {}) {
    const v = await zalozPraci(sql, p, nova(over));
    assert.deepEqual([v.ok, v.nova], [true, true], JSON.stringify(v));
    return v.prace;
  }
  async function nahraj(p, ref, vstup, volby = {}) {
    const v = await pridatFotku(sql, p, ref, telo(vstup), volby);
    assert.deepEqual([v.ok, v.nova], [true, true], JSON.stringify(v));
    return v.prace;
  }
  /** Práce s `n` fotkami: { prace, vstupy } (vstupy = nahrané soubory v pořadí). */
  async function sFotkami(p, n, over = {}) {
    let ulozenaPrace = await prace(p, over);
    const vstupy = [];
    for (let i = 0; i < n; i++) {
      vstupy.push(await fotka());
      ulozenaPrace = await nahraj(p, ulozenaPrace.id, vstupy[i]);
    }
    return { prace: ulozenaPrace, vstupy };
  }
  /** Doplní práce bez fotek rovnou do tabulky. */
  const napln = (p, n) => sql`
    INSERT INTO pletarky_reference (pletarka_id, externi_id, nazev, druh)
    SELECT ${p.id}, 'napln-' || i, 'Práce ' || i, 'jine' FROM generate_series(1, ${n}::int) i`;
  /** Fotka zapsaná jen do tabulky, bez souboru. Vrací její veřejné ID. */
  async function radekFotky(p, ref, { sha = otisk(crypto.randomBytes(8)) } = {}) {
    const [f] = await sql`
      INSERT INTO attachments (path, original_name, mime, size, sha256, category, sort_order, pletarka_id, pletarka_reference_id)
      SELECT ${`pletarka-neni-${crypto.randomBytes(8).toString('hex')}.jpg`}, 'fotka.jpg', 'image/jpeg', 1, ${sha}, 'reference',
             COALESCE((SELECT MAX(sort_order) + 1 FROM attachments WHERE pletarka_reference_id = r.id), 0), ${p.id}, r.id
        FROM pletarky_reference r WHERE r.public_id = ${ref}
      RETURNING public_id`;
    return f.public_id;
  }

  const praceDb = async (ref) => (await sql`SELECT * FROM pletarky_reference WHERE public_id = ${ref}`)[0];
  const fotkyDb = (ref) => sql`
    SELECT a.* FROM attachments a JOIN pletarky_reference w ON w.id = a.pletarka_reference_id
     WHERE w.public_id = ${ref} ORDER BY a.sort_order, a.id`;
  const pocetPraci = async (p) => (await sql`SELECT COUNT(*)::int AS n FROM pletarky_reference WHERE pletarka_id = ${p.id}`)[0].n;
  const pocetPriloh = async (p) => (await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE pletarka_id = ${p.id}`)[0].n;

  /** Zakázka pletařky přímo v tabulkách: stav poptávky a oslovení. Vrací { id oslovení, poptavka }. */
  async function zakazka(p, { stav = 'vybrana', poptavka = 'poslat_zakaznikovi' } = {}) {
    const q = await zalozPoptavku(sql, {
      shopId: shop.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: T0, predlohaPletarkam: false,
      typ: 'Upletení', nazev: 'Svetr', jmeno: 'Zákaznice Testovací', email: 'zakaznice@pletarky-test.cz', telefon: '', firma: '', ico: '',
      zprava: '', udaje: [{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' }], polozky: [],
    }, { prilohy: [] });
    await sql`UPDATE poptavky SET stav = ${poptavka} WHERE id = ${q.id}`;
    const nabidka = ['nabidla', 'vybrana'].includes(stav);
    const [o] = await sql`
      INSERT INTO poptavky_pletarky ${sql({
        poptavka_id: q.id, pletarka_id: p.id, stav, cena_prace: nabidka ? 1500 : null,
        termin: nabidka ? pridejDny(prazskeDatum(T0), 14) : null, odeslano_at: T0, odpoved_at: nabidka ? T0 : null,
      })} RETURNING id`;
    return { id: Number(o.id), poptavka: q.id };
  }
  const detail = async (p, id) => zakazkaDetailProApi(sql, await znovu(p), shop.id, id);

  // Čekají všechna daná spojení na nějaký zámek (vzor test/pletarky-rozeslani.test.js).
  const cekaji = async (pids) => {
    for (let i = 0; i < 100; i++) {
      const [x] = await sql`
        SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE pid IN ${sql(pids)} AND cardinality(pg_blocking_pids(pid)) > 0`;
      if (x.n === pids.length) return true;
      await pauza(50);
    }
    return false;
  };

  /**
   * Souběh: `zamknout` drží v transakci zámek, na kterém uvázne první práce,
   * další se postaví za ni; pak se transakce potvrdí. Vrací výsledky v pořadí.
   * Každá práce má vlastní spojení. Uváznutí (deadlock) by některou vyhodilo.
   */
  async function soubeh(zamknout, ukoly) {
    const drzitel = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    const spojeni = [];
    const behy = [];
    let pust;
    const drzeno = new Promise((res) => { pust = res; });
    let ohlas;
    const zamceno = new Promise((res) => { ohlas = res; });
    const transakce = drzitel.begin(async (tx) => {
      await zamknout(tx);
      ohlas(true);
      await drzeno;
    });
    transakce.catch(() => ohlas(false));
    try {
      assert.ok(await zamceno, 'zámek drží');
      for (const udelej of ukoly) {
        const s = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
        const [{ pid }] = await s`SELECT pg_backend_pid() AS pid`;
        spojeni.push({ s, pid });
        behy.push(udelej(s));
        assert.ok(await cekaji(spojeni.map((x) => x.pid)), `úkol ${spojeni.length} čeká na zámek`);
      }
      pust();
      await transakce;
      return await Promise.all(behy);
    } finally {
      pust();
      await transakce.catch(() => {});
      await Promise.allSettled(behy);
      for (const { s } of spojeni) await s.end({ timeout: 5 });
      await drzitel.end({ timeout: 5 });
    }
  }
  const zamekProfilu = (p) => (tx) => tx`SELECT id FROM pletarky WHERE id = ${p.id} FOR UPDATE`;
  const zamekFotky = (fid) => (tx) => tx`SELECT id FROM attachments WHERE public_id = ${fid} FOR UPDATE`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-prace-${r}`}, ${`Test Práce ${r}`}, 'https://www.pletarky-test.cz', TRUE, '', '')
      RETURNING *`;
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky) VALUES (${shop.id}, TRUE, FALSE)`;
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`
      SELECT a.path FROM attachments a JOIN pletarky p ON p.id = a.pletarka_id WHERE p.shop_id = ${shop?.id ?? 0}`;
    if (shop) await sql`DELETE FROM poptavky WHERE shop_id = ${shop.id}`;
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    if (shop) await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    if (uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    for (const { path: soubor } of soubory) await deleteAttachment(soubor).catch(() => {});
    await sql.end();
    await closeAll();
  });

  // ── Práce ────────────────────────────────────────────────────

  test('založení a čtení: přesná pole, od nejnovější, i bez fotky; jiná pletařka je nevidí', async () => {
    const a = await pletarka('cteni-a');
    const b = await pletarka('cteni-b');
    assert.deepEqual(await praceProApi(sql, a.id), []);

    const prvni = nova({ nazev: ' Čepice  s bambulí ', druh: 'cepice', rok: null, popis: '' });
    const v = await zalozPraci(sql, a, prvni);
    assert.match(v.prace.id, /^[0-9a-f]{32}$/);
    assert.deepEqual(v, { ok: true, nova: true, prace: { id: v.prace.id, nazev: 'Čepice s bambulí', druh: 'cepice', rok: null, popis: '', fotky: [] } });
    const { prace: druha } = await sFotkami(a, 2);
    assert.deepEqual(druha, { id: druha.id, ...udaje(), fotky: (await fotkyDb(druha.id)).map((f) => f.public_id) });
    assert.equal(druha.fotky.length, 2);
    assert.deepEqual(await praceProApi(sql, a.id), [druha, v.prace]);

    // Totéž ID odeslání u jiné pletařky je jiná práce.
    const jeji = await zalozPraci(sql, b, prvni);
    assert.deepEqual([jeji.nova, jeji.prace.id === v.prace.id], [true, false]);
    assert.deepEqual([(await praceProApi(sql, b.id)).length, await pocetPraci(a)], [1, 2]);
  });

  test('vadná data nic neuloží ani nepřepíšou', async () => {
    const p = await pletarka('vadna');
    const ulozena1 = await prace(p);
    for (const externiId of [undefined, null, '', 'kratke', 'má mezery a diakritiku', 12345678, 'x'.repeat(101)]) {
      assert.deepEqual(await zalozPraci(sql, p, nova({ externiId })), { chyba: 'neplatna-data', chyby: { externiId: 'neplatne' } }, String(externiId));
    }
    const vadne = udaje({ nazev: '', rok: 1900 });
    assert.deepEqual(await zalozPraci(sql, p, nova(vadne)), { chyba: 'neplatna-data', chyby: { nazev: 'povinne', rok: 'neplatne' } });
    assert.deepEqual(Object.keys((await zalozPraci(sql, p, null)).chyby).sort(), ['druh', 'externiId', 'nazev', 'popis', 'rok']);
    assert.deepEqual(await upravitPraci(sql, p, ulozena1.id, vadne), { chyba: 'neplatna-data', chyby: { nazev: 'povinne', rok: 'neplatne' } });
    const { popis, ...bezPopisu } = udaje({ nazev: 'Jiný název' });
    assert.deepEqual(await upravitPraci(sql, p, ulozena1.id, bezPopisu), { chyba: 'neplatna-data', chyby: { popis: 'neplatne' } }, 'chybějící popis nesmaže uložený');
    assert.deepEqual(await praceProApi(sql, p.id), [ulozena1]);
  });

  test('úprava přepíše údaje, fotky, zakázka a ID odeslání zůstanou', async () => {
    const p = await pletarka('uprava');
    const z = await zakazka(p);
    const { prace: puvodni } = await sFotkami(p, 1, { zakazka: z.id });
    const radek = await praceDb(puvodni.id);
    const zmena = udaje({ nazev: 'Svetr bez kapuce', druh: 'jine', rok: null, popis: '' });
    assert.deepEqual(await upravitPraci(sql, p, puvodni.id, { ...zmena, zakazka: null, externiId: 'jine-id-odeslani' }),
      { ok: true, prace: { ...puvodni, ...zmena } });
    const po = await praceDb(puvodni.id);
    assert.deepEqual([po.osloveni_id, po.externi_id, po.modified_at > radek.modified_at], [String(z.id), radek.externi_id, true]);
  });

  test('opakované odeslání práci nezdvojí: stejný text nic nemění, jiný ji přepíše a zakázku nechá', async () => {
    const p = await pletarka('opakovani');
    const z = await zakazka(p);
    const jina = await zakazka(p);
    // Polovina znaku navíc: databáze by ji nahradila a opakování by jinak vypadalo jako změna.
    const odeslana = nova({ nazev: 'Šála \ud83e', zakazka: z.id });
    const prvni = await zalozPraci(sql, p, odeslana);
    assert.equal(prvni.nova, true);
    const sFotkou = await nahraj(p, prvni.prace.id, await fotka());
    const radek = await praceDb(prvni.prace.id);
    assert.equal(Number(radek.osloveni_id), z.id);

    assert.deepEqual(await zalozPraci(sql, p, odeslana), { ok: true, nova: false, prace: sFotkou });
    assert.deepEqual((await praceDb(prvni.prace.id)).modified_at, radek.modified_at, 'stejný text nic nezapíše');

    for (const [pole, hodnota] of Object.entries({ nazev: 'Šála dlouhá', druh: 'saly', rok: 2024, popis: 'Opravený popis.' })) {
      odeslana[pole] = hodnota;
      const v = await zalozPraci(sql, p, { ...odeslana, zakazka: jina.id });
      const { externiId, zakazka: _, ...text } = odeslana;
      assert.deepEqual(v, { ok: true, nova: false, prace: { ...sFotkou, ...text } }, pole);
    }
    const po = await praceDb(prvni.prace.id);
    assert.deepEqual([Number(po.osloveni_id), po.modified_at > radek.modified_at, await pocetPraci(p)], [z.id, true, 1]);
  });

  test('přidávat a měnit smí jen spolupracující s potvrzenou adresou, číst a mazat každá s profilem', async () => {
    for (const [klic, omez] of [
      ['vyrazena', vyrad],
      ['nepotvrzena', async (p) => { await sql`UPDATE pletarky SET email_overen_at = NULL WHERE id = ${p.id}`; return znovu(p); }],
    ]) {
      const p = await omez(await pletarka(klic).then(async (x) => {
        await sFotkami(x, 2);
        return x;
      }));
      const [ulozena1] = await praceProApi(sql, p.id);
      const zamceno = { chyba: 'reference-zamcene' };
      const vstup = await fotka();
      assert.deepEqual(await zalozPraci(sql, p, nova()), zamceno, klic);
      assert.deepEqual(await upravitPraci(sql, p, ulozena1.id, udaje({ nazev: 'Jiný název' })), zamceno, klic);
      assert.deepEqual(await pridatFotku(sql, p, ulozena1.id, telo(vstup)), zamceno, klic);
      assert.equal(await ulozena(vstup), 0);

      assert.deepEqual(await praceProApi(sql, p.id), [ulozena1], klic);
      assert.ok((await fotkaPraceProApi(sql, p, ulozena1.id, ulozena1.fotky[0])).soubor, klic);
      assert.deepEqual(await smazatFotkuPrace(sql, p, ulozena1.id, ulozena1.fotky[0]),
        { ok: true, prace: { ...ulozena1, fotky: [ulozena1.fotky[1]] } }, klic);
      assert.deepEqual(await smazatPraci(sql, p.id, ulozena1.id), { ok: true, fotek: 1 }, klic);
      assert.deepEqual([await pocetPraci(p), await pocetPriloh(p)], [0, 0], klic);
    }
  });

  test('pořadí kontrol při založení: profil, opakování, přístup, zakázka, počet', async () => {
    const p = await pletarka('poradi');
    const [volna, obsazena] = [await zakazka(p), await zakazka(p)];
    const prvni = nova({ zakazka: obsazena.id });
    const ulozena1 = await prace(p, prvni);
    await napln(p, 18);
    await prace(p, { nazev: 'Dvacátá' });
    assert.equal(await pocetPraci(p), 20);
    const opakovani = { ok: true, nova: false, prace: ulozena1 };

    assert.deepEqual(await zalozPraci(sql, p, prvni), opakovani, 'opakování dřív než obsazená zakázka a plný počet');
    assert.deepEqual(await zalozPraci(sql, p, nova({ zakazka: 'abc' })), { chyba: 'zakazka-nenalezena' }, 'zakázka dřív než počet');
    assert.deepEqual(await zalozPraci(sql, p, nova({ zakazka: obsazena.id })), { chyba: 'zakazka-ma-referenci' }, 'zakázka dřív než počet');
    assert.deepEqual(await zalozPraci(sql, p, nova({ zakazka: volna.id })), { chyba: 'reference-plno' });
    assert.deepEqual(await zalozPraci(sql, p, nova()), { chyba: 'reference-plno' }, 'nejvýš 20 prací');
    assert.equal((await zalozPraci(sql, p, { ...prvni, popis: 'Doplněný popis.' })).prace.popis, 'Doplněný popis.', 'oprava textu projde i při plném počtu');
    assert.equal((await zalozPraci(sql, p, prvni)).prace.popis, ulozena1.popis);

    const vyrazena = await vyrad(p);
    assert.deepEqual(await zalozPraci(sql, vyrazena, prvni), opakovani, 'opakování dřív než přístup');
    assert.deepEqual(await zalozPraci(sql, vyrazena, { ...prvni, popis: 'Pozdě.' }), { chyba: 'reference-zamcene' }, 'jiný text je úprava');
    assert.deepEqual(await zalozPraci(sql, vyrazena, nova({ zakazka: 'abc' })), { chyba: 'reference-zamcene' }, 'přístup dřív než zakázka');
    assert.deepEqual(await zalozPraci(sql, vyrazena, nova()), { chyba: 'reference-zamcene' }, 'přístup dřív než počet');
    assert.deepEqual([await pocetPraci(p), (await praceDb(ulozena1.id)).popis], [20, ulozena1.popis]);

    // Záznam po zrušené registraci, ve kterém práce zůstaly (smazal ho starší kód).
    await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${p.id}`;
    assert.deepEqual(await zalozPraci(sql, vyrazena, prvni), { chyba: 'pletarka-nenalezena' }, 'profil dřív než opakování');
    assert.deepEqual(await upravitPraci(sql, vyrazena, ulozena1.id, udaje()), { chyba: 'pletarka-nenalezena' });
    assert.deepEqual(await smazatPraci(sql, p.id, ulozena1.id), { chyba: 'pletarka-nenalezena' });
    assert.equal(await pocetPraci(p), 20);
  });

  test('po smazání práce se místo uvolní; cizí ani smazaná práce nejde upravit ani smazat', async () => {
    const p = await pletarka('smazani');
    const jina = await pletarka('smazani-jina');
    await napln(p, 18);
    const { prace: sFotkami1, vstupy } = await sFotkami(p, 2);
    const { prace: zustane, vstupy: zustanou } = await sFotkami(p, 1);
    assert.deepEqual(await zalozPraci(sql, p, nova()), { chyba: 'reference-plno' });

    const cizi = { chyba: 'reference-nenalezena' };
    const vyrazena = await vyrad(jina);
    assert.deepEqual(await upravitPraci(sql, vyrazena, sFotkami1.id, {}), cizi, 'práce dřív než vadná data a přístup');
    assert.deepEqual(await smazatPraci(sql, jina.id, sFotkami1.id), cizi);
    assert.deepEqual([await pocetPraci(p), await ulozena(vstupy[0])], [20, 1]);

    assert.deepEqual(await smazatPraci(sql, p.id, sFotkami1.id), { ok: true, fotek: 2 });
    assert.deepEqual([await ulozena(vstupy[0]), await ulozena(vstupy[1]), await ulozena(zustanou[0])], [0, 0, 1]);
    assert.deepEqual([await pocetPraci(p), await pocetPriloh(p)], [19, 1]);
    assert.deepEqual(await smazatPraci(sql, p.id, sFotkami1.id), cizi, 'podruhé už není');
    assert.deepEqual(await upravitPraci(sql, p, sFotkami1.id, udaje()), cizi);
    await prace(p);
    assert.equal((await praceProApi(sql, p.id)).some((x) => x.id === zustane.id), true);
  });

  // ── Zakázka ──────────────────────────────────────────────────

  test('práce ze zakázky: jen její vybraná Upleteno nebo Hotovo a nejvýš jedna z jedné', async () => {
    const p = await pletarka('zakazka');
    const jina = await pletarka('zakazka-jina');
    const neni = { chyba: 'zakazka-nenalezena' };
    const zaloz = (id, kdo = p) => zalozPraci(sql, kdo, nova({ zakazka: id }));

    for (const poptavka of ['nova', 'domlouva_se', 'nabidka_odeslana', 'objednana', 'prize_odeslana', 'zrusena']) {
      assert.deepEqual(await zaloz((await zakazka(p, { poptavka })).id), neni, `poptávka ${poptavka}`);
    }
    for (const stav of ['odeslano', 'chyba', 'nabidla', 'odmitla', 'nevybrana', 'zrusena']) {
      assert.deepEqual(await zaloz((await zakazka(p, { stav, poptavka: 'hotova' })).id), neni, `oslovení ${stav}`);
    }
    const jeji = await zakazka(jina);
    assert.deepEqual(await zaloz(jeji.id), neni, 'zakázka jiné pletařky');
    assert.equal((await zaloz(jeji.id, jina)).nova, true);
    assert.deepEqual(await zaloz(jeji.id), neni, 'že z cizí zakázky práce je, se nedozví');
    for (const id of ['', 'abc', '0', 0, -1, 1.5, '1 ', '999999999999', '9'.repeat(30), true, {}, []]) {
      assert.deepEqual(await zaloz(id), neni, JSON.stringify(id));
    }
    assert.equal(await pocetPraci(p), 0);

    for (const poptavka of ['poslat_zakaznikovi', 'odeslana_zakaznikovi', 'hotova']) {
      const z = await zakazka(p, { poptavka });
      const v = await zaloz(poptavka === 'hotova' ? String(z.id) : z.id);
      assert.equal(v.nova, true, poptavka);
      assert.equal(Number((await praceDb(v.prace.id)).osloveni_id), z.id);
      assert.deepEqual(await zaloz(z.id), { chyba: 'zakazka-ma-referenci' }, poptavka);
      assert.deepEqual(await smazatPraci(sql, p.id, v.prace.id), { ok: true, fotek: 0 });
      assert.equal((await zaloz(z.id)).nova, true, 'po smazání práce jde uložit znovu');
    }
    for (const bez of [null, undefined]) assert.equal((await praceDb((await zaloz(bez)).prace.id)).osloveni_id, null);

    // Zakázka zmizí i s poptávkou, práce zůstane.
    const z = await zakazka(p);
    const { prace: ulozena1 } = await zaloz(z.id);
    await sql`DELETE FROM poptavky WHERE id = ${z.poptavka}`;
    assert.equal((await praceDb(ulozena1.id)).osloveni_id, null);
  });

  test('detail zakázky řekne, jestli z ní práce je a jestli jde uložit; seznam nic', async () => {
    const p = await pletarka('detail');
    const { id, poptavka } = await zakazka(p, { stav: 'nabidla', poptavka: 'domlouva_se' });
    const pole = async (oslovene = id) => {
      const d = await detail(p, oslovene);
      return [d.reference, d.lzeReference];
    };
    const stavPoptavky = (stav) => sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${poptavka}`;
    assert.deepEqual(await pole(), [null, false], 'jen nabídla');
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${id}`;
    for (const [stav, lze] of [
      ['objednana', false], ['prize_odeslana', false], ['poslat_zakaznikovi', true], ['odeslana_zakaznikovi', true], ['hotova', true], ['zrusena', false],
    ]) {
      await stavPoptavky(stav);
      assert.deepEqual(await pole(), [null, lze], stav);
    }

    await stavPoptavky('poslat_zakaznikovi');
    const ulozena1 = await prace(p, { zakazka: id });
    const dalsi = await zakazka(p);
    assert.deepEqual([await pole(), await pole(dalsi.id)], [[ulozena1.id, false], [null, true]]);
    for (const z of await zakazkyProApi(sql, await znovu(p), shop.id)) assert.ok(!('reference' in z) && !('lzeReference' in z), 'v seznamu nejsou');

    // Výběr obsluha vrátila: práce zůstala, ale u zakázky, která už není její, se neukazuje.
    await sql`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE id = ${id}`;
    assert.deepEqual(await pole(), [null, false]);
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${id}`;

    // Bez plného přístupu vidí rozpracovanou vybranou dál, ale ukládat nemůže.
    await sql`UPDATE pletarky SET email_overen_at = NULL WHERE id = ${p.id}`;
    assert.deepEqual([await pole(), await pole(dalsi.id)], [[ulozena1.id, false], [null, false]]);
    await sql`UPDATE pletarky SET email_overen_at = NOW() WHERE id = ${p.id}`;
    await smazatPraci(sql, p.id, ulozena1.id);
    assert.deepEqual(await pole(), [null, true], 'po smazání práce jde uložit znovu');

    // Zúžená zakázka (vybraná je jiná) o pracích nic neříká.
    const nevybrana = await zakazka(p, { stav: 'nevybrana' });
    const zuzena = await detail(p, nevybrana.id);
    assert.ok(!('reference' in zuzena) && !('lzeReference' in zuzena), JSON.stringify(zuzena));
  });

  test('poptávku někdo smaže během založení: práce ze zakázky nevznikne, bez zakázky se stejným ID projde', async () => {
    const p = await pletarka('smazana-poptavka');
    const z = await zakazka(p);
    const odeslana = nova({ zakazka: z.id });
    const [v] = await soubeh((tx) => tx`DELETE FROM poptavky WHERE id = ${z.poptavka}`, [(s) => zalozPraci(s, p, odeslana)]);
    assert.deepEqual(v, { chyba: 'zakazka-nenalezena' });
    assert.equal(await pocetPraci(p), 0);
    const { zakazka: _, ...bezZakazky } = odeslana;
    assert.equal((await zalozPraci(sql, p, bezZakazky)).nova, true);
  });

  // ── Fotky ────────────────────────────────────────────────────

  test('uložení fotky: nový JPEG, jméno z telefonu nikde, otisk přijatých dat a pořadí za poslední', async () => {
    const p = await pletarka('fotka');
    const ulozena1 = await prace(p);
    const { modified_at: predtim } = await praceDb(ulozena1.id);
    const vstupy = [await fotka(), await fotka('png'), await fotka('webp')];
    // Obsah smí přijít i jako data URL a se zalomenými řádky.
    const tela = [
      telo(vstupy[0]), { obsahBase64: `data:image/png;base64,${vstupy[1].toString('base64')}` },
      { ...telo(vstupy[2]), obsahBase64: vstupy[2].toString('base64').replace(/.{76}/g, '$&\r\n'), nazev: 'IMG doma u babičky.webp' },
    ];
    for (const obsah of tela) assert.equal((await pridatFotku(sql, p, ulozena1.id, obsah)).nova, true);

    const radky = await fotkyDb(ulozena1.id);
    assert.deepEqual((await praceProApi(sql, p.id))[0].fotky, radky.map((f) => f.public_id));
    for (const [i, f] of radky.entries()) {
      const { buf } = await prevedFotku(vstupy[i]);
      assert.match(f.path, /^pletarka-[0-9a-f]{16}_\d+(-\d+)?\.jpg$/);
      assert.ok(readFileSync(path.join(MEDIA_DIR, f.path)).equals(buf), 'na disku je převedená fotka, podruhé nepřeuložená');
      assert.deepEqual([f.pletarka_id, f.category, f.original_name, f.mime, Number(f.size), f.sha256, f.sort_order, f.uploaded_by],
        [p.id, 'reference', 'fotka.jpg', 'image/jpeg', buf.length, otisk(vstupy[i]), i, null]);
      assert.equal(souboru(vstupy[i]), 0, 'to, co přišlo, na disku není');
    }

    // Po smazání prostřední jde další fotka na konec.
    await smazatFotkuPrace(sql, p, ulozena1.id, radky[1].public_id);
    const { fotky } = await nahraj(p, ulozena1.id, await fotka());
    assert.deepEqual(fotky.slice(0, 2), [radky[0].public_id, radky[2].public_id]);
    assert.deepEqual((await fotkyDb(ulozena1.id)).map((f) => f.sort_order), [0, 2, 3]);
    assert.deepEqual((await praceDb(ulozena1.id)).modified_at, predtim, 'fotka text práce nemění');
  });

  test('pořadí kontrol u fotky: práce, opakování, přístup, počet; co neprojde, se ani nepřevádí', async () => {
    const p = await pletarka('fotky-poradi');
    const jina = await pletarka('fotky-poradi-jina');
    const { prace: plna, vstupy } = await sFotkami(p, 6);
    const dalsi = await fotka();
    // Bez sharpu by převod skončil kódem obrazky-nedostupne.
    const zkus = (kdo, obsah, ref = plna.id) => pridatFotku(sql, kdo, ref, obsah, { sharp: null });
    const opakovani = { ok: true, nova: false, prace: plna };

    assert.deepEqual(await zkus(jina, telo(vstupy[2])), { chyba: 'reference-nenalezena' }, 'cizí práce');
    assert.deepEqual(await zkus(jina, {}), { chyba: 'reference-nenalezena' }, 'práce dřív než vadná data');
    assert.deepEqual(await zkus(p, telo(vstupy[2])), opakovani, 'opakování dřív než počet');
    assert.deepEqual(await zkus(p, telo(dalsi)), { chyba: 'fotky-plno' }, 'nejvýš 6 fotek');

    const vyrazena = await vyrad(p);
    assert.deepEqual(await zkus(vyrazena, telo(vstupy[2])), opakovani, 'opakování dřív než přístup');
    assert.deepEqual(await zkus(vyrazena, telo(dalsi)), { chyba: 'reference-zamcene' }, 'přístup dřív než počet');
    assert.deepEqual([await pocetPriloh(p), await ulozena(vstupy[2]), await ulozena(dalsi)], [6, 1, 0]);

    // V jiné práci je táž fotka nová.
    const jeji = await prace(jina);
    await nahraj(jina, jeji.id, vstupy[2]);
    const druha = await prace(jina);
    await nahraj(jina, druha.id, vstupy[2]);
    assert.equal(await ulozena(vstupy[2]), 3);
  });

  test('odmítnutá fotka nenechá nic v databázi ani na disku a k originálu se nevrací', async () => {
    const p = await pletarka('odmitnute');
    const ulozena1 = await prace(p);
    const dobra = await fotka();
    const uriznuta = dobra.subarray(0, Math.round(dobra.length / 2));
    // Vlastní obsah: samotné PDF na disk ukládají i jiné testy.
    const pdf = Buffer.concat([PDF, crypto.randomBytes(8)]);
    const gif = await sharp(crypto.randomBytes(48 * 32 * 3), { raw: { width: 48, height: 32, channels: 3 } }).gif().toBuffer();
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic\0\0\0\0mif1heic'), crypto.randomBytes(200)]);
    const velka = (o) => Buffer.concat([dobra, Buffer.alloc(5 * 1024 * 1024 - dobra.length + o)]);
    const neplatna = { chyba: 'neplatna-data', chyby: { obsahBase64: 'neplatne' } };

    for (const [obsah, cekano] of [
      [undefined, neplatna], [null, neplatna], ['fotka', neplatna], [{}, neplatna], [{ obsahBase64: '' }, neplatna], [{ obsahBase64: 'tohle není base64!' }, neplatna],
      [{ obsahBase64: [dobra.toString('base64')] }, neplatna], [telo(velka(1)), { chyba: 'prilis-velke' }],
      [telo(pdf), { chyba: 'obrazek-nejde' }], [telo(gif), { chyba: 'obrazek-nejde' }], [telo(heic), { chyba: 'obrazek-nejde' }], [telo(uriznuta), { chyba: 'obrazek-nejde' }],
    ]) {
      assert.deepEqual(await pridatFotku(sql, p, ulozena1.id, obsah), cekano, JSON.stringify(obsah)?.slice(0, 60));
    }
    assert.deepEqual(await pridatFotku(sql, p, ulozena1.id, telo(dobra), { sharp: null }), { chyba: 'obrazky-nedostupne' });
    // Databáze spadne až po převodu.
    const spadne = new Proxy(sql, { get: (cil, klic) => (klic === 'begin' ? async () => { throw new Error('spadlo'); } : cil[klic]) });
    await assert.rejects(pridatFotku(spadne, p, ulozena1.id, telo(dobra)), /spadlo/);

    for (const vstup of [pdf, gif, heic, uriznuta, dobra]) assert.equal(souboru(vstup), 0);
    assert.deepEqual([await ulozena(dobra), await pocetPriloh(p)], [0, 0]);
    // Přesně 5 MB ještě projde.
    await nahraj(p, ulozena1.id, velka(0));
  });

  test('co se změní během převodu, rozhodne druhá kontrola; převod neběží v transakci a po odmítnutí soubor nezůstane', async () => {
    const pripady = {
      'smazana-prace': [(p, w) => smazatPraci(sql, p.id, w.id), { chyba: 'reference-nenalezena' }],
      'vyrazeni': [(p) => nastavStav(sql, p.id, 'nespolupracuje'), { chyba: 'reference-zamcene' }],
      'sesta-fotka': [(p, w) => radekFotky(p, w.id), { chyba: 'fotky-plno' }],
      'sesta-a-vyrazeni': [async (p, w) => { await radekFotky(p, w.id); await vyrad(p); }, { chyba: 'reference-zamcene' }],
      'smazany-profil': [(p) => smazatPletarku(sql, p.id), { chyba: 'pletarka-nenalezena' }],
      'zustal-zaznam': [async (p) => { await vyrad(p); await smazatPletarku(sql, p.id); }, { chyba: 'pletarka-nenalezena' }],
      // Totéž nahrání podruhé: fotku mezitím uložil první pokus, i když je teď plno a pletařka vyřazená.
      'tataz-fotka': [async (p, w, vstup) => { await radekFotky(p, w.id, { sha: otisk(vstup) }); await vyrad(p); }, null],
    };
    for (const [klic, [udelej, cekano]] of Object.entries(pripady)) {
      const p = await pletarka(`behem-${klic}`);
      const { prace: w } = await sFotkami(p, 5);
      const vstup = await fotka();
      const s = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
      try {
        const [{ pid }] = await s`SELECT pg_backend_pid() AS pid`;
        let stavSpojeni;
        const v = await pridatFotku(s, p, w.id, telo(vstup), {
          sharp: sharpS(async () => {
            [{ state: stavSpojeni }] = await sql`SELECT state FROM pg_stat_activity WHERE pid = ${pid}`;
            await udelej(p, w, vstup);
          }),
        });
        assert.equal(stavSpojeni, 'idle', `${klic}: převod mimo transakci`);
        assert.deepEqual(v, cekano ?? { ok: true, nova: false, prace: (await praceProApi(sql, p.id))[0] }, klic);
        if (!cekano) assert.equal(v.prace.fotky.length, 6);
        assert.equal(await ulozena(vstup), 0, `${klic}: převedený soubor`);
      } finally {
        await s.end({ timeout: 5 });
      }
    }
  });

  test('smazání fotky: řádek i soubor pryč, práce zůstane i bez fotek; cizí, z jiné práce a podruhé nic', async () => {
    const p = await pletarka('smazani-fotky');
    const jina = await pletarka('smazani-fotky-jina');
    const { prace: w, vstupy } = await sFotkami(p, 2);
    const { prace: druha, vstupy: [ziveho] } = await sFotkami(p, 1);
    const ukazka = await pridejUkazku(sql, p.id, { buf: await fotka('png'), mime: 'image/png', archive: true });
    const [{ public_id: idUkazky }] = await sql`SELECT public_id FROM attachments WHERE id = ${ukazka.id}`;

    assert.deepEqual(await smazatFotkuPrace(sql, jina, w.id, w.fotky[0]), { chyba: 'reference-nenalezena' });
    for (const fid of [druha.fotky[0], idUkazky, 'a'.repeat(32)]) {
      assert.deepEqual(await smazatFotkuPrace(sql, p, w.id, fid), { chyba: 'priloha-nenalezena' }, 'jen fotka téhle práce');
    }
    assert.equal(await pocetPriloh(p), 4);

    assert.deepEqual(await smazatFotkuPrace(sql, p, w.id, w.fotky[0]), { ok: true, prace: { ...w, fotky: [w.fotky[1]] } });
    assert.deepEqual([await ulozena(vstupy[0]), await ulozena(vstupy[1]), await ulozena(ziveho)], [0, 1, 1]);
    assert.deepEqual(await smazatFotkuPrace(sql, p, w.id, w.fotky[0]), { chyba: 'priloha-nenalezena' });
    assert.deepEqual(await smazatFotkuPrace(sql, p, w.id, w.fotky[1]), { ok: true, prace: { ...w, fotky: [] } });
    assert.equal(await pocetPraci(p), 2);
  });

  test('soubor zmizí až po zápisu a jen když na něj nic jiného neukazuje', async () => {
    const p = await pletarka('drzeny');
    const { prace: w, vstupy } = await sFotkami(p, 3);
    const soubory = (await fotkyDb(w.id)).map((f) => f.path);
    for (const [i, soubor] of soubory.slice(0, 2).entries()) {
      const [u] = await sql`
        INSERT INTO users (email, password_hash, is_active, is_admin, photo)
        VALUES (${`prace-drzi-${i}-${r}@pletarky-test.cz`}, 'x', FALSE, FALSE, ${soubor}) RETURNING id`;
      uzivatele.push(u.id);
    }
    const naDisku = () => soubory.map((s) => existsSync(path.join(MEDIA_DIR, s)));

    // Transakce se vrátí: řádky zůstanou a soubory s nimi.
    const vrati = new Proxy(sql, {
      get: (cil, klic) => (klic === 'begin' ? (fn) => cil.begin(async (tx) => { await fn(tx); throw new Error('vráceno'); }) : cil[klic]),
    });
    await assert.rejects(smazatPraci(vrati, p.id, w.id), /vráceno/);
    assert.deepEqual([naDisku(), await pocetPriloh(p)], [[true, true, true], 3]);

    assert.equal((await smazatFotkuPrace(sql, p, w.id, w.fotky[0])).ok, true);
    assert.deepEqual(await smazatPraci(sql, p.id, w.id), { ok: true, fotek: 2 });
    assert.deepEqual(naDisku(), [true, true, false]);
    assert.equal(await ulozena(vstupy[2]), 0);
    for (const soubor of soubory) await deleteAttachment(soubor);
  });

  test('výdej fotky: celý soubor, náhled do 720 px a celý i místo náhledu, který nejde; cizí a chybějící ne', async () => {
    const p = await pletarka('vydej');
    const jina = await pletarka('vydej-jina');
    const w = await nahraj(p, (await prace(p)).id, await plocha(1000, 800).jpeg().toBuffer());
    const druha = await prace(p);
    const [fid] = w.fotky;
    const [{ path: soubor }] = await fotkyDb(w.id);
    const cela = { buf: null, full: path.join(MEDIA_DIR, soubor), name: 'fotka.jpg', mime: 'image/jpeg' };

    assert.deepEqual(await fotkaPraceProApi(sql, p, w.id, fid), { soubor: cela });
    const { soubor: nahled } = await fotkaPraceProApi(sql, p, w.id, fid, { nahled: true });
    const m = await sharp(nahled.buf).metadata();
    assert.deepEqual([m.format, m.width, m.height], ['jpeg', 720, 576]);
    assert.deepEqual(await fotkaPraceProApi(sql, p, w.id, fid, { nahled: true, sharp: null }), { soubor: cela });

    assert.deepEqual(await fotkaPraceProApi(sql, jina, w.id, fid), { chyba: 'reference-nenalezena' });
    assert.deepEqual(await fotkaPraceProApi(sql, p, 'a'.repeat(32), fid), { chyba: 'reference-nenalezena' });
    assert.deepEqual(await fotkaPraceProApi(sql, p, druha.id, fid), { chyba: 'priloha-nenalezena' }, 'fotka jiné práce');
    const chybi = await radekFotky(p, w.id);
    for (const volby of [{}, { nahled: true }]) {
      assert.deepEqual(await fotkaPraceProApi(sql, p, w.id, chybi, volby), { chyba: 'priloha-nenalezena' }, 'soubor na disku není');
    }
    const smaze = sharpS(() => smazatFotkuPrace(sql, p, w.id, fid));
    assert.deepEqual(await fotkaPraceProApi(sql, p, w.id, fid, { nahled: true, sharp: smaze }), { chyba: 'priloha-nenalezena' }, 'smazaná, než na náhled došla řada');
  });

  test('spojení spadne až po zápisu: fotka i ukázka mají řádek i soubor a druhé nahrání fotku nezdvojí', async () => {
    const p = await pletarka('po-zapisu');
    const w = await prace(p);
    const [vstup, ukazka] = [await fotka(), await fotka()];
    // Transakce proběhla, jen odpověď na její potvrzení nedorazila.
    const spadne = new Proxy(sql, {
      get: (cil, klic) => (klic === 'begin' ? async (fn) => { await cil.begin(fn); throw new Error('spadlo'); } : cil[klic]),
    });
    await assert.rejects(pridatFotku(spadne, p, w.id, telo(vstup)), /spadlo/);
    assert.deepEqual([await pocetPriloh(p), await ulozena(vstup)], [1, 1]);
    const v = await pridatFotku(sql, p, w.id, telo(vstup));
    assert.deepEqual([v.nova, v.prace.fotky.length, await ulozena(vstup)], [false, 1, 1]);
    assert.ok((await fotkaPraceProApi(sql, p, w.id, v.prace.fotky[0])).soubor);

    await assert.rejects(pridejUkazku(spadne, p.id, { buf: ukazka, mime: 'image/jpeg' }), /spadlo/);
    assert.deepEqual([await pocetPriloh(p), await ulozena(ukazka)], [2, 1]);
  });

  // ── Pro obsluhu ──────────────────────────────────────────────

  test('práce na kartě pletařky: popisek druhu, čísla příloh a chybějící soubor; ukázky ani cizí tam nejsou', async () => {
    const p = await pletarka('obsluha');
    const jina = await pletarka('obsluha-jina');
    assert.deepEqual(await praceProObsluhu(sql, p.id), []);
    const { prace: starsi } = await sFotkami(p, 2, { nazev: 'Ponožky do holínek', druh: 'ponozky', rok: null });
    const novejsi = await prace(p);
    await radekFotky(p, novejsi.id);
    await pridejUkazku(sql, p.id, { buf: await fotka('png'), mime: 'image/png', archive: true });
    await sFotkami(jina, 1);

    const cisla = async (ref) => (await fotkyDb(ref)).map((f) => f.id);
    assert.deepEqual(await praceProObsluhu(sql, p.id), [
      { id: novejsi.id, ...udaje(), druh: 'Svetr', fotky: (await cisla(novejsi.id)).map((id) => ({ id, missing: true })) },
      {
        id: starsi.id, nazev: 'Ponožky do holínek', druh: 'Ponožky', rok: null, popis: udaje().popis,
        fotky: (await cisla(starsi.id)).map((id) => ({ id, missing: false })),
      },
    ]);
  });

  test('ukázky na kartu poptávky: jeden dotaz pro všechny, jen obrázky na disku, práce od nejnovější a pak ukázky, nejvýš 12', async () => {
    const [a, b, bezObrazku, neoslovena] = [
      await pletarka('ukazky-a'), await pletarka('ukazky-b'), await pletarka('ukazky-c'), await pletarka('ukazky-d'),
    ];
    const ukazka = async (p, buf, mime) => pridejUkazku(sql, p.id, { buf, mime, originalName: 'muj svetr', archive: true });
    const prvniUkazka = await ukazka(a, await fotka('png'), 'image/png');
    const { prace: starsi } = await sFotkami(a, 2, { nazev: 'Starší svetr' });
    const { prace: novejsi } = await sFotkami(a, 1, { nazev: 'Novější svetr' });
    await radekFotky(a, novejsi.id);
    await ukazka(a, PDF, 'application/pdf');
    for (let i = 0; i < 13; i++) await ukazka(b, await fotka('png'), 'image/png');
    await ukazka(bezObrazku, PDF, 'application/pdf');
    await sFotkami(neoslovena, 1);
    const cisla = async (ref) => (await fotkyDb(ref)).map((f) => f.id);

    let dotazu = 0;
    const pocitane = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {}, debug: () => { dotazu += 1; } });
    try {
      // První dotaz si spojení načte typy polí.
      await pocitane`SELECT ${['a']}::text[] AS x`;
      dotazu = 0;
      const mapa = await ukazkyPletarek(pocitane, [a.id, b.id, bezObrazku.id]);
      assert.equal(dotazu, 1);
      assert.deepEqual([...mapa.keys()].sort(), [a.id, b.id].sort());
      assert.deepEqual(mapa.get(a.id), {
        pocet: 4,
        obrazky: [
          { id: (await cisla(novejsi.id))[0], nazev: 'Novější svetr' },
          ...(await cisla(starsi.id)).map((id) => ({ id, nazev: 'Starší svetr' })),
          { id: prvniUkazka.id, nazev: '' },
        ],
      });
      const jeji = mapa.get(b.id);
      assert.deepEqual([jeji.pocet, jeji.obrazky.length, jeji.obrazky.every((o) => o.nazev === '')], [13, 12, true]);
      dotazu = 0;
      assert.deepEqual([(await ukazkyPletarek(pocitane, [])).size, dotazu], [0, 0]);
    } finally {
      await pocitane.end({ timeout: 5 });
    }
  });

  // ── Smazání profilu ──────────────────────────────────────────

  test('se smazáním profilu zmizí práce, fotky i soubory v obou větvích, samotné přepnutí stavu nesmaže nic', async () => {
    for (const zachovat of [false, true]) {
      const klic = zachovat ? 'zustane-zaznam' : 'zmizi-cely';
      const p = await pletarka(klic);
      const { vstupy } = await sFotkami(p, 2);
      const { vstupy: [treti] } = await sFotkami(p, 1);
      await prace(p, { nazev: 'Bez fotky' });
      await pridejUkazku(sql, p.id, { buf: await fotka('png'), mime: 'image/png', archive: true });
      const cesty = (await sql`SELECT path FROM attachments WHERE pletarka_id = ${p.id}`).map((x) => path.join(MEDIA_DIR, x.path));

      if (zachovat) {
        await vyrad(p);
        assert.deepEqual([await pocetPraci(p), await pocetPriloh(p), cesty.every((c) => existsSync(c))], [3, 4, true], 'přepnutí nesmaže nic');
      }
      assert.deepEqual(await smazatPletarku(sql, p.id), { ok: true, zachovanZaznam: zachovat, archivovano: false, priloh: 4, poptavky: [] });
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM pletarky WHERE id = ${p.id}`)[0].n, zachovat ? 1 : 0);
      assert.deepEqual([await pocetPraci(p), await pocetPriloh(p)], [0, 0], klic);
      assert.equal(cesty.some((c) => existsSync(c)), false, klic);
      for (const vstup of [...vstupy, treti]) assert.equal(await ulozena(vstup), 0, klic);
    }
  });

  // ── Souběhy ──────────────────────────────────────────────────

  test('každý zápis prací čeká na profil a platí, co v něm potom najde', async () => {
    const p = await pletarka('zamek');
    const { prace: w } = await sFotkami(p, 1);
    const keSmazani = await prace(p);
    const vstup = await fotka();
    const zamceno = { chyba: 'reference-zamcene' };
    // Obsluha pletařku mezitím vyřadí.
    assert.deepEqual(await soubeh((tx) => tx`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${p.id}`, [
      (s) => zalozPraci(s, p, nova()),
      (s) => upravitPraci(s, p, w.id, udaje({ nazev: 'Pozdě' })),
      (s) => pridatFotku(s, p, w.id, telo(vstup)),
      (s) => smazatPraci(s, p.id, keSmazani.id),
    ]), [zamceno, zamceno, zamceno, { ok: true, fotek: 0 }]);
    assert.deepEqual([await praceProApi(sql, p.id), await ulozena(vstup)], [[w], 0]);
  });

  test('dvě založení najednou: poslední místo, stejné ID odeslání i stejnou zakázku dostane jen jedno', async () => {
    const plna = await pletarka('soubeh-plno');
    await napln(plna, 19);
    const [prvni, druhe] = await soubeh(zamekProfilu(plna), [(s) => zalozPraci(s, plna, nova()), (s) => zalozPraci(s, plna, nova())]);
    assert.deepEqual([prvni.nova, druhe, await pocetPraci(plna)], [true, { chyba: 'reference-plno' }, 20]);

    const p = await pletarka('soubeh-zalozeni');
    const odeslana = nova();
    const [a, b] = await soubeh(zamekProfilu(p), [(s) => zalozPraci(s, p, odeslana), (s) => zalozPraci(s, p, odeslana)]);
    assert.deepEqual([a.nova, b, await pocetPraci(p)], [true, { ok: true, nova: false, prace: a.prace }, 1], 'dvojklik');

    const z = await zakazka(p);
    const [c, d] = await soubeh(zamekProfilu(p), [(s) => zalozPraci(s, p, nova({ zakazka: z.id })), (s) => zalozPraci(s, p, nova({ zakazka: z.id }))]);
    assert.deepEqual([c.nova, d, await pocetPraci(p)], [true, { chyba: 'zakazka-ma-referenci' }, 2]);
  });

  test('dvě nahrání najednou: šestá fotka je jen jedna a táž fotka se uloží jednou', async () => {
    const p = await pletarka('soubeh-fotky');
    const { prace: w } = await sFotkami(p, 5);
    const [sesta, sedma] = [await fotka(), await fotka()];
    const [prvni, druhe] = await soubeh(zamekProfilu(p), [(s) => pridatFotku(s, p, w.id, telo(sesta)), (s) => pridatFotku(s, p, w.id, telo(sedma))]);
    assert.deepEqual([prvni.nova, prvni.prace.fotky.length, druhe], [true, 6, { chyba: 'fotky-plno' }]);
    assert.deepEqual([await pocetPriloh(p), await ulozena(sesta), await ulozena(sedma)], [6, 1, 0]);

    const jina = await prace(p);
    const vstup = await fotka();
    const [a, b] = await soubeh(zamekProfilu(p), [(s) => pridatFotku(s, p, jina.id, telo(vstup)), (s) => pridatFotku(s, p, jina.id, telo(vstup))]);
    assert.deepEqual([a.nova, b, await ulozena(vstup)], [true, { ok: true, nova: false, prace: a.prace }, 1]);
  });

  test('smazání profilu a nahrání fotky najednou: v obou větvích i pořadích nezůstane řádek ani soubor', async () => {
    for (const zachovat of [false, true]) {
      for (const driv of ['smazani', 'fotka']) {
        const klic = `${zachovat ? 'zaznam' : 'cely'}-${driv}`;
        const p = await pletarka(`soubeh-${klic}`);
        const { prace: w, vstupy } = await sFotkami(p, 1);
        const vstup = await fotka();
        const smaz = (s) => smazatPletarku(s, p.id);
        const pridej = (s) => pridatFotku(s, p, w.id, telo(vstup));
        const zaloz = (s) => zalozPraci(s, p, nova());
        // Se zachovaným záznamem ji držitel zámku mezitím vyřadí; nahrání začalo ještě předtím.
        const zamkni = zachovat ? (tx) => tx`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${p.id}` : zamekProfilu(p);
        const vysledky = await soubeh(zamkni, driv === 'smazani' ? [smaz, pridej, zaloz] : [pridej, smaz]);

        const smazano = (priloh) => ({ ok: true, zachovanZaznam: zachovat, archivovano: false, priloh, poptavky: [] });
        const neni = { chyba: 'pletarka-nenalezena' };
        if (driv === 'smazani') assert.deepEqual(vysledky, [smazano(1), neni, neni], klic);
        else if (zachovat) assert.deepEqual(vysledky, [{ chyba: 'reference-zamcene' }, smazano(1)], klic);
        else assert.deepEqual([vysledky[0].nova, vysledky[1]], [true, smazano(2)], klic);
        assert.deepEqual([await pocetPraci(p), await pocetPriloh(p), await ulozena(vstup), await ulozena(vstupy[0])], [0, 0, 0, 0], klic);
      }
    }
  });

  test('smazání profilu a smazání práce se navzájem nezablokují, v obou větvích i pořadích', async () => {
    for (const zachovat of [false, true]) {
      for (const driv of ['profil', 'prace']) {
        const klic = `${zachovat ? 'zaznam' : 'cely'}-${driv}`;
        let p = await pletarka(`uvaznuti-${klic}`);
        const { prace: w, vstupy } = await sFotkami(p, 2);
        if (zachovat) p = await vyrad(p);
        const smazProfil = (s) => smazatPletarku(s, p.id);
        const smazPraci = (s) => smazatPraci(s, p.id, w.id);
        // Držená druhá fotka zastaví prvního uprostřed: má už první fotku a na druhou čeká.
        const vysledky = await soubeh(zamekFotky(w.fotky[1]), driv === 'profil' ? [smazProfil, smazPraci] : [smazPraci, smazProfil]);
        const smazano = (priloh) => ({ ok: true, zachovanZaznam: zachovat, archivovano: false, priloh, poptavky: [] });
        assert.deepEqual(vysledky, driv === 'profil'
          ? [smazano(2), { chyba: 'pletarka-nenalezena' }] : [{ ok: true, fotek: 2 }, smazano(0)], klic);
        assert.deepEqual([await pocetPraci(p), await pocetPriloh(p), await ulozena(vstupy[0]), await ulozena(vstupy[1])], [0, 0, 0, 0], klic);
      }
    }
  });

  test('smazání práce a nahrání fotky najednou: v obou pořadích nezůstane řádek ani soubor', async () => {
    for (const driv of ['smazani', 'fotka']) {
      const p = await pletarka(`prace-a-fotka-${driv}`);
      const { prace: w, vstupy } = await sFotkami(p, 1);
      const vstup = await fotka();
      const smaz = (s) => smazatPraci(s, p.id, w.id);
      const pridej = (s) => pridatFotku(s, p, w.id, telo(vstup));
      const vysledky = await soubeh(zamekProfilu(p), driv === 'smazani' ? [smaz, pridej] : [pridej, smaz]);
      if (driv === 'smazani') assert.deepEqual(vysledky, [{ ok: true, fotek: 1 }, { chyba: 'reference-nenalezena' }]);
      else assert.deepEqual([vysledky[0].nova, vysledky[1]], [true, { ok: true, fotek: 2 }]);
      assert.deepEqual([await pocetPraci(p), await pocetPriloh(p), await ulozena(vstup), await ulozena(vstupy[0])], [0, 0, 0, 0], driv);
    }
  });
});
