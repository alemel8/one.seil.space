// Výzvy pletařce, připomínky obsluze a dokončování dokladů, které dělá plánovač
// (tikOdmen() v src/pletarky-odmeny.js). Hlídá se:
//
//  - všechno odejde právě jednou: při dalších ticích, po restartu serveru, při
//    dvou serverech naráz i po výpadku pošty;
//  - pletařce se napíše, jen když je její celá odměna na řadě a nevíme, kam ji
//    poslat. O částce, na které se teprve domluví, se jí nic neslibuje;
//  - obsluze se připomene schválení, tři dny před splatností a den splatnosti, jen
//    od 8 do 20 h. K platbě nic nevybízí po zaplacení, po změně účtu ani při
//    nesouhlasu;
//  - e-shop bez odkazu do Peněženky a s vypnutými výrobními kroky: nic;
//  - doklad se sám dokončuje jen den od schválení;
//  - v logu, upozornění ani v jejich záznamu není jméno, adresa, účet ani částka.
//
// Potřebuje místní databázi, pošta, upozornění i PDF jsou naoko. Po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-odmeny-zpravy.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { soubeh } from './pomocnici/soubeh.js';
import { DNES, JINY_IBAN, JINY_UCET, NOW, S_VYUCTOVANIM, UDAJE, den, kdy, odmenyKTestu } from './pomocnici/odmeny.js';
import {
  bezOdmeny, dokoncitDoklad, oznamNesouhlas, tikOdmen, ulozNesouhlas, vyriditNesouhlas, zapsatPlatbu, zrusitOdmenu,
} from '../src/pletarky-odmeny.js';
import { NEJISTE, krokOdmeny, nactiZakazky, zpravaUdaje } from '../src/pletarky-postup.js';
import { ceskeDatum, prazskeDatum } from '../src/prazsky-cas.js';

const PENEZENKA = 'https://www.na-miru-test.cz/muj-ucet/penezenka';
const NEVYPLNILA = 'Pletařka ještě nevyplnila, kam peníze poslat.';
const DOMLUVTE = 'Domluvte se na části odměny a schvalte ji.';
const PREDANI = 'Zapište, kdy pletařka kus předala, nebo kdy ho zákazník převzal.';
const NESEDI = 'Pletařka píše, že v dokladu něco nesedí.';
const OVERTE = 'Faktura je vedená jako zaplacená, platba v bance ale chybí. Než zaplatíte, ověřte, jestli peníze už neodešly.';
const ZMENILA_UCET = 'Pletařka mezitím změnila číslo účtu. Ověřte ho s ní, zrušte doklad a schvalte odměnu znovu.';
const schvalte = (splatnost) => `Schvalte odměnu, zaplatit ji máte do ${ceskeDatum(splatnost)}.`;
const zaplatte = (splatnost) => `Zaplaťte odměnu do ${ceskeDatum(splatnost)}. QR kód je u odměny.`;

const text = (html) => html.replace(/<(style|title|head)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const otisk = (email) => createHash('sha256').update(email).digest('hex').slice(0, 12);

describe('plánovač odměn', { skip: PRESKOCIT }, () => {
  let sql; let od;
  const eshopy = [];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    od = odmenyKTestu(sql);
  });
  after(async () => {
    if (!sql) return;
    await sql`
      DELETE FROM notification_log WHERE event_type = 'pletarky_odmena' AND split_part(event_key, ':', 2) IN (
        SELECT o.id::text FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id WHERE q.shop_id = ANY(${eshopy}))`;
    await od.uklid();
    await sql.end();
  });

  /** Vlastní e-shop každého testu: tik nad ním cizí odměny nevidí. */
  async function eshop(nastaveni = {}) {
    const shop = await od.eshop({ penezenka_odkaz: PENEZENKA, ...nastaveni });
    eshopy.push(shop.id);
    return shop;
  }
  /** Pošta, upozornění a PDF naoko. pred(zprava, kolikátá) může poštu shodit. */
  function naoko({ pred = async () => {} } = {}) {
    const s = { zpravy: [], upozorneni: [], pdf: 0, zaznamy: [], pauzy: 0 };
    const zapis = (uroven) => (...co) => s.zaznamy.push([uroven, ...co]);
    s.log = { info: zapis('info'), warn: zapis('warn'), error: zapis('error') };
    s.volby = {
      znacka: async (id) => ({ brand: (await sql`SELECT * FROM shops WHERE id = ${id}`)[0] }),
      posli: async (z) => { s.zpravy.push(z); await pred(z, s.zpravy.length); return { id: 'x' }; },
      push: async (komu, zprava) => { s.upozorneni.push({ ...komu, ...zprava }); return { odeslano: 1, selhalo: 0, duvod: '' }; },
      pdf: async () => { s.pdf += 1; return new Uint8Array(Buffer.from('%PDF')); },
      cekej: async () => { s.pauzy += 1; },
    };
    return s;
  }
  const tik = (shop, s, volby = {}, plan = tikOdmen) => plan(s.log, { sql, shopId: shop.id, now: NOW, ...s.volby, ...volby });
  /** Věty upozornění, která přišla při tiku v tu chvíli. */
  const vChvili = (shop, s) => async (kdyz) => {
    const pred = s.upozorneni.length;
    await tik(shop, s, { now: typeof kdyz === 'string' ? new Date(kdyz) : kdyz });
    return s.upozorneni.slice(pred).map((u) => u.body);
  };
  const zpravyK = (x) => sql`SELECT * FROM pletarky_zpravy WHERE osloveni_id = ${x.o} ORDER BY id`;
  /** Záznamy připomínek k zakázce: [konec klíče, text]. */
  const zapsane = async (x) => (await sql`
    SELECT event_key, message FROM notification_log WHERE event_type = 'pletarky_odmena' AND event_key LIKE ${`odmena:${x.o}:%`} ORDER BY id`)
    .map((r) => [r.event_key.slice(`odmena:${x.o}:`.length), r.message]);
  const radek = async (x) => (await nactiZakazky(sql, { osloveniIds: [x.o] }))[0];
  const krok = async (x) => krokOdmeny(await radek(x), { now: NOW });
  /** Druhý server: tentýž kód s vlastním příznakem, že tik běží. */
  const druhyServer = async (jmeno) => (await import(`../src/pletarky-odmeny.js?${jmeno}`)).tikOdmen;
  /** Čeká na schválení od 10. 3., zaplatit do 24. 3. Zákazník balík ještě nepřevzal. */
  const NA_CESTE = Object.freeze({ osloveni: { predano_at: kdy(-16), doruceno_at: null } });
  const ZRUSENA = Object.freeze({ stav: 'zrusena', osloveni: { stav: 'zrusena', predano_at: null, doruceno_at: null } });

  // ── Kam odměnu poslat ────────────────────────────────────────

  test('nevíme, kam odměnu poslat: pletařce odejde jeden e-mail, ani po restartu druhý, a karta řekne, že o tom ví', async () => {
    const shop = await eshop();
    const x = await od.zakazka(shop, { udaje: null });
    const s = naoko();
    await tik(shop, s);
    const [m, ...dalsi] = await zpravyK(x);
    assert.deepEqual([dalsi.length, m.druh, m.klic, m.pokusu, m.chyba], [0, 'zbyva', 'udaje', 1, '']);
    assert.deepEqual(m.data, { duvod: 'udaje', cislo: x.p.cislo, coUplest: 'Čepice', doklad: 'doklad', udajeChybi: true, penezenka: PENEZENKA });
    const [{ brand, html, ...e }] = s.zpravy;
    assert.equal(brand.id, shop.id);
    assert.deepEqual(e, { to: x.pl.email, subject: 'Kam máme poslat odměnu?', idempotencyKey: `pletarka-zprava-${m.id}-${otisk(x.pl.email)}` });
    assert.ok(text(html).includes(`odměna za zakázku ${x.p.cislo} (Čepice) je na řadě. Vyplňte si prosím v účtu, kam ji máme poslat. Otevřít Peněženku`), text(html));
    assert.ok(html.includes(`href="${PENEZENKA}"`));
    assert.equal((await krok(x)).text, `${NEVYPLNILA} Napsali jsme jí o tom ${ceskeDatum(prazskeDatum(m.odeslano_at))}.`);
    assert.equal(zpravaUdaje(await radek(x), { now: NOW }), null, 'co odešlo, na řadě už není');

    await tik(shop, s);
    await tik(shop, s, {}, await druhyServer('po-restartu'));
    assert.deepEqual([s.zpravy.length, s.upozorneni.length], [1, 1]);
    // Když vyplní údaje, je na tahu obsluha. Schválení už připomenuté bylo.
    await sql`INSERT INTO pletarky_vyplatni_udaje ${sql({ pletarka_id: x.pl.id, ...UDAJE })}`;
    await tik(shop, s);
    assert.deepEqual([s.zpravy.length, s.upozorneni.length, (await krok(x)).kod], [1, 1, 'odmena']);
  });

  test('pletařce nic, dokud odměna není na řadě, když už údaje máme a když se na částce teprve domluví', async () => {
    const shop = await eshop();
    const s = naoko();
    const bezUdaju = (volby) => od.zakazka(shop, { udaje: null, ...volby });
    await bezUdaju({ osloveni: { predano_at: kdy(-15), doruceno_at: null } }); // schválit půjde až zítra
    await bezUdaju({ stav: 'prize_odeslana', osloveni: { predano_at: null, doruceno_at: null } }); // plete
    await od.zakazka(shop);
    const [cast, dohoda] = [await bezUdaju(ZRUSENA), await bezUdaju({ ...ZRUSENA, osloveni: { ...ZRUSENA.osloveni, duvod_zruseni: 'dohoda' } })];
    const schvalena = await od.zakazka(shop);
    await od.schval(schvalena);
    await sql`DELETE FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${schvalena.pl.id}`;
    const vyresena = await bezUdaju();
    assert.equal((await bezOdmeny(sql, { osloveniId: vyresena.o, duvod: 'Zkouška', now: NOW })).ok, true);
    await tik(shop, s);
    assert.deepEqual(s.zpravy, []);
    // Obsluha se o části odměny dozví, že se na ní má domluvit.
    for (const x of [cast, dohoda]) {
      assert.deepEqual(s.upozorneni.filter((u) => u.url.endsWith(`/${x.o}`)).map((u) => u.body), [DOMLUVTE]);
      assert.deepEqual(await zapsane(x), [['schvalit', DOMLUVTE]], 'bez předání splatnost ještě není');
    }
    assert.deepEqual(await zapsane(vyresena), []);
  });

  test('výpadek pošty: třikrát pod stejným klíčem, potom už samo ne a karta řekne, ať jí napíšou', async () => {
    const shop = await eshop();
    const x = await od.zakazka(shop, { udaje: null });
    const nejiste = Object.assign(new Error('timeout'), { resendName: 'application_error', statusCode: null });
    const s = naoko({ pred: async (_z, kolikata) => { throw kolikata === 1 ? nejiste : new Error('limit na 777 123 456'); } });
    await tik(shop, s);
    assert.equal((await zpravyK(x))[0].chyba, NEJISTE);
    for (let i = 0; i < 3; i++) await tik(shop, s);
    const [m] = await zpravyK(x);
    assert.deepEqual([s.zpravy.length, m.pokusu, m.odeslano_at, m.chyba], [3, 3, null, 'limit na …']);
    assert.equal(new Set(s.zpravy.map((z) => JSON.stringify([z.idempotencyKey, z.html]))).size, 1, 'co pošta přijala, podruhé nedoručí');
    assert.equal((await krok(x)).text, `${NEVYPLNILA} E-mail o tom se jí nepodařilo poslat (limit na …), napište jí sami.`);
    assert.deepEqual(s.upozorneni.map((u) => u.body), [NEVYPLNILA], 'obsluha jen jednou a bez chyby pošty');
    // Pošta se vzpamatovala už po prvním pokusu: druhý ho dokončí a dál nic.
    const dalsi = await od.zakazka(shop, { udaje: null });
    const t = naoko({ pred: async (_z, kolikata) => { if (kolikata === 1) throw nejiste; } });
    for (let i = 0; i < 3; i++) await tik(shop, t);
    assert.deepEqual([t.zpravy.length, (await zpravyK(dalsi))[0].odeslano_at !== null, t.upozorneni.length], [2, true, 1]);
  });

  test('dva servery naráz: jeden e-mail a jedno upozornění', async () => {
    const shop = await eshop();
    const x = await od.zakazka(shop, { udaje: null });
    const s = naoko();
    const [prvni, druhy] = [await druhyServer('prvni'), await druhyServer('druhy')];
    await soubeh(sql, (tx) => tx`SELECT 1 FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`,
      [prvni, druhy].map((plan) => (db) => tik(shop, s, { sql: db }, plan)));
    assert.deepEqual([s.zpravy.length, s.upozorneni.length, (await zapsane(x)).length, (await zpravyK(x)).length], [1, 1, 3, 1]);
    assert.deepEqual(s.zaznamy.filter(([uroven]) => uroven === 'error'), []);
  });

  test('na jednom serveru se tiky nepotkají', async () => {
    const shop = await eshop();
    for (let i = 0; i < 2; i++) await od.zakazka(shop, { udaje: null });
    let uvnitr = 0;
    // Druhý tik začne, když první posílá první e-mail. Pustit ho, pošle ten druhý.
    const s = naoko({ pred: async () => { await tik(shop, s, { posli: async () => { uvnitr += 1; } }); } });
    await tik(shop, s);
    assert.deepEqual([s.zpravy.length, uvnitr], [2, 0]);
    // Po chybě uprostřed příští tik zase běží.
    await assert.rejects(tikOdmen(s.log, { sql: null }));
    await od.zakazka(shop, { udaje: null });
    const t = naoko();
    await tik(shop, t);
    assert.equal(t.zpravy.length, 1);
  });

  // ── Připomínky ───────────────────────────────────────────────

  test('připomínky: jakmile jde schválit, tři dny před splatností a v den splatnosti, každá jednou a jen od 8 do 20 h', async () => {
    const shop = await eshop();
    const x = await od.zakazka(shop, NA_CESTE);
    const s = naoko();
    const v = vChvili(shop, s);
    const veta = schvalte(den(14));
    assert.deepEqual(await v(kdy(-1)), [], 'schválit ještě nejde');
    assert.deepEqual(await v(`${DNES}T06:59:00Z`), [], 'v 7:59 ještě ne');
    assert.deepEqual(await v(`${DNES}T07:00:00Z`), [veta]);
    for (const kdyz of [NOW, kdy(1), kdy(10), `${den(10)}T23:30:00Z`, `${den(11)}T06:59:00Z`]) assert.deepEqual(await v(kdyz), [], String(kdyz));
    assert.deepEqual(await v(kdy(11)), [veta], 'tři dny předem');
    for (const kdyz of [`${den(11)}T18:59:00Z`, kdy(12), kdy(13), `${den(14)}T19:00:00Z`]) assert.deepEqual(await v(kdyz), [], String(kdyz));
    assert.deepEqual(await v(kdy(15)), [veta], 'v den splatnosti, nebo jakmile to potom jde');
    assert.deepEqual(await v(kdy(40)), []);
    assert.deepEqual(s.upozorneni[0], {
      pravo: 'ucetnictvi.odmeny-pletarek', pref: 'nova_poptavka', title: `Odměna pletařce – ${x.p.cislo}`, body: veta, url: `/ucetnictvi/odmeny-pletarek/schvalit/${x.o}`,
    });
    assert.deepEqual(await zapsane(x), [['schvalit', veta], [`pred:${den(14)}`, veta], [`den:${den(14)}`, veta]]);
    assert.deepEqual(s.zpravy, [], 'pletařce nic, údaje má vyplněné');
  });

  test('sejde se jich víc najednou: odejde poslední a ostatní se jen zapíšou; nová splatnost připomene znovu', async () => {
    const shop = await eshop();
    const x = await od.zakazka(shop); // převzatá před 16 dny, splatnost je dva dny pryč
    const s = naoko();
    const v = vChvili(shop, s);
    assert.deepEqual(await v(NOW), [schvalte(den(-2))]);
    assert.deepEqual((await zapsane(x)).map(([klic]) => klic), ['schvalit', `pred:${den(-2)}`, `den:${den(-2)}`]);
    assert.deepEqual(await v(kdy(1)), []);
    // Obsluha opravila den převzetí a lhůta se posunula.
    await sql`UPDATE poptavky_pletarky SET doruceno_at = ${kdy(-10)} WHERE id = ${x.o}`;
    assert.deepEqual(await v(kdy(1)), [schvalte(den(4))]);
    assert.deepEqual((await zapsane(x)).map(([klic]) => klic).slice(3), [`pred:${den(4)}`]);
  });

  test('schválená: připomene platbu s odkazem na odměnu; po zaplacení nic, ani podle ručně zapsaného dne', async () => {
    const shop = await eshop();
    const s = naoko();
    const [a, b, c] = [await od.zakazka(shop, NA_CESTE), await od.zakazka(shop, NA_CESTE), await od.zakazka(shop, NA_CESTE)];
    const [oa, ob, oc] = [await od.schval(a), await od.schval(b), await od.schval(c)];
    const ke = (x) => s.upozorneni.filter((u) => u.title.endsWith(x.p.cislo)).map((u) => [u.body, u.url]);
    const pripominka = (o) => [zaplatte(den(14)), `/ucetnictvi/odmeny-pletarek/${o.publicId}`];
    await tik(shop, s, { now: kdy(10) });
    assert.deepEqual(s.upozorneni, []);
    await od.zaplat(await od.odmena(ob.id), { dne: den(10) });
    await tik(shop, s, { now: kdy(11) });
    assert.deepEqual([ke(a), ke(b), ke(c)], [[pripominka(oa)], [], [pripominka(oc)]]);
    assert.equal((await zapsatPlatbu(sql, { id: oc.id, dne: den(12), duvod: 'Zkouška', now: kdy(12) })).ok, true);
    await tik(shop, s, { now: kdy(14) });
    assert.deepEqual([ke(a), ke(b), ke(c)], [[pripominka(oa), pripominka(oa)], [], [pripominka(oc)]]);
    assert.deepEqual((await zapsane(a)).map(([klic]) => klic), [`pred:${den(14)}`, `den:${den(14)}`], 'schválit už není co');
  });

  test('faktura vedená jako zaplacená, platba nikde: připomínka chce ověřit, jestli peníze už neodešly', async () => {
    const shop = await eshop();
    const s = naoko();
    const v = vChvili(shop, s);
    const x = await od.zakazka(shop, { ...NA_CESTE, ...S_VYUCTOVANIM });
    const { id } = await od.schval(x);
    await sql`UPDATE accounting_invoices SET status = 'Zaplacena' WHERE id = ${(await od.odmena(id)).invoice_id}`;
    assert.deepEqual([await v(kdy(11)), await v(kdy(14))], [[OVERTE], [OVERTE]]);
  });

  test('doklad nesedí nebo se změnil účet: připomínka k platbě nevybízí, po vyřízení ano', async () => {
    const shop = await eshop();
    const s = naoko();
    const v = vChvili(shop, s);
    const x = await od.zakazka(shop, NA_CESTE);
    const { id, publicId } = await od.schval(x);
    assert.equal((await ulozNesouhlas(sql, { shopId: shop.id, contactId: x.pl.contact_id, publicId, text: 'Nesedí částka' })).ok, true);
    assert.deepEqual(await v(kdy(11)), [NESEDI]);
    assert.equal((await vyriditNesouhlas(sql, { id })).ok, true);
    assert.deepEqual(await v(kdy(14)), [zaplatte(den(14))]);

    const druha = await od.zakazka(shop, NA_CESTE);
    const schvalena = await od.schval(druha);
    await sql`UPDATE pletarky_vyplatni_udaje SET ucet = ${JINY_UCET}, iban = ${JINY_IBAN} WHERE pletarka_id = ${druha.pl.id}`;
    assert.deepEqual(await v(kdy(14)), [ZMENILA_UCET]);
    // Obsluha doklad zrušila. K platbě se připomínalo, schválit ještě ne.
    assert.equal((await zrusitOdmenu(sql, { id: schvalena.id, duvod: 'Jiný účet', now: kdy(14), ...s.volby })).ok, true);
    assert.deepEqual([await v(kdy(14)), await v(kdy(15))], [[schvalte(den(14))], []]);
  });

  test('hotová zakázka bez zapsaného předání: hned se připomene, ať ho zapíšou, a schválení potom zvlášť', async () => {
    const shop = await eshop();
    const s = naoko();
    const v = vChvili(shop, s);
    const x = await od.zakazka(shop, { stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } });
    assert.deepEqual([await v(NOW), await v(kdy(1))], [[PREDANI], []]);
    assert.equal(s.upozorneni[0].url, `/ucetnictvi/odmeny-pletarek/schvalit/${x.o}`);
    await sql`UPDATE poptavky_pletarky SET predano_at = ${kdy(-16)} WHERE id = ${x.o}`;
    assert.deepEqual(await v(kdy(1)), [schvalte(den(14))]);
    assert.deepEqual((await zapsane(x)).map(([klic]) => klic), ['predani', 'schvalit']);
  });

  test('vlastní faktura a chybějící údaje: připomínka řekne, na co se čeká', async () => {
    const shop = await eshop();
    const s = naoko();
    const v = vChvili(shop, s);
    await od.zakazka(shop, { ...NA_CESTE, profil: { ico: '27082440' }, udaje: { narozeni: null } });
    assert.deepEqual(await v(NOW), ['Čekáme na její fakturu. Až přijde, přiřaďte ji.']);
    await od.zakazka(shop, { ...NA_CESTE, ...S_VYUCTOVANIM, udaje: { ...S_VYUCTOVANIM.udaje, ucet: '', iban: '' } });
    assert.deepEqual(await v(NOW), [NEVYPLNILA]);
    assert.ok(text(s.zpravy[0].html).includes('Bez účtu stačí odepsat jméno, sídlo a číslo účtu.'));
  });

  test('bez odkazu do Peněženky ani s vypnutými výrobními kroky neodejde nic; po vyplnění odkazu ano', async () => {
    const [bezOdkazu, vypnuty] = [await eshop({ penezenka_odkaz: '' }), await eshop()];
    const s = naoko();
    const zakazky = [await od.zakazka(bezOdkazu, { udaje: null }), await od.zakazka(vypnuty, { udaje: null })];
    await sql`UPDATE shop_poptavky SET vyrobni_kroky = FALSE WHERE shop_id = ${vypnuty.id}`;
    for (const shop of [bezOdkazu, vypnuty]) await tik(shop, s);
    assert.deepEqual([s.zpravy, s.upozorneni], [[], []]);
    for (const x of zakazky) assert.deepEqual([(await zpravyK(x)).length, await zapsane(x)], [0, []]);
    await sql`UPDATE shop_poptavky SET penezenka_odkaz = ${PENEZENKA} WHERE shop_id = ${bezOdkazu.id}`;
    await tik(bezOdkazu, s);
    assert.deepEqual([s.zpravy.length, s.upozorneni.length], [1, 1]);
  });

  test('chyba u jedné odměny další nezastaví; mezi e-maily je pauza', async () => {
    const shop = await eshop();
    const [vadna, dobra, dalsi] = [await od.zakazka(shop, { udaje: null }), await od.zakazka(shop, { udaje: null }), await od.zakazka(shop, { udaje: null })];
    let transakci = 0;
    const rozbita = new Proxy(sql, {
      get: (cil, klic) => (klic === 'begin' ? (prace) => ((transakci += 1) === 1 ? Promise.reject(new Error('spojení spadlo')) : cil.begin(prace)) : cil[klic]),
    });
    const s = naoko();
    await tik(shop, s, { sql: rozbita });
    assert.deepEqual(s.zpravy.map((z) => z.to), [dobra.pl.email, dalsi.pl.email]);
    assert.equal(s.pauzy, 1);
    assert.deepEqual(s.zaznamy.filter(([uroven]) => uroven === 'error'), [['error', { osloveni: vadna.o, chyba: 'spojení spadlo' }, 'Odměnu pletařky nejde zpracovat']]);
    await tik(shop, s);
    assert.equal(s.zpravy.length, 3, 'příště přijde na řadu i ta první');
  });

  test('upozornění nedojde nikomu, nebo selže: připomínka zůstane zapsaná, e-mail pletařce odejde', async () => {
    const shop = await eshop();
    const x = await od.zakazka(shop, { udaje: null });
    const s = naoko();
    await tik(shop, s, { push: async () => { throw new Error('služba neodpovídá'); } });
    assert.deepEqual([s.zpravy.length, (await zapsane(x)).length], [1, 3]);
    await od.zakazka(shop);
    await tik(shop, s, { push: async () => ({ odeslano: 0, selhalo: 0, duvod: 'nikdo nemá zařízení' }) });
    assert.deepEqual(s.zaznamy.filter(([uroven]) => uroven !== 'info').map(([uroven, udaj, veta]) => [uroven, udaj.chyba ?? udaj.duvod, veta]), [
      ['error', 'služba neodpovídá', 'Upozornění na odměnu pletařky selhalo'], ['warn', 'nikdo nemá zařízení', 'Upozornění na odměnu pletařky neodešlo'],
    ]);
  });

  test('v logu, v upozorněních ani v jejich záznamu není jméno, adresa, účet ani částka', async () => {
    const shop = await eshop();
    const s = naoko({ pred: async (z) => { throw new Error(`odmítnuto pro ${z.to}`); } });
    const zakazky = [await od.zakazka(shop, { udaje: { ucet: '', iban: '' } }), await od.zakazka(shop), await od.zakazka(shop, NA_CESTE)];
    await od.schval(zakazky[2]);
    await tik(shop, s);
    await tik(shop, s, { now: kdy(14) });
    const zbylo = JSON.stringify([s.zaznamy, s.upozorneni, await Promise.all(zakazky.map(zapsane))]);
    assert.ok(s.upozorneni.length >= 3 && s.zaznamy.length >= 3);
    for (const x of zakazky) assert.ok(!zbylo.includes(x.pl.email));
    for (const udaj of ['Drahomíra', 'Smyšlená', UDAJE.ulice, UDAJE.ucet, UDAJE.iban, '5399', UDAJE.narozeni]) assert.ok(!zbylo.includes(udaj), udaj);
    assert.doesNotMatch(zbylo, /800|Kč/);
  });

  // ── Doklady ──────────────────────────────────────────────────

  test('doklad bez PDF nebo e-mailu dokončí; čerstvě schválený nechá obrazovce a po dni už to samo nezkouší', async () => {
    const shop = await eshop({ penezenka_odkaz: '' });
    const minut = (n) => new Date(NOW.getTime() + n * 60_000);
    const s = naoko();
    const { id } = await od.schval(await od.zakazka(shop));
    await tik(shop, s, { now: minut(1) });
    assert.deepEqual([s.pdf, s.zpravy.length], [0, 0], 'obrazovka ho zrovna posílá');
    await tik(shop, s, { now: minut(5) });
    await tik(shop, s, { now: minut(10) });
    assert.deepEqual([s.pdf, s.zpravy.length, (await od.odmena(id)).odeslano_at !== null], [1, 1, true]);

    const vypadek = naoko({ pred: async () => { throw new Error('výpadek'); } });
    const [zkousena, stara, odlozena] = [await od.schval(await od.zakazka(shop)), await od.schval(await od.zakazka(shop)), await od.schval(await od.zakazka(shop))];
    for (const o of [zkousena, stara]) await dokoncitDoklad(sql, o.id, vypadek.volby);
    const pokusu = async () => [(await od.odmena(zkousena.id)).pokusu, (await od.odmena(stara.id)).pokusu, (await od.odmena(odlozena.id)).pokusu];
    assert.deepEqual(await pokusu(), [1, 1, 0]);
    // Den po schválení pošta klíč opakování zapomněla. První pokus ale nic poslat nemohl, ten udělá kdykoli.
    await sql`UPDATE pletarky_odmeny SET schvaleno_at = schvaleno_at - INTERVAL '1 minute' WHERE id = ANY(${[stara.id, odlozena.id]})`;
    await tik(shop, vypadek, { now: minut(24 * 60 - 1) });
    assert.deepEqual(await pokusu(), [2, 1, 1]);
    await tik(shop, vypadek, { now: minut(24 * 60) });
    assert.deepEqual(await pokusu(), [2, 1, 1], 'dál jen ručně');
    // Ručně ano, i potom, a v noci dokončuje taky.
    assert.equal((await dokoncitDoklad(sql, stara.id, { ...s.volby, znovu: true })).ok, true);
    const nocni = await od.schval(await od.zakazka(shop));
    const pred = s.zpravy.length;
    await tik(shop, s, { now: new Date(`${DNES}T23:30:00Z`) });
    assert.deepEqual([s.zpravy.length - pred >= 1, (await od.odmena(nocni.id)).odeslano_at !== null], [true, true]);
  });

  test('třikrát a dost; doklad, který se zrovna posílá, zrušený ani vlastní fakturu nebere', async () => {
    const shop = await eshop({ penezenka_odkaz: '' });
    const pozdeji = new Date(NOW.getTime() + 3_600_000);
    const vypadek = naoko({ pred: async () => { throw new Error('výpadek'); } });
    await od.schval(await od.zakazka(shop));
    for (let i = 0; i < 5; i++) await tik(shop, vypadek, { now: pozdeji });
    assert.deepEqual([vypadek.zpravy.length, vypadek.pdf], [3, 1]);
    const [posilaSe, zrusena] = [await od.schval(await od.zakazka(shop)), await od.schval(await od.zakazka(shop))];
    await sql`UPDATE pletarky_odmeny SET pokusu = 1, pokus_at = NOW() WHERE id = ${posilaSe.id}`;
    await sql`UPDATE pletarky_odmeny SET stav = 'storno' WHERE id = ${zrusena.id}`;
    const s = naoko();
    await tik(shop, s, { now: pozdeji });
    assert.deepEqual([s.zpravy, s.pdf, s.zaznamy], [[], 0, []]);
    // Pokus bez výsledku (spadlý server) po deseti minutách dokončí.
    await sql`UPDATE pletarky_odmeny SET pokus_at = NOW() - INTERVAL '11 minutes' WHERE id = ${posilaSe.id}`;
    await tik(shop, s, { now: pozdeji });
    assert.deepEqual([s.zpravy.length, s.pauzy], [1, 0], 'na ten třikrát zkoušený se už ani nesahá');
  });

  // ── Nesedí to ────────────────────────────────────────────────

  test('pletařka napsala Nesedí to: upozornění bez jejího textu, s odkazem na odměnu', async () => {
    const shop = await eshop();
    const x = await od.zakazka(shop);
    const { id, publicId } = await od.schval(x);
    const s = naoko();
    await oznamNesouhlas(sql, id, { push: s.volby.push, log: s.log });
    assert.deepEqual(s.upozorneni, [{
      pravo: 'ucetnictvi.odmeny-pletarek', pref: 'nova_poptavka', title: `Odměna pletařce – ${x.p.cislo}`, body: NESEDI, url: `/ucetnictvi/odmeny-pletarek/${publicId}`,
    }]);
    // Selhat může upozornění i databáze, zápis pletařky tím neprochází.
    await oznamNesouhlas(sql, id, { push: async () => { throw new Error('výpadek'); }, log: s.log });
    await oznamNesouhlas(() => { throw new Error('výpadek'); }, id, { push: s.volby.push, log: s.log });
    await oznamNesouhlas(sql, 0, { push: s.volby.push, log: s.log });
    assert.deepEqual([s.upozorneni.length, s.zaznamy.map(([uroven]) => uroven)], [1, ['error', 'error']]);
  });

  test('plánovač volá odměny až po zakázkách a jejich chyba ho nezastaví', () => {
    const zdroj = readFileSync(new URL('../src/pletarky-rozeslani.js', import.meta.url), 'utf8');
    const planovac = zdroj.slice(zdroj.indexOf('export function startRozeslaniScheduler'));
    assert.match(planovac, /await tikZakazek\(log\)\.catch\([\s\S]*await import\('\.\/pletarky-odmeny\.js'\)\.then\(\(\{ tikOdmen \}\) => tikOdmen\(log\)\)\.catch\(/);
  });
});
