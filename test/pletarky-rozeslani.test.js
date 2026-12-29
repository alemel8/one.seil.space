// Rozeslání poptávek pletařkám (src/pletarky-rozeslani.js) a zadání pro
// pletařku (src/pletarky-zadani.js), část A etapy 2; odpovědi, výběr,
// zrušení a data API zakázek (src/pletarky-zakazky.js) a stav pletařky
// (src/pletarky.js), část B.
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
// Část B bez databáze: kontrola odpovědi, e-maily po rozhodnutí (předmět,
// bez údajů zákazníka a cen), stav zakázky a položka pro API. Nad databází:
// odpověď (nabídka, odmítnutí, změna názoru, po výběru konflikt), výběr
// (jen z nabídky, e-maily až po commitu, odmítnutá nic, předloha vybrané),
// dva souběžné výběry, výběr × smazání profilu v obou pořadích, zrušení
// poptávky, Nespolupracuje (otevřená oslovení zrušená bez e-mailu, vybraná
// zůstane), nové zadání po vrácení poptávky do práce a počty zakázek.
// Vrácení výběru a výměnu zkouší test/pletarky-vraceni.test.js.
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
import { fotkyKTestu } from './pomocnici/fotky-kusu.js';
import { bezOdmen } from './pomocnici/odmeny.js';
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
import { zalozPoptavku, nastaveniPoptavek, typSouboru, vidiVsechnyPoptavky, STAVY_POPTAVEK } from '../src/poptavky.js';
import {
  registrujUcetEshopu, zalozPletarku, nastavStav, ulozPletarku, smazatPletarku, maAktivniZakazku, poctyZakazek,
  pletarkaProEshop,
} from '../src/pletarky.js';
import {
  normalizujOdpoved, odpovedZFormulare, ciselneId, zapsatOdpoved, vybratPletarku, zrusitOsloveni, poZruseniPoptavky,
  maOtevreneOsloveni, emailRozhodnuti, predmetRozhodnuti, vetaPredlohyVybrane, stavZakazky, pristupKZakazkam,
  zakazkaProApi, zakazkyProApi, zakazkaDetailProApi, predlohaZakazkyProApi, odpovedZApi,
  MAX_CENA_PRACE, MAX_ZPRAVA_ODPOVEDI, CHYBY_ODPOVEDI, DUVODY_ZAKAZEK, DRUHY_EMAILU,
} from '../src/pletarky-zakazky.js';
import { prazskeDatum, pridejDny, ceskeDatum } from '../src/prazsky-cas.js';
import { deleteAttachment, loadSharp } from '../src/attachments.js';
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
  // Jen samostatné číslo: 189 může být i v čísle poptávky nebo v náhodné příponě testovací adresy.
  for (const cena of ['1 134', '2 000', '189']) assert.ok(!new RegExp(`(?<![\\da-f])${cena}(?![\\da-f])`, 'i').test(puvodni), `${popis}: obsahuje cenu ${cena}`);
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
    // IČO nalepené na písmena (DIČ) a číslice IČO a telefonu s jinými oddělovači.
    assert.equal(t('DIČ CZ12345678, IC12345678, IČO 123 45 678'), 'DIČ CZ…, IC…, IČO …');
    assert.equal(t('Volejte 777  123  456, 777 – 123 – 456 nebo 7771 23456'), 'Volejte …, … nebo …');
    // Slovenský telefon napsaný domácím tvarem s nulou.
    const sk = citliveUdaje({ telefon: '+421 905 123 456' });
    assert.equal(vycistiText('Volajte 0905 123 456, 0905123456 alebo 0905/123 456', sk), 'Volajte …, … alebo …');
    // IČO uložené s úvodní nulou zákazník píše i bez ní.
    assert.equal(vycistiText('IČO 1234561 a 01234561', citliveUdaje({ ico: '01234561' })), 'IČO … a …');
    // Jiná čísla zůstanou (data, míry, desetimístná).
    assert.equal(t('Objednávka 9123456780'), 'Objednávka 9123456780');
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

describe('odpověď pletařky, e-maily po rozhodnutí a položka pro API', () => {
  // 11:00 v Praze, pražské datum 2026-12-07.
  const NOW = new Date('2026-12-07T10:00:00Z');
  const chyby = (vstup, now = NOW) => normalizujOdpoved(vstup, { now }).chyby;

  test('odpověď: zájem s cenou za práci a termínem, nezájem bez nich; vadná pole s kódem', () => {
    assert.deepEqual(normalizujOdpoved({ zajem: true, cena: 1500, termin: '2026-12-20', zprava: '  Zvládnu\r\ndo Vánoc.  ' }, { now: NOW }),
      { data: { zajem: true, cena: 1500, termin: '2026-12-20', zprava: 'Zvládnu\ndo Vánoc.' }, chyby: {} });
    const s = normalizujOdpoved({ zajem: true, cena: ' 12 500 ', termin: '2026-12-07' }, { now: NOW });
    assert.deepEqual([s.data.cena, s.data.termin, s.chyby], [12500, '2026-12-07', {}], 'dnešek jde, cena s mezerami taky');
    assert.deepEqual(normalizujOdpoved({ zajem: false, cena: 'nesmysl', termin: 'včera', zprava: null }, { now: NOW }),
      { data: { zajem: false, cena: null, termin: null, zprava: '' }, chyby: {} }, 'bez zájmu se cena a termín nečtou');

    assert.deepEqual(chyby({}), { zajem: 'povinne' });
    assert.deepEqual(chyby({ zajem: 'ano' }), { zajem: 'povinne' });
    assert.deepEqual(chyby({ zajem: true }), { cena: 'povinne', termin: 'povinne' });
    assert.deepEqual(normalizujOdpoved(null, { now: NOW }).chyby, { zajem: 'povinne' });
    for (const [cena, kod] of [
      [0, 'mimo-rozsah'], [-5, 'mimo-rozsah'], [MAX_CENA_PRACE + 1, 'mimo-rozsah'], ['100 001', 'mimo-rozsah'],
      [12.5, 'neplatne'], ['12,5', 'neplatne'], ['1 500 Kč', 'neplatne'], [{}, 'neplatne'], [[1500], 'neplatne'],
      [Number.MAX_SAFE_INTEGER + 2, 'neplatne'], ['', 'povinne'], [null, 'povinne'],
    ]) {
      assert.equal(chyby({ zajem: true, cena, termin: '2026-12-20' }).cena, kod, JSON.stringify(cena));
    }
    assert.equal(chyby({ zajem: true, cena: MAX_CENA_PRACE, termin: '2026-12-20' }).cena, undefined);
    for (const [termin, kod] of [
      ['2026-12-06', 'minulost'], ['2027-12-08', 'daleko'], ['2026-02-30', 'neplatne'], ['2026-12-20T10:00', 'neplatne'],
      ['20. 12. 2026', 'neplatne'], [20261220, 'neplatne'], ['', 'povinne'],
    ]) {
      assert.equal(chyby({ zajem: true, cena: 1500, termin }).termin, kod, String(termin));
    }
    assert.equal(chyby({ zajem: true, cena: 1500, termin: '2027-12-07' }).termin, undefined, 'přesně 12 měsíců jde');
    assert.equal(chyby({ zajem: true, cena: 1500, termin: '2026-12-07' }, new Date('2026-12-07T23:30:00Z')).termin, 'minulost',
      've 23:30 UTC je v Praze už další den');
    assert.equal(chyby({ zajem: false, zprava: 'x'.repeat(MAX_ZPRAVA_ODPOVEDI + 1) }).zprava, 'dlouhe');
    assert.equal(chyby({ zajem: false, zprava: 'x'.repeat(MAX_ZPRAVA_ODPOVEDI) }).zprava, undefined);
    assert.equal(chyby({ zajem: false, zprava: 42 }).zprava, 'neplatne');
    assert.deepEqual(Object.keys(CHYBY_ODPOVEDI).sort(), ['cena', 'odpovedDne', 'platiDo', 'termin', 'zajem', 'zprava']);
    assert.deepEqual(Object.keys(DUVODY_ZAKAZEK).sort(), ['bez-nabidky', 'nenalezeno', 'stav', 'uzavrena', 'vybrana', 'znacka']);
  });

  test('formulář karty a id z adresy', () => {
    assert.deepEqual(odpovedZFormulare({ zajem: 'ano', cena: '1 500', termin: '2026-12-20', zprava: 'Ok', odpoved_dne: '2026-12-01', plati_do: '2027-01-15' }),
      { zajem: true, cena: '1 500', termin: '2026-12-20', zprava: 'Ok', odpovedDne: '2026-12-01', platiDo: '2027-01-15' });
    const PRAZDNY = { zajem: undefined, cena: '', termin: '', zprava: '', odpovedDne: '', platiDo: '' };
    assert.deepEqual(odpovedZFormulare({ zajem: ['ne', 'ano'], cena: ['1', '2'], plati_do: ['2027-01-15', ''] }), { ...PRAZDNY, zajem: false, cena: '1', platiDo: '2027-01-15' });
    assert.equal(odpovedZFormulare({ zajem: 'mozna' }).zajem, undefined);
    assert.deepEqual(odpovedZFormulare(undefined), PRAZDNY);
    assert.deepEqual(['17', 17, '0', '-3', '1e3', '017', ' 17', 'abc', '', null, '1234567890123456'].map(ciselneId),
      [17, 17, null, null, null, null, null, null, null, null, null]);
  });

  test('e-maily po rozhodnutí: druh, co uplést a číslo v předmětu; bez údajů zákazníka a bez Kč', () => {
    const zadani = zadaniProPletarku({ cislo: 'POP26-0042', ...ZAKAZNIK, zprava: ZPRAVA, udaje: UDAJE }, POLOZKY);
    assert.deepEqual(Object.keys(DRUHY_EMAILU), ['vybrana', 'nevybrana', 'neaktualni', 'zrusena', 'omylem', 'volna', 'vymenena', 'pokracuje', 'doplnit']);
    for (const [druh, { nazev }] of Object.entries(DRUHY_EMAILU)) {
      const e = emailRozhodnuti(druh, { brand: ZNACKA, zadani, predloha: { uzMa: true } });
      assert.equal(e.subject, `${nazev}: Svetr (POP26-0042)`, druh);
      assert.equal(predmetRozhodnuti(druh, zadani), e.subject);
      bezUdajuZakaznika(e.subject, `${druh}: předmět`);
      bezUdajuZakaznika(e.html, `${druh}: html`);
      assert.ok(e.html.includes('<strong>POP26-0042</strong> (Svetr)'), druh);
    }
    const vase = emailRozhodnuti('vybrana', { brand: ZNACKA, zadani, predloha: { uzMa: true } }).html;
    assert.ok(vase.includes('jsme se rozhodli zadat vám') && vase.includes('Co bude dál'));
    assert.ok(vase.includes('6 × Merino šedá 100 g'), 'vybraná dostane zadání');
    assert.ok(vase.includes('Předlohu od zákazníka už máte z prvního e-mailu.'));
    const jinde = emailRozhodnuti('nevybrana', { brand: ZNACKA, zadani }).html;
    assert.ok(jinde.includes('tentokrát zadali jiné pletařce') && !jinde.includes('Merino'), 'nevybraná zadání znovu nedostane');
    assert.ok(emailRozhodnuti('neaktualni', { brand: ZNACKA, zadani }).html.includes('už není aktuální, zakázka se plést nebude'));
    assert.ok(emailRozhodnuti('zrusena', { brand: ZNACKA, zadani }).html.includes('byla zrušena. Prosíme, dál na ní nepracujte.'));
    assert.equal(predmetRozhodnuti('nevybrana', { cislo: 'POP26-0001' }), 'Zakázku jsme zadali jinde (POP26-0001)');
    assert.throws(() => emailRozhodnuti('jiny', { brand: ZNACKA, zadani }), /Neznámý druh/);
  });

  test('věta o předloze pro vybranou', () => {
    assert.equal(vetaPredlohyVybrane({ uzMa: true }), 'Předlohu od zákazníka už máte z prvního e-mailu.');
    assert.equal(vetaPredlohyVybrane({ uzMa: false, pocet: 0, prilohy: [], vynechano: [] }), 'Zákazník předlohu nepřiložil.');
    assert.equal(vetaPredlohyVybrane({ uzMa: false, pocet: 1, prilohy: [{}], vynechano: [] }), 'Předlohu od zákazníka najdete v příloze.');
    assert.equal(vetaPredlohyVybrane({ uzMa: false, pocet: 2, prilohy: [{}], vynechano: [{ n: 2, duvod: 'pdf' }] }),
      'Část předlohy najdete v příloze, zbytek vám pošleme zvlášť.');
    assert.equal(vetaPredlohyVybrane({ uzMa: false, pocet: 1, prilohy: [], vynechano: [{ n: 1, duvod: 'sharp' }] }),
      'Předlohu od zákazníka vám pošleme zvlášť.');
  });

  test('stav zakázky podle stavu poptávky a přístup k zakázkám', () => {
    const stavy = STAVY_POPTAVEK.map(([k]) => k);
    assert.deepEqual(stavy, ['nova', 'domlouva_se', 'nabidka_odeslana', 'objednana', 'prize_odeslana', 'poslat_zakaznikovi',
      'odeslana_zakaznikovi', 'hotova', 'zrusena'], 'nový stav poptávky potřebuje stav zakázky');
    assert.deepEqual(stavy.map(stavZakazky), ['ceka', 'ceka', 'ceka', 'objednano', 'prize-odeslana', 'upleteno', 'upleteno', 'hotovo', 'zruseno']);
    assert.equal(pristupKZakazkam({ stav: 'spolupracuje', email_overen_at: new Date() }), 'plny');
    assert.equal(pristupKZakazkam({ stav: 'spolupracuje', email_overen_at: null }), 'vybrana');
    assert.equal(pristupKZakazkam({ stav: 'nespolupracuje', email_overen_at: new Date() }), 'vybrana');
  });

  test('položka zakázky pro API: výslovná pole, po rozhodnutí bez výběru jen číslo, druh a výsledek', () => {
    const zaklad = {
      id: '17', poptavka_id: 'pop1', stav: 'nabidla', cena_prace: 1500, termin: new Date('2026-12-20T00:00:00Z'),
      zprava: 'Jana Nováková volala, 777 123 456, 1 500 Kč.', odeslano_at: new Date('2026-12-07T09:00:00Z'),
      odpoved_at: new Date('2026-12-07T10:00:00Z'), cislo: 'POP26-0042', stav_poptavky: 'nova', ...ZAKAZNIK,
      zprava_zakaznika: ZPRAVA, udaje: UDAJE, predloha_pletarkam: false, jina_vybrana: false,
      zapsal: 7, nove_odpovedi: 0, ceka_na_dilnu: false,
    };
    const plna = zakazkaProApi(zaklad);
    assert.deepEqual(Object.keys(plna).sort(),
      ['cekaNaDilnu', 'cislo', 'coUplest', 'id', 'jeZavazna', 'krok', 'lzeOdpovedet', 'nabidkaPlatiDo', 'noveOdpovedi', 'odeslano',
        'odpoved', 'rozhodnuto', 'stavRozeslani', 'stavZakazky', 'termin']);
    assert.deepEqual({ ...plna, odpoved: { ...plna.odpoved, zprava: '' } }, {
      id: 17, cislo: 'POP26-0042', coUplest: 'Svetr', stavRozeslani: 'nabidla', termin: 'do 20. 12. 2026',
      stavZakazky: null, rozhodnuto: false, lzeOdpovedet: true, odeslano: '2026-12-07T09:00:00.000Z',
      noveOdpovedi: 0, cekaNaDilnu: false, krok: null, nabidkaPlatiDo: '2027-01-06', jeZavazna: false,
      odpoved: { zajem: true, cena: 1500, termin: '2026-12-20', zprava: '', kdy: '2026-12-07T10:00:00.000Z', zapsalaDilna: true },
    });
    assert.ok(plna.odpoved.zprava.includes('volala'), plna.odpoved.zprava);
    bezUdajuZakaznika(JSON.stringify(plna), 'položka');
    // Zprávu, kterou napsala sama, dostane v původním znění: web ji předvyplní do formuláře.
    const vlastni = zakazkaProApi({ ...zaklad, zapsal: null, zprava: 'Za 1 500 Kč to zvládnu.', nove_odpovedi: 2, ceka_na_dilnu: true });
    assert.deepEqual([vlastni.odpoved.zprava, vlastni.odpoved.zapsalaDilna, vlastni.noveOdpovedi, vlastni.cekaNaDilnu],
      ['Za 1 500 Kč to zvládnu.', false, 2, true]);

    const zuzena = {
      id: 17, cislo: 'POP26-0042', coUplest: 'Svetr', stavRozeslani: 'nabidla', rozhodnuto: true, krok: null, nabidkaPlatiDo: null, jeZavazna: false,
    };
    assert.deepEqual(zakazkaProApi({ ...zaklad, jina_vybrana: true }), zuzena, 'vybraná je jiná');
    assert.deepEqual(zakazkaProApi({ ...zaklad, stav_poptavky: 'hotova' }), zuzena, 'hotová bez výběru');
    for (const stav of ['nevybrana', 'zrusena', 'odmitla']) {
      assert.deepEqual(zakazkaProApi({ ...zaklad, stav, stav_poptavky: stav === 'odmitla' ? 'zrusena' : 'nova' }), { ...zuzena, stavRozeslani: stav }, stav);
    }
    const vybrana = zakazkaProApi({ ...zaklad, stav: 'vybrana', stav_poptavky: 'prize_odeslana' });
    assert.deepEqual([vybrana.stavZakazky, vybrana.rozhodnuto, vybrana.lzeOdpovedet, vybrana.odpoved.zajem], ['prize-odeslana', true, false, true]);
    const ceka = zakazkaProApi({ ...zaklad, stav: 'odeslano', cena_prace: null, termin: null, zprava: '', odpoved_at: null });
    assert.deepEqual([ceka.odpoved, ceka.lzeOdpovedet, ceka.rozhodnuto, ceka.nabidkaPlatiDo], [null, true, false, null]);
    const odmitla = zakazkaProApi({ ...zaklad, stav: 'odmitla', cena_prace: null, termin: null, zprava: '' });
    assert.equal(odmitla.nabidkaPlatiDo, null, 'odmítnutá nabídku nemá');
    assert.deepEqual(odmitla.odpoved,
      { zajem: false, cena: null, termin: null, zprava: '', kdy: '2026-12-07T10:00:00.000Z', zapsalaDilna: true });
    assert.equal(odmitla.lzeOdpovedet, true, 'odmítnutá může názor změnit, dokud nikdo není vybraný');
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
        // Osloví se od nejstarší registrace: dvě ve stejné milisekundě by řadilo náhodné id.
        registrovanaAt: new Date(T0.getTime() + emaily.length),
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
    // Co karta potřebuje k nabídce, smlouvě a k tomu, jak zakázka skončila.
    const { podminky_verze: verze, plati_do: platiDo, zivnost, potvrzeni, potvrzeno_at: potvrzeno, zmeny, ico } = o[0];
    assert.deepEqual({ verze, platiDo, zivnost, potvrzeni, potvrzeno, zmeny, ico }, { verze: null, platiDo: null, zivnost: null, potvrzeni: null, potvrzeno: null, zmeny: [], ico: '' });
    assert.deepEqual([o[0].prize_prijata_dne, o[0].duvod_zruseni, o[0].prize_zpet_at], [null, '', null]);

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

  test('zadání s podmínkami spolupráce: prohlášení se chce jen po pletařce bez IČO, i při Poslat znovu', async () => {
    const PODMINKY = 'https://www.pletarky-test.cz/podminky-pletarky';
    const nastav = (odkaz, podminky) => sql`UPDATE shop_poptavky SET pletarky_odkaz = ${odkaz}, podminky_odkaz = ${podminky} WHERE shop_id = ${shop.dilna.id}`;
    // Adresa podmínek a co po ní e-mail chce: [odkaz, souhlas, prohlášení].
    const chce = (e) => [e.html.includes(`href="${PODMINKY}"`), e.html.includes('Souhlasím s Podmínkami spolupráce'), e.html.includes('z bodu 13.2')];
    await nastav('https://www.pletarky-test.cz/muj-ucet/zakazky', `${PODMINKY}/`);
    await sql`UPDATE pletarky SET ico = '27082440' WHERE id = ${pl.ok2.id}`;
    try {
      const p = await poptavka(shop.dilna);
      const prvni = postak({ selze: (e) => e.to !== pl.ok3.email });
      await rozeslatPoptavku(sql, p.id, zakladni({ posli: prvni.posli, push: pushe().push }));
      assert.deepEqual(prvni.odeslane.map((e) => [e.to, ...chce(e)]), [[pl.ok3.email, true, true, true]]);
      const znovu = postak();
      for (const kdo of [pl.ok1, pl.ok2]) {
        const [o] = await sql`SELECT id FROM poptavky_pletarky WHERE poptavka_id = ${p.id} AND pletarka_id = ${kdo.id}`;
        await poslatZnovu(sql, o.id, { poptavkaId: p.id, now: NOW, posli: znovu.posli, push: pushe().push });
      }
      assert.deepEqual(znovu.odeslane.map((e) => [e.to, ...chce(e)]), [[pl.ok1.email, true, true, true], [pl.ok2.email, true, true, false]]);
      const dalsi = postak();
      await rozeslatPoptavku(sql, (await poptavka(shop.dilna)).id, zakladni({ posli: dalsi.posli, push: pushe().push }));
      assert.deepEqual(Object.fromEntries(dalsi.odeslane.map((e) => [e.to, chce(e)[2]])), { [pl.ok1.email]: true, [pl.ok2.email]: false, [pl.ok3.email]: true });
      // Bez adresy podmínek jako dřív.
      await nastav('https://www.pletarky-test.cz/muj-ucet/zakazky', '');
      const bez = postak();
      await rozeslatPoptavku(sql, (await poptavka(shop.dilna)).id, zakladni({ posli: bez.posli, push: pushe().push }));
      assert.deepEqual(bez.odeslane.map(chce), Array(3).fill([false, false, false]));
    } finally {
      await nastav('', '');
      await sql`UPDATE pletarky SET ico = '' WHERE id = ${pl.ok2.id}`;
    }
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
    // Změna stavu první pletařky počká, až průchod zapíše její oslovení, a pak
    // ho pod zámkem profilu uzavře (zrusena, bez e-mailu); událost až po commitu.
    const p = await poptavka(shop.dilna);
    const poradi = (await kandidati(sql, p.id, { now: NOW })).map((k) => Object.values(pl).find((x) => x.id === k.id));
    const [prvni, druha, treti] = poradi;
    // Nespolupracuje uzavře i otevřená oslovení z předchozích testů (jiné poptávky).
    const otevrena = async (id) => (await sql`
      SELECT COUNT(*)::int AS n FROM poptavky_pletarky WHERE pletarka_id = ${id} AND stav IN ('odeslano', 'nabidla', 'chyba')`)[0].n;
    const zmena = (n) => (n ? { zmeneno: true, zruseno: n } : { zmeneno: true });
    const predPrvni = await otevrena(prvni.id);
    const predTreti = await otevrena(treti.id);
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
      assert.deepEqual([await zmenaPrvni, zmenaTreti], [zmena(predPrvni + 1), zmena(predTreti)], 'první i s oslovením z tohoto průchodu');
      assert.deepEqual(posta.odeslane.map((e) => e.to), [prvni.email, druha.email]);
      assert.deepEqual([v.vysledek, v.odeslano, v.prekloplo], ['rozeslano', 2, true]);
      const rows = await radky(p.id);
      assert.deepEqual(ids(rows.map((x) => x.pletarka_id)), ids([prvni, druha]));
      assert.equal(rows.find((x) => x.pletarka_id === prvni.id).stav, 'zrusena', 'oslovení vyřazené pletařky je uzavřené');
      assert.equal(rows.find((x) => x.pletarka_id === druha.id).stav, 'odeslano');
      const u = (await udalosti(p.id)).filter((x) => x.detail.akce === 'nespolupracuje');
      assert.deepEqual(u.map((x) => [x.text, x.detail.pletarka_ids]), [['Pletařka už nespolupracuje, oslovení je uzavřené', [prvni.id]]]);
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
    // Kdo vidí všechny systémy; omezený na jiné e-shopy ne (src/rozsah-eshopu.js).
    const sVsemi = { id: 1, is_admin: true, access: { 'ucetnictvi.poptavky-vse': true } };
    assert.equal(x.vyber(sVsemi), vidiVsechnyPoptavky(sVsemi));
    assert.equal(x.vyber({ id: 2, is_admin: true, access: {} }), false);
    assert.equal(x.vyber({ ...sVsemi, jen_vybrane_eshopy: true, eshopy: [] }), true, 'správce omezený není ani s vlajkou');
    assert.equal(x.vyber({ ...sVsemi, is_admin: false, jen_vybrane_eshopy: true, eshopy: [] }), false, 'omezený Všechny systémy nemá');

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

// ── Část B nad databází ────────────────────────────────────────

describe('zakázky pletařek nad databází', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const emaily = [];
  const shopIds = [];
  const uzivatele = [];
  const shop = {};
  const pl = {};
  let sql;
  let fotky;
  let autor;

  // Přijaté 30 dní zpátky a e-shopy bez automatiky: plánovač testovacího serveru je nevezme.
  const T0 = (() => {
    const d = new Date(Date.now() - 30 * 86_400_000);
    d.setUTCHours(9, 0, 0, 0);
    return d;
  })();
  const NOW = new Date(T0.getTime() + 3600_000);
  const TERMIN = pridejDny(prazskeDatum(NOW), 14);
  const rychle = { cekej: async () => {}, odstupMs: 0 };

  async function eshop(klic, { identita = true } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`test-zak-${klic}-${r}`}, ${`Test Zakázky ${klic} ${r}`}, 'https://www.pletarky-test.cz', TRUE,
              ${identita ? `Dílna ${r}` : ''}, ${identita ? `dilna-${r}@pletarky-test.cz` : ''},
              ${identita ? `obchod-${r}@pletarky-test.cz` : ''})
      RETURNING *`;
    shopIds.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky) VALUES (${s.id}, TRUE, FALSE)`;
    shop[klic] = s;
    return s;
  }

  async function pletarka(s, klic) {
    const email = `zak-${klic}-${r}@pletarky-test.cz`;
    emaily.push(email);
    const p = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, s, { email, jmeno: 'Testovací', prijmeni: `Pletařka ${klic}`, telefon: '+420 608 000 111' });
      return zalozPletarku(tx, {
        contactId: ucet.contactId, shopId: s.id, zdroj: 'obsluha', stav: 'spolupracuje', emailOverenAt: new Date(),
        // Osloví se od nejstarší registrace: dvě ve stejné milisekundě by řadilo náhodné id.
        registrovanaAt: new Date(T0.getTime() + emaily.length),
        profil: { dovednosti: ['svetry'], kapacita: '1', region: 'Vysočina' },
      });
    });
    pl[klic] = { ...p, email };
    return pl[klic];
  }

  function poptavka(s, { prilohy = [], predlohaPletarkam = false } = {}) {
    return zalozPoptavku(sql, {
      shopId: s.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: T0, predlohaPletarkam,
      typ: 'Upletení', nazev: `Svetr: ${ZAKAZNIK.jmeno}`, ...ZAKAZNIK, zprava: ZPRAVA,
      udaje: UDAJE.map((u) => ({ ...u })), polozky: POLOZKY.map((x) => ({ ...x })),
    }, { prilohy });
  }

  /** Oslovení přímo v tabulce (rozeslání samo testuje část A); nabídka s cenou 1 500 a termínem. */
  async function osloveni(p, klic, stav = 'odeslano') {
    const nabidka = ['nabidla', 'vybrana'].includes(stav);
    const [o] = await sql`
      INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, cena_prace, termin, odeslano_at, odpoved_at, chyba)
      VALUES (${p.id}, ${pl[klic].id}, ${stav}, ${nabidka ? 1500 : null}, ${nabidka ? TERMIN : null},
              ${stav === 'chyba' ? null : NOW}, ${nabidka || stav === 'odmitla' ? NOW : null}, ${stav === 'chyba' ? 'test' : ''})
      RETURNING id`;
    return Number(o.id);
  }

  /** Pletařka na rozeslané oslovení nabídne 1 500 Kč a termín, jinak ji vybrat nejde. */
  async function nabidne(osloveniId) {
    const v = await zapsatOdpoved(sql, { osloveniId, zajem: true, cena: 1500, termin: TERMIN, now: NOW, push: pushe().push });
    assert.equal(v.ok, true, JSON.stringify(v));
  }

  /** Skutečné ruční rozeslání (část A) všem třem pletařkám e-shopu b: { a, b, c } = id oslovení. */
  async function rozeslat(p) {
    const posta = postak();
    const v = await rozeslatPoptavku(sql, p.id, { now: NOW, rucne: true, uzivatelId: autor, posli: posta.posli, push: pushe().push, ...rychle });
    assert.equal(v.vysledek, 'rozeslano');
    const o = {};
    for (const x of await sql`SELECT id, pletarka_id FROM poptavky_pletarky WHERE poptavka_id = ${p.id}`) {
      o[Object.keys(pl).find((k) => pl[k].id === x.pletarka_id)] = Number(x.id);
    }
    assert.deepEqual(Object.keys(o).sort(), ['a', 'b', 'c']);
    return { o, posta };
  }

  /** Odesílatel jako sendEmailPletarce (skutečné zpravaPletarce), jen bez Resendu. */
  function postak({ selze = () => false, pred = async () => {} } = {}) {
    const odeslane = [];
    const posli = async (zprava) => {
      const parametry = zpravaPletarce(zprava);
      await pred(parametry, odeslane.length);
      if (selze(parametry)) throw new Error(`Resend error: adresa ${parametry.to} odmítnuta`);
      odeslane.push(parametry);
      return { id: `test-${odeslane.length}` };
    };
    return { posli, odeslane };
  }

  function pushe() {
    const volani = [];
    const push = async (_sql, poptavka, zprava, volby = {}) => {
      volani.push({ poptavka: poptavka.id, body: zprava.body, krome: volby.krome ?? null });
      return { odeslano: 1, selhalo: 0, duvod: '' };
    };
    return { push, volani };
  }

  const radek = async (id) => (await sql`SELECT * FROM poptavky_pletarky WHERE id = ${id}`)[0];
  const udalosti = (id) => sql`
    SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'pletarky' ORDER BY id`;
  const akce = async (id, nazev) => (await udalosti(id)).filter((x) => x.detail.akce === nazev);
  const zrus = (id) => sql.begin(async (tx) => {
    // Jako uložení záznamu se stavem Zrušená (src/routes/poptavky.js): řádek poptávky FOR UPDATE.
    await tx`SELECT id FROM poptavky WHERE id = ${id} FOR UPDATE`;
    await tx`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${id}`;
    return zrusitOsloveni(tx, id, { uzivatelId: autor });
  });

  // Čeká, až na spojení s daným pid začne čekat jiné (vzor test/poptavky-systemy.test.js).
  const ceka = async (pid) => {
    for (let i = 0; i < 100; i++) {
      const [x] = await sql`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
      if (x.n) return true;
      await new Promise((res) => setTimeout(res, 50));
    }
    return false;
  };
  // Čekají všechna daná spojení (druhé může čekat na první čekající, ne na držitele).
  const cekajiVsechna = async (pids) => {
    for (let i = 0; i < 100; i++) {
      const [x] = await sql`
        SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE pid IN ${sql(pids)} AND cardinality(pg_blocking_pids(pid)) > 0`;
      if (x.n === pids.length) return true;
      await new Promise((res) => setTimeout(res, 50));
    }
    return false;
  };

  /** Drží zámek ve vlastní transakci, dokud ho test nepustí. */
  async function drzet(zamknout) {
    const spojeni = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    let pust;
    const drzeno = new Promise((res) => { pust = res; });
    let ohlas;
    const pidSlib = new Promise((res) => { ohlas = res; });
    const transakce = spojeni.begin(async (tx) => {
      await zamknout(tx);
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      ohlas(pid);
      await drzeno;
    });
    transakce.catch(() => ohlas(null));
    return {
      pid: await pidSlib,
      pustit: async () => { pust(); await transakce; },
      konec: async () => { pust(); await transakce.catch(() => {}); await spojeni.end({ timeout: 5 }); },
    };
  }

  const spojeni = async () => {
    const s = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    const [{ pid }] = await s`SELECT pg_backend_pid() AS pid`;
    return { s, pid };
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    fotky = fotkyKTestu(sql);
    await eshop('b');
    await eshop('neuplna', { identita: false });
    await eshop('nesp');
    await eshop('soubeh');
    for (const k of ['a', 'b', 'c']) await pletarka(shop.b, k);
    await pletarka(shop.neuplna, 'n');
    await pletarka(shop.nesp, 'd');
    const [u] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin)
      VALUES (${`zak-obsluha-${r}@pletarky-test.cz`}, 'x', TRUE, FALSE) RETURNING id`;
    uzivatele.push(u.id);
    autor = u.id;
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`
      SELECT a.path FROM attachments a JOIN poptavky p ON p.id = a.poptavka_id WHERE p.shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM pletarky_odmeny WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM pletarky_airtable WHERE shop_id = ANY(${shopIds})`;
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopIds})`;
    if (uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    for (const { path: soubor } of soubory) await deleteAttachment(soubor).catch(() => {});
    await fotky.uklid();
    await sql.end();
    await closeAll();
  });

  test('odpověď: nabídka, stejná podruhé beze změny, změna názoru, za pletařku obsluha; push kromě toho, kdo zapsal', async () => {
    const p = await poptavka(shop.b);
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b');
    const { push, volani } = pushe();
    const zapis = (o, k, data) => zapsatOdpoved(sql, { osloveniId: o, pletarkaId: pl[k].id, now: NOW, push, ...data });
    const nabidka = (cena) => `nabídka ${cena.toLocaleString('cs-CZ')} Kč za práci, termín ${ceskeDatum(TERMIN)}`;

    let v = await zapis(oA, 'a', { zajem: true, cena: '1 500', termin: TERMIN, zprava: ' Zvládnu do Vánoc. ' });
    assert.deepEqual([v.ok, v.zmena, v.bezeZmeny], [true, false, false]);
    const o = v.osloveni;
    assert.deepEqual([o.id, o.stav, o.cena_prace, o.termin, o.zprava, o.zapsal, o.odpoved_at instanceof Date],
      [oA, 'nabidla', 1500, TERMIN, 'Zvládnu do Vánoc.', null, true]);
    assert.deepEqual(volani, [{ poptavka: p.id, body: 'Pletařka nabídla cenu a termín.', krome: null }]);
    assert.deepEqual((await udalosti(p.id)).map((x) => [x.text, x.detail, x.created_by]), [[
      `Odpověď pletařky: ${nabidka(1500)}`,
      { akce: 'odpoved', pletarka_ids: [pl.a.id], odpoved: 'nabidla', zmena: false, zapsala_obsluha: false }, null,
    ]]);

    // Stejná odpověď podruhé (opakovaný požadavek e-shopu): nic nového.
    v = await zapis(oA, 'a', { zajem: true, cena: 1500, termin: TERMIN, zprava: 'Zvládnu do Vánoc.' });
    assert.deepEqual([v.ok, v.zmena, v.bezeZmeny, v.osloveni.stav, v.osloveni.termin], [true, false, true, 'nabidla', TERMIN]);
    assert.equal(volani.length, 1);
    assert.equal((await udalosti(p.id)).length, 1);

    // Změna názoru, dokud nikdo není vybraný: odmítnutí a zase nabídka.
    v = await zapis(oA, 'a', { zajem: false });
    assert.deepEqual([v.zmena, v.osloveni.stav, v.osloveni.cena_prace, v.osloveni.termin, v.osloveni.zprava], [true, 'odmitla', null, null, '']);
    v = await zapis(oA, 'a', { zajem: true, cena: 1800, termin: TERMIN });
    assert.deepEqual([v.zmena, v.osloveni.stav, v.osloveni.cena_prace], [true, 'nabidla', 1800]);
    assert.deepEqual(volani.slice(1).map((x) => x.body),
      ['Pletařka změnila odpověď: zakázku nechce.', 'Pletařka změnila odpověď: nabízí cenu a termín.']);
    assert.deepEqual((await udalosti(p.id)).slice(1).map((x) => [x.text, x.detail.odpoved, x.detail.zmena]), [
      ['Změna odpovědi pletařky: zakázku nechce', 'odmitla', true],
      [`Změna odpovědi pletařky: ${nabidka(1800)}`, 'nabidla', true],
    ]);

    // Obsluha zapíše odpověď za pletařku z karty: zapsal a autor události; push ne tomu, kdo zapsal.
    v = await zapsatOdpoved(sql, { osloveniId: oB, poptavkaId: p.id, zajem: false, zprava: 'Volala, nestíhá.', zapsal: autor, now: NOW, push });
    assert.deepEqual([v.osloveni.stav, v.osloveni.zapsal, v.osloveni.zprava, v.zmena], ['odmitla', autor, 'Volala, nestíhá.', false]);
    assert.deepEqual(volani.at(-1), { poptavka: p.id, body: 'Pletařka zakázku nechce.', krome: autor });
    const posledni = (await udalosti(p.id)).at(-1);
    assert.deepEqual([posledni.text, posledni.detail.zapsala_obsluha, posledni.detail.pletarka_ids, posledni.created_by],
      ['Odpověď pletařky: zakázku nechce', true, [pl.b.id], autor]);
    assert.ok(!/Testovací|Pletařka [ab]|@/.test(JSON.stringify(await udalosti(p.id))), 'v historii jen id');

    // Skutečný push obsluze předá „kromě“ výběru příjemců (src/push.js).
    let komu = null;
    await pushObsluze(sql, { id: p.id, cislo: p.cislo, vyrizuje: null, shop_id: shop.b.id }, { body: 'x' }, {
      krome: autor, odeslat: async (k) => { komu = k; return { odeslano: 1, selhalo: 0, duvod: '' }; },
    });
    assert.deepEqual([komu.krome, komu.pref], [autor, 'nova_poptavka']);
  });

  test('odpověď se odmítne: vadná data, cizí oslovení, chyba odeslání, po výběru, uzavřená poptávka', async () => {
    const p = await poptavka(shop.b);
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b', 'nabidla');
    const oC = await osloveni(p, 'c', 'chyba');
    const { push, volani } = pushe();
    const zapis = (o, data) => zapsatOdpoved(sql, { osloveniId: o, now: NOW, push, ...data });

    assert.deepEqual(await zapis(oA, { zajem: true, cena: 0, termin: '2020-01-01', zprava: 'x'.repeat(MAX_ZPRAVA_ODPOVEDI + 1) }),
      { chyba: 'neplatna-data', chyby: { cena: 'mimo-rozsah', termin: 'minulost', zprava: 'dlouhe' } });
    assert.deepEqual(await zapis(oA, { zajem: 'ano' }), { chyba: 'neplatna-data', chyby: { zajem: 'povinne' } });
    const jina = await poptavka(shop.b);
    assert.deepEqual(await zapis(oA, { zajem: false, poptavkaId: jina.id }), { chyba: 'nenalezeno' }, 'oslovení jiné poptávky');
    assert.deepEqual(await zapis(oA, { zajem: false, pletarkaId: pl.b.id }), { chyba: 'nenalezeno' }, 'oslovení jiné pletařky');
    assert.deepEqual(await zapis('x', { zajem: false }), { chyba: 'nenalezeno' });
    assert.deepEqual(await zapis(999_999_999_999, { zajem: false }), { chyba: 'nenalezeno' });
    assert.deepEqual(await zapis(oC, { zajem: false }), { chyba: 'konflikt', duvod: 'stav' }, 'e-mail neodešel, není na co odpovídat');

    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${oB}`;
    assert.deepEqual(await zapis(oA, { zajem: false }), { chyba: 'konflikt', duvod: 'vybrana' });
    assert.deepEqual(await zapis(oB, { zajem: false }), { chyba: 'konflikt', duvod: 'vybrana' });
    await sql`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE id = ${oB}`;

    for (const stav of ['hotova', 'zrusena']) {
      await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
      assert.deepEqual(await zapis(oA, { zajem: false }), { chyba: 'konflikt', duvod: 'uzavrena' }, stav);
    }
    assert.equal((await radek(oA)).stav, 'odeslano');
    assert.deepEqual([volani.length, (await udalosti(p.id)).length], [0, 0]);
  });

  test('výběr: vybraná, otevřená nevybraná, odmítnutá beze změny; e-maily až po commitu, odmítnutá nic', async () => {
    const p = await poptavka(shop.b);
    const { o } = await rozeslat(p);
    assert.ok((await zapsatOdpoved(sql, { osloveniId: o.a, pletarkaId: pl.a.id, zajem: true, cena: 1500, termin: TERMIN, now: NOW, push: pushe().push })).ok);
    assert.ok((await zapsatOdpoved(sql, { osloveniId: o.b, pletarkaId: pl.b.id, zajem: false, now: NOW, push: pushe().push })).ok);

    const stavPriOdeslani = [];
    const posta = postak({
      pred: async () => { stavPriOdeslani.push((await radek(o.a)).stav); },
    });
    const v = await vybratPletarku(sql, { osloveniId: o.a, poptavkaId: p.id, uzivatelId: autor, posli: posta.posli, ...rychle });
    assert.deepEqual(v, {
      ok: true, vybrana: { id: o.a, pletarkaId: pl.a.id }, nevybrane: [pl.c.id], zhotovitel: 'Testovací Pletařka a',
      emaily: { odeslano: 2, chyby: [] }, predloha: { pocet: 0, prilozeno: 0 },
    });
    assert.deepEqual(stavPriOdeslani, ['vybrana', 'vybrana'], 'e-maily odcházejí až po commitu výběru');

    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.subject]), [
      [pl.a.email, `Zakázka je vaše: Svetr (${p.cislo})`],
      [pl.c.email, `Zakázku jsme zadali jinde: Svetr (${p.cislo})`],
    ]);
    for (const e of posta.odeslane) {
      assert.deepEqual([e.audience, e.from, e.replyTo, e.bcc, typeof e.to, e.attachments],
        ['customer', `Dílna ${r} <dilna-${r}@pletarky-test.cz>`, `obchod-${r}@pletarky-test.cz`, '', 'string', undefined]);
      bezUdajuZakaznika(e.subject, `${e.to}: předmět`);
      bezUdajuZakaznika(e.html, `${e.to}: html`);
    }
    assert.ok(posta.odeslane[0].html.includes('6 × Merino šedá 100 g'), 'vybraná dostane zadání');
    assert.ok(posta.odeslane[0].html.includes('Zákazník předlohu nepřiložil.'));
    assert.ok(!posta.odeslane.some((e) => e.to === pl.b.email), 'odmítnutá nic nedostane');

    const [a, b, c] = [await radek(o.a), await radek(o.b), await radek(o.c)];
    assert.deepEqual([a.stav, b.stav, c.stav], ['vybrana', 'odmitla', 'nevybrana']);
    assert.deepEqual([Boolean(a.rozhodnuto_at), b.rozhodnuto_at, Boolean(c.rozhodnuto_at)], [true, null, true]);
    const [q] = await sql`SELECT stav, zhotovitel, modified_by FROM poptavky WHERE id = ${p.id}`;
    assert.deepEqual([q.stav, q.zhotovitel, q.modified_by], [p.stav, 'Testovací Pletařka a', autor], 'stav poptávky se nemění');
    assert.deepEqual((await akce(p.id, 'vyber')).map((x) => [x.text, x.detail, x.created_by]),
      [['Pletařka vybrána, nevybraných 1', { akce: 'vyber', pletarka_ids: [pl.a.id], nevybrano: 1 }, autor]]);

    // Druhý výběr ani opakování nic nezmění a nic nepošle.
    const nic = postak();
    for (const id of [o.c, o.a]) {
      assert.deepEqual(await vybratPletarku(sql, { osloveniId: id, poptavkaId: p.id, posli: nic.posli, ...rychle }), { chyba: 'konflikt', duvod: 'vybrana' });
    }
    const jina = await poptavka(shop.b);
    assert.deepEqual(await vybratPletarku(sql, { osloveniId: o.c, poptavkaId: jina.id, posli: nic.posli, ...rychle }), { chyba: 'nenalezeno' });
    assert.deepEqual(await vybratPletarku(sql, { osloveniId: 'x', posli: nic.posli, ...rychle }), { chyba: 'nenalezeno' });
    assert.equal(nic.odeslane.length, 0);
    assert.equal((await akce(p.id, 'vyber')).length, 1);
  });

  test('výběr se odmítne: neúplná značka, oslovení bez nabídky, uzavřené oslovení a uzavřená poptávka', async () => {
    const nic = postak();
    const n = await poptavka(shop.neuplna);
    const oN = await osloveni(n, 'n', 'nabidla');
    const v = await vybratPletarku(sql, { osloveniId: oN, posli: nic.posli, ...rychle });
    assert.equal(v.chyba, 'znacka');
    assert.ok(v.chybi.includes('email_from_address'), String(v.chybi));
    assert.equal((await radek(oN)).stav, 'nabidla', 'bez značky by nikomu nic neodešlo, proto se nevybírá');
    assert.equal((await udalosti(n.id)).length, 0);

    const p = await poptavka(shop.b);
    const oA = await osloveni(p, 'a', 'chyba');
    const oC = await osloveni(p, 'c', 'nabidla');
    // Bez ceny a termínu není co potvrdit: odpověď z telefonu nebo e-mailu se nejdřív zapíše.
    for (const [stav, duvod] of [
      ['odeslano', 'bez-nabidky'], ['odmitla', 'bez-nabidky'], ['chyba', 'stav'], ['nevybrana', 'stav'], ['zrusena', 'stav'],
    ]) {
      await sql`UPDATE poptavky_pletarky SET stav = ${stav} WHERE id = ${oA}`;
      assert.deepEqual(await vybratPletarku(sql, { osloveniId: oA, posli: nic.posli, ...rychle }), { chyba: 'konflikt', duvod }, stav);
      assert.equal((await radek(oA)).stav, stav);
    }
    assert.equal(DUVODY_ZAKAZEK['bez-nabidky'], 'Nejdřív zapište její cenu a termín.');
    // Zakázku už má jiná: u té, která odmítla, je na zápis ceny pozdě.
    const s = await poptavka(shop.b);
    const odmitla = await osloveni(s, 'a', 'odmitla');
    await osloveni(s, 'c', 'vybrana');
    assert.deepEqual(await vybratPletarku(sql, { osloveniId: odmitla, posli: nic.posli, ...rychle }), { chyba: 'konflikt', duvod: 'vybrana' });
    for (const stav of ['hotova', 'zrusena']) {
      await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
      assert.deepEqual(await vybratPletarku(sql, { osloveniId: oC, posli: nic.posli, ...rychle }), { chyba: 'konflikt', duvod: 'uzavrena' }, stav);
    }
    assert.equal((await radek(oC)).stav, 'nabidla');
    assert.equal(nic.odeslane.length, 0);
  });

  test('výběr: e-mail, který neodešel, jde do historie a volajícímu; výběr platí', async () => {
    const p = await poptavka(shop.b);
    const oA = await osloveni(p, 'a', 'nabidla');
    await osloveni(p, 'b');
    const posta = postak({ selze: (e) => e.to === pl.a.email });
    const v = await vybratPletarku(sql, { osloveniId: oA, uzivatelId: autor, posli: posta.posli, ...rychle });
    assert.equal(v.ok, true);
    assert.equal(v.emaily.odeslano, 1);
    assert.deepEqual(v.emaily.chyby, [{ osloveniId: oA, pletarkaId: pl.a.id, druh: 'vybrana', chyba: 'Resend error: adresa … odmítnuta' }]);
    assert.deepEqual(posta.odeslane.map((e) => e.to), [pl.b.email]);
    assert.equal((await radek(oA)).stav, 'vybrana');
    assert.deepEqual((await akce(p.id, 'email')).map((x) => [x.text, x.detail, x.created_by]),
      [['E-mail pletařce neodešel: Zakázka je vaše', { akce: 'email', druh: 'vybrana', pletarka_ids: [pl.a.id], chyby: 1 }, autor]]);
  });

  test('předloha bez predloha_pletarkam dostane až vybraná; s predloha_pletarkam ji vybraná už má', async () => {
    const soubor = (buf, mime, nazev, category = 'predloha') => ({ buf, mime, originalName: nazev, category, bezeZmeny: true });
    const p = await poptavka(shop.b, { prilohy: [soubor(PNG, 'image/png', 'Jana Nováková.png'), soubor(PNG, 'image/png', 'b.png', 'podklad')] });
    const { o, posta: rozeslani } = await rozeslat(p);
    assert.ok(rozeslani.odeslane.every((e) => e.attachments === undefined), 'při rozeslání předloha nejde');
    await nabidne(o.a);

    const posta = postak();
    const v = await vybratPletarku(sql, { osloveniId: o.a, posli: posta.posli, ...rychle });
    assert.deepEqual(v.predloha, { pocet: 1, prilozeno: 1 });
    const [vase, ...jinde] = posta.odeslane;
    assert.equal(vase.to, pl.a.email);
    assert.deepEqual(vase.attachments.map((x) => x.filename), ['predloha-1.png'], 'jen předloha, podklad ne');
    assert.equal(typSouboru(vase.attachments[0].content), 'image/png');
    assert.ok(vase.html.includes('Předlohu od zákazníka najdete v příloze.'));
    assert.deepEqual(jinde.map((e) => e.to).sort(), [pl.b.email, pl.c.email].sort());
    assert.ok(jinde.every((e) => e.attachments === undefined), 'nevybrané předlohu nedostanou');
    const rows = await sql`SELECT id, predloha_odeslana FROM poptavky_pletarky WHERE poptavka_id = ${p.id}`;
    assert.deepEqual(rows.filter((x) => x.predloha_odeslana).map((x) => Number(x.id)), [o.a]);

    const s = await poptavka(shop.b, { predlohaPletarkam: true, prilohy: [soubor(PNG, 'image/png', 'a.png')] });
    const { o: os, posta: rozeslani2 } = await rozeslat(s);
    assert.ok(rozeslani2.odeslane.every((e) => e.attachments?.length === 1), 'předlohu dostaly všechny už při rozeslání');
    await nabidne(os.b);
    const posta2 = postak();
    const v2 = await vybratPletarku(sql, { osloveniId: os.b, posli: posta2.posli, ...rychle });
    assert.equal(v2.predloha, null);
    assert.equal(posta2.odeslane[0].to, pl.b.email);
    assert.equal(posta2.odeslane[0].attachments, undefined);
    assert.ok(posta2.odeslane[0].html.includes('Předlohu od zákazníka už máte z prvního e-mailu.'));
  });

  test('zrušení během přípravy e-mailů po výběru: vybraná dostane jen „Zakázka byla zrušena“, předlohu ne', async () => {
    const soubor = (buf, mime, nazev) => ({ buf, mime, originalName: nazev, category: 'predloha', bezeZmeny: true });
    const p = await poptavka(shop.b, { prilohy: [soubor(PNG, 'image/png', 'a.png')] });
    const { o } = await rozeslat(p);
    await nabidne(o.a);
    const posta = postak();
    // Výběr už commitnul a připravuje předlohu (sharp); obsluha mezitím poptávku zruší.
    const nacti = async () => {
      const zrusene = await zrus(p.id);
      await poZruseniPoptavky(sql, p.id, zrusene, { posli: posta.posli, ...rychle });
      return loadSharp();
    };
    const v = await vybratPletarku(sql, { osloveniId: o.a, posli: posta.posli, nacti, ...rychle });
    assert.equal(v.ok, true);
    assert.deepEqual(v.emaily.chyby, []);
    // Nejdřív e-mail o zrušení (odešel během přípravy), pak nevybrané; „Zakázka je vaše“ se vynechala.
    const prijato = posta.odeslane.map((e) => [e.to, e.subject.split(':')[0]]);
    assert.deepEqual(prijato[0], [pl.a.email, 'Zakázka byla zrušena']);
    assert.deepEqual(prijato.slice(1).sort(), [
      [pl.b.email, 'Zakázku jsme zadali jinde'],
      [pl.c.email, 'Zakázku jsme zadali jinde'],
    ].sort());
    assert.ok(posta.odeslane.every((e) => e.attachments === undefined), 'předloha k zrušené zakázce neodešla');
    const a = await radek(o.a);
    assert.deepEqual([a.stav, a.predloha_odeslana], ['zrusena', false]);
    assert.deepEqual((await akce(p.id, 'email')), [], 'vynechání není chyba odeslání');
  });

  test('e-mail o zrušení se vynechá, když obsluha pletařku mezitím oslovila znovu', async () => {
    const p = await poptavka(shop.b);
    const { o } = await rozeslat(p);
    const zrusene = await zrus(p.id);
    // Poptávka vrácená do práce a pletařka a znovu oslovená dřív, než e-maily o zrušení odešly.
    await sql`UPDATE poptavky SET stav = 'nova' WHERE id = ${p.id}`;
    await sql`UPDATE poptavky_pletarky SET stav = 'odeslano', rozhodnuto_at = NULL WHERE id = ${o.a}`;
    const posta = postak();
    const v = await poZruseniPoptavky(sql, p.id, zrusene, { posli: posta.posli, ...rychle });
    assert.deepEqual([v.odeslano, v.chyby], [2, []]);
    assert.deepEqual(posta.odeslane.map((e) => e.to).sort(), [pl.b.email, pl.c.email].sort());
  });

  test('dva souběžné výběry: projde jen jeden a „Zakázka je vaše“ odejde jednou', async () => {
    const p = await poptavka(shop.b);
    const oA = await osloveni(p, 'a', 'nabidla');
    const oB = await osloveni(p, 'b', 'nabidla');
    const a = await spojeni();
    const b = await spojeni();
    const posta = postak();
    let drzitel = null;
    let behy = [];
    try {
      drzitel = await drzet((tx) => tx`SELECT 1 FROM poptavky WHERE id = ${p.id} FOR UPDATE`);
      behy = [
        vybratPletarku(a.s, { osloveniId: oA, posli: posta.posli, ...rychle }),
        vybratPletarku(b.s, { osloveniId: oB, posli: posta.posli, ...rychle }),
      ];
      assert.ok(await cekajiVsechna([a.pid, b.pid]), 'oba výběry čekají na zámek poptávky');
      await drzitel.pustit();
      const vysledky = await Promise.all(behy);
      const prosly = vysledky.filter((x) => x.ok);
      assert.equal(prosly.length, 1);
      assert.deepEqual(vysledky.filter((x) => !x.ok), [{ chyba: 'konflikt', duvod: 'vybrana' }]);
      const vitezka = prosly[0].vybrana.pletarkaId === pl.a.id ? pl.a : pl.b;
      const druha = vitezka === pl.a ? pl.b : pl.a;
      assert.deepEqual(posta.odeslane.map((e) => [e.to, e.subject.split(':')[0]]).sort(),
        [[vitezka.email, 'Zakázka je vaše'], [druha.email, 'Zakázku jsme zadali jinde']].sort());
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM poptavky_pletarky WHERE poptavka_id = ${p.id} AND stav = 'vybrana'`;
      assert.equal(n, 1);
      assert.equal((await akce(p.id, 'vyber')).length, 1);
    } finally {
      await drzitel?.konec();
      await Promise.allSettled(behy);
      await a.s.end({ timeout: 5 });
      await b.s.end({ timeout: 5 });
    }
  });

  test('výběr × smazání profilu, výběr dřív: smazání počká na řádek oslovení a skončí aktivni-zakazka', async () => {
    const v1 = await pletarka(shop.soubeh, 'v1');
    const p = await poptavka(shop.soubeh);
    const o = await osloveni(p, 'v1', 'nabidla');
    const vyberS = await spojeni();
    const mazaniS = await spojeni();
    const posta = postak();
    let drzitel = null;
    let behy = [];
    try {
      // Výběr se zastaví na kontrole cizího klíče poptavky.modified_by → users,
      // když už drží zámek poptávky i řádek oslovení.
      drzitel = await drzet((tx) => tx`SELECT id FROM users WHERE id = ${autor} FOR UPDATE`);
      const vyber = vybratPletarku(vyberS.s, { osloveniId: o, uzivatelId: autor, posli: posta.posli, ...rychle });
      behy.push(vyber);
      assert.ok(await ceka(drzitel.pid), 'výběr čeká uprostřed transakce');
      const smazani = smazatPletarku(mazaniS.s, v1.id);
      behy.push(smazani);
      assert.ok(await ceka(vyberS.pid), 'smazání čeká na řádek oslovení, který drží výběr');
      await drzitel.pustit();
      const [v, s] = await Promise.all([vyber, smazani]);
      assert.equal(v.ok, true);
      assert.deepEqual(s, { chyba: 'aktivni-zakazka' });
      assert.equal((await radek(o)).stav, 'vybrana');
      const [x] = await sql`SELECT stav, profil_smazan_at FROM pletarky WHERE id = ${v1.id}`;
      assert.deepEqual([x.stav, x.profil_smazan_at], ['spolupracuje', null], 'profil zůstal celý');
      assert.deepEqual(posta.odeslane.map((e) => e.to), [v1.email]);
    } finally {
      await drzitel?.konec();
      await Promise.allSettled(behy);
      await vyberS.s.end({ timeout: 5 });
      await mazaniS.s.end({ timeout: 5 });
    }
  });

  test('výběr × smazání profilu, smazání dřív: výběr počká a smazané oslovení už nevybere', async () => {
    const v2 = await pletarka(shop.soubeh, 'v2');
    const p = await poptavka(shop.soubeh);
    const o = await osloveni(p, 'v2', 'nabidla');
    const airtableId = `rec${r}soubeh`;
    await sql`INSERT INTO pletarky_airtable (shop_id, airtable_id, pletarka_id) VALUES (${shop.soubeh.id}, ${airtableId}, ${v2.id})`;
    const vyberS = await spojeni();
    const mazaniS = await spojeni();
    const posta = postak();
    let drzitel = null;
    let behy = [];
    try {
      // Smazání drží profil i řádky oslovení a zastaví se na kaskádě do pletarky_airtable (SET NULL).
      drzitel = await drzet((tx) => tx`
        SELECT 1 FROM pletarky_airtable WHERE shop_id = ${shop.soubeh.id} AND airtable_id = ${airtableId} FOR UPDATE`);
      const smazani = smazatPletarku(mazaniS.s, v2.id);
      behy.push(smazani);
      assert.ok(await ceka(drzitel.pid), 'smazání čeká uprostřed transakce');
      const vyber = vybratPletarku(vyberS.s, { osloveniId: o, uzivatelId: autor, posli: posta.posli, ...rychle });
      behy.push(vyber);
      assert.ok(await ceka(mazaniS.pid), 'výběr čeká na řádek oslovení, který drží smazání');
      await drzitel.pustit();
      const [s, v] = await Promise.all([smazani, vyber]);
      assert.deepEqual(s, {
        ok: true, zachovanZaznam: false, archivovano: false, priloh: 0,
        poptavky: [{ id: p.id, cislo: p.cislo, shop_id: shop.soubeh.id, vyrizuje: null, nabidka: true, dotaz: false, prize: false }],
      });
      assert.deepEqual(v, { chyba: 'nenalezeno' });
      assert.equal(posta.odeslane.length, 0, '„Zakázka je vaše“ neodešla');
      assert.equal(await radek(o), undefined);
      const [q] = await sql`SELECT zhotovitel FROM poptavky WHERE id = ${p.id}`;
      assert.equal(q.zhotovitel, '');
      assert.equal((await akce(p.id, 'vyber')).length, 0);
    } finally {
      await drzitel?.konec();
      await Promise.allSettled(behy);
      await vyberS.s.end({ timeout: 5 });
      await mazaniS.s.end({ timeout: 5 });
    }
  });

  test('zrušení poptávky: otevřená i chybová oslovení zrušená v transakci, „už není aktuální“ jen té, která čekala', async () => {
    const p = await poptavka(shop.b);
    const oA = await osloveni(p, 'a', 'nabidla');
    const oB = await osloveni(p, 'b', 'chyba');
    const oC = await osloveni(p, 'c', 'odmitla');
    const zrusene = await zrus(p.id);
    assert.deepEqual(zrusene, [
      { id: oA, pletarkaId: pl.a.id, puvodni: 'nabidla' },
      { id: oB, pletarkaId: pl.b.id, puvodni: 'chyba' },
    ]);
    const [a, b, c] = [await radek(oA), await radek(oB), await radek(oC)];
    assert.deepEqual([a.stav, b.stav, c.stav], ['zrusena', 'zrusena', 'odmitla']);
    assert.ok(a.rozhodnuto_at && b.rozhodnuto_at && !c.rozhodnuto_at);
    assert.deepEqual((await akce(p.id, 'zruseni')).map((x) => [x.text, x.detail, x.created_by]), [[
      'Poptávka zrušena, oslovení pletařek uzavřeno (2)',
      { akce: 'zruseni', pletarka_ids: [pl.a.id, pl.b.id], zruseno: 2, vybrana: null }, autor,
    ]]);

    const posta = postak();
    assert.deepEqual(await poZruseniPoptavky(sql, p.id, zrusene, { posli: posta.posli, uzivatelId: autor, ...rychle }), { odeslano: 1, chyby: [] });
    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.subject, e.bcc]), [[pl.a.email, `Poptávka už není aktuální: Svetr (${p.cislo})`, '']]);
    bezUdajuZakaznika(posta.odeslane[0].html, 'html');

    // Podruhé už není co rušit.
    assert.deepEqual(await sql.begin((tx) => zrusitOsloveni(tx, p.id)), []);
    assert.deepEqual(await poZruseniPoptavky(sql, p.id, [], { posli: posta.posli }), { odeslano: 0, chyby: [] });
    assert.equal(posta.odeslane.length, 1);
  });

  test('zrušení s vybranou: „Zakázka byla zrušena“ jen jí; bez značky a při chybě odesílatele jen historie', async () => {
    const p = await poptavka(shop.b);
    const oA = await osloveni(p, 'a', 'vybrana');
    const oB = await osloveni(p, 'b', 'nevybrana');
    const zrusene = await zrus(p.id);
    assert.deepEqual(zrusene, [{ id: oA, pletarkaId: pl.a.id, puvodni: 'vybrana', potvrzeno: false, kod: false, predano: false, upleteno: false, prize: false }]);
    assert.equal((await radek(oB)).stav, 'nevybrana');
    assert.deepEqual((await akce(p.id, 'zruseni')).map((x) => x.detail.vybrana), [pl.a.id]);
    const posta = postak();
    assert.deepEqual(await poZruseniPoptavky(sql, p.id, zrusene, { posli: posta.posli, ...rychle }), { odeslano: 1, chyby: [] });
    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.subject]), [[pl.a.email, `Zakázka byla zrušena: Svetr (${p.cislo})`]]);
    assert.ok(posta.odeslane[0].html.includes('Prosíme, dál na ní nepracujte.'));

    // Bez značky e-shopu: nic neodejde, důvod jednou do historie a volajícímu.
    const n = await poptavka(shop.neuplna);
    const oN = await osloveni(n, 'n');
    const nic = postak();
    const vn = await poZruseniPoptavky(sql, n.id, await zrus(n.id), { posli: nic.posli, uzivatelId: autor, ...rychle });
    assert.deepEqual(vn, { odeslano: 0, chyby: [{ osloveniId: oN, pletarkaId: pl.n.id, druh: 'neaktualni', chyba: 'znacka' }] });
    assert.equal(nic.odeslane.length, 0);
    assert.deepEqual((await akce(n.id, 'email')).map((x) => [x.text, x.detail.duvod, x.detail.pletarka_ids, x.created_by]),
      [['Pletařkám nic neodešlo: e-shop nemá vyplněnou identitu e-mailů', 'znacka', [pl.n.id], autor]]);

    // Odesílatel selže: chyba volajícímu a do historie, nic se nevyhodí.
    const q = await poptavka(shop.b);
    const oQ = await osloveni(q, 'c');
    const vq = await poZruseniPoptavky(sql, q.id, await zrus(q.id), {
      posli: async () => { throw new Error('Resend error: výpadek'); }, ...rychle,
    });
    assert.deepEqual(vq, { odeslano: 0, chyby: [{ osloveniId: oQ, pletarkaId: pl.c.id, druh: 'neaktualni', chyba: 'Resend error: výpadek' }] });
    assert.deepEqual((await akce(q.id, 'email')).map((x) => [x.text, x.detail]),
      [['E-mail pletařce neodešel: Poptávka už není aktuální', { akce: 'email', druh: 'neaktualni', pletarka_ids: [pl.c.id], chyby: 1 }]]);
  });

  test('Nespolupracuje: otevřená a chybová oslovení uzavře bez e-mailu, vybraná zůstane a brání smazání profilu', async () => {
    const d = pl.d;
    const pp = [];
    for (const stav of ['odeslano', 'nabidla', 'chyba', 'vybrana', 'odmitla']) {
      const p = await poptavka(shop.nesp);
      pp.push({ p, o: await osloveni(p, 'd', stav), stav });
    }
    const [odeslano, , chyba, vybrana, odmitla] = pp;
    const pocty = () => poctyZakazek(sql, d.id, { now: NOW });
    assert.deepEqual(await pocty(), { cekaNaOdpoved: 1, rozpracovane: 1, kVyrizeni: 1 });

    assert.deepEqual(await nastavStav(sql, d.id, 'nespolupracuje', { uzivatelId: autor }), { zmeneno: true, zruseno: 3 });
    const stavy = [];
    for (const x of pp) stavy.push((await radek(x.o)).stav);
    assert.deepEqual(stavy, ['zrusena', 'zrusena', 'zrusena', 'vybrana', 'odmitla']);
    for (const x of pp) {
      const ceka = ['odeslano', 'nabidla', 'chyba'].includes(x.stav)
        ? [['Pletařka už nespolupracuje, oslovení je uzavřené', { akce: 'nespolupracuje', pletarka_ids: [d.id] }, autor]] : [];
      assert.deepEqual((await udalosti(x.p.id)).map((e) => [e.text, e.detail, e.created_by]), ceka, x.stav);
    }
    assert.equal(await maAktivniZakazku(sql, d.id), true);
    assert.deepEqual(await pocty(), { cekaNaOdpoved: 0, rozpracovane: 1, kVyrizeni: 0 });
    assert.deepEqual(await smazatPletarku(sql, d.id), { chyba: 'aktivni-zakazka' });
    assert.deepEqual(await nastavStav(sql, d.id, 'nespolupracuje'), { zmeneno: false });
    assert.deepEqual(await poslatZnovu(sql, chyba.o, { now: NOW, posli: postak().posli, push: pushe().push }),
      { vysledek: 'stop', duvod: 'neni-chyba' }, 'uzavřené oslovení se znovu neposílá');

    // Administrace pletařky: jen rozpracovaná vybraná zakázka.
    const profil = await pletarkaProEshop(sql, shop.nesp.id, d.contact_id);
    assert.equal(pristupKZakazkam(profil), 'vybrana');
    assert.deepEqual((await zakazkyProApi(sql, profil, shop.nesp.id)).map((z) => [z.id, z.stavRozeslani, z.stavZakazky]),
      [[vybrana.o, 'vybrana', 'ceka']]);
    assert.equal(await zakazkaDetailProApi(sql, profil, shop.nesp.id, odeslano.o), null);
    assert.equal((await zakazkaDetailProApi(sql, profil, shop.nesp.id, vybrana.o)).zadani.coUplest, 'Svetr');
    assert.deepEqual(await odpovedZApi(sql, profil, shop.nesp.id, odmitla.o, { zajem: true, cena: 100, termin: TERMIN }, { now: NOW, push: pushe().push }),
      { chyba: 'nenalezeno' });

    // Poptávka hotová: brání už jen odměna, o které nikdo nerozhodl.
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${vybrana.p.id}`;
    assert.equal(await maAktivniZakazku(sql, d.id), true);
    await bezOdmen(sql, d.id);
    assert.equal(await maAktivniZakazku(sql, d.id), false);
    assert.deepEqual(await pocty(), { cekaNaOdpoved: 0, rozpracovane: 0, kVyrizeni: 0 });
    assert.equal(await zakazkyProApi(sql, profil, shop.nesp.id), null);

    // Totéž přes uložení formuláře detailu (ulozPletarku).
    assert.deepEqual(await nastavStav(sql, d.id, 'spolupracuje'), { zmeneno: true });
    const nova = await poptavka(shop.nesp);
    const oNova = await osloveni(nova, 'd');
    assert.deepEqual(await ulozPletarku(sql, d.id, { stav: 'nespolupracuje' }, { uzivatelId: autor }), { ok: true, zmeneno: ['stav'] });
    assert.equal((await radek(oNova)).stav, 'zrusena');
    assert.deepEqual((await udalosti(nova.id)).map((e) => [e.text, e.detail.akce]), [['Pletařka už nespolupracuje, oslovení je uzavřené', 'nespolupracuje']]);
  });

  // Odmítnutí → zájem souběžně s přechodem pletařky na Nespolupracuje (zápis
  // obsluhy na kartě i odpověď z API e-shopu): nespolupracující nesmí zůstat nabídka.
  const odpovedet = (cesta, s, p, o, profil) => (cesta === 'api'
    ? odpovedZApi(s, profil, shop.soubeh.id, o, { zajem: true, cena: 1800, termin: TERMIN }, { now: NOW, push: pushe().push })
    : zapsatOdpoved(s, { osloveniId: o, poptavkaId: p.id, zajem: true, cena: '1800', termin: TERMIN, zapsal: autor, now: NOW, push: pushe().push }));

  test('odmítnutí → zájem × Nespolupracuje, Nespolupracuje dřív: odpověď skončí konfliktem a odmítnutí zůstane', async () => {
    for (const cesta of ['obsluha', 'api']) {
      const k = await pletarka(shop.soubeh, `na-${cesta}`);
      const p = await poptavka(shop.soubeh);
      const o = await osloveni(p, `na-${cesta}`, 'odmitla');
      const profil = await pletarkaProEshop(sql, shop.soubeh.id, k.contact_id);
      const odpS = await spojeni();
      let drzitel = null;
      let beh = null;
      try {
        drzitel = await drzet((tx) => tx`SELECT 1 FROM poptavky WHERE id = ${p.id} FOR NO KEY UPDATE`);
        beh = odpovedet(cesta, odpS.s, p, o, profil);
        assert.ok(await ceka(drzitel.pid), `${cesta}: odpověď čeká na zámek poptávky`);
        assert.deepEqual(await nastavStav(sql, k.id, 'nespolupracuje', { uzivatelId: autor }), { zmeneno: true }, cesta);
        await drzitel.pustit();
        assert.deepEqual(await beh, { chyba: 'konflikt', duvod: 'nespolupracuje' }, cesta);
        const x = await radek(o);
        assert.deepEqual([x.stav, x.cena_prace], ['odmitla', null], `${cesta}: odmítnutí beze změny`);
        assert.deepEqual(await akce(p.id, 'odpoved'), [], `${cesta}: žádná událost odpovědi`);
      } finally {
        await drzitel?.konec();
        await Promise.allSettled([beh]);
        await odpS.s.end({ timeout: 5 });
      }
    }
  });

  test('odmítnutí → zájem × Nespolupracuje, odpověď dřív: Nespolupracuje počká a nabídku hned uzavře', async () => {
    for (const cesta of ['obsluha', 'api']) {
      const k = await pletarka(shop.soubeh, `nb-${cesta}`);
      const p = await poptavka(shop.soubeh);
      const o = await osloveni(p, `nb-${cesta}`, 'odmitla');
      const profil = await pletarkaProEshop(sql, shop.soubeh.id, k.contact_id);
      const odpS = await spojeni();
      const stavS = await spojeni();
      let drzitel = null;
      const behy = [];
      try {
        // Odpověď už přepsala řádek oslovení a stojí na zápisu události.
        drzitel = await drzet((tx) => tx`LOCK TABLE poptavky_udalosti IN SHARE MODE`);
        behy.push(odpovedet(cesta, odpS.s, p, o, profil));
        // Zámek celé tabulky zdrží i souběžné soubory testů, proto právě spojení odpovědi.
        assert.ok(await cekajiVsechna([odpS.pid]), `${cesta}: odpověď čeká uprostřed transakce`);
        behy.push(nastavStav(stavS.s, k.id, 'nespolupracuje', { uzivatelId: autor }));
        assert.ok(await ceka(odpS.pid), `${cesta}: Nespolupracuje čeká na řádek oslovení, který drží odpověď`);
        await drzitel.pustit();
        const [v, n] = await Promise.all(behy);
        assert.equal(v.ok, true, cesta);
        assert.deepEqual(n, { zmeneno: true, zruseno: 1 }, cesta);
        assert.equal((await radek(o)).stav, 'zrusena', `${cesta}: nabídka nespolupracující pletařky uzavřená`);
      } finally {
        await drzitel?.konec();
        await Promise.allSettled(behy);
        await odpS.s.end({ timeout: 5 });
        await stavS.s.end({ timeout: 5 });
      }
    }
  });

  test('hotová bez vybrané: čekající a chybová oslovení zrušená, odmítnutí zůstane, „už není aktuální“ jen čekající; s vybranou nic', async () => {
    // Jako uložení záznamu se stavem Hotová (src/routes/poptavky.js): řádek poptávky FOR UPDATE.
    const hotova = (id) => sql.begin(async (tx) => {
      await tx`SELECT id FROM poptavky WHERE id = ${id} FOR UPDATE`;
      await tx`UPDATE poptavky SET stav = 'hotova' WHERE id = ${id}`;
      return zrusitOsloveni(tx, id, { uzivatelId: autor, duvod: 'hotova' });
    });
    const p = await poptavka(shop.b);
    const oA = await osloveni(p, 'a', 'nabidla');
    const oB = await osloveni(p, 'b', 'odmitla');
    const oC = await osloveni(p, 'c', 'chyba');
    const zrusene = await hotova(p.id);
    assert.deepEqual(zrusene.map((x) => [x.id, x.pletarkaId, x.puvodni]), [[oA, pl.a.id, 'nabidla'], [oC, pl.c.id, 'chyba']]);
    const [a, b, c] = [await radek(oA), await radek(oB), await radek(oC)];
    assert.deepEqual([a.stav, b.stav, c.stav], ['zrusena', 'odmitla', 'zrusena']);
    assert.ok(a.rozhodnuto_at instanceof Date && b.rozhodnuto_at === null);
    assert.deepEqual((await akce(p.id, 'hotova')).map((x) => [x.text, x.detail, x.created_by]), [[
      'Poptávka hotová bez vybrané pletařky, oslovení uzavřeno (2)',
      { akce: 'hotova', pletarka_ids: [pl.a.id, pl.c.id], zruseno: 2 }, autor,
    ]]);
    assert.deepEqual(await akce(p.id, 'zruseni'), []);

    // Po commitu stejné e-maily jako po zrušení: jen čekající, chybová nic.
    const posta = postak();
    const v = await poZruseniPoptavky(sql, p.id, zrusene, { posli: posta.posli, ...rychle });
    assert.deepEqual([v.odeslano, v.chyby], [1, []]);
    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.subject]), [[pl.a.email, `Poptávka už není aktuální: Svetr (${p.cislo})`]]);
    assert.equal(await maOtevreneOsloveni(sql, p.id), false);

    // API: zrušené oslovení je zúžené a rozhodnuté.
    const profil = await pletarkaProEshop(sql, shop.b.id, pl.a.contact_id);
    assert.deepEqual((await zakazkyProApi(sql, profil, shop.b.id)).find((z) => z.id === oA),
      { id: oA, cislo: p.cislo, coUplest: 'Svetr', stavRozeslani: 'zrusena', rozhodnuto: true, krok: null, nabidkaPlatiDo: null, jeZavazna: false });

    // S vybranou pletařkou zakázka skončila u ní: nic se nemění, žádná událost.
    const q = await poptavka(shop.b);
    const qA = await osloveni(q, 'a', 'vybrana');
    const qB = await osloveni(q, 'b', 'nabidla');
    assert.deepEqual(await hotova(q.id), []);
    assert.deepEqual([(await radek(qA)).stav, (await radek(qB)).stav], ['vybrana', 'nabidla']);
    assert.deepEqual(await akce(q.id, 'hotova'), []);
    assert.equal(await maOtevreneOsloveni(sql, q.id), false);
  });

  test('poptávka vrácená do práce: tlačítko osloví znovu zrušené i nevybrané (stejné id, bez odpovědi), automatika ani nespolupracující ne', async () => {
    const s = await eshop('znovu');
    for (const k of ['za', 'zb', 'zc', 'zd']) await pletarka(s, k);
    const p = await poptavka(s);
    const oA = await osloveni(p, 'za', 'nabidla');
    const oB = await osloveni(p, 'zb', 'odmitla');
    const oC = await osloveni(p, 'zc', 'nevybrana');
    const oD = await osloveni(p, 'zd', 'odeslano');
    await sql`UPDATE poptavky_pletarky SET zprava = 'Zvládnu do Vánoc.', zapsal = ${autor} WHERE id = ${oA}`;
    assert.deepEqual((await zrus(p.id)).map((x) => x.id), [oA, oD]);
    await nastavStav(sql, pl.zd.id, 'nespolupracuje');
    await sql`UPDATE poptavky SET stav = 'nova' WHERE id = ${p.id}`;

    // Automatika (přepínač zapnutý, poptávka k rozeslání, v okně) zrušené znovu neosloví.
    assert.equal((await kandidati(sql, p.id, { now: NOW })).length, 0);
    let posta = postak();
    await sql`UPDATE shop_poptavky SET pletarky_automaticky = TRUE WHERE shop_id = ${s.id}`;
    try {
      await sql`
        INSERT INTO poptavky_rozeslani (poptavka_id, rozeslat) VALUES (${p.id}, TRUE)
        ON CONFLICT (poptavka_id) DO UPDATE SET rozeslat = TRUE, rozeslano_at = NULL`;
      const auto = await rozeslatPoptavku(sql, p.id, { now: NOW, posli: posta.posli, push: pushe().push, ...rychle });
      assert.deepEqual([auto.vysledek, auto.odeslano, auto.znovu], ['nikdo', 0, 0]);
    } finally {
      await sql`UPDATE shop_poptavky SET pletarky_automaticky = FALSE WHERE shop_id = ${s.id}`;
    }
    assert.equal(posta.odeslane.length, 0);
    assert.equal((await radek(oA)).stav, 'zrusena');

    // Tlačítko: zrušená i nevybraná, která pořád spolupracuje (zd je Nespolupracuje). Odmítla sama, tu ne.
    assert.deepEqual((await kandidati(sql, p.id, { now: NOW, vcetneZrusenych: true })).map((k) => [k.id, k.znovu]), [[pl.za.id, true], [pl.zc.id, true]]);
    posta = postak();
    const v = await rozeslatPoptavku(sql, p.id, { now: NOW, rucne: true, uzivatelId: autor, posli: posta.posli, push: pushe().push, ...rychle });
    assert.deepEqual([v.vysledek, v.odeslano, v.chyby, v.znovu, v.pletarkaIds], ['rozeslano', 2, 0, 2, [pl.za.id, pl.zc.id]]);
    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.subject]),
      [pl.za, pl.zc].map((x) => [x.email, `Nová zakázka k upletení: Svetr (${p.cislo})`]));
    for (const o of [oA, oC]) {
      const a = await radek(o);
      assert.deepEqual(
        [Number(a.id), a.stav, a.cena_prace, a.termin, a.zprava, a.odpoved_at, a.rozhodnuto_at, a.zapsal, a.chyba, a.odeslano_at instanceof Date],
        [o, 'odeslano', null, null, '', null, null, null, '', true], 'stejné id, odpověď a rozhodnutí vynulované');
    }
    assert.deepEqual([(await radek(oB)).stav, (await radek(oD)).stav], ['odmitla', 'zrusena']);
    const posledni = (await udalosti(p.id)).at(-1);
    assert.deepEqual([posledni.text, posledni.detail.pletarka_ids, posledni.detail.znovu, posledni.created_by],
      ['Rozesláno 2 pletařkám (znovu po zrušení: 2)', [pl.za.id, pl.zc.id], 2, autor]);

    // API: znovu oslovená může odpovědět, stejné id oslovení.
    const profil = await pletarkaProEshop(sql, s.id, pl.za.contact_id);
    const z = await zakazkaDetailProApi(sql, profil, s.id, oA);
    assert.deepEqual([z.id, z.stavRozeslani, z.rozhodnuto, z.lzeOdpovedet, z.odpoved], [oA, 'odeslano', false, true, null]);

    // Druhé stisknutí: už není komu.
    assert.equal((await kandidati(sql, p.id, { now: NOW, vcetneZrusenych: true })).length, 0);
    posta = postak();
    const znovu = await rozeslatPoptavku(sql, p.id, { now: NOW, rucne: true, uzivatelId: autor, posli: posta.posli, push: pushe().push, ...rychle });
    assert.deepEqual([znovu.vysledek, znovu.odeslano, posta.odeslane.length], ['nikdo', 0, 0]);
  });

  test('dvojklik Rozeslat pletařkám u vrácené poptávky: zrušená pletařka dostane právě jeden e-mail', async () => {
    const s = await eshop('dvojklik');
    await pletarka(s, 'ya');
    const p = await poptavka(s);
    const oA = await osloveni(p, 'ya', 'nabidla');
    await zrus(p.id);
    await sql`UPDATE poptavky SET stav = 'nova' WHERE id = ${p.id}`;
    const a = await spojeni();
    const b = await spojeni();
    const posta = postak();
    let drzitel = null;
    let behy = [];
    try {
      drzitel = await drzet((tx) => tx`SELECT 1 FROM poptavky WHERE id = ${p.id} FOR UPDATE`);
      const volby = { now: NOW, rucne: true, uzivatelId: autor, posli: posta.posli, push: pushe().push, ...rychle };
      behy = [rozeslatPoptavku(a.s, p.id, volby), rozeslatPoptavku(b.s, p.id, volby)];
      assert.ok(await cekajiVsechna([a.pid, b.pid]), 'oba průchody čekají na zámek poptávky');
      await drzitel.pustit();
      const vysledky = await Promise.all(behy);
      assert.deepEqual(vysledky.map((x) => x.odeslano).sort(), [0, 1]);
      assert.deepEqual(posta.odeslane.map((e) => e.to), [pl.ya.email]);
      assert.equal((await radek(oA)).stav, 'odeslano');
    } finally {
      await drzitel?.konec();
      await Promise.allSettled(behy);
      await a.s.end({ timeout: 5 });
      await b.s.end({ timeout: 5 });
    }
  });

  test('znovu oslovená začíná úplně od začátku, jako by zadání dostala poprvé', async () => {
    const s = await eshop('odzacatku');
    const [stara, nova] = [await pletarka(s, 'oa'), await pletarka(s, 'ob')];
    const p = await poptavka(s);
    const o = await osloveni(p, 'oa', 'nabidla');
    // Všechno, co mohlo zůstat z minula, kromě smlouvy a předaného kusu: s nimi se znovu neoslovuje.
    await sql`
      UPDATE poptavky_pletarky
         SET stav = 'zrusena', rozhodnuto_at = NOW(), zapsal = ${autor}, zprava = 'Zvládnu.', podminky_verze = '2026-01-05', plati_do = '2026-02-01',
             zivnost = '{"stav":"plati"}', potvrdit_samo = FALSE, prize_prijata_dne = '2026-01-20', prize_zpet_at = NOW(), upleteno_at = NOW(),
             doplnit_text = 'Zašít konce.', doplnit_at = NOW(), zasilka_cislo = 'Z1234567890'
       WHERE id = ${o}`;
    await sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, klic, data, pokusu, pokus_at, odeslano_at) VALUES (${o}, 'zbyva', 'souhlas', '{}', 1, NOW(), NOW())`;
    const zMinula = [await fotky.pridej(o), await fotky.pridej(o, 'stitek')];
    const jinde = await fotky.pridej(await osloveni(await poptavka(s), 'oa', 'vybrana'));
    const v = await rozeslatPoptavku(sql, p.id, { now: NOW, rucne: true, uzivatelId: autor, posli: postak().posli, push: pushe().push, ...rychle });
    assert.deepEqual([v.odeslano, v.znovu, v.pletarkaIds], [2, 1, [stara.id, nova.id]]);
    const [prvni] = await sql`SELECT * FROM poptavky_pletarky WHERE poptavka_id = ${p.id} AND pletarka_id = ${nova.id}`;
    const spolecne = ({ id, public_id, pletarka_id, odeslano_at, created_at, ...zbytek }) => zbytek;
    assert.deepEqual(spolecne(await radek(o)), spolecne(prvni), 'nový sloupec oslovení patří i do nového zadání');
    assert.equal((await sql`SELECT 1 FROM pletarky_zpravy WHERE osloveni_id = ${o}`).length, 0, 'po dalším výběru zase odejde, co chybí');
    for (const f of zMinula) assert.deepEqual([await fotky.vDatabazi(f), fotky.naDisku(f)], [false, false], 'fotka hotového kusu z minula');
    assert.deepEqual([await fotky.vDatabazi(jinde), fotky.naDisku(jinde)], [true, true], 'fotky její jiné zakázky zůstanou');
  });

  // Co nové zadání nesmí přepsat. Hlídá to seznam, kontrola pod zámkem i zápis, každé zvlášť.
  const NEPREPSAT = Object.freeze({
    'závazné potvrzení': (db, id) => db`UPDATE poptavky_pletarky SET potvrzeno_at = NOW() WHERE id = ${id}`,
    'vyměněná': (db, id) => db`UPDATE poptavky_pletarky SET duvod_zruseni = 'vratila' WHERE id = ${id}`,
    'předaný kus': (db, id) => db`UPDATE poptavky_pletarky SET predano_at = NOW() WHERE id = ${id}`,
    'převzatý kus': (db, id) => db`UPDATE poptavky_pletarky SET doruceno_at = NOW() WHERE id = ${id}`,
    'odměna': (db, id) => db`
      INSERT INTO pletarky_odmeny (shop_id, contact_id, pletarka_id, osloveni_id, poptavka_id, stav, druh, castka, k_vyplate)
      SELECT p.shop_id, p.contact_id, p.id, o.id, o.poptavka_id, 'schvalena', 'drive', 1500, 1500 FROM poptavky_pletarky o JOIN pletarky p ON p.id = o.pletarka_id WHERE o.id = ${id}`,
  });

  test('znovu se neosloví zakázka se závazným potvrzením, vyměněná, s předaným kusem nebo odměnou, ani nevybraná, když ji má jiná: seznam', async () => {
    const s = await eshop('seznam');
    for (const k of ['sa', 'sb', 'sc', 'sd', 'se', 'sf', 'sg', 'sh', 'si', 'sj']) await pletarka(s, k);
    const p = await poptavka(s);
    const o = {};
    for (const [k, stav] of [
      ['sa', 'zrusena'], ['sb', 'zrusena'], ['sc', 'zrusena'], ['sd', 'nevybrana'], ['se', 'nevybrana'], ['sf', 'odmitla'],
      ['sg', 'zrusena'], ['sh', 'zrusena'], ['si', 'zrusena'], ['sj', 'zrusena'],
    ]) o[k] = await osloveni(p, k, stav);
    await NEPREPSAT['závazné potvrzení'](sql, o.sb);
    await NEPREPSAT['vyměněná'](sql, o.sc);
    await NEPREPSAT['závazné potvrzení'](sql, o.se);
    await NEPREPSAT['předaný kus'](sql, o.sg);
    await NEPREPSAT['převzatý kus'](sql, o.sh);
    for (const id of [o.si, o.sj]) await NEPREPSAT['odměna'](sql, id);
    await sql`UPDATE pletarky_odmeny SET stav = 'storno' WHERE osloveni_id = ${o.sj}`;
    const komu = async (volby = { vcetneZrusenych: true }) => (await kandidati(sql, p.id, { now: NOW, ...volby })).map((k) => k.id);
    assert.deepEqual(await komu(), [pl.sa.id, pl.sd.id, pl.sj.id], 'zrušená odměna nebrání');
    assert.deepEqual(await komu({}), [], 'automatika nikoho');
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${o.sf}`;
    assert.deepEqual(await komu(), [pl.sa.id, pl.sj.id], 'nevybraná se vrací, jen když zakázku nikdo nemá');
  });

  test('znovu se neosloví, co se mezitím změnilo: rozhoduje kontrola pod zámkem poptávky', async () => {
    const s = await eshop('podzamkem');
    await pletarka(s, 'ka');
    for (const [popis, zmen] of Object.entries(NEPREPSAT)) {
      const p = await poptavka(s);
      const o = await osloveni(p, 'ka', 'zrusena');
      const beh = await spojeni();
      const posta = postak();
      // Změna je v transakci, která poptávku drží: seznam o ní ještě neví.
      const drzitel = await drzet(async (tx) => {
        await tx`SELECT 1 FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
        await zmen(tx, o);
      });
      let rozeslani;
      try {
        rozeslani = rozeslatPoptavku(beh.s, p.id, { now: NOW, rucne: true, posli: posta.posli, push: pushe().push, ...rychle });
        assert.ok(await cekajiVsechna([beh.pid]), 'rozeslání čeká na zámek poptávky');
        await drzitel.pustit();
        const v = await rozeslani;
        assert.deepEqual([v.vysledek, v.odeslano, posta.odeslane.length], ['rozeslano', 0, 0], popis);
        assert.equal((await radek(o)).stav, 'zrusena', popis);
      } finally {
        await drzitel.konec();
        await Promise.allSettled([rozeslani]);
        await beh.s.end({ timeout: 5 });
      }
    }
  });

  test('automatika nechá být i zrušené oslovení, které vzniklo až po seznamu', async () => {
    const s = await eshop('automatika');
    await pletarka(s, 'kb');
    const p = await poptavka(s);
    await sql`UPDATE shop_poptavky SET pletarky_automaticky = TRUE WHERE shop_id = ${s.id}`;
    await sql`INSERT INTO poptavky_rozeslani (poptavka_id, rozeslat) VALUES (${p.id}, TRUE) ON CONFLICT (poptavka_id) DO UPDATE SET rozeslat = TRUE`;
    const beh = await spojeni();
    const posta = postak();
    const drzitel = await drzet(async (tx) => {
      await tx`SELECT 1 FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
      await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${p.id}, ${pl.kb.id}, 'zrusena')`;
    });
    let rozeslani;
    try {
      rozeslani = rozeslatPoptavku(beh.s, p.id, { now: NOW, posli: posta.posli, push: pushe().push, ...rychle });
      assert.ok(await cekajiVsechna([beh.pid]), 'rozeslání čeká na zámek poptávky');
      await drzitel.pustit();
      const v = await rozeslani;
      assert.deepEqual([v.vysledek, v.odeslano, posta.odeslane.length], ['rozeslano', 0, 0]);
    } finally {
      await drzitel.konec();
      await Promise.allSettled([rozeslani]);
      await beh.s.end({ timeout: 5 });
    }
  });

  test('zápis nového zadání nepřepíše smlouvu, předaný kus ani odměnu, ani kdyby vznikly během odesílání e-mailu', async () => {
    const s = await eshop('zapis');
    await pletarka(s, 'zz');
    for (const [popis, zmen] of Object.entries(NEPREPSAT)) {
      const p = await poptavka(s);
      const o = await osloveni(p, 'zz', 'nabidla');
      await zrus(p.id);
      await sql`UPDATE poptavky SET stav = 'nova' WHERE id = ${p.id}`;
      const varovani = [];
      const posta = postak({ pred: () => zmen(sql, o) });
      const v = await rozeslatPoptavku(sql, p.id, {
        now: NOW, rucne: true, posli: posta.posli, push: pushe().push, log: { info() {}, warn: (co) => varovani.push(co) }, ...rychle,
      });
      const x = await radek(o);
      assert.deepEqual([v.odeslano, x.stav, x.cena_prace], [0, 'zrusena', 1500], popis);
      assert.deepEqual(varovani, [{ poptavka: p.id, pletarka: pl.zz.id }], popis);
    }
  });

  test('znovu se neosloví zakázka, které se právě posílá závazné potvrzení; po neúspěchu nebo 10 minutách ano', async () => {
    const s = await eshop('posilase');
    await pletarka(s, 'pa');
    const p = await poptavka(s);
    const o = await osloveni(p, 'pa', 'zrusena');
    await sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, data, pokusu, pokus_at) VALUES (${o}, 'potvrzeni', '{}', 1, NOW())`;
    const rozesli = async () => (await rozeslatPoptavku(sql, p.id, { now: NOW, rucne: true, posli: postak().posli, push: pushe().push, ...rychle })).odeslano;
    assert.equal(await rozesli(), 0);
    assert.equal((await radek(o)).stav, 'zrusena');
    await sql`UPDATE pletarky_zpravy SET pokus_at = NOW() - INTERVAL '10 minutes 1 second' WHERE osloveni_id = ${o}`;
    assert.equal(await rozesli(), 1);
  });

  test('otevřené oslovení brání smazání poptávky, dokud není hotová nebo zrušená', async () => {
    const p = await poptavka(shop.b);
    assert.equal(await maOtevreneOsloveni(sql, p.id), false, 'bez oslovení');
    const o = await osloveni(p, 'a', 'chyba');
    assert.equal(await maOtevreneOsloveni(sql, p.id), false, 'chybové pletařka nedostala');
    for (const [stav, ceka] of [['odeslano', true], ['nabidla', true], ['vybrana', true], ['odmitla', false], ['nevybrana', false], ['zrusena', false]]) {
      await sql`UPDATE poptavky_pletarky SET stav = ${stav} WHERE id = ${o}`;
      assert.equal(await maOtevreneOsloveni(sql, p.id), ceka, stav);
    }
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${o}`;
    for (const [stav, ceka] of [['objednana', true], ['hotova', false], ['zrusena', false]]) {
      await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
      assert.equal(await maOtevreneOsloveni(sql, p.id), ceka, stav);
    }
  });

  test('počty zakázek: čeká jen bez vybrané, rozpracovaná jen u poptávky, která není hotová ani zrušená', async () => {
    const x = await pletarka(shop.soubeh, 'pocty');
    const y = await pletarka(shop.soubeh, 'pocty2');
    const pocty = (kdo, now = NOW) => poctyZakazek(sql, kdo.id, { now });
    assert.deepEqual(await pocty(x), { cekaNaOdpoved: 0, rozpracovane: 0, kVyrizeni: 0 });
    const nova = async (radky, stav = null) => {
      const p = await poptavka(shop.soubeh);
      for (const [k, s] of radky) await osloveni(p, k, s);
      if (stav) await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
    };
    await nova([['pocty', 'odeslano']]);
    await nova([['pocty', 'odeslano'], ['pocty2', 'vybrana']]);
    await nova([['pocty', 'nabidla']]);
    await nova([['pocty', 'chyba']]);
    await nova([['pocty', 'vybrana']]);
    await nova([['pocty', 'odeslano']], 'hotova');
    await nova([['pocty', 'vybrana']], 'zrusena');
    assert.deepEqual(await pocty(x), { cekaNaOdpoved: 1, rozpracovane: 1, kVyrizeni: 1 });
    assert.deepEqual(await pocty(y), { cekaNaOdpoved: 0, rozpracovane: 1, kVyrizeni: 0 });
    // Termín z nabídky uběhl: vybraná se musí domluvit na novém. Zrušené poptávky se to netýká.
    const po = new Date(NOW.getTime() + 15 * 86_400_000);
    assert.deepEqual([await pocty(x, po), await pocty(y, po)],
      [{ cekaNaOdpoved: 1, rozpracovane: 1, kVyrizeni: 2 }, { cekaNaOdpoved: 0, rozpracovane: 1, kVyrizeni: 1 }]);
    const profil = await pletarkaProEshop(sql, shop.soubeh.id, y.contact_id);
    const krok = async (now) => (await zakazkyProApi(sql, profil, shop.soubeh.id, { now })).map((z) => z.krok);
    assert.deepEqual([await krok(NOW), await krok(po)], [['rezervace'], ['termin']], 'seznam počítá krok k témuž dni');
  });

  test('data pro administraci: seznam, detail, předloha a odpověď jen v rozsahu pletařky a e-shopu', async () => {
    const soubor = (buf, mime, nazev, category = 'predloha') => ({ buf, mime, originalName: nazev, category, bezeZmeny: true });
    const p = await poptavka(shop.b, { prilohy: [soubor(PNG, 'image/png', 'a.png'), soubor(PDF, 'application/pdf', 'b.pdf'), soubor(PNG, 'image/png', 'c.png', 'podklad')] });
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b');
    const profil = await pletarkaProEshop(sql, shop.b.id, pl.a.contact_id);
    assert.equal(pristupKZakazkam(profil), 'plny');
    const seznam = await zakazkyProApi(sql, profil, shop.b.id);
    assert.ok(seznam.some((z) => z.id === oA) && !seznam.some((z) => z.id === oB), 'jen vlastní oslovení');
    assert.deepEqual(await zakazkyProApi(sql, profil, shop.nesp.id), [], 'jiný e-shop: prázdný seznam');

    const detail = await zakazkaDetailProApi(sql, profil, shop.b.id, oA);
    assert.deepEqual([detail.id, detail.predlohy, detail.predlohaPoVyberu, detail.lzeOdpovedet], [oA, [], true, true]);
    for (const [popis, shopId, rid] of [['cizí oslovení', shop.b.id, oB], ['jiný e-shop', shop.nesp.id, oA], ['nesmysl', shop.b.id, 'x']]) {
      assert.equal(await zakazkaDetailProApi(sql, profil, shopId, rid), null, popis);
    }
    const predlohy = await sql`SELECT id, category FROM attachments WHERE poptavka_id = ${p.id} ORDER BY sort_order, id`;
    const [obrazek, pdf] = predlohy.filter((x) => x.category === 'predloha');
    const podklad = predlohy.find((x) => x.category === 'podklad');
    assert.deepEqual(await predlohaZakazkyProApi(sql, profil, shop.b.id, oA, obrazek.id), { chyba: 'priloha-nenalezena' }, 'předlohu dostane až vybraná');

    // Detail po odpovědi počítá s týmž dnem jako odpověď: termín, který už dnes uběhl, tehdy ještě platil.
    const drive = await odpovedZApi(sql, profil, shop.b.id, oA, { zajem: true, cena: 2400, termin: pridejDny(prazskeDatum(NOW), -5) },
      { now: new Date(NOW.getTime() - 20 * 86_400_000), push: pushe().push });
    assert.equal(drive.zakazka.lzeProdlouzit, true);
    const v = await odpovedZApi(sql, profil, shop.b.id, oA, { zajem: true, cena: 2500, termin: TERMIN }, { now: NOW, push: pushe().push });
    assert.deepEqual([v.ok, v.zakazka.stavRozeslani, v.zakazka.odpoved.cena, v.zakazka.odpoved.termin, Boolean(v.zakazka.zadani)],
      [true, 'nabidla', 2500, TERMIN, true]);
    assert.deepEqual(await odpovedZApi(sql, profil, shop.b.id, oB, { zajem: false }, { now: NOW, push: pushe().push }), { chyba: 'nenalezeno' });
    assert.deepEqual((await odpovedZApi(sql, profil, shop.b.id, oA, ['ano'], { now: NOW, push: pushe().push })).chyba, 'neplatna-data');

    // Vybraná: obrázek předlohy jako v e-mailu; PDF, podklad ani cizí oslovení ne.
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${oA}`;
    const vybrana = await zakazkaDetailProApi(sql, profil, shop.b.id, oA);
    assert.deepEqual([vybrana.predlohy, vybrana.predlohaPoVyberu, vybrana.stavZakazky],
      [[{ id: Number(obrazek.id), nazev: 'predloha-1.png', typ: 'image/png' }], false, 'ceka']);
    const s = await predlohaZakazkyProApi(sql, profil, shop.b.id, oA, obrazek.id);
    assert.deepEqual([s.soubor.filename, s.soubor.mime, typSouboru(s.soubor.buf)], ['predloha-1.png', 'image/png', 'image/png']);
    for (const [popis, rid, aid, chyba] of [
      ['PDF', oA, pdf.id, 'priloha-nenalezena'], ['podklad', oA, podklad.id, 'priloha-nenalezena'], ['nesmysl', oA, 'x', 'priloha-nenalezena'],
      ['cizí oslovení', oB, obrazek.id, 'zakazka-nenalezena'],
    ]) {
      assert.deepEqual(await predlohaZakazkyProApi(sql, profil, shop.b.id, rid, aid), { chyba }, popis);
    }
  });
});
