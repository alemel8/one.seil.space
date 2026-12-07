// Rozeslání poptávek pletařkám (src/pletarky-rozeslani.js) a zadání pro
// pletařku (src/pletarky-zadani.js), část A etapy 2.
//
// Bez databáze: okno 8–20 h, čištění volných textů, zadání podle bílého
// seznamu, předmět a e-mail bez údajů zákazníka, parametry odeslání (značka
// e-shopu, bez skryté kopie, jedna adresa), okamžité rozeslání po přijetí.
// Nad lokální databází (bez serveru): řádek rozeslání při založení poptávky,
// kandidáti, automatika a plánovač, zámek proti dvojímu odeslání (pád
// uprostřed i dva souběžné průchody), souběh se změnou na Nespolupracuje,
// nikdo, chyba odeslání a Poslat znovu, neúplná značka, předloha (EXIF, PDF,
// SVG, HEIC, podklady, bez sharpu, strop), ruční rozeslání, zastavení a push
// obsluze.
//
// Čas jde parametrem `now`: poptávky jsou „přijaté“ před víc než STARI_DNI
// dny, takže je plánovač testovacího serveru nevezme. Odesílatel e-mailu
// (skládá parametry skutečnou zpravaPletarce, jen bez Resendu), push i pauza
// mezi e-maily jsou podstrčené; nic neodchází. Jen smyšlené údaje na doméně
// pletarky-test.cz; po sobě uklidí řádky i soubory příloh.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-rozeslani.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import {
  jeCasRozesilat, kandidati, rozeslatPoptavku, poslatZnovu, poPrijetiPoptavky, najdiKRozeslani, tikRozeslani,
  znackaProPletarky, pushObsluze, vyberPrijemcePushe, textChyby, osloveniPoptavky, rozeslaniPoptavky,
  STAVY_OSLOVENI, DUVODY_ROZESLANI, STARI_DNI,
} from '../src/pletarky-rozeslani.js';
import {
  vycistiText, citliveUdaje, zadaniProPletarku, predmetZadani, emailZadaniPletarce, vetaOPredloze,
  predlohaProPletarky, predlohaPodleId, pripravPredlohu,
} from '../src/pletarky-zadani.js';
import { zpravaPletarce, sendEmailPletarce, bccFor, STROP_PRILOH_B } from '../src/email.js';
import { BrandIncompleteError } from '../src/brand.js';
import { zalozPoptavku, nastaveniPoptavek, typSouboru, vidiVsechnyPoptavky } from '../src/poptavky.js';
import { registrujUcetEshopu, zalozPletarku, nastavStav } from '../src/pletarky.js';
import { prazskeDatum } from '../src/prazsky-cas.js';
import { deleteAttachment } from '../src/attachments.js';
import { closeAll } from '../src/db.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(16)]);
const HTML = Buffer.from('<!DOCTYPE html><html><body><p>vzor</p></body></html>');
const ROZBITY_JPEG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(60, 1)]);

const ZAKAZNIK = Object.freeze({
  jmeno: 'Jana Nováková', email: 'zakaznice.novakova@pletarky-test.cz', telefon: '+420 777 123 456',
  firma: 'Pletení Nováková s.r.o.', ico: '12345678',
});
const ZPRAVA = 'Dobrý den, jsem Jana Nováková. Volejte na 777 123 456 nebo pište na zakaznice.novakova@pletarky-test.cz.\n'
  + 'Rozpočet do 2 000 Kč. Fakturujte na Pletení Nováková s.r.o., IČO 12345678.';
const UDAJE = Object.freeze([
  { klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' },
  { klic: 'velikost', popisek: 'Velikost a míry', hodnota: 'M, hrudník 96 cm' },
  { klic: 'prize', popisek: 'Příze', hodnota: 'Merino šedá, 6 klubek' },
  { klic: 'kosik', popisek: 'Zboží z košíku', hodnota: 'Merino šedá 100 g × 6 = 1 134 Kč' },
  { klic: 'termin', popisek: 'Termín', hodnota: 'do 20. 12. 2026' },
]);
const POLOZKY = Object.freeze([{ sku: 'MER-1', nazev: 'Merino šedá 100 g', pocet: 6, cenaZaKus: 189, poznamka: 'cena 189 Kč' }]);

const ZNACKA = Object.freeze({
  name: 'Dílna Test', url: 'https://www.pletarky-test.cz', email_from_name: 'Dílna Test',
  email_from_address: 'dilna@pletarky-test.cz', email_reply_to: 'obchod@pletarky-test.cz',
  support_email: '', support_phone: '', support_phone_link: '', tagline: '', claim: '',
  logo_mark_url: '', logo_wordmark_url: '', color_primary: '#334155', color_primary_dark: '#1e293b',
  color_primary_light: '#475569', color_on_primary_soft: '#cbd5e1',
});

/** V textu nesmí být nic, podle čeho se dá zákazník najít, ani ceny. */
function bezUdajuZakaznika(text, popis) {
  const puvodni = String(text);
  const slozeny = puvodni.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
  for (const zakazane of ['jana', 'novakova', 'zakaznice', '777 123 456', '777123456', '12345678', 'pleteni novakova']) {
    assert.ok(!slozeny.includes(zakazane), `${popis}: obsahuje „${zakazane}“`);
  }
  assert.ok(!/kč|czk/i.test(puvodni), `${popis}: obsahuje Kč`);
  for (const cena of ['1 134', '2 000', '189']) assert.ok(!puvodni.includes(cena), `${popis}: obsahuje cenu ${cena}`);
}

// ── Bez databáze ───────────────────────────────────────────────

describe('okno a stavy', () => {
  test('okno automatiky 8:00–19:59 pražského času, v zimě i v létě', () => {
    const pripady = [
      ['2026-12-07T06:59:00Z', false], ['2026-12-07T07:00:00Z', true],
      ['2026-12-07T18:59:00Z', true], ['2026-12-07T19:00:00Z', false],
      ['2026-07-01T05:59:00Z', false], ['2026-07-01T06:00:00Z', true],
      ['2026-07-01T17:59:00Z', true], ['2026-07-01T18:00:00Z', false],
    ];
    for (const [cas, ocekavano] of pripady) assert.equal(jeCasRozesilat(new Date(cas)), ocekavano, cas);
  });

  test('stavy oslovení odpovídají CHECK migrace 066 a důvody mají věty', () => {
    assert.deepEqual(STAVY_OSLOVENI.map(([k]) => k), ['odeslano', 'chyba', 'nabidla', 'odmitla', 'vybrana', 'nevybrana', 'zrusena']);
    for (const kod of ['bez-pletarek', 'uzavrena', 'vybrana', 'mimo-okno', 'neni-k-rozeslani', 'znacka', 'pletarka', 'neni-chyba', 'bezi']) {
      assert.equal(typeof DUVODY_ROZESLANI[kod], 'string', kod);
    }
  });

  test('okamžité rozeslání po přijetí: jen nová poptávka s automatikou v okně, na pozadí a bez výjimky', async () => {
    const rano = new Date('2026-12-07T09:00:00Z');
    const vecer = new Date('2026-12-07T19:30:00Z');
    const volani = [];
    const spust = (...a) => { volani.push(a); return Promise.resolve(); };
    const p = { id: 'pop-1', nova: true, rozeslat: true };
    assert.equal(poPrijetiPoptavky('sql', p, { now: rano, spust }), true);
    assert.equal(volani.length, 0, 'až po odpovědi e-shopu');
    assert.equal(poPrijetiPoptavky('sql', p, { now: vecer, spust }), false);
    assert.equal(poPrijetiPoptavky('sql', { ...p, nova: false }, { now: rano, spust }), false);
    assert.equal(poPrijetiPoptavky('sql', { ...p, rozeslat: false }, { now: rano, spust }), false);
    assert.equal(poPrijetiPoptavky('sql', null, { now: rano, spust }), false);
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(volani, [['sql', 'pop-1', { now: rano, log: null }]]);

    const chyby = [];
    const log = { error: (_o, zprava) => chyby.push(zprava) };
    assert.equal(poPrijetiPoptavky('sql', p, { now: rano, log, spust: () => { throw new Error('rozbité'); } }), true);
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setImmediate(res));
    assert.equal(chyby.length, 1, 'chyba jde jen do logu');
  });
});

describe('zadání pro pletařku bez údajů zákazníka', () => {
  const poptavka = { cislo: 'POP26-0042', nazev: 'Svetr: Jana Nováková', ...ZAKAZNIK, zprava: ZPRAVA, udaje: UDAJE };

  test('volný text: e-mail, telefon a ceny pryč; údaje zákazníka „…“ bez ohledu na velikost písmen a diakritiku', () => {
    const citlive = citliveUdaje(ZAKAZNIK);
    const t = (text) => vycistiText(text, citlive);
    assert.equal(t('Píše JANA NOVAKOVA, pro paní nováková'), 'Píše …, pro paní …');
    assert.equal(t('Jo a Li zůstanou, Janička taky'), 'Jo a Li zůstanou, Janička taky');
    assert.equal(t('Firma pleteni novakova s.r.o., IČO 12345678'), 'Firma …, IČO …');
    assert.equal(t('Volejte 777123456, +420777123456 nebo 777 12 34 56'), 'Volejte …, … nebo …');
    assert.equal(t('Jiný kontakt: 602 111 222, pepa@pletarky-test.cz'), 'Jiný kontakt: …, …');
    assert.equal(t('Rozpočet 2 000 Kč, nejvýš 2500,- nebo 100 EUR, klidně v Kč'), 'Rozpočet …, nejvýš … nebo …, klidně v …');
    assert.equal(t('Termín do 20. 12. 2026, hrudník 96 cm, 3 klubka'), 'Termín do 20. 12. 2026, hrudník 96 cm, 3 klubka');
    assert.equal(t('Řádek 1\r\nŘádek 2'), 'Řádek 1\nŘádek 2');
    // Telefon zákazníka i bez mezer a předvolby, jen číslice.
    const jinak = citliveUdaje({ telefon: '00420 602 333 444' });
    assert.equal(vycistiText('Číslo 602333444 a 420602333444', jinak), 'Číslo … a …');
  });

  test('zadání: bílý seznam, zboží jen název a počet; košík, název poptávky ani kontakty ne', () => {
    const z = zadaniProPletarku(poptavka, [{ nazev: 'Merino šedá 100 g', pocet: 6, cena_za_kus: 189, poznamka: 'cena 189 Kč', sku: 'MER-1' }]);
    assert.deepEqual(Object.keys(z).sort(), ['cislo', 'coUplest', 'poznamka', 'prize', 'termin', 'velikost', 'zbozi']);
    assert.deepEqual(z.zbozi, [{ nazev: 'Merino šedá 100 g', pocet: 6 }]);
    assert.deepEqual([z.cislo, z.coUplest, z.velikost, z.prize, z.termin], ['POP26-0042', 'Svetr', 'M, hrudník 96 cm', 'Merino šedá, 6 klubek', 'do 20. 12. 2026']);
    assert.equal(z.poznamka, 'Dobrý den, jsem …. Volejte na … nebo pište na ….\nRozpočet do …. Fakturujte na …, IČO ….');
    bezUdajuZakaznika(JSON.stringify(z), 'zadání');
    assert.ok(!JSON.stringify(z).includes('košíku'));
    assert.equal(zadaniProPletarku({ cislo: 'POP26-0001' }).coUplest, '');
  });

  test('předmět: co uplést a číslo, nikdy název poptávky', () => {
    const z = zadaniProPletarku(poptavka, []);
    assert.equal(predmetZadani(z), 'Nová zakázka k upletení: Svetr (POP26-0042)');
    assert.equal(predmetZadani({ cislo: 'POP26-0042', coUplest: '' }), 'Nová zakázka k upletení (POP26-0042)');
  });

  test('e-mail: pozdrav, zadání, věta o předloze a jak odpovědět; bez údajů zákazníka a bez Kč', () => {
    const z = zadaniProPletarku(poptavka, POLOZKY);
    const { subject, html } = emailZadaniPletarce({ brand: ZNACKA, zadani: z, predloha: { povolena: true, pocet: 0 } });
    assert.equal(subject, 'Nová zakázka k upletení: Svetr (POP26-0042)');
    bezUdajuZakaznika(subject, 'předmět');
    bezUdajuZakaznika(html, 'html');
    for (const ma of ['Dobrý den,', 'Svetr', 'M, hrudník 96 cm', 'do 20. 12. 2026', '6 × Merino šedá 100 g', 'Zákazník předlohu nepřiložil.',
      'odpovězte na tento e-mail cenou za práci a termínem, nebo napište, že zakázku nechcete']) {
      assert.ok(html.includes(ma), ma);
    }
    assert.ok(!html.includes('Zboží z košíku'), 'údaj kosik se nepřebírá');
  });

  test('věta o předloze podle toho, co se přiložilo', () => {
    assert.equal(vetaOPredloze({ povolena: false, pocet: 2 }), 'Předlohu od zákazníka pošleme pletařce, které zakázku zadáme.');
    assert.equal(vetaOPredloze({ povolena: true, pocet: 1, prilohy: [{}] }), 'Předlohu od zákazníka najdete v příloze.');
    assert.equal(vetaOPredloze({ povolena: true, pocet: 2, prilohy: [{}, {}] }), 'Předlohy od zákazníka najdete v příloze.');
    assert.equal(vetaOPredloze({ povolena: true, pocet: 1, prilohy: [], vynechano: [{ n: 1, duvod: 'velikost' }] }),
      'Předloha je na e-mail příliš velká, pošleme vám ji zvlášť.');
    assert.equal(vetaOPredloze({ povolena: true, pocet: 1, prilohy: [], vynechano: [{ n: 1, duvod: 'pdf' }] }),
      'Předlohu od zákazníka vám pošleme zvlášť.');
    assert.equal(vetaOPredloze({ povolena: true, pocet: 2, prilohy: [{}], vynechano: [{ n: 2, duvod: 'velikost' }] }),
      'Část předlohy najdete v příloze, zbytek je na e-mail příliš velký a pošleme vám ho zvlášť.');
  });

  test('odeslání: značka e-shopu, Reply-To obchodu, bez skryté kopie a jediná adresa', async () => {
    const z = zpravaPletarce({ brand: ZNACKA, to: 'pletarka@pletarky-test.cz', subject: 'S', html: '<p>x</p>', attachments: [] });
    assert.deepEqual(z, {
      audience: 'customer', from: 'Dílna Test <dilna@pletarky-test.cz>', replyTo: 'obchod@pletarky-test.cz',
      to: 'pletarka@pletarky-test.cz', bcc: '', subject: 'S', html: '<p>x</p>', attachments: undefined,
    });
    assert.throws(() => zpravaPletarce({ brand: ZNACKA, to: 'a@pletarky-test.cz, b@pletarky-test.cz', subject: 'S', html: '' }), /jedinou adresu/);
    assert.throws(() => zpravaPletarce({ brand: { ...ZNACKA, email_reply_to: '' }, to: 'a@pletarky-test.cz', subject: 'S', html: '' }), /odpovědi/);
    assert.throws(() => zpravaPletarce({ brand: null, to: 'a@pletarky-test.cz', subject: 'S', html: '' }), /značka/);
    assert.throws(() => zpravaPletarce({
      brand: ZNACKA, to: 'a@pletarky-test.cz', subject: 'S', html: '', attachments: [{ filename: 'a', content: { length: STROP_PRILOH_B + 1 } }],
    }), /limit/);
    // Odesílatel z @seil.cz neprojde ani přes deliver (zákaznická pošta) a nemožná adresa se neodesílá.
    await assert.rejects(sendEmailPletarce({ brand: { ...ZNACKA, email_from_address: 'noreply@seil.cz' }, to: 'a@pletarky-test.cz', subject: 'S', html: '' }), /firemní adresy/);
    await assert.rejects(sendEmailPletarce({ brand: ZNACKA, to: 'a@pletarky.invalid', subject: 'S', html: '' }), /nemůže existovat/);

    // bcc '' vypne i dočasnou kopii zákaznické pošty (EMAIL_BCC).
    const puvodni = process.env.EMAIL_BCC;
    process.env.EMAIL_BCC = 'kopie@pletarky-test.cz';
    try {
      assert.equal(bccFor('customer', ['pletarka@pletarky-test.cz'], z.bcc), undefined);
      assert.deepEqual(bccFor('customer', ['pletarka@pletarky-test.cz'], undefined), ['kopie@pletarky-test.cz']);
    } finally {
      if (puvodni === undefined) delete process.env.EMAIL_BCC;
      else process.env.EMAIL_BCC = puvodni;
    }
  });

  test('značka pro pletařky: bez identity, bez Reply-To nebo s adresou @seil.cz se nerozesílá', async () => {
    const ok = { ...ZNACKA };
    assert.deepEqual(await znackaProPletarky(1, { nacti: async () => ok }), { brand: ok });
    assert.deepEqual(await znackaProPletarky(1, { nacti: async () => ({ ...ok, email_reply_to: '' }) }), { duvod: 'znacka', chybi: ['email_reply_to'] });
    assert.deepEqual(await znackaProPletarky(1, { nacti: async () => ({ ...ok, email_reply_to: '', support_email: 'podpora@pletarky-test.cz' }) }),
      { brand: { ...ok, email_reply_to: '', support_email: 'podpora@pletarky-test.cz' } });
    assert.deepEqual(await znackaProPletarky(1, { nacti: async () => ({ ...ok, email_from_address: 'noreply@seil.cz' }) }), { duvod: 'znacka', chybi: ['email_from_address'] });
    assert.deepEqual(await znackaProPletarky(1, { nacti: async () => { throw new BrandIncompleteError(1, ['url']); } }), { duvod: 'znacka', chybi: ['url'] });
    await assert.rejects(znackaProPletarky(1, { nacti: async () => { throw new Error('databáze'); } }), /databáze/);
  });

  test('text chyby bez adres a telefonů', () => {
    assert.equal(textChyby(new Error('Resend error: pepa@pletarky-test.cz odmítnuta, tel. +420 608 000 111')), 'Resend error: … odmítnuta, tel. …');
    assert.equal(textChyby(undefined), 'neznámá chyba');
    assert.ok(textChyby(new Error('x'.repeat(500))).length <= 300);
  });

  test('předloha: chybějící soubor ani cesta mimo adresář se nečtou', async () => {
    assert.deepEqual(await pripravPredlohu({ path: 'neexistuje-pletarky-test.jpg' }, 1), { ok: false, n: 1, duvod: 'soubor' });
    assert.deepEqual(await pripravPredlohu({ path: '../package.json' }, 2), { ok: false, n: 2, duvod: 'soubor' });
  });
});

// ── Nad databází ───────────────────────────────────────────────

describe('rozeslání nad databází', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const emaily = [];
  const shopIds = [];
  const uzivatele = [];
  const shop = {};
  const pl = {};
  let sql;
  let ok;

  // 30 dní zpátky v 9:00 UTC (10 nebo 11 h v Praze): plánovač serveru tyhle poptávky nevezme.
  const T0 = (() => {
    const d = new Date(Date.now() - 30 * 86_400_000);
    d.setUTCHours(9, 0, 0, 0);
    return d;
  })();
  const NOW = new Date(T0.getTime() + 3600_000);
  const VECER = new Date(T0.getTime() + 11 * 3600_000);

  async function eshop(klic, { vyrobni = true, automaticky = true, identita = true } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`test-roz-${klic}-${r}`}, ${`Test Rozeslání ${klic} ${r}`}, 'https://www.pletarky-test.cz', TRUE,
              ${identita ? `Dílna ${r}` : ''}, ${identita ? `dilna-${r}@pletarky-test.cz` : ''},
              ${identita ? `obchod-${r}@pletarky-test.cz` : ''})
      RETURNING *`;
    shopIds.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky) VALUES (${s.id}, ${vyrobni}, ${automaticky})`;
    shop[klic] = s;
    return s;
  }

  async function pletarka(s, klic, { overena = true, stav = 'spolupracuje', smazatPo = null, aktivni = true, registrovana = true, smazana = false } = {}) {
    const email = `pletarka-${klic}-${r}@pletarky-test.cz`;
    emaily.push(email);
    const p = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, s, { email, jmeno: 'Testovací', prijmeni: `Pletařka ${klic}`, telefon: '+420 608 000 111' });
      return zalozPletarku(tx, {
        contactId: ucet.contactId, shopId: s.id, zdroj: 'obsluha', stav, smazatPo,
        emailOverenAt: overena ? new Date() : null,
        profil: { dovednosti: ['svetry'], kapacita: '1', region: 'Vysočina' },
      });
    });
    if (!aktivni) await sql`UPDATE crm_contact_shops SET active = FALSE WHERE contact_id = ${p.contact_id} AND shop_id = ${s.id}`;
    if (!registrovana) await sql`UPDATE crm_contact_shops SET is_registered = FALSE WHERE contact_id = ${p.contact_id} AND shop_id = ${s.id}`;
    if (smazana) await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${p.id}`;
    return { ...p, email };
  }

  function poptavka(s, { prijato = T0, predlohaPletarkam = false, prilohy = [], externiId = crypto.randomUUID(), ...data } = {}) {
    return zalozPoptavku(sql, {
      shopId: s.id, zdroj: 'eshop', externiId, prijatoAt: prijato, predlohaPletarkam,
      typ: 'Upletení', nazev: `Svetr: ${ZAKAZNIK.jmeno}`, ...ZAKAZNIK, zprava: ZPRAVA,
      udaje: UDAJE.map((u) => ({ ...u })), polozky: POLOZKY.map((p) => ({ ...p })),
      ...data,
    }, { prilohy });
  }

  async function uzivatel(klic, { aktivni = true } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin)
      VALUES (${`roz-${klic}-${r}@pletarky-test.cz`}, 'x', ${aktivni}, FALSE) RETURNING id`;
    uzivatele.push(u.id);
    return u.id;
  }

  /** Odesílatel jako sendEmailPletarce (skutečné zpravaPletarce), jen bez Resendu. */
  function postak({ selze = () => false, pred = async () => {} } = {}) {
    const odeslane = [];
    const posli = async (zprava) => {
      const parametry = zpravaPletarce(zprava);
      await pred(parametry, odeslane.length);
      if (selze(parametry)) throw new Error(`Resend error: adresa ${parametry.to} odmítnuta, tel. +420 608 000 111`);
      odeslane.push(parametry);
      return { id: `test-${odeslane.length}`, subject: parametry.subject };
    };
    return { posli, odeslane };
  }

  function pushe() {
    const volani = [];
    const push = async (_sql, poptavka, zprava) => {
      volani.push({ poptavka: { id: poptavka.id, cislo: poptavka.cislo }, zprava });
      return { odeslano: 1, selhalo: 0, duvod: '' };
    };
    return { push, volani };
  }

  const zakladni = (dalsi = {}) => ({ now: NOW, cekej: async () => {}, odstupMs: 0, ...dalsi });
  const radky = (id) => sql`
    SELECT id, pletarka_id, stav, chyba, predloha_odeslana, odeslano_at FROM poptavky_pletarky WHERE poptavka_id = ${id} ORDER BY id`;
  const udalosti = (id) => sql`
    SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'pletarky' ORDER BY id`;
  const rozeslani = (id) => rozeslaniPoptavky(sql, id);
  const ids = (radky) => [...radky].map((x) => x.id ?? x).sort();

  // Čeká, až na zámek spojení s daným pid začne čekat jiné (vzor test/poptavky-systemy.test.js).
  const ceka = async (pid) => {
    for (let i = 0; i < 100; i++) {
      const [x] = await sql`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
      if (x.n) return true;
      await new Promise((res) => setTimeout(res, 50));
    }
    return false;
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await eshop('dilna');
    await eshop('cizi');
    await eshop('plan');
    await eshop('rucni', { automaticky: false });
    await eshop('bez', { vyrobni: false });
    await eshop('prazdna');
    await eshop('neuplna', { identita: false });
    for (const k of ['ok1', 'ok2', 'ok3']) pl[k] = await pletarka(shop.dilna, k);
    pl.nespolupracuje = await pletarka(shop.dilna, 'nesp', { stav: 'nespolupracuje' });
    pl.neoverena = await pletarka(shop.dilna, 'neover', { overena: false });
    pl.prosla = await pletarka(shop.dilna, 'prosla', { smazatPo: '2020-01-01' });
    pl.neaktivni = await pletarka(shop.dilna, 'neakt', { aktivni: false });
    pl.neregistrovana = await pletarka(shop.dilna, 'nereg', { registrovana: false });
    pl.zaznam = await pletarka(shop.dilna, 'zaznam', { smazana: true });
    pl.cizi = await pletarka(shop.cizi, 'cizi');
    pl.hranice = await pletarka(shop.cizi, 'hranice', { smazatPo: prazskeDatum(NOW) });
    pl.plan = await pletarka(shop.plan, 'plan');
    pl.neuplna = await pletarka(shop.neuplna, 'neupl');
    ok = ids([pl.ok1, pl.ok2, pl.ok3]);
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`
      SELECT a.path FROM attachments a JOIN poptavky p ON p.id = a.poptavka_id WHERE p.shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shopIds})`;
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopIds})`;
    if (uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    for (const { path: soubor } of soubory) await deleteAttachment(soubor).catch(() => {});
    await sql.end();
    await closeAll();
  });

  test('řádek rozeslání vzniká v transakci založení jen u e-shopu s výrobními kroky a zdroje eshop', async () => {
    const vyber = (x) => x && { rozeslat: x.rozeslat, predloha_pletarkam: x.predloha_pletarkam, rozeslano_at: x.rozeslano_at };
    assert.equal((await nastaveniPoptavek(sql, shop.dilna.id)).pletarky_automaticky, true);
    assert.equal((await nastaveniPoptavek(sql, shop.rucni.id)).pletarky_automaticky, false);

    const klic = crypto.randomUUID();
    const a = await poptavka(shop.dilna, { predlohaPletarkam: true, externiId: klic });
    assert.deepEqual([a.nova, a.rozeslat], [true, true]);
    assert.deepEqual(vyber(await rozeslani(a.id)), { rozeslat: true, predloha_pletarkam: true, rozeslano_at: null });

    // Opakování se stejným klíčem řádek nezdvojí ani nepřepíše.
    const znovu = await poptavka(shop.dilna, { externiId: klic });
    assert.deepEqual([znovu.id, znovu.nova, Boolean(znovu.rozeslat)], [a.id, false, false]);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM poptavky_rozeslani WHERE poptavka_id = ${a.id}`;
    assert.equal(n, 1);
    assert.equal((await rozeslani(a.id)).predloha_pletarkam, true);

    // E-shop bez příznaku (starý kód) = předloha jen vybrané.
    const b = await poptavka(shop.dilna, { predlohaPletarkam: undefined });
    assert.deepEqual(vyber(await rozeslani(b.id)), { rozeslat: true, predloha_pletarkam: false, rozeslano_at: null });

    // Přepínač vypnutý: řádek je, automatika ne.
    const m = await poptavka(shop.rucni, { predlohaPletarkam: true });
    assert.equal(m.rozeslat, false);
    assert.deepEqual(vyber(await rozeslani(m.id)), { rozeslat: false, predloha_pletarkam: true, rozeslano_at: null });

    for (const [popis, p] of [
      ['e-shop bez výrobních kroků', await poptavka(shop.bez, { predlohaPletarkam: true })],
      ['ruční poptávka', await poptavka(shop.dilna, { zdroj: 'rucne', externiId: null })],
      ['veřejný formulář', await poptavka(shop.dilna, { zdroj: 'formular', externiId: null })],
      ['převzatá z Airtable', await poptavka(shop.dilna, { externiId: null, airtableId: `rec${r}roz` })],
    ]) {
      assert.equal(await rozeslani(p.id), null, popis);
      assert.ok(!p.rozeslat, popis);
    }
  });

  test('kandidáti: jen Spolupracuje s potvrzenou adresou, neprošlou lhůtou a aktivním registrovaným účtem téhož e-shopu', async () => {
    const p = await poptavka(shop.dilna);
    assert.deepEqual(ids(await kandidati(sql, p.id, { now: NOW })), ok);
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id) VALUES (${p.id}, ${pl.ok1.id})`;
    assert.deepEqual(ids(await kandidati(sql, p.id, { now: NOW })), ids([pl.ok2, pl.ok3]), 'kdo poptávku dostal, už ne');

    // Lhůta smazat_po platí celý den v pražském datu.
    const x = await poptavka(shop.cizi);
    assert.deepEqual(ids(await kandidati(sql, x.id, { now: NOW })), ids([pl.cizi, pl.hranice]));
    assert.deepEqual(ids(await kandidati(sql, x.id, { now: new Date(NOW.getTime() + 86_400_000) })), [pl.cizi.id]);

    const b = await poptavka(shop.bez);
    assert.deepEqual([...await kandidati(sql, b.id, { now: NOW })], []);
  });

  test('automatika: okno 8–20 h a přepínač; každá pletařka dostane zadání jednou, událost jen s id a počty', async () => {
    const p = await poptavka(shop.dilna);
    const { posli, odeslane } = postak();
    const { push, volani } = pushe();

    let v = await rozeslatPoptavku(sql, p.id, zakladni({ now: VECER, posli, push }));
    assert.deepEqual([v.vysledek, v.duvod], ['stop', 'mimo-okno']);
    await sql`UPDATE shop_poptavky SET pletarky_automaticky = FALSE WHERE shop_id = ${shop.dilna.id}`;
    try {
      v = await rozeslatPoptavku(sql, p.id, zakladni({ posli, push }));
    } finally {
      await sql`UPDATE shop_poptavky SET pletarky_automaticky = TRUE WHERE shop_id = ${shop.dilna.id}`;
    }
    assert.deepEqual([v.vysledek, v.duvod], ['stop', 'neni-k-rozeslani']);
    assert.equal(odeslane.length, 0);

    v = await rozeslatPoptavku(sql, p.id, zakladni({ posli, push }));
    assert.deepEqual([v.vysledek, v.odeslano, v.chyby, v.prekloplo, v.predloha], ['rozeslano', 3, 0, true, null]);
    assert.deepEqual(ids(v.pletarkaIds), ok);
    assert.deepEqual(odeslane.map((e) => e.to).sort(), [pl.ok1.email, pl.ok2.email, pl.ok3.email].sort());
    for (const e of odeslane) {
      assert.deepEqual([e.audience, e.from, e.replyTo, e.bcc, e.attachments],
        ['customer', `Dílna ${r} <dilna-${r}@pletarky-test.cz>`, `obchod-${r}@pletarky-test.cz`, '', undefined]);
    }
    const rows = await radky(p.id);
    assert.deepEqual(ids(rows.map((x) => x.pletarka_id)), ok);
    assert.ok(rows.every((x) => x.stav === 'odeslano' && x.odeslano_at && x.predloha_odeslana === false && x.chyba === ''));
    assert.ok((await rozeslani(p.id)).rozeslano_at, 'poptávka je rozeslaná');

    const u = await udalosti(p.id);
    assert.equal(u.length, 1);
    assert.equal(u[0].text, 'Rozesláno 3 pletařkám');
    assert.deepEqual(Object.keys(u[0].detail).sort(), ['chyby', 'odeslano', 'pletarka_ids']);
    assert.deepEqual(ids(u[0].detail.pletarka_ids), ok);
    assert.deepEqual([u[0].detail.odeslano, u[0].detail.chyby, u[0].created_by], [3, 0, null]);
    assert.ok(!/Pletařka ok|Testovací|@/.test(JSON.stringify(u[0])), 'v historii nejsou jména ani adresy');
    assert.equal(volani.length, 0, 'bez chyby žádný push');

    const o = await osloveniPoptavky(sql, p.id);
    assert.deepEqual(o.map((x) => x.jmeno).sort(), ['Testovací Pletařka ok1', 'Testovací Pletařka ok2', 'Testovací Pletařka ok3']);

    // Podruhé už nic: poptávka je rozeslaná.
    v = await rozeslatPoptavku(sql, p.id, zakladni({ posli, push }));
    assert.deepEqual([v.vysledek, v.duvod], ['stop', 'neni-k-rozeslani']);
    assert.equal(odeslane.length, 3);
  });

  test('e-mail pletařce: předmět bez názvu poptávky, bez údajů zákazníka a bez cen', async () => {
    const p = await poptavka(shop.dilna);
    const { posli, odeslane } = postak();
    await rozeslatPoptavku(sql, p.id, zakladni({ posli, push: pushe().push }));
    assert.equal(odeslane.length, 3);
    const [e] = odeslane;
    assert.equal(e.subject, `Nová zakázka k upletení: Svetr (${p.cislo})`);
    bezUdajuZakaznika(e.subject, 'předmět');
    bezUdajuZakaznika(e.html, 'html');
    assert.ok(e.html.includes('jsem …'), 'jméno v poznámce nahradí …');
    assert.ok(e.html.includes('Volejte na … nebo pište na …'), 'telefon a e-mail v poznámce nahradí …');
    assert.ok(e.html.includes('6 × Merino šedá 100 g'));
    assert.ok(e.html.includes('odpovězte na tento e-mail cenou za práci a termínem, nebo napište, že zakázku nechcete'));
    assert.ok(!e.html.includes('Zboží z košíku'));
  });

  test('plánovač bere jen poptávky, které na automatiku čekají, a posílá jen v okně', async () => {
    const ceka = await poptavka(shop.plan);
    const bezAutomatiky = await poptavka(shop.plan);
    await sql`UPDATE poptavky_rozeslani SET rozeslat = FALSE WHERE poptavka_id = ${bezAutomatiky.id}`;
    const rozeslana = await poptavka(shop.plan);
    await sql`UPDATE poptavky_rozeslani SET rozeslano_at = NOW() WHERE poptavka_id = ${rozeslana.id}`;
    const stara = await poptavka(shop.plan, { prijato: new Date(NOW.getTime() - (STARI_DNI + 1) * 86_400_000) });
    const pozdejsi = await poptavka(shop.plan, { prijato: new Date(NOW.getTime() + 3600_000) });
    const zrusena = await poptavka(shop.plan);
    await sql`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${zrusena.id}`;
    const hotova = await poptavka(shop.plan);
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${hotova.id}`;
    const sVybranou = await poptavka(shop.plan);
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${sVybranou.id}, ${pl.plan.id}, 'vybrana')`;
    const vypnuto = await poptavka(shop.rucni);
    await sql`UPDATE poptavky_rozeslani SET rozeslat = TRUE WHERE poptavka_id = ${vypnuto.id}`;

    assert.deepEqual((await najdiKRozeslani(sql, { now: NOW, shopId: shop.plan.id })).map((x) => x.id), [ceka.id]);
    assert.deepEqual([...await najdiKRozeslani(sql, { now: NOW, shopId: shop.rucni.id })], [], 'vypnutý přepínač e-shopu');

    const { posli, odeslane } = postak();
    const volby = { sql, posli, push: pushe().push, shopId: shop.plan.id, cekej: async () => {}, odstupMs: 0 };
    assert.deepEqual(await tikRozeslani(null, { ...volby, now: VECER }), { preskoceno: 'mimo-cas' });
    assert.equal(odeslane.length, 0);
    const tik = await tikRozeslani(null, { ...volby, now: NOW });
    assert.deepEqual(tik, { kandidatu: 1, vysledky: [{ id: ceka.id, vysledek: 'rozeslano', odeslano: 1, chyby: 0 }] });
    assert.deepEqual(odeslane.map((e) => e.to), [pl.plan.email]);
    assert.ok((await rozeslani(ceka.id)).rozeslano_at);
    for (const p of [bezAutomatiky, rozeslana, stara, pozdejsi, zrusena, hotova]) assert.equal((await radky(p.id)).length, 0);
    assert.deepEqual([...await najdiKRozeslani(sql, { now: NOW, shopId: shop.plan.id })], []);
  });

  test('pád po druhém ze tří e-mailů: další průchod pošle jen třetí', async () => {
    const p = await poptavka(shop.dilna);
    const { posli, odeslane } = postak();
    let pauz = 0;
    const padni = async () => {
      pauz += 1;
      if (pauz === 2) throw new Error('simulovaný pád procesu');
    };
    await assert.rejects(rozeslatPoptavku(sql, p.id, zakladni({ posli, push: pushe().push, cekej: padni })), /simulovaný pád/);
    assert.equal(odeslane.length, 2);
    assert.equal((await radky(p.id)).length, 2);
    assert.equal((await rozeslani(p.id)).rozeslano_at, null);
    assert.equal((await udalosti(p.id)).length, 0);

    const prvni = new Set(odeslane.map((e) => e.to));
    const v = await rozeslatPoptavku(sql, p.id, zakladni({ posli, push: pushe().push }));
    assert.deepEqual([v.odeslano, v.prekloplo], [1, true]);
    assert.equal(odeslane.length, 3);
    assert.ok(!prvni.has(odeslane[2].to), 'třetí e-mail dostane jen ta, která ho ještě nemá');
    assert.equal(new Set(odeslane.map((e) => e.to)).size, 3);
    const [u, ...navic] = await udalosti(p.id);
    assert.equal(navic.length, 0);
    assert.equal(u.text, 'Rozesláno 3 pletařkám');
    assert.deepEqual(ids(u.detail.pletarka_ids), ok);
  });

  test('dva souběžné průchody nepošlou nikomu dvakrát a událost zapíše jen ten, kdo překlopil', async () => {
    const p = await poptavka(shop.dilna);
    const a = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    const b = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    try {
      const [{ pid }] = await a`SELECT pg_backend_pid() AS pid`;
      // Průchod B začne, až A drží zámek poptávky a posílá první e-mail, a ten
      // odejde, teprve když B na zámek čeká. B má tak v seznamu i pletařku,
      // které A právě píše (zastaralý seznam jako u dvou kontejnerů).
      let pustB;
      const startB = new Promise((res) => { pustB = res; });
      let cekala = null;
      const postaA = postak({ pred: async (_e, n) => { if (n === 0) { pustB(); cekala = await ceka(pid); } } });
      const postaB = postak();
      const behA = rozeslatPoptavku(a, p.id, zakladni({ posli: postaA.posli, push: pushe().push }));
      await Promise.race([startB, behA]);
      const behB = rozeslatPoptavku(b, p.id, zakladni({ posli: postaB.posli, push: pushe().push }));
      const [va, vb] = await Promise.all([behA, behB]);
      assert.equal(cekala, true, 'druhý průchod čekal na zámek řádku poptávky');
      const vsechny = [...postaA.odeslane, ...postaB.odeslane].map((e) => e.to).sort();
      assert.deepEqual(vsechny, [pl.ok1.email, pl.ok2.email, pl.ok3.email].sort());
      assert.equal(va.odeslano + vb.odeslano, 3);
      assert.equal(Number(va.prekloplo) + Number(vb.prekloplo), 1);
      assert.equal((await radky(p.id)).length, 3);
      const u = await udalosti(p.id);
      assert.equal(u.length, 1);
      assert.deepEqual(ids(u[0].detail.pletarka_ids), ok);
      assert.equal(u[0].detail.odeslano, 3);
    } finally {
      await a.end({ timeout: 5 });
      await b.end({ timeout: 5 });
    }
  });

  test('rozeslání × Nespolupracuje: žádný deadlock a po změně stavu pletařka e-mail nedostane', async () => {
    // Část B doplní: nastavStav pak uzavře i otevřené oslovení první pletařky.
    const p = await poptavka(shop.dilna);
    const poradi = (await kandidati(sql, p.id, { now: NOW })).map((k) => Object.values(pl).find((x) => x.id === k.id));
    const [prvni, druha, treti] = poradi;
    const a = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    let zmenaPrvni = null;
    try {
      const [{ pid }] = await a`SELECT pg_backend_pid() AS pid`;
      let cekala = null;
      let zmenaTreti = null;
      // Během e-mailu první pletařce (průchod drží P a její K) ji obsluha
      // přepne na Nespolupracuje (čeká na K) a třetí taky (projde hned).
      const posta = postak({
        pred: async (_e, n) => {
          if (n !== 0) return;
          zmenaPrvni = nastavStav(sql, prvni.id, 'nespolupracuje');
          cekala = await ceka(pid);
          zmenaTreti = await nastavStav(sql, treti.id, 'nespolupracuje');
        },
      });
      const v = await rozeslatPoptavku(a, p.id, zakladni({ posli: posta.posli, push: pushe().push }));
      assert.equal(cekala, true, 'změna stavu čekala na zámek profilu');
      assert.deepEqual([await zmenaPrvni, zmenaTreti], [{ zmeneno: true }, { zmeneno: true }]);
      assert.deepEqual(posta.odeslane.map((e) => e.to), [prvni.email, druha.email]);
      assert.deepEqual([v.vysledek, v.odeslano, v.prekloplo], ['rozeslano', 2, true]);
      assert.deepEqual(ids((await radky(p.id)).map((x) => x.pletarka_id)), ids([prvni, druha]));
    } finally {
      await zmenaPrvni?.catch(() => {});
      await a.end({ timeout: 5 });
      await nastavStav(sql, prvni.id, 'spolupracuje');
      await nastavStav(sql, treti.id, 'spolupracuje');
    }
  });

  test('nikdo ke spolupráci: událost a poptávka se označí jako rozeslaná', async () => {
    const p = await poptavka(shop.prazdna);
    const { posli, odeslane } = postak();
    const { push, volani } = pushe();
    const v = await rozeslatPoptavku(sql, p.id, zakladni({ posli, push }));
    assert.deepEqual([v.vysledek, v.odeslano, v.prekloplo], ['nikdo', 0, true]);
    assert.deepEqual([odeslane.length, volani.length], [0, 0]);
    assert.ok((await rozeslani(p.id)).rozeslano_at);
    const u = await udalosti(p.id);
    assert.deepEqual(u.map((x) => [x.text, x.detail]), [['Žádná pletařka ke spolupráci', { pletarka_ids: [], odeslano: 0, chyby: 0 }]]);
    assert.deepEqual([...await najdiKRozeslani(sql, { now: NOW, shopId: shop.prazdna.id })], [], 'nezkouší se znovu');
  });

  test('po přijetí z API: nová poptávka s automatikou odejde v okně hned, na pozadí', async () => {
    // Totéž, co dělá POST /api/eshop/poptavky, jen s pevným časem (test serveru závisí na hodině běhu).
    const p = await poptavka(shop.prazdna);
    assert.equal(p.rozeslat, true);
    assert.equal(poPrijetiPoptavky(sql, { ...p, nova: false }, { now: NOW }), false, 'opakované přijetí nic nespustí');
    assert.equal(poPrijetiPoptavky(sql, p, { now: NOW }), true);
    let radek = null;
    for (let i = 0; i < 100 && !radek?.rozeslano_at; i++) {
      if (i) await new Promise((hotovo) => setTimeout(hotovo, 50));
      radek = await rozeslani(p.id);
    }
    assert.ok(radek.rozeslano_at, 'rozesláno bez plánovače');
    assert.deepEqual((await udalosti(p.id)).map((x) => x.text), ['Žádná pletařka ke spolupráci']);
  });

  test('chyba odeslání: řádek chyba bez adresy a push; Poslat znovu pod zámkem', async () => {
    const p = await poptavka(shop.dilna);
    const { push, volani } = pushe();
    const selze = postak({ selze: (e) => e.to === pl.ok2.email });
    const v = await rozeslatPoptavku(sql, p.id, zakladni({ posli: selze.posli, push }));
    assert.deepEqual([v.vysledek, v.odeslano, v.chyby], ['rozeslano', 2, 1]);
    const rows = await radky(p.id);
    const chybna = rows.find((x) => x.pletarka_id === pl.ok2.id);
    assert.deepEqual([chybna.stav, chybna.odeslano_at], ['chyba', null]);
    assert.equal(chybna.chyba, 'Resend error: adresa … odmítnuta, tel. …');
    assert.equal(volani.length, 1);
    assert.equal(volani[0].poptavka.id, p.id);
    assert.ok(!/Testovací|Pletařka ok|@/.test(volani[0].zprava.body), volani[0].zprava.body);
    const [u] = await udalosti(p.id);
    assert.equal(u.text, 'Rozesláno 2 pletařkám, 1 e-mail neodešel');
    assert.deepEqual([u.detail.odeslano, u.detail.chyby], [2, 1]);

    // Jen řádek ve stavu chyba a jen z karty té poptávky.
    const jina = await poptavka(shop.dilna);
    assert.deepEqual(await poslatZnovu(sql, chybna.id, { poptavkaId: jina.id, now: NOW }), { vysledek: 'nenalezeno', duvod: null });
    const odeslany = rows.find((x) => x.stav === 'odeslano');
    assert.deepEqual(await poslatZnovu(sql, odeslany.id, { poptavkaId: p.id, now: NOW }), { vysledek: 'stop', duvod: 'neni-chyba' });
    assert.deepEqual(await poslatZnovu(sql, 'x', { now: NOW }), { vysledek: 'nenalezeno', duvod: null });

    // Pletařka mezitím nespolupracuje: pod zámkem se to pozná a nic neodejde.
    const nic = postak();
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${pl.ok2.id}`;
    try {
      assert.deepEqual(await poslatZnovu(sql, chybna.id, { poptavkaId: p.id, now: NOW, posli: nic.posli, push }), { vysledek: 'stop', duvod: 'pletarka' });
    } finally {
      await sql`UPDATE pletarky SET stav = 'spolupracuje' WHERE id = ${pl.ok2.id}`;
    }
    assert.equal(nic.odeslane.length, 0);

    // Znovu selže: zůstane chyba a další push.
    assert.equal((await poslatZnovu(sql, chybna.id, { poptavkaId: p.id, now: NOW, posli: selze.posli, push })).vysledek, 'chyba');
    assert.equal(volani.length, 2);

    const dobra = postak();
    assert.deepEqual(await poslatZnovu(sql, chybna.id, { poptavkaId: p.id, now: NOW, posli: dobra.posli, push }), { vysledek: 'odeslano', duvod: null });
    assert.deepEqual(dobra.odeslane.map((e) => e.to), [pl.ok2.email]);
    const [radek] = await sql`SELECT stav, chyba, odeslano_at FROM poptavky_pletarky WHERE id = ${chybna.id}`;
    assert.deepEqual([radek.stav, radek.chyba, Boolean(radek.odeslano_at)], ['odeslano', '', true]);
    const posledni = (await udalosti(p.id)).slice(-2);
    assert.deepEqual(posledni.map((x) => x.text), ['E-mail pletařce znovu neodešel', 'E-mail pletařce odeslán znovu']);
    assert.deepEqual(posledni[1].detail, { pletarka_ids: [pl.ok2.id], odeslano: 1, chyby: 0, znovu: true });

    // Zrušená poptávka: nic.
    await sql`UPDATE poptavky_pletarky SET stav = 'chyba' WHERE id = ${chybna.id}`;
    await sql`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${p.id}`;
    assert.deepEqual(await poslatZnovu(sql, chybna.id, { poptavkaId: p.id, now: NOW, posli: dobra.posli, push }), { vysledek: 'stop', duvod: 'uzavrena' });
    assert.equal(dobra.odeslane.length, 1);
  });

  test('neúplná značka e-shopu: nikomu nic, důvod do historie a push jen jednou', async () => {
    const p = await poptavka(shop.neuplna);
    const { posli, odeslane } = postak();
    const { push, volani } = pushe();
    for (let i = 0; i < 2; i++) {
      const v = await rozeslatPoptavku(sql, p.id, zakladni({ posli, push }));
      assert.deepEqual([v.vysledek, v.duvod], ['znacka', 'znacka']);
      assert.ok(v.chybi.includes('email_from_address'), String(v.chybi));
    }
    assert.equal(odeslane.length, 0);
    assert.equal((await radky(p.id)).length, 0);
    assert.equal((await rozeslani(p.id)).rozeslano_at, null, 'po doplnění značky to plánovač zkusí znovu');
    const u = await udalosti(p.id);
    assert.equal(u.length, 1);
    assert.deepEqual([u[0].detail.duvod, u[0].text], ['znacka', 'Pletařkám nic neodešlo: e-shop nemá vyplněnou identitu e-mailů']);
    assert.equal(volani.length, 1);

    // Ani Poslat znovu značku neobejde.
    const [o] = await sql`
      INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, chyba)
      VALUES (${p.id}, ${pl.neuplna.id}, 'chyba', 'test') RETURNING id`;
    const znovu = await poslatZnovu(sql, o.id, { poptavkaId: p.id, now: NOW, posli, push });
    assert.deepEqual([znovu.vysledek, znovu.duvod], ['znacka', 'znacka']);
    assert.equal(odeslane.length, 0);
  });

  test('předloha: jen s predloha_pletarkam, obrázek bez metadat jako predloha-<n>; PDF, SVG, HEIC, HTML ani podklady nikdy', async () => {
    const sharp = (await import('sharp')).default;
    const jpeg = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 200, g: 30, b: 30 } } })
      .withExif({
        IFD0: { ImageDescription: `ZNACKA-${r}`, Make: 'TestCam' },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '50/1 5/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '14/1 25/1 0/1' },
      })
      .jpeg().toBuffer();
    const meta = await sharp(jpeg).metadata();
    assert.ok(meta.exif?.includes(Buffer.from([0x88, 0x25])) || meta.exif?.includes(Buffer.from([0x25, 0x88])), 'fixtura má GPS');
    const soubor = (buf, mime, nazev, category = 'predloha') => ({ buf, mime, originalName: nazev, category, bezeZmeny: true });

    const s = await poptavka(shop.dilna, {
      predlohaPletarkam: true,
      prilohy: [
        soubor(jpeg, 'image/jpeg', 'IMG_2041 Jana Nováková.jpg'),
        soubor(PDF, 'application/pdf', 'navod.pdf'),
        soubor(SVG, 'image/svg+xml', 'vzor.svg'),
        soubor(PNG, 'image/png', 'detail.png'),
        soubor(HEIC, 'image/heic', 'fotka.heic'),
        soubor(HTML, 'text/html', 'stranka.html'),
        soubor(ROZBITY_JPEG, 'image/jpeg', 'rozbity.jpg'),
        soubor(jpeg, 'image/jpeg', 'podklad.jpg', 'podklad'),
      ],
    });
    const { posli, odeslane } = postak();
    const v = await rozeslatPoptavku(sql, s.id, zakladni({ posli, push: pushe().push }));
    assert.equal(odeslane.length, 3);
    assert.deepEqual(v.predloha, { pocet: 7, prilozeno: 2, vynechano: ['pdf', 'typ', 'typ', 'typ', 'necitelny'] });
    for (const e of odeslane) {
      assert.deepEqual(e.attachments.map((a) => a.filename), ['predloha-1.jpg', 'predloha-4.png']);
      assert.deepEqual(e.attachments.map((a) => typSouboru(a.content)), ['image/jpeg', 'image/png']);
      assert.ok(e.html.includes('Část předlohy najdete v příloze, zbytek vám pošleme zvlášť.'));
    }
    const [foto] = odeslane[0].attachments;
    const m = await sharp(foto.content).metadata();
    assert.deepEqual([m.exif, m.xmp, m.icc, m.width, m.height], [undefined, undefined, undefined, 40, 30]);
    assert.ok(!foto.content.includes(Buffer.from(`ZNACKA-${r}`)) && !foto.content.includes(Buffer.from('Exif\0\0')), 'bez EXIF');
    assert.ok((await radky(s.id)).every((x) => x.predloha_odeslana === false), 'celou předlohu nedostala');
    const [u] = await udalosti(s.id);
    assert.deepEqual(u.detail.predloha, { pocet: 7, prilozeno: 2 });

    // Jen fotka: celá předloha v příloze a oslovení to má zapsané.
    const jen = await poptavka(shop.dilna, { predlohaPletarkam: true, prilohy: [soubor(jpeg, 'image/jpeg', 'a.jpg'), soubor(jpeg, 'image/jpeg', 'b.jpg', 'podklad')] });
    const posta2 = postak();
    await rozeslatPoptavku(sql, jen.id, zakladni({ posli: posta2.posli, push: pushe().push }));
    assert.deepEqual(posta2.odeslane[0].attachments.map((a) => a.filename), ['predloha-1.jpg']);
    assert.ok(posta2.odeslane[0].html.includes('Předlohu od zákazníka najdete v příloze.'));
    assert.ok((await radky(jen.id)).every((x) => x.predloha_odeslana === true));

    // Bez predloha_pletarkam: předlohu dostane až vybraná pletařka.
    const bez = await poptavka(shop.dilna, { prilohy: [soubor(jpeg, 'image/jpeg', 'a.jpg')] });
    const posta3 = postak();
    const v3 = await rozeslatPoptavku(sql, bez.id, zakladni({ posli: posta3.posli, push: pushe().push }));
    assert.equal(v3.predloha, null);
    assert.ok(posta3.odeslane.every((e) => e.attachments === undefined));
    assert.ok(posta3.odeslane[0].html.includes('Předlohu od zákazníka pošleme pletařce, které zakázku zadáme.'));
    assert.ok((await radky(bez.id)).every((x) => x.predloha_odeslana === false));

    // Bez sharpu se nepošle nic, ani původní soubor.
    const bezSharpu = await poptavka(shop.dilna, { predlohaPletarkam: true, prilohy: [soubor(jpeg, 'image/jpeg', 'a.jpg')] });
    const posta4 = postak();
    const v4 = await rozeslatPoptavku(sql, bezSharpu.id, zakladni({ posli: posta4.posli, push: pushe().push, nacti: async () => null }));
    assert.deepEqual(v4.predloha, { pocet: 1, prilozeno: 0, vynechano: ['sharp'] });
    assert.ok(posta4.odeslane.every((e) => e.attachments === undefined));
    assert.ok(posta4.odeslane[0].html.includes('Předlohu od zákazníka vám pošleme zvlášť.'));

    // Nad strop velikosti se nepřiloží a e-mail to řekne.
    const velka = await predlohaProPletarky(sql, jen.id, { strop: 10 });
    assert.deepEqual([velka.pocet, velka.prilohy.length, velka.vynechano], [1, 0, [{ n: 1, duvod: 'velikost' }]]);
    assert.equal(vetaOPredloze({ ...velka, povolena: true }), 'Předloha je na e-mail příliš velká, pošleme vám ji zvlášť.');

    // Jedna předloha pro API (část B): jméno a obsah jako v e-mailu, podklad ne.
    const prilohy = await sql`SELECT id, category FROM attachments WHERE poptavka_id = ${s.id} ORDER BY sort_order, id`;
    const prvni = await predlohaPodleId(sql, s.id, prilohy[0].id);
    assert.deepEqual([prvni.ok, prvni.filename, prvni.mime], [true, 'predloha-1.jpg', 'image/jpeg']);
    assert.deepEqual(await predlohaPodleId(sql, s.id, prilohy[1].id), { ok: false, n: 2, duvod: 'pdf' });
    assert.equal(await predlohaPodleId(sql, s.id, prilohy.find((x) => x.category === 'podklad').id), null);
    assert.equal(await predlohaPodleId(sql, jen.id, prilohy[0].id), null, 'příloha jiné poptávky');
  });

  test('ruční rozeslání: kdykoli, založí řádek rozeslání, později jen nově registrovaným', async () => {
    const autor = await uzivatel('autor');
    const p = await poptavka(shop.dilna, { zdroj: 'rucne', externiId: null });
    const { posli, odeslane } = postak();
    let v = await rozeslatPoptavku(sql, p.id, zakladni({ posli, push: pushe().push }));
    assert.deepEqual([v.vysledek, v.duvod], ['stop', 'neni-k-rozeslani'], 'automatika ruční poptávku nebere');

    v = await rozeslatPoptavku(sql, p.id, zakladni({ now: VECER, rucne: true, uzivatelId: autor, posli, push: pushe().push }));
    assert.deepEqual([v.vysledek, v.odeslano, v.prekloplo], ['rozeslano', 3, true]);
    const radek = await rozeslani(p.id);
    assert.deepEqual([radek.rozeslat, radek.predloha_pletarkam, Boolean(radek.rozeslano_at)], [false, false, true]);
    assert.deepEqual((await udalosti(p.id)).map((x) => [x.text, x.created_by]), [['Rozesláno 3 pletařkám', autor]]);

    const nova = await pletarka(shop.dilna, 'pozdejsi');
    try {
      v = await rozeslatPoptavku(sql, p.id, zakladni({ rucne: true, uzivatelId: autor, posli, push: pushe().push }));
      assert.deepEqual([v.vysledek, v.odeslano, v.prekloplo, v.pletarkaIds], ['rozeslano', 1, false, [nova.id]]);
      assert.equal(odeslane.at(-1).to, nova.email);
      const u = (await udalosti(p.id)).at(-1);
      assert.deepEqual([u.text, u.detail.pletarka_ids, u.created_by], ['Rozesláno 1 pletařce', [nova.id], autor]);
    } finally {
      await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ${nova.email}`;
    }
    v = await rozeslatPoptavku(sql, p.id, zakladni({ rucne: true, uzivatelId: autor, posli, push: pushe().push }));
    assert.equal(v.vysledek, 'nikdo');
    assert.equal((await udalosti(p.id)).at(-1).text, 'Žádná další pletařka ke spolupráci');
    assert.equal(odeslane.length, 4);
  });

  test('hotová, zrušená a s vybranou pletařkou se nerozesílá; zrušení uprostřed průchod zastaví', async () => {
    const { posli, odeslane } = postak();
    for (const stav of ['zrusena', 'hotova']) {
      const p = await poptavka(shop.dilna);
      await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
      const v = await rozeslatPoptavku(sql, p.id, zakladni({ rucne: true, posli, push: pushe().push }));
      assert.deepEqual([v.vysledek, v.duvod], ['stop', 'uzavrena'], stav);
    }
    const s = await poptavka(shop.dilna);
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${s.id}, ${pl.nespolupracuje.id}, 'vybrana')`;
    const v = await rozeslatPoptavku(sql, s.id, zakladni({ rucne: true, posli, push: pushe().push }));
    assert.deepEqual([v.vysledek, v.duvod], ['stop', 'vybrana']);
    assert.equal(odeslane.length, 0);

    // Obsluha poptávku zruší po prvním e-mailu: další už neodejdou.
    const z = await poptavka(shop.dilna);
    const zrus = async () => { await sql`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${z.id}`; };
    const vz = await rozeslatPoptavku(sql, z.id, zakladni({ posli, push: pushe().push, cekej: zrus }));
    assert.deepEqual([vz.vysledek, vz.duvod, vz.odeslano, vz.prekloplo], ['stop', 'uzavrena', 1, false]);
    assert.equal(odeslane.length, 1);
    assert.equal((await rozeslani(z.id)).rozeslano_at, null);
    assert.deepEqual((await udalosti(z.id)).map((x) => x.text), ['Rozesláno 1 pletařce']);
  });

  test('push obsluze: vyřizující, jinak člověk systému, jinak kdo vidí všechny; v payloadu jen číslo', async () => {
    const vyrizujici = await uzivatel('vyrizujici');
    const neaktivni = await uzivatel('neaktivni', { aktivni: false });
    const system = await uzivatel('system');
    const p = await poptavka(shop.prazdna);
    const [q] = await sql`SELECT id, cislo, vyrizuje, shop_id FROM poptavky WHERE id = ${p.id}`;

    let x = await vyberPrijemcePushe(sql, { ...q, vyrizuje: vyrizujici });
    assert.equal(x.kdo, 'vyrizujici');
    assert.deepEqual([x.vyber({ id: vyrizujici }), x.vyber({ id: system })], [true, false]);
    await sql`UPDATE shop_poptavky SET vyrizuje = ${system} WHERE shop_id = ${shop.prazdna.id}`;
    try {
      x = await vyberPrijemcePushe(sql, { ...q, vyrizuje: neaktivni });
      assert.equal(x.kdo, 'system', 'neaktivní vyřizující = jako by nebyl');
      assert.deepEqual([x.vyber({ id: system }), x.vyber({ id: neaktivni })], [true, false]);
    } finally {
      await sql`UPDATE shop_poptavky SET vyrizuje = NULL WHERE shop_id = ${shop.prazdna.id}`;
    }
    x = await vyberPrijemcePushe(sql, { ...q, vyrizuje: null });
    assert.equal(x.kdo, 'vsichni');
    assert.equal(x.vyber, vidiVsechnyPoptavky);

    const odeslane = [];
    const vysledek = await pushObsluze(sql, { ...q, vyrizuje: vyrizujici }, { body: 'Pletařka odpověděla.' }, {
      odeslat: async (komu, payload) => { odeslane.push({ komu, payload }); return { odeslano: 1, selhalo: 0, duvod: '' }; },
    });
    assert.deepEqual(vysledek, { odeslano: 1, selhalo: 0, duvod: '', kdo: 'vyrizujici' });
    assert.deepEqual(odeslane[0].payload, { title: `Pletařky – ${q.cislo}`, body: 'Pletařka odpověděla.', url: `/ucetnictvi/poptavky/${q.id}` });
    assert.deepEqual([odeslane[0].komu.pravo, odeslane[0].komu.pref], ['ucetnictvi.poptavky', 'nova_poptavka']);
    const chyba = await pushObsluze(sql, q, { body: 'x' }, { odeslat: async () => { throw new Error('síť'); } });
    assert.equal(chyba.odeslano, 0, 'chyba pushe nevyhodí');
  });
});
