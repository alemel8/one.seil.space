// Doklad o odměně a vyúčtování: co na nich stojí (views/pdf/odmena.ejs), jejich
// dokončení (PDF jako příloha, potom e-mail) a e-maily o odměně. Hlídá se:
//
//  - text dokladu větu po větě, celé číslo účtu ani důvod na něm nejsou, na
//    vyúčtování ani zmínka o dani;
//  - jméno a adresu píše pletařka sama, značky HTML se v dokladu ani e-mailu
//    neprovedou;
//  - dokončení jde zopakovat a nic nezdvojí: hotové PDF se použije znovu, e-mail
//    má pořád stejný klíč opakování, dvě práce naráz pošlou jeden;
//  - zrušený doklad PDF nedostane a nikam neodejde.
//
// Část nad databází potřebuje místní databázi, PDF i pošta jsou naoko, soubory
// a smyšlené údaje po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-doklad.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { soubeh } from './pomocnici/soubeh.js';
import { DNES, ICO, JINY_UCET, NOW, S_VYUCTOVANIM, UDAJE, den, kdy, odmenyKTestu } from './pomocnici/odmeny.js';
import { MEDIA_DIR } from '../src/attachments.js';
import { emailDokladu, emailZmenyUctu, emailZrusenehoDokladu } from '../src/pletarky-emaily.js';
import { bezOdmeny, dokoncitDoklad, posliZmenuUctu, priraditFakturu, ulozUdaje, zapsatPlatbu, zrusitOdmenu } from '../src/pletarky-odmeny.js';
import { NEJISTE } from '../src/pletarky-postup.js';
import { smazatPletarku } from '../src/pletarky.js';
import { renderOdmenaHtml } from '../src/pdf.js';
import { zapisUdalost } from '../src/poptavky.js';

/** Text, jak ho člověk na dokladu nebo v e-mailu přečte. */
const text = (html) => html.replace(/<(style|title|head)[\s\S]*?<\/\1>/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;|\u00a0/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#34;|&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();
const ZNACKY = '<b>Jana</b> & "syn" <script>alert(1)</script>';

// ── Doklad ─────────────────────────────────────────────────────

describe('text dokladu', () => {
  const issuer = { name: 'Firma s.r.o.', ico: '12345678', dic: 'CZ12345678', address: 'Ulice 1', zip: '110 00', city: 'Praha', country: '' };
  const odmena = (data = {}) => ({
    druh: 'doklad', cislo: 'OD27-0001', vs: '97270001', castka: '1500.00', k_vyplate: '1500.00', duvod: 'Tajný důvod', predmet: 'Upletení kusu z příze objednatele: čepice, 1 kus',
    poptavka_cislo: 'POP27-0012', predano: '2027-03-04', vystaveno: '2027-03-22', splatnost: '2027-04-03',
    prijemce: { ...UDAJE, ico: '', platceDph: false, zivnost: null, ujednano: null }, ...data,
  });
  const podklady = (data = {}, dalsi = {}) => ({
    issuer, odmena: odmena(data), smlouva: { potvrzena: '2027-01-05' }, ucetKonec: '5399/0800', schvalil: 'Olga Obsluhová, 22. 3. 2027 v 10:15', ...dalsi,
  });
  const vyuctovani = { druh: 'vyuctovani', cislo: '2027-012-003', vs: '2027012003' };
  const prijemce = (data = {}) => ({ ...UDAJE, narozeni: null, ico: ICO, platceDph: false, zivnost: 'plati', ujednano: { kdy: '2027-01-02T23:30:00.000Z', zneni: '2026-12-28' }, ...data });

  test('Doklad o odměně: všechno v pořadí a doslova', async () => {
    const html = await renderOdmenaHtml(podklady());
    assert.equal(text(html), [
      'Firma s.r.o. Doklad o odměně za dílo OD27-0001',
      'Objednatel Firma s.r.o. Ulice 1 110 00 Praha Česká republika IČO 12345678 · DIČ CZ12345678',
      'zapsaná v obchodním rejstříku vedeném Městským soudem v Praze, oddíl C, vložka 244721',
      'Zhotovitel Drahomíra Smyšlená Vymyšlená 12 198 76 Tajnov Datum narození 23. 11. 1979',
      'Zakázka POP27-0012, smlouva potvrzená 5. 1. 2027',
      'Předmět Upletení kusu z příze objednatele: čepice, 1 kus',
      'Částka 1 500 Kč Dílo předáno 4. 3. 2027 Vystaveno 22. 3. 2027 Splatnost 3. 4. 2027',
      'Platba převodem na účet zhotovitele končící 5399/0800, variabilní symbol 97270001',
      'Schválil a zaúčtoval Olga Obsluhová, 22. 3. 2027 v 10:15',
      'Zhotovitel nejedná jako podnikatel. Z odměny se nesráží daň ani pojistné.',
      'Firma s.r.o. · IČO 12345678 · DIČ CZ12345678',
    ].join(' '));
    assert.match(html, /<title>Doklad o odměně za dílo OD27-0001<\/title>/);
    for (const tajne of [UDAJE.ucet, UDAJE.iban, '2000145399', 'Tajný důvod']) assert.ok(!html.includes(tajne), tajne);
  });

  test('vyúčtování: IČO, neplátce a ujednání, nikde nic o dani ani datum narození', async () => {
    const html = await renderOdmenaHtml(podklady({ ...vyuctovani, prijemce: prijemce() }));
    assert.equal(text(html), [
      'Firma s.r.o. Vyúčtování 2027-012-003',
      'Objednatel (odběratel) Firma s.r.o. Ulice 1 110 00 Praha Česká republika IČO 12345678 · DIČ CZ12345678',
      'zapsaná v obchodním rejstříku vedeném Městským soudem v Praze, oddíl C, vložka 244721',
      `Zhotovitel (dodavatel) Drahomíra Smyšlená Vymyšlená 12 198 76 Tajnov IČO ${ICO} Fyzická osoba zapsaná v živnostenském rejstříku Dodavatel není plátcem DPH`,
      'Zakázka POP27-0012, smlouva potvrzená 5. 1. 2027',
      'Předmět Upletení kusu z příze objednatele: čepice, 1 kus',
      'Částka 1 500 Kč Dílo předáno 4. 3. 2027 Vystaveno 22. 3. 2027 Splatnost 3. 4. 2027',
      'Platba převodem na účet zhotovitele končící 5399/0800, variabilní symbol 2027012003',
      'Schválil a zaúčtoval Olga Obsluhová, 22. 3. 2027 v 10:15',
      'Doklad vystavil odběratel na základě ujednání ze dne 3. 1. 2027.',
      'Firma s.r.o. · IČO 12345678 · DIČ CZ12345678',
    ].join(' '), 'den ujednání je pražský');
    assert.doesNotMatch(text(html), /\bdaň|\bdaně|sazb|základ daně|narození|nejedná jako podnikatel/i);
  });

  test('živnost: věta o rejstříku chybí, jen když ji ARES popřel', async () => {
    const veta = 'Fyzická osoba zapsaná v živnostenském rejstříku';
    for (const [zivnost, je] of [['plati', true], ['prerusena', true], ['nezjisteno', true], [null, true], ['zanikla', false], ['neni', false]]) {
      assert.equal(text(await renderOdmenaHtml(podklady({ ...vyuctovani, prijemce: prijemce({ zivnost }) }))).includes(veta), je, String(zivnost));
    }
  });

  test('bez předání řádek není; zakázka z doby před závazným potvrzením; den neznáme', async () => {
    const bez = text(await renderOdmenaHtml(podklady({ predano: null }, { smlouva: { dohodnuto: '2026-11-30' } })));
    assert.ok(!bez.includes('Dílo předáno'));
    assert.match(bez, /Zakázka POP27-0012, dohodnuto 30\. 11\. 2026 Předmět/);
    assert.match(text(await renderOdmenaHtml(podklady({}, { smlouva: null }))), /Zakázka POP27-0012 Předmět/);
  });

  test('značky ve jméně a adrese jsou text; neúplná firma nic nerozbije', async () => {
    const html = await renderOdmenaHtml(podklady({ predmet: ZNACKY, prijemce: { ...UDAJE, jmeno: ZNACKY, ulice: ZNACKY, mesto: ZNACKY } }, { schvalil: ZNACKY }));
    assert.doesNotMatch(html, /<script|<b>/);
    assert.equal(text(html).split(ZNACKY).length - 1, 5);
    assert.match(text(await renderOdmenaHtml(podklady({}, { issuer: { name: 'Firma' } }))), /^Firma Doklad .* pojistné\. Firma$/);
  });

  test('částka s haléři i bez', async () => {
    for (const [castka, ceka] of [['1.00', '1 Kč'], ['12345.00', '12 345 Kč'], ['800.50', '800,50 Kč']]) {
      assert.ok(text(await renderOdmenaHtml(podklady({ castka }))).includes(`Částka ${ceka} `), castka);
    }
  });
});

// ── E-maily ────────────────────────────────────────────────────

describe('e-maily o odměně', () => {
  const brand = { id: 1, name: 'Dílna', url: 'https://www.na-miru-test.cz', email_from_name: 'Dílna', email_from_address: 'info@na-miru-test.cz' };
  const doklad = (data = {}) => emailDokladu({ brand, druh: 'doklad', cislo: 'OD27-0001', zakazka: 'POP27-0012', kVyplate: 1500, splatnost: '2027-04-03', ucetKonec: '5399/0800', ...data });

  test('doklad: kolik, kdy a kam, doslova; Peněženka jen s jejím odkazem', () => {
    const bez = doklad();
    assert.equal(bez.subject, 'Doklad o odměně OD27-0001');
    const t = text(bez.html);
    assert.ok(t.includes('odměnu 1 500 Kč za zakázku POP27-0012 vám pošleme do 3. 4. 2027 na účet končící 5399/0800 . Doklad je v příloze.'), t);
    assert.ok(t.includes('Když něco nesedí, napište nám.'));
    assert.doesNotMatch(bez.html, /Peněženk|Nesedí to/);
    const s = doklad({ druh: 'vyuctovani', cislo: '2027-012-003', penezenka: 'https://www.na-miru-test.cz/ucet/penezenka' });
    assert.equal(s.subject, 'Vyúčtování 2027-012-003');
    assert.ok(text(s.html).includes('Když něco nesedí, napište nám nebo klepněte v účtu na Nesedí to.'));
    assert.match(s.html, /<a [^>]*href="https:\/\/www\.na-miru-test\.cz\/ucet\/penezenka"[^>]*>\s*Otevřít Peněženku/);
  });

  test('změna účtu a zrušený doklad', () => {
    const zmena = emailZmenyUctu({ brand, ucetKonec: '5399/0800' });
    assert.equal(zmena.subject, 'Změnilo se číslo účtu pro výplatu');
    assert.ok(text(zmena.html).includes('odměny teď budeme posílat na účet končící 5399/0800 . Když o téhle změně nevíte, hned nám prosím napište.'));
    const DODATEK = 'U odměny, na kterou už doklad máte, se vám napřed ozveme.';
    assert.ok(!text(zmena.html).includes(DODATEK));
    assert.ok(text(emailZmenyUctu({ brand, ucetKonec: '5399/0800', maDoklad: true }).html).includes(DODATEK));
    const zruseny = emailZrusenehoDokladu({ brand, cislo: 'OD27-0001' });
    assert.equal(zruseny.subject, 'Doklad OD27-0001 jsme zrušili');
    assert.ok(text(zruseny.html).includes('tenhle doklad už neplatí. Když k zakázce bude nový, pošleme vám ho.'));
  });

  test('bez dlouhé pomlčky a bez provedených značek', () => {
    for (const { html, subject } of [doklad({ zakazka: ZNACKY, cislo: ZNACKY }), emailZmenyUctu({ brand, ucetKonec: ZNACKY }), emailZrusenehoDokladu({ brand, cislo: ZNACKY })]) {
      assert.doesNotMatch(html, /<script|<b>Jana/);
      assert.doesNotMatch(html + subject, /—/);
    }
  });
});

// ── Dokončení ──────────────────────────────────────────────────

describe('dokončení dokladu', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let kdo;
  const znacka = async () => ({ brand: { ...shop } });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    kdo = await od.uzivatel();
  });
  after(async () => {
    await od?.uklid();
    await sql?.end();
  });

  /** PDF a pošta naoko: { pdf, posli, tvorba, zpravy, zaznamy, log }. */
  function naoko({ pdfSpadne = false, postaSpadne = null } = {}) {
    const s = { tvorba: [], zpravy: [], zaznamy: [] };
    const zapis = (...co) => s.zaznamy.push(co);
    s.volby = {
      znacka, log: { info: zapis, warn: zapis, error: zapis },
      pdf: async (data) => { s.tvorba.push(data); if (pdfSpadne) throw Object.assign(new Error(`nejde ${UDAJE.jmeno}`), { code: 'EPDF' }); return new Uint8Array(Buffer.from(`%PDF ${data.odmena.cislo} ${s.tvorba.length}`)); },
      posli: async (z) => { s.zpravy.push(z); if (postaSpadne) throw postaSpadne; return { id: 'x' }; },
    };
    return s;
  }
  const dokonci = (id, s, volby = {}, db = sql) => dokoncitDoklad(db, id, { ...s.volby, ...volby });
  const priloha = async (o) => {
    const d = o.receipt_id ? await od.uctenkaPodleId(o.receipt_id) : await od.fakturaPodleId(o.invoice_id);
    return { soubor: d.attachment_path, mime: d.attachment_mime, velikost: d.attachment_size };
  };
  const obsah = async (soubor) => (await readFile(path.join(MEDIA_DIR, soubor))).toString();
  /** Soubory dokladu na disku. Složka běhy testů přežije a čísla začínají v nové databázi znovu, proto se porovnává se stavem předtím. */
  const souboryDokladu = async (cislo) => (await readdir(MEDIA_DIR).catch(() => [])).filter((n) => n.startsWith(`odmena-${cislo}_`));
  const otisk = (email) => createHash('sha256').update(email).digest('hex').slice(0, 12);

  test('PDF se uloží k dokladu a odejde e-mailem na dnešní adresu; podruhé nic', async () => {
    for (const [volby, nazev, predpona] of [[{}, 'Doklad o odměně', 'Doklad-o-odmene'], [S_VYUCTOVANIM, 'Vyúčtování', 'Vyuctovani']]) {
      const x = await od.zakazka(shop, volby);
      const { id, cislo } = await od.schval(x, { uzivatelId: kdo });
      const novaAdresa = `nova-${x.pl.email}`;
      await sql`UPDATE crm_contacts SET email = ${novaAdresa} WHERE id = ${x.pl.contact_id}`;
      const s = naoko();
      assert.deepEqual(await dokonci(id, s), { ok: true, bezeZmeny: false });
      const o = await od.odmena(id);
      assert.deepEqual([o.stav, o.chyba, o.pokusu, o.odeslano_at !== null, o.pokus_at !== null], ['schvalena', '', 1, true, true]);
      const { soubor, mime, velikost } = await priloha(o);
      const pdf = `%PDF ${cislo} 1`;
      assert.match(soubor, new RegExp(`^odmena-${cislo}_\\d+\\.pdf$`));
      assert.deepEqual([mime, velikost, await obsah(soubor)], ['application/pdf', pdf.length, pdf]);
      assert.equal(s.zpravy.length, 1);
      const [{ brand, html, ...zprava }] = s.zpravy;
      assert.equal(brand.id, shop.id);
      assert.deepEqual(zprava, {
        to: novaAdresa, subject: `${nazev} ${cislo}`, idempotencyKey: `odmena-${cislo}-${otisk(novaAdresa)}`,
        attachments: [{ filename: `${predpona}-${cislo}.pdf`, content: Buffer.from(pdf).toString('base64') }],
      });
      assert.ok(text(html).includes(`odměnu 800 Kč za zakázku ${x.p.cislo} vám pošleme do 10. 3. 2027 na účet končící 5399/0800`));
      assert.deepEqual(s.zaznamy, [[{ odmena: id, pokus: 1 }, 'Doklad o odměně pletařce odeslaný']]);

      for (const stari of ['0 minutes', '11 minutes']) {
        await sql`UPDATE pletarky_odmeny SET pokus_at = pokus_at - ${stari}::interval WHERE id = ${id}`;
        assert.deepEqual(await dokonci(id, s), { ok: true, bezeZmeny: true }, stari);
        assert.deepEqual(await dokonci(id, s, { znovu: true }), { ok: true, bezeZmeny: true }, 'ani Zkusit znovu hotový doklad nepošle podruhé');
      }
      assert.deepEqual([s.tvorba.length, s.zpravy.length, (await od.odmena(id)).pokusu], [1, 1, 1]);
      await sql`UPDATE crm_contacts SET email = ${x.pl.email} WHERE id = ${x.pl.contact_id}`;
    }
  });

  test('podklady pro PDF: z řádku odměny, ne z dnešních údajů', async () => {
    const x = await od.zakazka(shop);
    const { id, cislo } = await od.schval(x, { uzivatelId: kdo });
    await ulozUdaje(sql, x.pl.id, { jmeno: 'Jiná Osoba', ucet: JINY_UCET }, { now: NOW });
    await sql`UPDATE poptavky SET cislo = ${`${x.p.cislo}X`} WHERE id = ${x.p.id}`;
    const s = naoko();
    await dokonci(id, s);
    const [{ issuer, odmena, ...zbytek }] = s.tvorba;
    const [firma] = await sql`SELECT * FROM company_settings LIMIT 1`;
    assert.deepEqual(issuer, firma ?? {});
    assert.deepEqual(zbytek, { smlouva: { potvrzena: den(-40) }, ucetKonec: '5399/0800', schvalil: 'Olga Obsluhová, 10. 3. 2027 v 11:00' });
    assert.deepEqual([odmena.cislo, odmena.vs, odmena.castka, odmena.poptavka_cislo, odmena.predano, odmena.vystaveno, odmena.splatnost, odmena.prijemce.jmeno, odmena.prijemce.ucet],
      [cislo, `99${cislo.replace(/\D/g, '')}`, '800.00', x.p.cislo, den(-20), DNES, DNES, UDAJE.jmeno, UDAJE.ucet]);
    // Doklad z nich jde složit a nic z toho, co na něj nepatří, v něm není.
    const html = await renderOdmenaHtml(s.tvorba[0]);
    for (const tajne of [UDAJE.ucet, UDAJE.iban, 'Jiná Osoba']) assert.ok(!html.includes(tajne));
  });

  test('smlouva na dokladu: potvrzení, jinak den dohody, u zrušené bez potvrzení den výběru z historie', async () => {
    const BEZ = { potvrzeno_at: null, potvrzeni: null };
    const smlouvaZ = async (x, volby = {}) => {
      const s = naoko();
      await dokonci((await od.schval(x, volby)).id, s);
      return s.tvorba[0].smlouva;
    };
    assert.deepEqual(await smlouvaZ(await od.zakazka(shop, { osloveni: { potvrzeno_at: new Date('2027-01-04T23:30:00Z') } })), { potvrzena: '2027-01-05' }, 'pražský den');
    assert.deepEqual(await smlouvaZ(await od.zakazka(shop, { osloveni: BEZ })), { dohodnuto: den(-44) });
    const zrusena = { stav: 'zrusena', osloveni: { ...BEZ, stav: 'zrusena', rozhodnuto_at: kdy(-1) } };
    const x = await od.zakazka(shop, zrusena);
    const vyber = (ids, kdyBylo) => zapisUdalost(sql, x.p.id, 'pletarky', 'Pletařka vybraná', { akce: 'vyber', pletarka_ids: ids }, null)
      .then(() => sql`UPDATE poptavky_udalosti SET created_at = ${kdyBylo} WHERE id = (SELECT MAX(id) FROM poptavky_udalosti WHERE poptavka_id = ${x.p.id})`);
    await vyber([x.pl.id], kdy(-30));
    await vyber(['jina-pletarka'], kdy(-5));
    assert.deepEqual(await smlouvaZ(x, { duvod: 'Předala, i když se zrušilo' }), { dohodnuto: den(-30) }, 'ne den zrušení');
    assert.equal(await smlouvaZ(await od.zakazka(shop, zrusena), { duvod: 'Předala, i když se zrušilo' }), null);
  });

  test('kdo schválil: jméno, bez něj e-mail, bez uživatele systém', async () => {
    const bezJmena = await od.uzivatel({ first_name: '', last_name: '' });
    const [{ email }] = await sql`SELECT email FROM users WHERE id = ${bezJmena}`;
    for (const [uzivatelId, ceka] of [[bezJmena, email], [null, 'One SEIL']]) {
      const s = naoko();
      await dokonci((await od.schval(await od.zakazka(shop), { uzivatelId, now: new Date('2027-03-10T23:05:00Z') })).id, s);
      assert.equal(s.tvorba[0].schvalil, `${ceka}, 11. 3. 2027 v 0:05`);
    }
  });

  test('PDF nejde vytvořit: doklad platí dál, e-mail neodejde a v logu není nic z údajů', async () => {
    const { id } = await od.schval(await od.zakazka(shop));
    const spatne = naoko({ pdfSpadne: true });
    assert.deepEqual(await dokonci(id, spatne), { chyba: 'neodeslano', text: 'PDF se nepodařilo vytvořit' });
    const o = await od.odmena(id);
    assert.deepEqual([o.stav, o.chyba, o.pokusu, o.odeslano_at, spatne.zpravy.length, (await priloha(o)).soubor], ['schvalena', 'PDF se nepodařilo vytvořit', 1, null, 0, null]);
    assert.deepEqual(spatne.zaznamy, [
      [{ odmena: id, chyba: 'EPDF' }, 'PDF dokladu o odměně se nepodařilo vytvořit'], [{ odmena: id, pokus: 1, chyba: 'PDF se nepodařilo vytvořit' }, 'Doklad o odměně pletařce neodešel'],
    ]);
    const s = naoko();
    assert.deepEqual(await dokonci(id, s), { ok: true, bezeZmeny: false }, 'hned potom to jde znovu');
    assert.deepEqual([(await od.odmena(id)).pokusu, (await od.odmena(id)).chyba], [2, '']);
  });

  test('e-mail neodejde: PDF se podruhé netvoří, po třech pokusech dost, Zkusit znovu začne od začátku', async () => {
    const { id, cislo } = await od.schval(await od.zakazka(shop));
    const vypadek = naoko({ postaSpadne: new Error('limit na 777 123 456') });
    for (const pokus of [1, 2, 3]) {
      assert.deepEqual(await dokonci(id, vypadek), { chyba: 'neodeslano', text: 'limit na …' }, `pokus ${pokus}`);
      assert.equal((await od.odmena(id)).pokusu, pokus);
    }
    assert.deepEqual(await dokonci(id, vypadek), { chyba: 'neodeslano', text: 'limit na …' }, 'čtvrtý se nezkouší');
    assert.deepEqual([vypadek.tvorba.length, vypadek.zpravy.length, (await od.odmena(id)).pokusu], [1, 3, 3]);
    assert.equal(new Set(vypadek.zpravy.map((z) => z.idempotencyKey)).size, 1, 'klíč je pořád stejný');
    const s = naoko();
    assert.deepEqual(await dokonci(id, s, { znovu: true }), { ok: true, bezeZmeny: false });
    assert.deepEqual([s.tvorba.length, s.zpravy.length, (await od.odmena(id)).pokusu], [0, 1, 1]);
    assert.equal(Buffer.from(s.zpravy[0].attachments[0].content, 'base64').toString(), `%PDF ${cislo} 1`, 'to samé PDF, které je u dokladu');
    assert.equal(s.zpravy[0].idempotencyKey, vypadek.zpravy[0].idempotencyKey);
  });

  test('třetí pokus skončil bez výsledku: samo už se nic nepošle a řekne se, že e-mail možná odešel', async () => {
    const { id } = await od.schval(await od.zakazka(shop));
    await sql`UPDATE pletarky_odmeny SET pokusu = 3, pokus_at = NOW() - INTERVAL '11 minutes' WHERE id = ${id}`;
    const s = naoko();
    assert.deepEqual(await dokonci(id, s), { chyba: 'neodeslano', text: NEJISTE });
    assert.deepEqual([s.tvorba.length, s.zpravy.length], [0, 0]);
    assert.deepEqual(await dokonci(id, s, { znovu: true }), { ok: true, bezeZmeny: false });
  });

  test('co e-mailu brání, se pozná; nejistý výsledek zvlášť', async () => {
    const x = await od.zakazka(shop);
    const { id } = await od.schval(x);
    const s = naoko();
    assert.equal((await dokonci(id, s, { znacka: async () => ({ duvod: 'chybi', chybi: [] }) })).text, 'e-shop nemá vyplněnou identitu e-mailů');
    await sql`UPDATE crm_contacts SET email = '' WHERE id = ${x.pl.contact_id}`;
    assert.equal((await dokonci(id, s)).text, 'pletařka nemá e-mail');
    await sql`UPDATE crm_contacts SET email = ${x.pl.email} WHERE id = ${x.pl.contact_id}`;
    assert.equal(s.zpravy.length, 0);
    const nejiste = naoko({ postaSpadne: Object.assign(new Error('timeout'), { resendName: 'application_error', statusCode: 500 }) });
    assert.equal((await dokonci(id, nejiste)).text, NEJISTE);
    assert.equal((await od.odmena(id)).chyba, NEJISTE);
  });

  test('ztracený soubor se vytvoří znovu', async () => {
    const { id } = await od.schval(await od.zakazka(shop));
    const s = naoko({ postaSpadne: new Error('výpadek') });
    await dokonci(id, s);
    const { soubor } = await priloha(await od.odmena(id));
    await unlink(path.join(MEDIA_DIR, soubor));
    await new Promise((res) => setTimeout(res, 5));
    const znovu = naoko();
    assert.deepEqual(await dokonci(id, znovu), { ok: true, bezeZmeny: false });
    assert.equal(znovu.tvorba.length, 1);
    assert.ok(existsSync(path.join(MEDIA_DIR, (await priloha(await od.odmena(id))).soubor)));
  });

  test('PDF odeslaného nebo zrušeného dokladu zmizelo z disku: Zkusit znovu ho vytvoří a e-mail neposílá', async () => {
    for (const volby of [{}, S_VYUCTOVANIM]) {
      const x = await od.zakazka(shop, volby);
      const { id, cislo } = await od.schval(x);
      const s = naoko();
      await dokonci(id, s);
      const pred = await od.odmena(id);
      for (const kolo of ['odeslaný', 'zrušený']) {
        if (kolo === 'zrušený') await zrusitOdmenu(sql, { id, duvod: 'Omyl', now: NOW, znacka, posli: async () => {} });
        const { soubor } = await priloha(pred);
        await unlink(path.join(MEDIA_DIR, soubor));
        const z = naoko();
        assert.deepEqual(await dokonci(id, z), kolo === 'zrušený' ? { chyba: 'nenalezeno' } : { ok: true, bezeZmeny: true }, `${kolo}: samo se nic netvoří`);
        assert.equal(z.tvorba.length, 0);
        const spatne = naoko({ pdfSpadne: true });
        assert.deepEqual(await dokonci(id, spatne, { znovu: true }), { chyba: 'neodeslano', text: 'PDF se nepodařilo vytvořit' }, kolo);
        assert.deepEqual(await dokonci(id, z, { znovu: true, uzivatelId: kdo }), { ok: true, bezeZmeny: false }, kolo);
        assert.deepEqual([z.tvorba.length, z.zpravy.length, z.tvorba[0].odmena.cislo], [1, 0, cislo]);
        assert.equal(await obsah((await priloha(pred)).soubor), `%PDF ${cislo} 1`);
        assert.deepEqual(await dokonci(id, z, { znovu: true }), kolo === 'zrušený' ? { chyba: 'nenalezeno' } : { ok: true, bezeZmeny: true }, `${kolo}: soubor už je`);
        assert.equal(z.tvorba.length, 1);
        assert.deepEqual((await od.udalosti(x)).at(-1).text, `PDF dokladu ${cislo} vytvořené znovu`);
        assert.equal((await od.udalosti(x)).at(-1).created_by, kdo);
      }
      const { odeslano_at: kdyOdeslano, chyba, pokusu } = await od.odmena(id);
      assert.deepEqual([kdyOdeslano, chyba, pokusu], [pred.odeslano_at, '', 1], 'co se ví o e-mailu, se nemění');
    }
  });

  test('znovu vytvořené PDF je stejné i po zrušené registraci a smazané poptávce, i s dnem smlouvy', async () => {
    for (const [osloveni, smlouva] of [[{}, { potvrzena: den(-40) }], [{ potvrzeno_at: null, potvrzeni: null }, { dohodnuto: den(-44) }]]) {
      const x = await od.zakazka(shop, { stav: 'hotova', osloveni });
      const { id } = await od.schval(x, { uzivatelId: kdo });
      const s = naoko();
      await dokonci(id, s);
      const o = await od.odmena(id);
      await unlink(path.join(MEDIA_DIR, (await priloha(o)).soubor));
      await od.zaplat(o);
      assert.equal((await smazatPletarku(sql, x.pl.id, { uplne: true })).ok, true);
      await sql`DELETE FROM poptavky WHERE id = ${x.p.id}`;
      assert.deepEqual(await dokonci(id, s, { znovu: true }), { ok: true, bezeZmeny: false });
      const [poprve, znovu] = s.tvorba;
      assert.deepEqual([poprve.smlouva, znovu.smlouva], [smlouva, smlouva]);
      assert.equal(await renderOdmenaHtml(znovu), await renderOdmenaHtml(poprve));
    }
  });

  test('zrušený doklad, který PDF nikdy neměl, ho nedostane ani přes Zkusit znovu', async () => {
    const { id } = await od.schval(await od.zakazka(shop));
    await zrusitOdmenu(sql, { id, duvod: 'Omyl', now: NOW, znacka });
    const s = naoko();
    assert.deepEqual(await dokonci(id, s, { znovu: true }), { chyba: 'nenalezeno' });
    assert.equal(s.tvorba.length, 0);
  });

  test('dvojí klepnutí na obnovu PDF: na disku zůstane jeden soubor', async () => {
    const { id, cislo } = await od.schval(await od.zakazka(shop));
    await dokonci(id, naoko());
    const o = await od.odmena(id);
    await unlink(path.join(MEDIA_DIR, (await priloha(o)).soubor));
    const pred = await souboryDokladu(cislo);
    const s = naoko();
    const vysledky = await Promise.all([1, 2, 3].map(() => dokonci(id, s, { znovu: true })));
    assert.equal(vysledky.filter((v) => v.ok && !v.bezeZmeny).length, 1);
    for (const v of vysledky) assert.ok(v.ok || v.chyba === 'bezi', JSON.stringify(v));
    const nove = (await souboryDokladu(cislo)).filter((n) => !pred.includes(n));
    assert.deepEqual(nove, [(await priloha(o)).soubor]);
    assert.equal(s.zpravy.length, 0);
  });

  test('po nejistém pokusu se nezapomene, že e-mail možná odešel; při zrušení se to pletařka dozví', async () => {
    const chybaPosty = (statusCode, resendName) => Object.assign(new Error('Resend error: nejde to'), { resendName, statusCode });
    const nejiste = naoko({ postaSpadne: chybaPosty(500, 'internal_server_error') });
    const zrus = async (id) => {
      const zpravy = [];
      const v = await zrusitOdmenu(sql, { id, duvod: 'Špatná částka', now: NOW, znacka, posli: async (z) => { zpravy.push(z.subject); } });
      return [v.email, zpravy.length];
    };
    const priciny = [
      ['limit', { postaSpadne: chybaPosty(429, 'rate_limit_exceeded') }, 'Resend error: nejde to'],
      ['stejný klíč, jiný obsah', { postaSpadne: chybaPosty(409, 'invalid_idempotent_request') }, 'Resend error: nejde to'],
      ['PDF', { pdfSpadne: true }, 'PDF se nepodařilo vytvořit'],
    ];
    for (const [popis, spatne, duvod] of priciny) {
      const { id } = await od.schval(await od.zakazka(shop));
      await dokonci(id, nejiste);
      if (spatne.pdfSpadne) await unlink(path.join(MEDIA_DIR, (await priloha(await od.odmena(id))).soubor));
      for (const volby of [{}, {}, { znovu: true }]) {
        const v = await dokonci(id, naoko(spatne), volby);
        assert.deepEqual(v, { chyba: 'neodeslano', text: `${NEJISTE}. Poslední pokus: ${duvod}` }, popis);
        assert.equal((await od.odmena(id)).chyba, v.text);
      }
      assert.deepEqual(await zrus(id), [true, 1], popis);
    }
    // Spadlý proces: pokus nemá výsledek, další skončí jistou chybou.
    const spadl = await od.schval(await od.zakazka(shop));
    await sql`UPDATE pletarky_odmeny SET pokusu = 1, pokus_at = NOW() - INTERVAL '11 minutes' WHERE id = ${spadl.id}`;
    await dokonci(spadl.id, naoko({ postaSpadne: new Error('výpadek') }));
    assert.deepEqual(await zrus(spadl.id), [true, 1]);
    // Jen jisté chyby: neodešlo nic a psát není o čem.
    const jista = await od.schval(await od.zakazka(shop));
    for (let i = 0; i < 2; i++) assert.deepEqual(await dokonci(jista.id, naoko({ postaSpadne: new Error('výpadek') })), { chyba: 'neodeslano', text: 'výpadek' });
    assert.deepEqual(await zrus(jista.id), [null, 0]);
  });

  test('zaplacená dřív, než doklad odešel: e-mail už platbu neslibuje', async () => {
    const odkaz = 'https://www.na-miru-test.cz/ucet/penezenka';
    const sOdkazem = await od.eshop({ penezenka_odkaz: odkaz });
    for (const [popis, zaplat] of [
      ['v bance', async (id) => od.zaplat(await od.odmena(id), { dne: den(2) })],
      ['jinak', (id) => zapsatPlatbu(sql, { id, dne: den(2), duvod: 'V hotovosti', now: kdy(3) })],
    ]) {
      const x = await od.zakazka(sOdkazem);
      const { id } = await od.schval(x);
      await dokonci(id, naoko({ postaSpadne: new Error('výpadek') }));
      await zaplat(id);
      const s = naoko();
      assert.deepEqual(await dokonci(id, s), { ok: true, bezeZmeny: false }, popis);
      const t = text(s.zpravy[0].html);
      assert.ok(t.includes(`odměnu 800 Kč za zakázku ${x.p.cislo} jsme vám zaplatili 12. 3. 2027 . Doklad je v příloze.`), t);
      assert.ok(t.includes('Když něco nesedí, napište nám.') && !t.includes('Nesedí to') && !t.includes('pošleme'), t);
    }
    // Po nejistém pokusu: totéž znění má tentýž klíč, po zaplacení jde pravdivé znění pod vlastním.
    const nejista = () => naoko({ postaSpadne: Object.assign(new Error('x'), { resendName: 'application_error', statusCode: null }) });
    const { id } = await od.schval(await od.zakazka(sOdkazem));
    const pokusy = [];
    for (const [s, pred] of [[nejista()], [nejista()], [nejista(), async () => od.zaplat(await od.odmena(id), { dne: den(2) })], [naoko()]]) {
      await pred?.();
      await dokonci(id, s, { znovu: true });
      pokusy.push([s.zpravy[0].html, s.zpravy[0].idempotencyKey]);
    }
    assert.deepEqual([pokusy[1], pokusy[3]], [pokusy[0], pokusy[2]]);
    assert.ok(text(pokusy[0][0]).includes('vám pošleme do') && text(pokusy[2][0]).includes('jsme vám zaplatili 12. 3. 2027'));
    assert.equal(pokusy[2][1], `${pokusy[0][1]}-zaplaceno-2027-03-12`);
  });

  test('odkaz do Peněženky jen když je vyplněný a e-shop má výrobní kroky', async () => {
    const odkaz = 'https://www.na-miru-test.cz/ucet/penezenka';
    const sOdkazem = await od.eshop({ penezenka_odkaz: odkaz });
    const s = naoko();
    await dokonci((await od.schval(await od.zakazka(sOdkazem))).id, s);
    assert.ok(s.zpravy[0].html.includes(`href="${odkaz}"`));
    const { id } = await od.schval(await od.zakazka(sOdkazem));
    await sql`UPDATE shop_poptavky SET vyrobni_kroky = FALSE WHERE shop_id = ${sOdkazem.id}`;
    await dokonci(id, s);
    assert.ok(!s.zpravy[1].html.includes(odkaz));
  });

  test('jen platný doklad, který vystavil systém', async () => {
    const zruseny = await od.schval(await od.zakazka(shop));
    await zrusitOdmenu(sql, { id: zruseny.id, duvod: 'Omyl', now: NOW, znacka });
    const vlastni = await priraditFakturu(sql, { osloveniId: (await od.zakazka(shop, S_VYUCTOVANIM)).o, invoiceId: (await od.faktura()).id, now: NOW });
    const neni = await bezOdmeny(sql, { osloveniId: (await od.zakazka(shop)).o, duvod: 'Nic', now: NOW });
    const s = naoko();
    for (const id of [zruseny.id, vlastni.id, neni.id, 999999999, 'x', null]) {
      assert.deepEqual(await dokonci(id, s), { chyba: 'nenalezeno' }, String(id));
      assert.deepEqual(await dokonci(id, s, { znovu: true }), { chyba: 'nenalezeno' });
    }
    assert.deepEqual([s.tvorba.length, s.zpravy.length], [0, 0]);
    assert.equal((await priloha(await od.odmena(vlastni.id))).soubor, null);
  });

  test('dvě práce naráz: jedna doklad pošle, druhá se dozví, že se posílá', async () => {
    const { id } = await od.schval(await od.zakazka(shop));
    const s = naoko();
    const vysledky = await soubeh(sql, (tx) => tx`SELECT 1 FROM pletarky_odmeny WHERE id = ${id} FOR UPDATE`, [(db) => dokonci(id, s, {}, db), (db) => dokonci(id, s, {}, db)]);
    assert.equal(vysledky.filter((v) => v.ok && !v.bezeZmeny).length, 1);
    assert.ok(vysledky.some((v) => v.chyba === 'bezi' || v.bezeZmeny), JSON.stringify(vysledky));
    assert.deepEqual([s.tvorba.length, s.zpravy.length], [1, 1]);
  });

  test('během odesílání nejde zrušit; hotové potom ano a dozví se to', async () => {
    const x = await od.zakazka(shop);
    const { id, cislo } = await od.schval(x);
    const zrus = (posli) => zrusitOdmenu(sql, { id, duvod: 'Špatná částka', now: NOW, znacka, posli });
    const s = naoko();
    let behemOdesilani;
    const vysledek = await dokonci(id, s, {
      posli: async (z) => { behemOdesilani = await zrus(async () => assert.fail('zrušení nesmí nic poslat')); return s.volby.posli(z); },
    });
    assert.deepEqual([vysledek, behemOdesilani], [{ ok: true, bezeZmeny: false }, { chyba: 'bezi' }]);
    const zpravy = [];
    assert.deepEqual(await zrus(async (z) => zpravy.push(z)), { ok: true, id, bezeZmeny: false, email: true });
    assert.deepEqual(zpravy.map((z) => [z.to, z.subject]), [[x.pl.email, `Doklad ${cislo} jsme zrušili`]]);
    assert.ok((await priloha(await od.odmena(id))).soubor, 'PDF u stornovaného dokladu zůstane');
  });

  test('zrušený uprostřed tvorby PDF: soubor se zahodí a e-mail neodejde', async () => {
    const { id, cislo } = await od.schval(await od.zakazka(shop));
    const pred = await souboryDokladu(cislo);
    const s = naoko();
    const vysledek = await dokonci(id, s, {
      pdf: async () => {
        // Tvorba trvá tak dlouho, že zábor propadl a obsluha doklad mezitím zrušila.
        const [{ zabor }] = await sql`SELECT pokus_at::text AS zabor FROM pletarky_odmeny WHERE id = ${id}`;
        await sql`UPDATE pletarky_odmeny SET pokus_at = pokus_at - INTERVAL '11 minutes' WHERE id = ${id}`;
        assert.equal((await zrusitOdmenu(sql, { id, duvod: 'Omyl', now: NOW, znacka, posli: async () => {} })).ok, true);
        await sql`UPDATE pletarky_odmeny SET pokus_at = ${zabor}::text::timestamptz WHERE id = ${id}`;
        return Buffer.from('%PDF');
      },
    });
    assert.deepEqual([vysledek, s.zpravy.length], [{ chyba: 'nenalezeno' }, 0]);
    const o = await od.odmena(id);
    assert.deepEqual([o.stav, o.odeslano_at, (await priloha(o)).soubor], ['storno', null, null]);
    assert.deepEqual(await souboryDokladu(cislo), pred);
  });

  test('tvorba PDF trvala tak dlouho, že doklad mezitím dokončil další pokus: platí jeho PDF i e-mail', async () => {
    const { id, cislo } = await od.schval(await od.zakazka(shop));
    const pred = await souboryDokladu(cislo);
    const s = naoko();
    const druhy = naoko();
    const vysledek = await dokonci(id, s, {
      pdf: async () => {
        await sql`UPDATE pletarky_odmeny SET pokus_at = pokus_at - INTERVAL '11 minutes' WHERE id = ${id}`;
        assert.deepEqual(await dokonci(id, druhy), { ok: true, bezeZmeny: false });
        await new Promise((res) => setTimeout(res, 5));
        return Buffer.from('%PDF pozdní');
      },
    });
    assert.deepEqual([vysledek, s.zpravy.length, druhy.zpravy.length], [{ ok: true, bezeZmeny: true }, 0, 1]);
    const { soubor } = await priloha(await od.odmena(id));
    assert.equal(await obsah(soubor), `%PDF ${cislo} 1`);
    assert.deepEqual((await souboryDokladu(cislo)).filter((n) => !pred.includes(n)), [soubor], 'pozdní soubor na disku nezůstane');
  });

  test('propadlý zábor převezme další pokus a pomalý první už výsledek nepřepíše', async () => {
    const { id } = await od.schval(await od.zakazka(shop));
    const s = naoko();
    const druhy = naoko();
    const vysledek = await dokonci(id, s, {
      posli: async () => {
        await sql`UPDATE pletarky_odmeny SET pokus_at = pokus_at - INTERVAL '11 minutes' WHERE id = ${id}`;
        assert.deepEqual(await dokonci(id, druhy), { ok: true, bezeZmeny: false });
        throw new Error('výpadek');
      },
    });
    assert.equal(vysledek.chyba, 'neodeslano');
    const o = await od.odmena(id);
    assert.deepEqual([o.chyba, o.odeslano_at !== null, o.pokusu], ['', true, 2], 'platí výsledek druhého');
    assert.equal(druhy.tvorba.length, 0);
  });

  test('pomalý první pokus, který nakonec neprošel, neuvolní doklad, který zrovna posílá druhý', async () => {
    const { id } = await od.schval(await od.zakazka(shop));
    let zacal; let pust;
    const posila = new Promise((res) => { zacal = res; });
    const odeslal = new Promise((res) => { pust = res; });
    let druhy;
    const prvni = await dokonci(id, naoko(), {
      posli: async () => {
        await sql`UPDATE pletarky_odmeny SET pokus_at = pokus_at - INTERVAL '11 minutes' WHERE id = ${id}`;
        druhy = dokonci(id, naoko(), { posli: async () => { zacal(); await odeslal; } });
        await posila;
        throw new Error('výpadek');
      },
    });
    assert.deepEqual(prvni, { chyba: 'neodeslano', text: 'výpadek' });
    assert.deepEqual(await dokonci(id, naoko()), { chyba: 'bezi' });
    pust();
    assert.deepEqual(await druhy, { ok: true, bezeZmeny: false });
    const o = await od.odmena(id);
    assert.deepEqual([o.chyba, o.odeslano_at !== null, o.pokusu], ['', true, 2]);
  });

  // ── Změna účtu ───────────────────────────────────────────────

  test('e-mail o změně účtu: konec nového účtu, na dnešní adresu, bez pokusů navíc', async () => {
    const x = await od.zakazka(shop);
    const s = naoko();
    const posli = (volby = {}) => posliZmenuUctu(sql, x.pl.id, { ...s.volby, ...volby });
    await ulozUdaje(sql, x.pl.id, { ucet: '2000145399/0100' }, { now: NOW });
    assert.equal(await posli(), true);
    assert.deepEqual([s.zpravy[0].to, s.zpravy[0].subject], [x.pl.email, 'Změnilo se číslo účtu pro výplatu']);
    assert.ok(text(s.zpravy[0].html).includes('na účet končící 5399/0100'));
    assert.ok(!text(s.zpravy[0].html).includes('U odměny, na kterou'));
    const { id } = await od.schval(x);
    await posli();
    assert.ok(text(s.zpravy[1].html).includes('U odměny, na kterou už doklad máte, se vám napřed ozveme.'));
    await od.zaplat(await od.odmena(id));
    await posli();
    assert.ok(!text(s.zpravy[2].html).includes('U odměny, na kterou'), 'zaplacená už se změny netýká');
    for (const z of s.zpravy) assert.ok(!z.html.includes('2000145399'), 'celé číslo v e-mailu není');

    const spatne = naoko({ postaSpadne: new Error('výpadek') });
    assert.equal(await posliZmenuUctu(sql, x.pl.id, spatne.volby), false);
    assert.deepEqual(spatne.zaznamy, [[{ pletarka: x.pl.id, chyba: 'výpadek' }, 'E-mail o změně účtu pletařce neodešel']]);
    assert.equal(await posliZmenuUctu(sql, (await od.pletarka(shop, { udaje: null })).id, s.volby), false, 'bez účtu není co psát');
    assert.equal(await posliZmenuUctu(sql, 'neni', s.volby), false);
    assert.equal(s.zpravy.length, 3);
  });

  test('e-mail o změně účtu: o dokladu nemluví kvůli zrušené odměně ani kvůli odměně z jiného e-shopu', async () => {
    const zrusena = await od.zakazka(shop);
    await zrusitOdmenu(sql, { id: (await od.schval(zrusena)).id, duvod: 'Omyl', now: NOW, znacka, posli: async () => {} });
    const jinde = await od.zakazka(shop);
    const cizi = await od.schval(await od.zakazka(await od.eshop()));
    await sql`UPDATE pletarky_odmeny SET contact_id = ${jinde.pl.contact_id} WHERE id = ${cizi.id}`;
    for (const [popis, x] of [['zrušená', zrusena], ['jiný e-shop', jinde]]) {
      const s = naoko();
      assert.equal(await posliZmenuUctu(sql, x.pl.id, s.volby), true);
      assert.ok(!text(s.zpravy[0].html).includes('U odměny, na kterou'), popis);
    }
  });
});
