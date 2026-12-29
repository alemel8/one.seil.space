// Příloha nabídky na míru (src/priloha-nabidky.js) a její cesta k zákazníkovi
// (src/nabidky-odeslani.js, src/email.js).
//
// Web e-shopu zastupuje server na tomhle počítači, Resend druhý. Fetch jinam
// než na ně nepustí.
//
// Bez databáze:
//   • stažení a přesměrování na adresu s verzí, doména e-shopu s www i bez;
//   • cizí doména přímo i po přesměrování, nezabezpečená adresa v produkci;
//   • pomalá odpověď i pomalé tělo, velký soubor, stránka místo PDF, chyba webu;
//   • hodina v paměti, neúspěch se nepamatuje.
//
// Nad databází:
//   • zákazníkovi odejde právě ten soubor a snímek drží jeho otisk;
//   • jen zboží, jiný e-shop, prázdná adresa a uzavřená nabídka nic nestahují;
//   • bez souboru nabídka neodejde a nic po ní nezůstane;
//   • během stahování není zamčená poptávka ani nabídka a zábor ještě není;
//   • co se mezitím změnilo: pletařka vrácená i vybraná, jiná adresa v nastavení.
//
// Proti serveru: řádek v náhledu a hláška, že soubor stáhnout nejde.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4022 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/priloha-nabidky.test.js

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { setTimeout as pauza } from 'node:timers/promises';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { drzet } from './pomocnici/soubeh.js';

const MB = 1024 * 1024;
const PDF = Buffer.from('%PDF-1.7\nObchodní podmínky, smyšlené znění pro test.\n%%EOF\n');
const PDF_2 = Buffer.from('%PDF-1.7\nNovější znění.\n%%EOF\n');
const otisk = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** Server na tomhle počítači: `cesty` = cesta → funkce(req, res), `dotazy` = co na něj přišlo. */
async function falesny(adresa = '127.0.0.1') {
  const cesty = new Map();
  const dotazy = [];
  const server = http.createServer((req, res) => {
    dotazy.push(req.url);
    const odpovez = cesty.get(req.url.split('?')[0]);
    if (odpovez) odpovez(req, res);
    else res.writeHead(404).end('nic tu není');
  });
  await new Promise((res) => server.listen(0, adresa, res));
  return { cesty, dotazy, port: server.address().port, konec: () => { server.closeAllConnections(); return new Promise((res) => server.close(res)); } };
}
const web = await falesny();
const resend = await falesny();
const WEB = `http://127.0.0.1:${web.port}`;
const CESTA = '/dokumenty/obchodni-podminky.pdf';

// Resend SDK čte adresu při načtení, proto se zdroje načítají až tady.
process.env.RESEND_API_KEY = 're_test';
process.env.RESEND_BASE_URL = `http://127.0.0.1:${resend.port}`;
delete process.env.EMAIL_BCC;
const puvodniFetch = globalThis.fetch;
const DOVOLENO = [WEB, process.env.RESEND_BASE_URL, BASE];
globalThis.fetch = (url, volby) => (DOVOLENO.includes(new URL(url).origin)
  ? puvodniFetch(url, volby)
  : Promise.reject(new Error(`Test nesmí volat ven: ${url}`)));

const { JMENO_PRILOHY, nactiPrilohu, zapomenPrilohy } = await import('../src/priloha-nabidky.js');
const { PREKAZKY_ODESLANI, nahledNabidky, odeslatNabidku } = await import('../src/nabidky-odeslani.js');
const { closeAll } = await import('../src/db.js');
const { PRACE, PRIZE, zakazkyKTestu } = await import('./pomocnici/na-miru.js');

/** Maily, které odešly: { to, subject, html, attachments }. */
const posta = [];
resend.cesty.set('/emails', (req, res) => {
  let telo = '';
  req.on('data', (c) => { telo += c; });
  req.on('end', () => {
    posta.push(JSON.parse(telo));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: `zprava-${posta.length}` }));
  });
});

const poslatPdf = (obsah = PDF) => (req, res) => res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': obsah.length }).end(obsah);
const presmerovat = (kam, stav = 307) => (req, res) => res.writeHead(stav, { location: kam }).end();
const stranka = (stav, telo = '<!DOCTYPE html><h1>Stránka</h1>') => (req, res) => res.writeHead(stav, { 'content-type': 'text/html' }).end(telo);

beforeEach(() => {
  zapomenPrilohy();
  web.cesty.clear();
  web.dotazy.length = 0;
  posta.length = 0;
  web.cesty.set(CESTA, poslatPdf());
});

after(async () => {
  globalThis.fetch = puvodniFetch;
  await web.konec();
  await resend.konec();
});

// ── Stažení ────────────────────────────────────────────────────

describe('stažení přílohy', () => {
  /** Stáhne a k výsledku přidá, co šlo do logu. */
  async function stahni(adresa = WEB + CESTA, volby = {}) {
    const log = [];
    const priloha = await nactiPrilohu(adresa, { log: { warn: (data) => log.push(data) }, ...volby });
    return { priloha, log };
  }
  /** E-shop na https v produkci: jeho adresy vyřídí server testu. */
  const produkce = (nazvy = ['https://www.dilna-test.cz', 'https://dilna-test.cz']) => {
    const volano = [];
    return {
      volano,
      volby: {
        produkce: true, web: 'https://www.dilna-test.cz',
        fetchImpl: (u, o) => { volano.push(String(u)); return puvodniFetch(String(u).replace(nazvy.find((n) => u.origin === n) ?? '\0', WEB), o); },
      },
    };
  };

  test('PDF z webu e-shopu, jeho otisk a adresa z nastavení', async () => {
    const { priloha, log } = await stahni();
    assert.deepEqual(priloha, { adresa: WEB + CESTA, obsah: PDF, otisk: otisk(PDF) });
    assert.equal(JMENO_PRILOHY, 'obchodni-podminky.pdf');
    assert.deepEqual([web.dotazy, log], [[CESTA], []]);
  });

  test('stálá adresa přesměruje na adresu s verzí, relativně i celou adresou', async () => {
    for (const kam of [`${CESTA}?v=2027-01-01`, `${WEB}${CESTA}?v=2027-01-01`]) {
      zapomenPrilohy();
      web.dotazy.length = 0;
      web.cesty.set(CESTA, (req, res) => (req.url.includes('?v=') ? poslatPdf(PDF_2) : presmerovat(kam))(req, res));
      const { priloha } = await stahni();
      assert.deepEqual([priloha.adresa, priloha.otisk], [WEB + CESTA, otisk(PDF_2)], kam);
      assert.deepEqual(web.dotazy, [CESTA, `${CESTA}?v=2027-01-01`]);
    }
    for (const stav of [301, 302, 303, 307, 308]) {
      web.cesty.set(`/${stav}.pdf`, presmerovat(CESTA, stav));
      assert.ok((await stahni(`${WEB}/${stav}.pdf`)).priloha, `přesměrování ${stav}`);
    }
  });

  test('v produkci jen https na doméně e-shopu, na www nezáleží', async () => {
    for (const adresa of [`https://www.dilna-test.cz${CESTA}`, `https://dilna-test.cz${CESTA}`]) {
      const p = produkce();
      assert.equal((await stahni(adresa, p.volby)).priloha?.otisk, otisk(PDF), adresa);
    }
    // Web, který přesměruje z domény bez www na www.
    const p = produkce();
    web.cesty.set('/bez-www.pdf', presmerovat(`https://www.dilna-test.cz${CESTA}`, 301));
    assert.equal((await stahni('https://dilna-test.cz/bez-www.pdf', p.volby)).priloha?.otisk, otisk(PDF));
    assert.deepEqual(p.volano, ['https://dilna-test.cz/bez-www.pdf', `https://www.dilna-test.cz${CESTA}`]);
  });

  test('cizí doména, adresa bez zabezpečení i s heslem: nic se nestahuje', async () => {
    const p = produkce();
    for (const adresa of [`https://cizi-test.cz${CESTA}`, `https://dilna-test.cz.cizi-test.cz${CESTA}`, `https://shop.dilna-test.cz${CESTA}`,
      `http://www.dilna-test.cz${CESTA}`, WEB + CESTA, `https://jana:heslo@www.dilna-test.cz${CESTA}`, 'file:///etc/hosts', 'podminky.pdf', '']) {
      assert.deepEqual(await stahni(adresa, p.volby), { priloha: null, log: [{ duvod: 'adresa', stav: undefined }] }, adresa);
    }
    // Na tomhle počítači projde i http, jiný druh adresy ne.
    for (const adresa of [`ftp://127.0.0.1${CESTA}`, 'file://localhost/etc/hosts']) {
      assert.deepEqual((await stahni(adresa)).log, [{ duvod: 'adresa', stav: undefined }], adresa);
    }
    assert.deepEqual([p.volano, web.dotazy], [[], []]);
  });

  test('přesměrování na cizí doménu nebo na nezabezpečenou adresu se nenásleduje', async () => {
    for (const kam of [`https://cizi-test.cz${CESTA}`, '//cizi-test.cz/podminky.pdf', `http://www.dilna-test.cz${CESTA}`]) {
      const p = produkce(['https://www.dilna-test.cz', 'https://cizi-test.cz', 'http://www.dilna-test.cz']);
      web.cesty.set('/kam.pdf', presmerovat(kam));
      web.cesty.set('/podminky.pdf', poslatPdf());
      assert.deepEqual(await stahni('https://www.dilna-test.cz/kam.pdf', p.volby), { priloha: null, log: [{ duvod: 'adresa', stav: undefined }] }, kam);
      assert.deepEqual(p.volano, ['https://www.dilna-test.cz/kam.pdf'], 'dál už se neptá');
      assert.equal((await stahni('https://www.dilna-test.cz/kam.pdf', { ...p.volby, web: '' })).priloha, null, 'e-shop bez adresy: jen doména z nastavení');
    }
    // Totéž mimo produkci: soubor na adrese opravdu je, ale není to web e-shopu.
    const cizi = await falesny('::1');
    try {
      cizi.cesty.set(CESTA, poslatPdf());
      DOVOLENO.push(`http://[::1]:${cizi.port}`);
      assert.equal((await fetch(`http://[::1]:${cizi.port}${CESTA}`)).status, 200);
      web.cesty.set(CESTA, presmerovat(`http://[::1]:${cizi.port}${CESTA}`));
      assert.equal((await stahni()).priloha, null);
      assert.equal(cizi.dotazy.length, 1, 'jen dotaz z testu');
    } finally {
      DOVOLENO.pop();
      await cizi.konec();
    }
  });

  test('pomalá odpověď, pomalé tělo i řada pomalých přesměrování skončí na společném limitu', async (t) => {
    const limity = t.mock.method(AbortSignal, 'timeout');
    await stahni();
    assert.deepEqual(limity.mock.calls.map((c) => c.arguments), [[10_000]], 'deset sekund na všechno dohromady');
    limity.mock.restore();
    zapomenPrilohy();
    const pomale = {
      'nic neodpoví': () => {},
      'tělo nedorazí celé': (req, res) => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.write(PDF.subarray(0, 20)); },
      'každý krok sám by stihl': async (req, res) => { await pauza(120); presmerovat(CESTA)(req, res); },
    };
    for (const [popis, odpovez] of Object.entries(pomale)) {
      web.cesty.set(CESTA, odpovez);
      const zacatek = Date.now();
      const { priloha, log } = await Promise.race([stahni(undefined, { limitMs: 300 }), pauza(3000, { log: 'pořád čeká' }, { ref: false })]);
      const trvalo = Date.now() - zacatek;
      assert.deepEqual(log, [{ duvod: 'TimeoutError', stav: undefined }], popis);
      assert.equal(priloha, null, popis);
      assert.ok(trvalo >= 250 && trvalo < 2000, `${popis}: ${trvalo} ms`);
    }
  });

  test('nejvýš 5 MB, ať web velikost v hlavičce řekne, nebo ne', async () => {
    const velky = (bajtu) => Buffer.concat([PDF, Buffer.alloc(bajtu - PDF.length)]);
    // Jen velikost: megabajty by assert vypisoval minuty.
    const kolik = async () => { const { priloha, log } = await stahni(); return [priloha?.obsah.length ?? null, log]; };
    const MOC = [null, [{ duvod: 'velikost', stav: undefined }]];
    web.cesty.set(CESTA, poslatPdf(velky(5 * MB)));
    assert.deepEqual(await kolik(), [5 * MB, []], 'přesně 5 MB projde');
    zapomenPrilohy();
    web.cesty.set(CESTA, poslatPdf(velky(5 * MB + 1)));
    assert.deepEqual(await kolik(), MOC);

    // Bez hlavičky a bez konce: spojení se musí zavřít, ne číst dál.
    let zavri;
    const zavreni = new Promise((res) => { zavri = () => res('zavřené'); });
    web.cesty.set(CESTA, (req, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.write(PDF);
      const kus = Buffer.alloc(256 * 1024);
      const dal = () => { while (!res.destroyed && res.write(kus)); };
      res.on('drain', dal).on('close', zavri);
      dal();
    });
    assert.deepEqual(await kolik(), MOC);
    assert.equal(await Promise.race([zavreni, pauza(2000, 'pořád otevřené', { ref: false })]), 'zavřené');
  });

  test('stránka místo PDF, prázdná odpověď, chyba webu a kruh přesměrování', async () => {
    const pripady = [
      [stranka(200), { duvod: 'neni-pdf', stav: undefined }],
      [stranka(200, ''), { duvod: 'neni-pdf', stav: undefined }],
      [stranka(200, ` ${PDF}`), { duvod: 'neni-pdf', stav: undefined }],
      [stranka(404), { duvod: 'stav', stav: 404 }],
      [stranka(503, PDF), { duvod: 'stav', stav: 503 }],
      [(req, res) => res.writeHead(307).end(), { duvod: 'stav', stav: 307 }],
      [presmerovat(CESTA), { duvod: 'presmerovani', stav: undefined }],
      [(req, res) => res.destroy(), { duvod: 'UND_ERR_SOCKET', stav: undefined }],
    ];
    for (const [odpovez, zapis] of pripady) {
      web.cesty.set(CESTA, odpovez);
      assert.deepEqual(await stahni(), { priloha: null, log: [zapis] }, JSON.stringify(zapis));
    }
    // Pět přesměrování projde, šesté už ne.
    const retez = (skoku) => { for (let i = 0; i < skoku; i++) web.cesty.set(`/${i}.pdf`, i === skoku - 1 ? presmerovat(CESTA) : presmerovat(`/${i + 1}.pdf`)); };
    web.cesty.set(CESTA, poslatPdf());
    retez(6);
    assert.deepEqual((await stahni(`${WEB}/0.pdf`)).log, [{ duvod: 'presmerovani', stav: undefined }]);
    retez(5);
    assert.equal((await stahni(`${WEB}/0.pdf`)).priloha?.otisk, otisk(PDF));
  });

  test('hodinu v paměti, každá adresa zvlášť; neúspěch se nepamatuje', async () => {
    const now = new Date();
    const za = (ms) => new Date(now.getTime() + ms);
    const HODINA = 3_600_000;
    assert.equal((await stahni(undefined, { now })).priloha.otisk, otisk(PDF));
    web.cesty.set(CESTA, poslatPdf(PDF_2));
    assert.equal((await stahni(undefined, { now: za(HODINA - 1) })).priloha.otisk, otisk(PDF), 'ještě z paměti');
    assert.equal(web.dotazy.length, 1);
    assert.equal((await stahni(undefined, { now: za(HODINA) })).priloha.otisk, otisk(PDF_2), 'po hodině znovu z webu');
    assert.equal(web.dotazy.length, 2);
    web.cesty.set('/jina.pdf', poslatPdf());
    assert.equal((await stahni(`${WEB}/jina.pdf`, { now: za(HODINA) })).priloha.otisk, otisk(PDF));

    zapomenPrilohy();
    web.cesty.set(CESTA, stranka(503));
    assert.equal((await stahni(undefined, { now })).priloha, null);
    web.cesty.set(CESTA, poslatPdf());
    assert.equal((await stahni(undefined, { now })).priloha.otisk, otisk(PDF), 'hned po opravě webu');
  });

  test('z paměti se nevydá soubor, jehož adresa už na web e-shopu nepatří', async () => {
    const p = produkce();
    const adresa = `https://www.dilna-test.cz${CESTA}`;
    assert.ok((await stahni(adresa, p.volby)).priloha);
    assert.ok((await stahni(adresa, p.volby)).priloha);
    assert.equal(p.volano.length, 1);
    assert.equal((await stahni(adresa, { ...p.volby, web: 'https://www.jiny-test.cz' })).priloha, null, 'e-shop změnil doménu');
    assert.ok((await stahni(adresa, { ...p.volby, web: '' })).priloha, 'e-shop bez adresy: platí doména z nastavení');
  });
});

// ── Odeslání nabídky ───────────────────────────────────────────

describe('nabídka s přílohou', { skip: PRESKOCIT }, () => {
  const DODANI = '2099-01-27';
  const VETA = 'Kus zhotovíme podle vašich požadavků, proto u něj nejde do 14 dnů odstoupit od smlouvy bez udání důvodu. Práva z vad vám zůstávají.';
  const VETA_PRILOHY = 'Platí pro něj část 11 přiložených obchodních podmínek. Poučení a formulář k odstoupení v příloze se týkají zboží z e-shopu, ne tohoto kusu.';
  let sql; let z; let dilna;

  const radek = async (id) => (await sql`SELECT stav, odesila_od, odeslana_at FROM nabidky WHERE id = ${id}`)[0];
  const druhy = async (id) => (await sql`SELECT druh FROM nabidky_udalosti WHERE nabidka_id = ${id} ORDER BY id`).map((x) => x.druh);
  const snimek = async (id) => (await sql`SELECT detail FROM nabidky_udalosti WHERE nabidka_id = ${id} AND druh = 'odeslana' ORDER BY id DESC LIMIT 1`)[0]?.detail;
  /** Web pustí PDF, až test řekne; `prislo` se splní, jakmile o něj někdo požádá. */
  function pomalyWeb() {
    let pust; let ohlas;
    const pusteno = new Promise((res) => { pust = res; });
    const prislo = new Promise((res) => { ohlas = res; });
    web.cesty.set(CESTA, async (req, res) => { ohlas(); await pusteno; poslatPdf()(req, res); });
    return { prislo, pust };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    z = zakazkyKTestu(sql);
    dilna = await z.eshop({ vyrobni_kroky: true, nabidka_priloha: WEB + CESTA });
  });

  after(async () => {
    if (!sql) return;
    await z.uklid();
    await sql.end();
    await closeAll();
  });

  test('zákazníkovi odejde soubor z webu, text na něj odkáže a snímek drží otisk', async () => {
    const { n } = await z.nabidka(dilna, { osloveni: { cena_prace: 800, termin: '2099-01-20' } });
    const nahled = await nahledNabidky(sql, n.id);
    assert.deepEqual([nahled.prekazka, nahled.priloha], [null, 'obchodni-podminky.pdf']);
    assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });

    assert.equal(posta.length, 1);
    assert.deepEqual(posta[0].attachments, [{ filename: 'obchodni-podminky.pdf', content: PDF.toString('base64') }]);
    assert.ok(posta[0].html.includes(`${VETA} ${VETA_PRILOHY}</p>`));
    assert.ok(posta[0].html.includes('Hotový kus vám dodáme nejpozději do 27. 1. 2099.'));
    assert.equal(posta[0].html, nahled.html, 'náhled je přesně ten e-mail');
    const s = await snimek(n.id);
    assert.deepEqual([s.na_miru, s.dodani_do, s.priloha, s.zprava], [true, DODANI, otisk(PDF), 'zprava-1']);
    assert.deepEqual(web.dotazy, [CESTA], 'náhled i odeslání stáhnou soubor jednou');
  });

  test('prázdná adresa v nastavení: zakázka odejde bez přílohy a text ji nezmiňuje', async () => {
    const bezPrilohy = await z.eshop({ vyrobni_kroky: true });
    const { n } = await z.nabidka(bezPrilohy, { polozky: [PRACE] });
    assert.equal((await nahledNabidky(sql, n.id)).priloha, '');
    assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });
    assert.ok(posta[0].html.includes(`${VETA}</p>`));
    assert.ok(!('attachments' in posta[0]));
    const s = await snimek(n.id);
    assert.deepEqual([s.na_miru, s.dodani_do, s.priloha], [true, null, null]);
    assert.deepEqual(web.dotazy, []);
  });

  test('jen zboží a e-shop bez výrobních kroků: o přílohu se nikdo neptá a snímek je jako dřív', async () => {
    const jiny = await z.eshop({ vyrobni_kroky: false, nabidka_priloha: WEB + CESTA });
    const nabidky = [await z.nabidka(dilna), await z.nabidka(jiny, { polozky: [PRIZE, PRACE], osloveni: { cena_prace: 800, termin: '2099-01-20' } })];
    web.cesty.set(CESTA, stranka(503));
    for (const { n } of nabidky) {
      assert.deepEqual([(await nahledNabidky(sql, n.id)).prekazka, (await nahledNabidky(sql, n.id)).priloha], [null, '']);
      assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });
      assert.deepEqual(Object.keys(await snimek(n.id)).sort(), ['jazyk', 'komu', 'kopie', 'od', 'plati_do', 'predmet', 'radky', 'soucet', 'text', 'zprava']);
    }
    for (const m of posta) assert.ok(!('attachments' in m) && !m.html.includes('odstoupit'));
    assert.deepEqual(web.dotazy, []);
  });

  test('bez souboru nabídka neodejde a nic po ní nezůstane; za chvíli jde znovu', async () => {
    const { p, n } = await z.nabidka(dilna, { polozky: [PRACE] });
    web.cesty.set(CESTA, stranka(503));
    const log = [];
    const zapis = (...x) => log.push(x);
    assert.equal((await nahledNabidky(sql, n.id)).prekazka, 'priloha');
    assert.deepEqual(await odeslatNabidku(sql, n.id, { log: { info: zapis, warn: zapis, error: zapis } }), { chyba: 'priloha' });
    assert.deepEqual(await radek(n.id), { stav: 'rozpracovana', odesila_od: null, odeslana_at: null });
    assert.deepEqual([await druhy(n.id), posta.length], [['zalozena'], 0]);
    assert.equal((await sql`SELECT stav FROM poptavky WHERE id = ${p.id}`)[0].stav, 'nova');
    assert.deepEqual(log, [[{ duvod: 'stav', stav: 503 }, 'přílohu nabídky se nepodařilo stáhnout z webu']]);

    web.cesty.set(CESTA, poslatPdf());
    assert.equal((await nahledNabidky(sql, n.id)).prekazka, null);
    assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });
    assert.equal(posta.length, 1);
  });

  test('adresa z nastavení, která na web e-shopu nepatří, se nestahuje', async () => {
    const jinde = await z.eshop({ vyrobni_kroky: true, nabidka_priloha: 'https://www.cizi-test.cz/podminky.pdf' });
    const { n } = await z.nabidka(jinde, { polozky: [PRACE] });
    const zapsano = [];
    const log = { warn: (data) => zapsano.push(data) };
    assert.equal((await nahledNabidky(sql, n.id, { log })).prekazka, 'priloha');
    assert.deepEqual(await odeslatNabidku(sql, n.id, { log }), { chyba: 'priloha' });
    assert.deepEqual(zapsano, Array(2).fill({ duvod: 'adresa', stav: undefined }));
  });

  test('nabídka, která odejít nemůže, na web nesahá a řekne vlastní důvod', async () => {
    web.cesty.set(CESTA, stranka(503));
    const { n } = await z.nabidka(dilna, { polozky: [PRACE] });
    await sql`UPDATE nabidky SET email = '' WHERE id = ${n.id}`;
    assert.equal((await nahledNabidky(sql, n.id)).prekazka, 'email');
    assert.deepEqual(await odeslatNabidku(sql, n.id), { chyba: 'email' });
    await sql`UPDATE nabidky SET stav = 'schvalena', na_miru = TRUE WHERE id = ${n.id}`;
    assert.equal((await nahledNabidky(sql, n.id)).prekazka, 'stav');
    assert.deepEqual(await odeslatNabidku(sql, n.id), { chyba: 'stav' });
    assert.deepEqual(web.dotazy, []);
  });

  test('během stahování není nic zamčené, zábor ještě není a druhé klepnutí nic neudělá', async () => {
    const { p, n } = await z.nabidka(dilna, { polozky: [PRACE] });
    const { prislo, pust } = pomalyWeb();
    const vedle = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    const odeslani = odeslatNabidku(sql, n.id);
    try {
      await prislo;
      const zamky = await vedle.begin(async (tx) => {
        const [q] = await tx`SELECT stav FROM poptavky WHERE id = ${p.id} FOR UPDATE NOWAIT`;
        const [nab] = await tx`SELECT odesila_od FROM nabidky WHERE id = ${n.id} FOR UPDATE NOWAIT`;
        return [q.stav, nab.odesila_od];
      });
      assert.deepEqual(zamky, ['nova', null]);
      assert.deepEqual(await odeslatNabidku(sql, n.id), { chyba: 'brzy' });
    } finally {
      pust();
      await vedle.end();
    }
    assert.deepEqual(await odeslani, { ok: true });
    assert.deepEqual([posta.length, web.dotazy.length], [1, 1]);
  });

  test('pletařku mezitím vrátili mezi nabídky: odejde běžná nabídka bez přílohy a bez poučení', async () => {
    const { o, n } = await z.nabidka(dilna, { osloveni: { cena_prace: null, termin: '2099-01-20' } });
    const { prislo, pust } = pomalyWeb();
    const odeslani = odeslatNabidku(sql, n.id);
    await prislo;
    await sql`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE id = ${o}`;
    pust();
    assert.deepEqual(await odeslani, { ok: true });
    assert.ok(!('attachments' in posta[0]) && !posta[0].html.includes('odstoupit') && !posta[0].html.includes('dodáme'));
    assert.ok(!('na_miru' in await snimek(n.id)));
  });

  test('pletařku mezitím vybrali: bez přílohy nabídka neodejde, další pokus už ji má', async () => {
    const { p, n } = await z.nabidka(dilna);
    const pl = await z.pletarka(dilna);
    // Výběr drží zámek poptávky, odeslání načetlo nabídku ještě před ním a čeká.
    const vyber = await drzet(async (tx) => {
      await tx`SELECT 1 FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
      await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${p.id}, ${pl.id}, 'vybrana')`;
    });
    const spojeni = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    try {
      const [{ pid }] = await spojeni`SELECT pg_backend_pid() AS pid`;
      const odeslani = odeslatNabidku(spojeni, n.id);
      let ceka = false;
      for (let i = 0; i < 100 && !ceka; i++) {
        await pauza(50);
        [{ ceka }] = await sql`SELECT cardinality(pg_blocking_pids(${pid})) > 0 AS ceka`;
      }
      assert.ok(ceka, 'odeslání čeká na zámek výběru');
      await vyber.pustit();
      assert.deepEqual(await odeslani, { chyba: 'priloha' });
    } finally {
      await vyber.konec();
      await spojeni.end();
    }
    assert.deepEqual([posta.length, web.dotazy.length], [0, 0]);
    assert.deepEqual(await radek(n.id), { stav: 'rozpracovana', odesila_od: null, odeslana_at: null });
    assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });
    assert.equal(posta[0].attachments.length, 1);
  });

  test('adresa přílohy se mezitím v nastavení změnila: starý soubor neodejde, vypnutá příloha ano', async () => {
    const vlastni = await z.eshop({ vyrobni_kroky: true, nabidka_priloha: WEB + CESTA });
    const { n } = await z.nabidka(vlastni, { polozky: [PRACE] });
    const behemStahovani = async (adresa) => {
      zapomenPrilohy();
      const { prislo, pust } = pomalyWeb();
      const odeslani = odeslatNabidku(sql, n.id);
      await prislo;
      await sql`UPDATE shop_poptavky SET nabidka_priloha = ${adresa} WHERE shop_id = ${vlastni.id}`;
      pust();
      return odeslani;
    };
    assert.deepEqual(await behemStahovani(`${WEB}/nove.pdf`), { chyba: 'priloha' });
    assert.equal(posta.length, 0);
    await sql`UPDATE shop_poptavky SET nabidka_priloha = ${WEB + CESTA} WHERE shop_id = ${vlastni.id}`;
    assert.deepEqual(await behemStahovani(''), { ok: true });
    assert.ok(!('attachments' in posta[0]) && !posta[0].html.includes('přiložených'));
    assert.equal((await snimek(n.id)).priloha, null);
  });
});

// ── Proti serveru ──────────────────────────────────────────────

describe('příloha přes routy', { skip: PRESKOCIT }, () => {
  let sql; let z; let spravce; let uzivatel; let sid;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    z = zakazkyKTestu(sql);
    [uzivatel] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`priloha-${z.r}@na-miru-test.cz`}, 'x', 'Příloha', 'Test', TRUE, TRUE) RETURNING id`;
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${uzivatel.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    const s = await prihlas(sql, uzivatel.id);
    sid = s.sid;
    spravce = pozadavky(s.cookie);
  });

  after(async () => {
    if (!sql) return;
    await z.uklid();
    await sql`DELETE FROM session WHERE sid = ${sid}`;
    await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    await sql.end();
  });

  test('náhled ukáže přílohu; když ji stáhnout nejde, řekne to místo tlačítka a nabídka neodejde', async () => {
    // Každá zkouška má svou adresu: server si stažený soubor hodinu pamatuje.
    const shop = await z.eshop({ vyrobni_kroky: true, nabidka_priloha: `${WEB}/${z.r}.pdf` });
    const { n } = await z.nabidka(shop, { polozky: [PRACE] });
    const cesta = `/ucetnictvi/vydane-nabidky/${n.id}`;
    const nahled = async () => (await spravce.get(await verejna(sql, `${cesta}/nahled`))).text();
    assert.equal(PREKAZKY_ODESLANI.priloha, 'Podmínky v PDF se nepodařilo stáhnout z webu. Zkuste to za chvíli, nebo přílohu vypněte v nastavení e-shopu.');

    let html = await nahled();
    assert.ok(html.includes(`Nabídka teď odejít nemůže: ${PREKAZKY_ODESLANI.priloha}`));
    assert.ok(!html.includes('/odeslat"'));
    const res = await spravce.post(`${cesta}/odeslat`);
    assert.equal(res.headers.get('location'), await verejna(sql, `${cesta}?error=priloha#odeslani`));
    assert.ok((await (await spravce.get(res.headers.get('location'))).text()).includes(PREKAZKY_ODESLANI.priloha));
    assert.equal((await sql`SELECT stav FROM nabidky WHERE id = ${n.id}`)[0].stav, 'rozpracovana');

    web.cesty.set(`/${z.r}.pdf`, poslatPdf());
    html = await nahled();
    assert.ok(html.includes('<dt>Příloha</dt><dd data-priloha>obchodni-podminky.pdf</dd>'));
    assert.ok(html.includes('/odeslat"') && !html.includes(PREKAZKY_ODESLANI.priloha));
    assert.equal((await spravce.post(`${cesta}/odeslat`)).headers.get('location'), await verejna(sql, `${cesta}?saved=odeslana#odeslani`));
  });
});
